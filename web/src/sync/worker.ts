// SPDX-License-Identifier: MIT
// The sync worker (?datastore=sync): a machine's state between this browser
// and the cloud, off the desktop's threads. The data disk itself is upstream's
// OPFS disk, written by the kernel worker; this worker
//   - before the boot (op "start"): reads the cloud's head and makes the local
//     disk equal to it (applying the packs it lacks, or rebuilding the disk from
//     them), then takes the machine (the head names this device as its owner);
//   - while the machine runs: asks the kernel worker's tracker for cuts
//     (js/core/tracked-disk.ts, js/web/track.ts), uploads each segment as a
//     pack, and once a cut is complete writes a new head with compare-and-swap;
//   - keeps the suspended session (src/session.ts's operations) and sends it
//     with the next head.
//
// The cloud (layout 2, under v2/<machine>/): head.json (the disk's packs in
// order, the session, the owner; written with If-Match, so a device that lost
// the machine gets 412 and stops), packs/<seq>-<device>-<sha256> (one segment,
// gzipped) and sess/<seq>-<device>-<sha256> (a session's head, or a bundle of
// its new chunks). Keys are unique per upload: nothing is ever overwritten.
//
// Hand-off: a device that opens a machine another device owns asks for it (`want` in the head); the owner's
// worker, which reads the head every 2 s, tells its page, which parks the machine (a snapshot held: the disk cut
// whole and the session stored), sends everything with a head that `offer`s it, and waits. The asker pulls,
// checks, and writes `accepted` with compare-and-swap; the owner stops. With no word from the asker for 30 s on
// the owner's clock, the owner writes the head back to itself: exactly one of the two writes wins, so the
// machine never runs in two places (cryosleep's hand-off without this fence could leave two). An owner that
// cannot reach the cloud stays parked. A suspend that stops the machine releases it (owner null), so the
// next device takes it at once.
//
// Query: channel, machine, base (the object store's URL), device, dname (the
// device's name), pushms, size (a new disk's size in bytes).
import { OpfsDisk } from "../../../js/core/opfs-disk.ts";
import { applyPack, parseSegment, readSegmentFile, removeSegmentFile, resetTracker, trackerState, type SegmentMeta } from "../../../js/core/tracked-disk.ts";
import { opfsDiskDir, opfsSyncDir, readOpfsHeader } from "../../../js/web/opfs.ts";
import type { TrackIn, TrackOut } from "../../../js/web/track.ts";
import { bundleRecords, CHUNK, encodeBundle, gunzip, gzip, hex, pool, sha, type DiskRef, type Head, type PackRef, type SessRef } from "./codec.ts";
import { foreignKey, mergeForks, retain, type Checkpoint, type HistoryEntry, type Reason } from "./history.ts";
import { Local, type LocalState } from "./local.ts";
import { httpObjects } from "./objects.ts";

const q = new URL(location.href).searchParams;
const channel = q.get("channel")!, machine = q.get("machine") ?? "default", device = q.get("device")!, dname = q.get("dname") ?? device;
const pushMs = Number(q.get("pushms") ?? 2000);
const NAME = `kwm-${machine}`, VERSION = "v1", ID = `${NAME}-${VERSION}`;
const identityOf = (size: number) => `${ID} size=${size} bs=4096`;
const BUNDLE_MAX = 32 << 20;
/** A checkpoint at most this often when nothing else asks for one. */
const AUTO_CHECKPOINT_MS = 10 * 60_000;
/** Pending packs older than this are checked before a head names them (the collector's grace is 24 h). */
const STALE_PENDING_MS = 6 * 3600_000;
/** How often a device that writes checkpoints asks the cloud to collect the machine's unnamed objects (`gcms`). */
const GC_EVERY_MS = Number(q.get("gcms")) || 6 * 3600_000;

const rpc = new BroadcastChannel(channel), statusBc = new BroadcastChannel(`${channel}:status`), track = new BroadcastChannel(`${channel}:track`);
const objects = httpObjects(q.get("base")!, (what, attempt, error) => say({ type: "retry", what, attempt, error }));
const local = new Local(`kwsync:${machine}`);
const state = { pushes: 0, pushMs: 0, pushBytes: 0, lastPush: 0, pulls: 0, leaseLost: false, error: null as string | null, cloud: "r2", label: "R2", machine, device, moved: null as string | null };
const parse = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as Head;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
/** The same state of the machine (only the hand-off's fields may differ: those writes keep the seq). */
const sameState = (a: Head, b: Head) => a.seq === b.seq && a.owner?.device === b.owner?.device;
const say = (m: Record<string, unknown>) => { if (m.type === "error") state.error = String(m.error); statusBc.postMessage({ ...m, ...state, t: Date.now() }); };

let st: LocalState;
let tracker: (TrackOut & { t: "ready" }) | null = null;
let needSweep = false;
/** The next head offers the machine (the hand-off). */
let offering: Head["offer"] = null;
/** The want this device's page was told about (once each). */
let handing: string | null = null;
/** "Run here anyway" while parked and offline. */
let forceKeep = false;
/** A checkpoint asked for (Save checkpoint), made by the next push. */
let wanted: { reason: Reason; label?: string; done: (e: HistoryEntry | null) => void } | null = null;
/** After a rollback: nothing more is pushed from this load (the page reloads). */
let frozen = false;
/** The machine's spec for a head that has none yet (a new machine: the page's, given to start). */
let newSpec: unknown = null;

// --- the tracker, in the kernel worker --------------------------------------

let callId = 0;
const waiting = new Map<number, [(v: unknown) => void, (e: Error) => void]>();
function trackCall<T>(m: { t: "cut"; all?: boolean } | { t: "pause" }, ms = 20_000): Promise<T> {
	return new Promise((res, rej) => {
		const id = ++callId;
		// The kernel worker may be gone (the machine stopped): never wait for it forever.
		const timer = setTimeout(() => { waiting.delete(id); rej(new Error("the kernel worker's tracker did not answer")); }, ms);
		waiting.set(id, [(v) => { clearTimeout(timer); (res as (v: unknown) => void)(v); }, (e) => { clearTimeout(timer); rej(e); }]);
		track.postMessage({ ...m, id } as TrackIn);
	});
}
/** The machine stopped (a suspend): the disk was cut whole by the session's cut; pushes send what is left without cutting. */
let stopped = false;
track.onmessage = (e: MessageEvent<TrackOut>) => {
	const m = e.data;
	if (m.t === "reply") {
		const w = waiting.get(m.id);
		if (!w) return;
		waiting.delete(m.id);
		if (m.ok) w[0](m.value);
		else w[1](new Error(m.error));
	} else if (m.t === "ready") {
		tracker = m;
		// A cloud with no head (a new machine, or one the cloud lost) needs the whole disk: a sweep, unless one runs.
		if ((needSweep || !st?.head?.disk) && !m.sweeping && !st?.pending.some((p) => p.sweep !== undefined)) track.postMessage({ t: "sweep" } satisfies TrackIn);
		needSweep = false;
		schedulePush(0);
	} else if (m.t === "dirty") schedulePush();
};

// --- segments to packs -------------------------------------------------------

let syncDirP: ReturnType<typeof opfsSyncDir> | null = null;
const syncDir = () => (syncDirP ??= opfsSyncDir(ID));

/** Upload the tracker's segments (oldest first) as packs; each is pending until a head names it. */
async function uploadSegments(): Promise<number> {
	const dir = await syncDir();
	const seqs = (await dir.list()).filter((n) => /^s\d{10}$/.test(n)).map((n) => Number(n.slice(1))).sort((a, b) => a - b);
	let bytes = 0;
	for (const seq of seqs) {
		if (st.pending.some((p) => p.device === device && p.seq === seq)) { await removeSegmentFile(dir, seq); continue; }
		const b = await readSegmentFile(dir, seq);
		const p = b && parseSegment(b);
		if (!p) continue; // gone, or still being written (never: cuts are this worker's requests)
		const z = await gzip(p.body);
		const key = `packs/${seq}-${device}-${await sha(z)}`;
		const r = await objects.put(key, z);
		if (!r.ok) throw new Error(`PUT ${key}: ${r.status}`);
		const m: SegmentMeta = p.meta;
		st.pending.push({ key, device, seq, blocks: m.records, bytes: z.length, complete: m.complete, gen: m.gen, uid: m.uid, at: Date.now(), ...(m.sweep !== undefined ? { sweep: m.sweep } : {}) });
		await local.setState(st);
		await removeSegmentFile(dir, seq);
		bytes += z.length;
	}
	return bytes;
}

// --- the session -------------------------------------------------------------

/** The session as the next head names it: unchanged, or uploaded (its head object and the chunks no live bundle has). */
async function sessionRef(seq: number): Promise<{ ref: SessRef | null; bytes: number }> {
	const s = await local.session();
	if (!s) return { ref: null, bytes: 0 };
	const cur = st.head?.session;
	if (cur && cur.meta.saved === s.meta.saved) return { ref: cur, bytes: 0 };
	const live = new Set(cur?.bundles ?? []);
	const need = [...new Set(s.list.map(([, h]) => h))];
	const fresh = need.filter((h) => !(st.bundleOf[h] && live.has(st.bundleOf[h]!)));
	const data = await local.chunks(fresh);
	let bytes = 0;
	const groups: Array<Array<[string, Uint8Array]>> = [[]];
	let n = 0;
	for (const h of fresh) {
		const z = data.get(h);
		if (!z) throw new Error(`the session's chunk ${h} is missing here`);
		if (n && n + z.length > BUNDLE_MAX) { groups.push([]); n = 0; }
		groups.at(-1)!.push([h, z]);
		n += z.length;
	}
	const made = await pool(groups.filter((g) => g.length), 3, async (g) => {
		const body = encodeBundle(g);
		const key = `sess/${seq}-${device}-${await sha(body)}`;
		const r = await objects.put(key, body);
		if (!r.ok) throw new Error(`PUT ${key}: ${r.status}`);
		bytes += body.length;
		for (const [h] of g) st.bundleOf[h] = key;
		return key;
	});
	const headKey = `sess/${seq}-${device}-${await sha(s.head)}`;
	const r = await objects.put(headKey, s.head);
	if (!r.ok) throw new Error(`PUT ${headKey}: ${r.status}`);
	bytes += s.head.length;
	const bundles = [...new Set([...need.map((h) => st.bundleOf[h]!).filter((k) => live.has(k)), ...made])];
	return { ref: { meta: s.meta, head: headKey, list: s.list, bundles }, bytes };
}

/** The cloud's session into this browser (the bundles it names, only the chunks missing here). */
async function pullSession(ref: SessRef | null): Promise<number> {
	const cur = await local.session();
	if (!ref) { if (cur) await local.putSession(null, []); return 0; }
	if (cur && cur.meta.saved === ref.meta.saved) return 0;
	const missing = await local.missing(ref.list.map(([, h]) => h));
	let bytes = 0;
	const chunks: Array<[string, Uint8Array]> = [];
	await pool(ref.bundles, 4, async (key) => {
		const g = await objects.get(key);
		if (!g) throw new Error(`the session's bundle ${key} is missing in the cloud`);
		bytes += g.bytes.length;
		for (const [h, z] of bundleRecords(g.bytes)) {
			st.bundleOf[h] = key;
			if (missing.has(h)) { chunks.push([h, z.slice()]); missing.delete(h); }
		}
	});
	if (missing.size) throw new Error(`${missing.size} of the session's chunks are in none of its bundles`);
	const head = await objects.get(ref.head);
	if (!head) throw new Error(`the session's head ${ref.head} is missing in the cloud`);
	await local.putSession({ meta: ref.meta, head: head.bytes, list: ref.list }, chunks);
	return bytes + head.bytes.length;
}

// --- pull before the boot ----------------------------------------------------

const samePrefix = (a: PackRef[], b: PackRef[]) => a.length <= b.length && a.every((p, i) => p.key === b[i]!.key);

/** Make the local disk (and session) the cloud's; returns what the page needs for the disk's spec. */
async function pull(): Promise<{ size: number | null; how: string; packs: number; bytes: number; ms: number }> {
	const t0 = performance.now();
	st = await local.state();
	const got = await objects.get("head.json");
	if (!got) {
		if (st.etag) {
			// This device synced before, and the cloud has nothing now: everything goes again.
			needSweep = true;
			st = { ...st, head: null, etag: null, pending: [] };
			await local.setState(st);
		}
		return { size: st.head?.disk?.size ?? null, how: "new", packs: 0, bytes: 0, ms: Math.round(performance.now() - t0) };
	}
	const head = JSON.parse(new TextDecoder().decode(got.bytes)) as Head;
	if (head.v !== 2) throw new Error(`the cloud's head is layout ${head.v}, not 2`);
	// This browser has the cloud's head, so its disk is the cloud's, unless the disk itself is gone (a crash or a
	// browser that lost the site's files, while this state in IndexedDB stayed): then it is made again from the
	// cloud below. Never a new disk from the template, whose first push would replace the machine's.
	let lost = false;
	if (st.etag === got.etag) {
		const h = head.disk ? await readOpfsHeader(ID).catch(() => null) : "in use";
		lost = h !== "in use" && !(h?.header?.complete && h.header.uid === head.disk!.uid);
		if (!lost) return { size: head.disk?.size ?? null, how: "current", packs: 0, bytes: 0, ms: Math.round(performance.now() - t0) };
		const why = h === null || h === "in use" ? "no disk" : h.header ? (h.header.complete ? "another disk" : "cut off") : "no header";
		say({ type: "log", msg: `cloud: this browser's copy of /data is gone (${why}); it is made again from the cloud's` });
	}
	const ts = lost ? null : await trackerState(await syncDir());
	const localChanges = !lost && (!!st.pending.length || !!ts?.segments.length || !!ts?.changed);
	let how = "session only", packs = 0, bytes = 0;
	if (head.disk) {
		const d = head.disk;
		const disk = await OpfsDisk.open(await opfsDiskDir(ID), { name: `kwdisk:${ID}`, log: (m) => say({ type: "log", msg: m }) });
		try {
			const ff = !localChanges && disk.complete && disk.uid === d.uid && disk.size === d.size && !!st.head?.disk && st.head.disk.uid === d.uid && samePrefix(st.head.disk.packs, d.packs);
			const todo = ff ? d.packs.slice(st.head!.disk!.packs.length) : d.packs;
			if (!ff) {
				if (localChanges && !st.quiet) say({ type: "conflict", dropped: (ts?.segments.length ?? 0) + st.pending.length });
				// Rebuilt from an empty disk with the cloud's uid; its gen is set once every pack is in.
				await disk.format({ identity: d.identity, size: d.size, uid: d.uid, gen: 0, origin: "cloud" });
			}
			// Download a few ahead, apply in order.
			const ahead = 4;
			const loads = new Map<number, Promise<Uint8Array>>();
			const load = (i: number) => {
				if (i < todo.length && !loads.has(i)) loads.set(i, objects.get(todo[i]!.key).then(async (g) => {
					if (!g) throw new Error(`the pack ${todo[i]!.key} is missing in the cloud`);
					bytes += g.bytes.length;
					return gunzip(g.bytes);
				}));
			};
			for (let i = 0; i < todo.length; i++) {
				for (let k = i; k < i + ahead; k++) load(k);
				await applyPack(disk, await loads.get(i)!);
				loads.delete(i);
				packs++;
			}
			const f = disk.flush();
			if (f instanceof Promise) await f;
			await disk.restamp(d.uid, d.gen);
			how = ff ? (packs ? "fast-forward" : "current") : "rebuilt";
		} finally {
			disk.close();
		}
		// The disk is the cloud's now: nothing of it is to send.
		await resetTracker(await syncDir(), d.uid);
	}
	bytes += await pullSession(head.session);
	st = { ...st, head, etag: got.etag, pending: [], quiet: false };
	await local.setState(st);
	state.pulls++;
	const ms = Math.round(performance.now() - t0);
	say({ type: "pulled", how, packs, bytes, ms });
	return { size: head.disk?.size ?? null, how, packs, bytes, ms };
}

/** Name this device as the machine's owner (a head with no other change). */
async function claim(force = false): Promise<void> {
	if (!st.head) return; // a new machine: its first push claims it
	if (st.head.owner?.device === device) return;
	if (st.head.owner && !force) throw new Error(`the machine runs on ${st.head.owner.name}`);
	const head: Head = { ...st.head, seq: st.head.seq + 1, time: Date.now(), device, owner: { device, name: dname, since: Date.now() }, want: null, offer: null, accepted: null };
	const r = await objects.put("head.json", JSON.stringify(head), { ifMatch: st.etag! });
	if (!r.ok) throw new Error("the head changed while this device was taking the machine; reload to try again");
	st = { ...st, head, etag: r.etag };
	await local.setState(st);
}

// --- push --------------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | null = null;
let pushing: Promise<void> | null = null, again = false;
function schedulePush(delay = pushMs): void {
	if (state.leaseLost || frozen || (!tracker && !stopped)) return;
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => { timer = null; void pushNow(); }, delay);
}

function pushNow(): Promise<void> {
	if (pushing) { again = true; return pushing; }
	pushing = push().catch((e: unknown) => {
		say({ type: "error", error: `push: ${(e as Error)?.message ?? e}` });
		setTimeout(() => schedulePush(0), 5000);
	}).finally(() => {
		pushing = null;
		if (again && !state.leaseLost) { again = false; void pushNow(); }
	});
	return pushing;
}

/** Write checkpoint object m/<seq>-<sha256>.json and return its entry for the head's history. */
async function checkpoint(seq: number, reason: Reason, disk: DiskRef | null, session: SessRef | null, spec: unknown, extra: { label?: string; rolledBackFrom?: number } = {}): Promise<HistoryEntry> {
	const time = Date.now();
	const cp: Checkpoint = { v: 1, machine, seq, parent: st.head?.history?.at(-1)?.seq ?? null, time, device, reason, ...extra, spec, disk, session };
	const body = JSON.stringify(cp);
	const key = `m/${seq}-${await sha(new TextEncoder().encode(body))}.json`;
	const r = await objects.put(key, body);
	if (!r.ok) throw new Error(`PUT ${key}: ${r.status}`);
	return { seq, key, time, reason, device, dname, session: !!session, bytes: disk?.packs.reduce((n, p) => n + p.bytes, 0) ?? 0, ...extra };
}

/**
 * Cleanup: nothing else runs the collector (server/r2-gc.ts), so a device that just wrote a checkpoint asks
 * for it, at most every GC_EVERY_MS. The first time only starts the clock: a device new to the machine never
 * collects at once. The collector's two steps (mark, then delete what stayed unnamed for its grace) need two
 * of these calls, from any devices. Not awaited by the push; a failure is only logged.
 */
function collectSometimes(): void {
	const now = Date.now();
	if (st.gcAt === undefined) { st = { ...st, gcAt: now }; void local.setState(st); return; }
	if (now - st.gcAt < GC_EVERY_MS) return;
	st = { ...st, gcAt: now };
	void local.setState(st);
	objects.collect().then(
		(r) => say({ type: "collected", ...(r ?? { failed: true }) }),
		(e: unknown) => say({ type: "log", msg: `cloud: cleanup did not run (${(e as Error)?.message ?? e})` }),
	);
}

async function push(): Promise<void> {
	if (state.leaseLost || frozen || (!tracker && !stopped)) return;
	const t0 = performance.now();
	let bytes = 0;
	// Cut until a cut is complete (each takes at most the tracker's bound), uploading as it goes.
	// A machine with no head yet needs a sweep that ended (the whole disk), so it cuts until one has.
	for (let i = 0; i < 1024 && !stopped; i++) {
		const m = await trackCall<SegmentMeta | null>({ t: "cut" });
		bytes += await uploadSegments();
		const needBase = !st.head?.disk && !st.pending.some((p) => p.sweep !== undefined);
		if (!m && needBase) { track.postMessage({ t: "sweep" } satisfies TrackIn); continue; }
		if (!m || (m.complete && !needBase)) break;
	}
	bytes += await uploadSegments();
	// Packs uploaded long ago may be gone (the collector deletes what no head named for 24 h): then send everything.
	const old = st.pending.filter((p) => Date.now() - (p.at ?? 0) > STALE_PENDING_MS);
	for (const p of old) {
		if (await objects.exists(p.key)) continue;
		say({ type: "log", msg: `pack ${p.key} was uploaded long ago and is gone; sending the whole disk again` });
		st = { ...st, pending: [] };
		await local.setState(st);
		track.postMessage({ t: "sweep" } satisfies TrackIn);
		return;
	}
	const upto = st.pending.findLastIndex((p) => p.complete);
	const pub = st.pending.slice(0, upto + 1);
	const s = await local.session();
	const sessionChanged = (s?.meta.saved ?? null) !== (st.head?.session?.meta.saved ?? null);
	if (!pub.length && !sessionChanged && !wanted && st.head?.owner?.device === device) { say({ type: "push-skipped" }); return; }
	let disk: DiskRef | null = st.head?.disk ?? null;
	if (pub.length) {
		const last = pub.at(-1)!;
		let list: PackRef[] = [...(disk?.packs ?? []), ...pub.map(({ key, device, seq, blocks, bytes }) => ({ key, device, seq, blocks, bytes }))];
		const sw = pub.findLast((p) => p.sweep !== undefined);
		if (sw) {
			const i = list.findIndex((p) => p.device === device && p.seq === sw.sweep);
			if (i >= 0) list = list.slice(i);
			else say({ type: "log", msg: `the sweep's first pack (${sw.sweep}) is not in the list; not compacted` });
		} else if (!disk) {
			say({ type: "log", msg: "waiting for the first sweep before the first head" });
			return;
		}
		const size = disk?.size ?? Number(q.get("size"));
		disk = { name: NAME, version: VERSION, size, identity: identityOf(size), uid: last.uid, gen: last.gen, packs: list };
	}
	const seq = (st.head?.seq ?? 0) + 1;
	const sess = await sessionRef(seq);
	bytes += sess.bytes;
	const spec = st.head?.spec ?? newSpec ?? undefined;
	// A checkpoint: asked for, a new session (a suspend), or the first in AUTO_CHECKPOINT_MS.
	const lastCp = st.head?.history?.at(-1)?.time ?? 0;
	const ask = wanted;
	const reason: Reason | null = ask?.reason ?? (sessionChanged && sess.ref ? "suspend" : Date.now() - lastCp >= AUTO_CHECKPOINT_MS ? "auto" : null);
	let history = st.head?.history ?? [];
	let entry: HistoryEntry | null = null;
	if (reason && disk) {
		entry = await checkpoint(seq, reason, disk, sess.ref, spec, ask?.label ? { label: ask.label } : {});
		history = retain([...history, entry], Date.now());
	}
	const off = offering;
	offering = null;
	const head: Head = {
		v: 2, seq, time: Date.now(), device, disk, session: sess.ref, spec, history, owner: { device, name: dname, since: st.head?.owner?.device === device ? st.head.owner.since : Date.now() },
		want: st.head?.want ?? null, offer: off ?? st.head?.offer ?? null, accepted: null,
		...(st.head?.forkedFrom ? { forkedFrom: st.head.forkedFrom } : {}),
	};
	let r = await objects.put("head.json", JSON.stringify(head), st.etag ? { ifMatch: st.etag } : { ifNoneMatch: "*" });
	if (!r.ok && st.head) {
		// Another device may have written only a hand-off field (a want): then this head goes on top of it.
		const g = await objects.get("head.json");
		const cur = g && parse(g.bytes);
		if (cur && sameState(cur, st.head) && cur.owner?.device === device) {
			// ... or pinned a checkpoint for a fork (fork()): kept.
			Object.assign(head, { want: cur.want ?? null, offer: off ?? cur.offer ?? null, history: mergeForks(head.history ?? [], cur.history) });
			r = await objects.put("head.json", JSON.stringify(head), { ifMatch: g!.etag });
			if (cur.want && cur.want.device !== device && handing !== cur.want.id) { handing = cur.want.id; say({ type: "handoff-request", want: cur.want }); }
		}
	}
	if (!r.ok) {
		state.leaseLost = true;
		say({ type: "lease-lost" });
		ask?.done(null);
		return;
	}
	if (ask && ask === wanted) { wanted = null; ask.done(entry); }
	st = { ...st, head, etag: r.etag, pending: st.pending.slice(upto + 1) };
	await local.setState(st);
	state.pushes++;
	state.pushMs = Math.round(performance.now() - t0);
	state.pushBytes += bytes;
	state.lastPush = Date.now();
	state.error = null;
	say({ type: "pushed", ms: state.pushMs, bytes, packs: pub.length, seq, ...(entry ? { checkpoint: entry } : {}) });
	if (entry) collectSometimes();
}

// --- hand-off ----------------------------------------------------------------

let polling: ReturnType<typeof setInterval> | null = null;
/** While this device owns the machine: read the head every 2 s for a device that wants it. */
function startPolling(): void {
	polling ??= setInterval(() => void poll().catch(() => {}), 2000);
}
async function poll(): Promise<void> {
	if (frozen || state.leaseLost || pushing || !st?.head || st.head.owner?.device !== device) return;
	const g = await objects.get("head.json");
	if (!g || g.etag === st.etag) return;
	const h = parse(g.bytes);
	if (!sameState(h, st.head)) {
		if (h.owner?.device !== device) { state.leaseLost = true; say({ type: "lease-lost" }); }
		return;
	}
	st = { ...st, head: h, etag: g.etag };
	await local.setState(st);
	if (h.want && h.want.device !== device && handing !== h.want.id && Date.now() - h.want.at < 120_000) {
		handing = h.want.id;
		say({ type: "handoff-request", want: h.want });
	}
}

/** Write `f(head)` over the head as it is now (compare-and-swap, a few tries); false if `f` says no (null). */
async function update(f: (h: Head) => Head | null, tries = 5): Promise<{ head: Head; etag: string } | null> {
	for (let i = 0; i < tries; i++) {
		const g = await objects.get("head.json");
		if (!g) return null;
		const next = f(parse(g.bytes));
		if (!next) return null;
		const r = await objects.put("head.json", JSON.stringify(next), { ifMatch: g.etag });
		if (r.ok) return { head: next, etag: r.etag };
	}
	return null;
}

// --- a fork's session ---------------------------------------------------------

/**
 * A session suspended on another machine (a fork resumes its parent's) records that machine's data disk
 * (store kwdisk:kwm-<parent>-v1, its identity): this machine's disk is the same content with the same uid and
 * generation (the pull made it so), under this machine's name. The records are renamed, so the SDK's check
 * of the disk against the snapshot holds. A session of this machine is unchanged.
 */
const adoptName = (x: string) => x.replace(/kwm-[A-Za-z0-9_-]+-v1\b/g, ID);
function adoptDisks(disks: unknown): unknown {
	return Array.isArray(disks) ? disks.map((d) => (d && typeof d === "object" ? { ...d, name: adoptName(String((d as { name: string }).name)), identity: adoptName(String((d as { identity: string }).identity)) } : d)) : disks;
}
function adoptMeta(m: Record<string, unknown>): Record<string, unknown> {
	const data = m.data as { name?: string } | undefined;
	// The Android page's own record of its data disk: the disk's name without the version (NAME).
	const dataName = data?.name && /^kwm-[A-Za-z0-9_-]+$/.test(data.name) ? NAME : data?.name;
	return { ...m, ...(m.disks ? { disks: adoptDisks(m.disks) } : {}), ...(data?.name ? { data: { ...data, name: dataName } } : {}) };
}
function adoptHeader(head: Uint8Array): Uint8Array {
	const dv = new DataView(head.buffer, head.byteOffset, head.byteLength), magic = 8;
	const hlen = dv.getUint32(magic, true);
	const text = new TextDecoder().decode(head.subarray(magic + 4, magic + 4 + hlen));
	const header = JSON.parse(text) as { disks?: unknown };
	const next = JSON.stringify({ ...header, disks: adoptDisks(header.disks) });
	if (next === text) return head;
	const h = new TextEncoder().encode(next), rest = head.subarray(magic + 4 + hlen);
	const out = new Uint8Array(magic + 4 + h.length + rest.length);
	out.set(head.subarray(0, magic), 0);
	new DataView(out.buffer).setUint32(magic, h.length, true);
	out.set(h, magic + 4);
	out.set(rest, magic + 4 + h.length);
	return out;
}

// --- the page's operations ---------------------------------------------------

const ops: Record<string, (...args: any[]) => Promise<unknown>> = {
	/**
	 * Before the boot: the cloud's state here. `busy`: another device owns the machine (the page asks to move
	 * it: request, accept, or takeover); then begin.
	 */
	async start(spec?: unknown) {
		newSpec = spec ?? null;
		await local.open();
		const r = await pull();
		const o = st.head?.owner;
		const busy = o && o.device !== device ? { owner: o, time: st.head!.time } : null;
		return { size: r.size, how: r.how, name: NAME, version: VERSION, spec: st.head?.spec ?? null, busy };
	},
	/** The machine is this device's (claimed if nobody owns it): pushes and the hand-off's watch start. */
	async begin({ force = false }: { force?: boolean } = {}) {
		await claim(force);
		say({ type: "ready", how: "begun" });
		track.postMessage({ t: "hello" } satisfies TrackIn);
		startPolling();
		return { owner: st.head?.owner ?? null };
	},
	/**
	 * The asker: ask the owner for the machine and wait (up to `waitMs`) for its offer; then download it
	 * (the disk's packs and the session), telling the owner it is still coming. Nothing is taken yet.
	 */
	async request({ waitMs = 20_000 }: { waitMs?: number } = {}) {
		const id = newId();
		const w = await update((h) => (h.owner?.device === device ? null : { ...h, want: { device, name: dname, id, at: Date.now() }, offer: null, accepted: null }));
		if (!w) return { offered: false, why: "mine" };
		say({ type: "handoff-asked", id, owner: w.head.owner?.name ?? null });
		const until = Date.now() + waitMs;
		let h = w.head;
		for (;;) {
			await sleep(1000);
			const g = await objects.get("head.json").catch(() => null);
			if (g) h = parse(g.bytes);
			if (h.offer?.id === id && h.offer.to === device) break;
			if (!h.want || h.want.id !== id) return { offered: false, why: h.offer?.declined ? "declined" : "kept", owner: h.owner?.name ?? null };
			if (!h.owner) return { offered: false, why: "released", owner: null };
			if (Date.now() > until) return { offered: false, why: "no answer", owner: h.owner?.name ?? null, time: h.time };
		}
		say({ type: "handoff-offered", id });
		let seen = Date.now();
		const keepAlive = setInterval(() => {
			if (Date.now() - seen < 4000) return;
			seen = Date.now();
			void update((x) => (x.offer?.id === id ? { ...x, offer: { ...x.offer, seen: Date.now() } } : null), 1).catch(() => {});
		}, 1000);
		try {
			const r = await pull();
			return { offered: true, id, how: r.how, bytes: r.bytes, ms: r.ms, session: (await local.session())?.meta ?? null, owner: h.owner?.name ?? null };
		} finally {
			clearInterval(keepAlive);
		}
	},
	/** The asker takes it: owner, `accepted` (the owner stops on it). Fails if the owner took it back meanwhile. */
	async accept(id: string) {
		const r = await update((h) => (h.offer?.id === id && h.offer.to === device ? { ...h, owner: { device, name: dname, since: Date.now() }, accepted: id, offer: null, want: null } : null));
		if (!r) throw new Error("the other device kept the machine");
		st = { ...st, head: r.head, etag: r.etag };
		await local.setState(st);
		say({ type: "handoff-accepted", id });
		return { owner: r.head.owner };
	},
	/** The asker will not take what was offered (it cannot run it here): the owner goes on at once. */
	async decline(id: string) {
		await update((h) => (h.offer?.id === id ? { ...h, offer: { ...h.offer, declined: true } } : null));
	},
	/** Take the machine from its last state in the cloud without the owner (it does not answer): its newer changes are lost. */
	async takeover() {
		const g = await objects.get("head.json");
		if (!g) throw new Error("the machine has no head");
		st = { ...st, head: parse(g.bytes), etag: g.etag };
		await claim(true);
		return { owner: st.head!.owner };
	},
	/**
	 * The owner, parked (called from the snapshot's hold, after the commit cut the disk whole and stored the
	 * session): send everything with a head that offers the machine to `to`, then wait for the asker. "stop":
	 * it took the machine. "continue": it declined, or was not heard from for 30 s and this device wrote the
	 * head back to itself first. Offline, it waits (forceKeep: "run here anyway").
	 */
	async offer(id: string, to: string) {
		offering = { id, to, at: Date.now() };
		const saved = new Promise<HistoryEntry | null>((done) => { wanted = { reason: "handoff", done }; });
		await pushNow();
		if (!(await saved)) { offering = null; return state.leaseLost ? "stop" : "continue"; }
		say({ type: "handoff-offering", id });
		let heard = Date.now(), lastSeen = 0;
		const keep = async (h: Head, etag: string) => {
			const next: Head = { ...h, owner: { device, name: dname, since: h.owner?.since ?? Date.now() }, offer: null, want: null, accepted: null, session: null };
			const r = await objects.put("head.json", JSON.stringify(next), { ifMatch: etag });
			if (!r.ok) return false;
			st = { ...st, head: next, etag: r.etag };
			await local.setState(st);
			handing = null;
			say({ type: "handoff-kept", id });
			return true;
		};
		for (;;) {
			await sleep(1000);
			const g = await objects.get("head.json").catch(() => null);
			if (!g) {
				if (forceKeep) { forceKeep = false; say({ type: "handoff-kept", id, offline: true }); return "continue"; }
				continue; // offline: stay parked
			}
			const h = parse(g.bytes);
			if (h.accepted === id || (h.owner && h.owner.device !== device)) {
				frozen = true;
				state.moved = h.owner?.name ?? "another device";
				say({ type: "moved", to: state.moved });
				return "stop";
			}
			if (h.offer?.seen && h.offer.seen !== lastSeen) { lastSeen = h.offer.seen; heard = Date.now(); }
			if ((!h.offer || h.offer.id !== id || h.offer.declined || Date.now() - heard > 30_000 || forceKeep) && await keep(h, g.etag)) { forceKeep = false; return "continue"; }
		}
	},
	/** Parked and offline: run here anyway (the asker may take the last state in the cloud: two copies then). */
	async keepHere() { forceKeep = true; },
	/** After a suspend that stopped the machine: its state is in the cloud; nobody owns it now, so the next device takes it at once. */
	async release() {
		// Only after the machine stopped: everything it had is in the segments and the session already.
		stopped = true;
		tracker = null;
		const want = (await local.session())?.meta.saved ?? null;
		for (let i = 0; i < 20; i++) {
			await pushNow();
			while (pushing) await pushing;
			if ((st.head?.session?.meta.saved ?? null) === want && !st.pending.length) break;
			await sleep(1000);
		}
		const r = await update((h) => (h.owner?.device === device ? { ...h, owner: null, want: null, offer: null } : null));
		if (r) { st = { ...st, head: r.head, etag: r.etag }; await local.setState(st); frozen = true; say({ type: "released" }); }
		return !!r;
	},
	async sync() { await pushNow(); return { ...state }; },
	/** The machine's checkpoints, newest first, and the head they belong to. */
	async history() {
		return { seq: st?.head?.seq ?? 0, owner: st?.head?.owner ?? null, entries: [...(st?.head?.history ?? [])].reverse() };
	},
	/** A checkpoint now (with the next push), optionally labelled (labelled ones are always kept). */
	async checkpoint(label?: string) {
		if (frozen || state.leaseLost) throw new Error("this machine is not this browser's to save now");
		const p = new Promise<HistoryEntry | null>((done) => { wanted = { reason: "manual", ...(label ? { label: String(label).slice(0, 80) } : {}), done }; });
		await pushNow();
		const e = await p;
		if (!e) throw new Error("the checkpoint was not saved (another device has the machine)");
		return e;
	},
	/**
	 * Go back to checkpoint `seq`: what this device has is pushed and kept as a checkpoint ("before
	 * rollback"), then a new head names the old checkpoint's disk and session (never the head moved back).
	 * Nothing more is pushed from this load; the page reloads, and the next start rebuilds the disk from it.
	 */
	async rollback(seq: number) {
		if (frozen || state.leaseLost) throw new Error("this machine is not this browser's to roll back now");
		await pushNow();
		frozen = true;
		const cur = st.head;
		if (!cur) throw new Error("the machine has no head yet");
		const to = cur.history?.find((e) => e.seq === seq);
		if (!to) throw new Error(`checkpoint ${seq} is not in the machine's history`);
		const g = await objects.get(to.key);
		if (!g) throw new Error(`checkpoint ${seq} is missing in the cloud`);
		const cp = JSON.parse(new TextDecoder().decode(g.bytes)) as Checkpoint;
		const before = await checkpoint(cur.seq + 1, "before-rollback", cur.disk, cur.session, cur.spec);
		const after: HistoryEntry = { ...to, seq: cur.seq + 2, time: Date.now(), reason: "rollback", device, dname, rolledBackFrom: to.seq };
		delete after.label;
		const head: Head = { ...cur, seq: cur.seq + 2, time: Date.now(), device, disk: cp.disk, session: cp.session, history: retain([...(cur.history ?? []), before, after], Date.now()), owner: { device, name: dname, since: Date.now() } };
		const r = await objects.put("head.json", JSON.stringify(head), { ifMatch: st.etag! });
		if (!r.ok) { frozen = false; throw new Error("the machine changed meanwhile; try again"); }
		// st keeps the old head and etag: the next start sees another head and rebuilds the disk from it.
		st = { ...st, quiet: true };
		await local.setState(st);
		say({ type: "rolled-back", to: seq, seq: head.seq });
		return { seq: head.seq, from: seq };
	},
	/**
	 * A new machine from checkpoint `seq` (copy on write): its head names this machine's packs and session
	 * chunks as they were at that checkpoint (`../<this>/<key>`), nothing is copied, and from then on it writes
	 * only its own. The checkpoint is pinned first (its entry lists the fork, so retain() and the collector keep
	 * it and what it names for good). With a session, the fork resumes it: a clone of the machine as it was.
	 */
	async fork(seq: number) {
		if (!frozen && !state.leaseLost) await pushNow();
		const g0 = await objects.get("head.json");
		const cur = g0 ? parse(g0.bytes) : null;
		const e = cur?.history?.find((x) => x.seq === seq);
		if (!e) throw new Error(`checkpoint ${seq} is not in the machine's history`);
		const g = await objects.get(e.key);
		if (!g) throw new Error(`checkpoint ${seq} is missing in the cloud`);
		const cp = JSON.parse(new TextDecoder().decode(g.bytes)) as Checkpoint;
		if (!cp.disk) throw new Error(`checkpoint ${seq} has no disk`);
		const child = `${machine.slice(0, 48)}-${Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("")}`;
		// Pinned before the fork's head names anything (the collector never sees its objects unnamed).
		const pinned = await update((h) => (h.history?.some((x) => x.seq === seq)
			? { ...h, history: h.history.map((x) => (x.seq === seq ? { ...x, forks: [...new Set([...(x.forks ?? []), child])] } : x)) } : null));
		if (!pinned) throw new Error(`checkpoint ${seq} could not be pinned (it left the history)`);
		if (st.head && sameState(pinned.head, st.head)) { st = { ...st, head: pinned.head, etag: pinned.etag }; await local.setState(st); }
		const size = cp.disk.size;
		const disk: DiskRef = { ...cp.disk, name: `kwm-${child}`, identity: `kwm-${child}-${VERSION} size=${size} bs=4096`, packs: cp.disk.packs.map((p) => ({ ...p, key: foreignKey(machine, p.key) })) };
		const session: SessRef | null = cp.session ? { ...cp.session, head: foreignKey(machine, cp.session.head), bundles: cp.session.bundles.map((b) => foreignKey(machine, b)) } : null;
		const to = httpObjects(q.get("base")!.replace(/[^/]+$/, child));
		const time = Date.now(), forkedFrom = { machine, seq };
		const body = JSON.stringify({ v: 1, machine: child, seq: 1, parent: null, time, device, reason: "fork", forkedFrom, spec: cp.spec, disk, session } satisfies Checkpoint);
		const key = `m/1-${await sha(new TextEncoder().encode(body))}.json`;
		const w = await to.put(key, body);
		if (!w.ok) throw new Error(`PUT ${key}: ${w.status}`);
		const entry: HistoryEntry = { seq: 1, key, time, reason: "fork", device, dname, session: !!session, bytes: disk.packs.reduce((n, p) => n + p.bytes, 0), forkedFrom, ...(e.label ? { label: e.label } : {}) };
		const head: Head = { v: 2, seq: 1, time, device, disk, session, spec: cp.spec, history: [entry], owner: null, forkedFrom };
		const r = await to.put("head.json", JSON.stringify(head), { ifNoneMatch: "*" });
		if (!r.ok) throw new Error(`the fork's head could not be written (${r.status})`);
		say({ type: "forked", machine: child, from: seq });
		return { machine: child, from: seq, session: !!session, spec: cp.spec ?? null };
	},
	async stats() { return { ...state, pending: st?.pending.length ?? 0, head: st?.head ? { seq: st.head.seq, packs: st.head.disk?.packs.length ?? 0 } : null }; },
	/** No cut starts until resume (before a snapshot: a cut holds the disk). */
	async pause() { if (tracker) await trackCall({ t: "pause" }); },
	async resume() { track.postMessage({ t: "resume" } satisfies TrackIn); },

	// The suspended session (src/session.ts). `bytes` is encodeSnapshot()'s: magic, u32 header length, header,
	// input, then records of a u32 chunk index and 64 KiB of memory. The disk is cut whole first (the kernel is
	// parked), so the next head carries the session with the disk it was sealed with.
	async sessionPut(meta: Record<string, unknown>, bytes: Uint8Array) {
		const t0 = performance.now();
		if (tracker) await trackCall({ t: "cut", all: true });
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), magic = 8;
		const hlen = dv.getUint32(magic, true), header = JSON.parse(new TextDecoder().decode(bytes.subarray(magic + 4, magic + 4 + hlen))) as { inputBytes: number };
		const headEnd = magic + 4 + hlen + header.inputBytes;
		const recs: Array<[number, Uint8Array]> = [];
		for (let p = headEnd; p < bytes.length; p += 4 + CHUNK) recs.push([dv.getUint32(p, true), bytes.subarray(p + 4, p + 4 + CHUNK)]);
		const hashes = await Promise.all(recs.map(async ([, d]) => hex(await crypto.subtle.digest("SHA-256", d as Uint8Array<ArrayBuffer>))));
		const missing = await local.missing(hashes);
		const fresh = new Map<string, Uint8Array>();
		recs.forEach(([, d], i) => { const h = hashes[i]!; if (missing.has(h) && !fresh.has(h)) fresh.set(h, d); });
		const zipped = await Promise.all([...fresh].map(async ([h, d]) => [h, await gzip(d)] as [string, Uint8Array]));
		const t1 = performance.now();
		await local.putSession({ meta, head: bytes.slice(0, headEnd), list: recs.map(([c], i) => [c, hashes[i]!]) }, zipped);
		const zbytes = zipped.reduce((n, [, z]) => n + z.length, 0);
		const r = { chunks: recs.length, fresh: fresh.size, gzipMiB: +(zbytes / 1048576).toFixed(2), hashMs: Math.round(t1 - t0), writeMs: Math.round(performance.now() - t1) };
		say({ type: "session-saved", ...r });
		schedulePush(0);
		return r;
	},
	async sessionInfo() {
		if (!local.db) await local.open();
		const m = (await local.session())?.meta ?? null;
		return m ? adoptMeta(m) : null;
	},
	async sessionGet() {
		const s = await local.session();
		if (!s) throw new Error("no suspended session in this browser");
		const data = await local.chunks(s.list.map(([, h]) => h));
		const sh = adoptHeader(s.head);
		const out = new Uint8Array(sh.length + s.list.length * (4 + CHUNK)), dv = new DataView(out.buffer);
		out.set(sh, 0);
		let p = sh.length;
		const plain = new Map<string, Promise<Uint8Array>>();
		for (const [c, h] of s.list) {
			const z = data.get(h);
			if (!z) throw new Error(`the session's chunk ${h} is missing`);
			if (!plain.has(h)) plain.set(h, gunzip(z));
			dv.setUint32(p, c, true);
			out.set(await plain.get(h)!, p + 4);
			p += 4 + CHUNK;
		}
		return out;
	},
	async sessionClear(saved?: number) {
		const s = await local.session();
		if (!s || (saved !== undefined && s.meta.saved !== saved)) return;
		await local.putSession(null, []);
		schedulePush(0);
	},
};

/** One operation; `reply` answers on the channel it came from. */
async function handle(m: { id: number; op: string; args: unknown[] } | undefined, reply: (msg: Record<string, unknown>, transfer?: Transferable[]) => void) {
	const { id, op, args } = m ?? ({} as never);
	if (id === undefined || !ops[op]) return;
	try {
		const result = await ops[op]!(...(args ?? []));
		// Large bytes (a session) are moved, not copied: only on the worker's own port.
		reply({ re: id, ok: true, result }, result instanceof Uint8Array ? [result.buffer as ArrayBuffer] : []);
	} catch (err) {
		const msg = (err as Error)?.message ?? String(err);
		say({ type: "error", error: `${op}: ${msg}` });
		reply({ re: id, ok: false, error: msg });
	}
}
rpc.onmessage = (e: MessageEvent) => { void handle(e.data, (msg) => rpc.postMessage(msg)); };
// The page's calls that carry or return large bytes (sessionPut, sessionGet) come on the worker's port, whose
// postMessage can transfer them: a 500 MiB session is not copied (client.ts callMoving()).
self.onmessage = (e: MessageEvent) => { void handle(e.data, (msg, transfer) => (self as unknown as Worker).postMessage(msg, transfer ?? [])); };
say({ type: "loaded" });
