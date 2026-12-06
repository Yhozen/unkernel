// SPDX-License-Identifier: MIT
// The state worker: the data disk's store (?datastore=turso). It owns one
// SQLite file in OPFS (Turso's wasm engine, @tursodatabase/sync-wasm), and the
// way that file reaches the cloud is a CloudRemote (src/cloud/: ?cloud=turso, a
// replica of a Turso Cloud database; r2, packs and a head on R2; none). The
// cloud is reached through the page's server, which holds any secret. The kernel worker's TursoStore
// (js/web/turso-store.ts) asks it for blocks and hands it saves over a
// BroadcastChannel; each save is one local transaction, and pushing to the
// cloud happens here, later and in the background, so neither the guest nor
// the page waits for the network. Status goes to the page on the channel
// "<name>:status".
//
// Tables: blocks(b, data) the 4 KiB blocks by number (an empty blob reads as
// zeros), meta(k, v) JSON values: identity, initialized, uid, gen, reset,
// and session rows (src/turso/session.ts) beside them.
import { installLocalStorage } from "./local-storage.ts";
import { LeaseLost, type CloudRemote, type LocalDb, type SyncCtx } from "../cloud/remote.ts";
import { tursoRemote } from "../cloud/turso.ts";
import { r2Remote } from "../cloud/r2.ts";
import { noneRemote } from "../cloud/none.ts";

type Req = { id: number; op: string; args: unknown[] };
const params = new URL(self.location.href).searchParams;
const name = params.get("channel") ?? "kwturso";
const path = params.get("path") ?? "kwdata-turso.db";
// the cloud: ?cloud=turso&remote=<the /_turso proxy's URL>, ?cloud=r2&remote=<the /_r2 route's URL>&machine=<id>, or none
const remoteUrl = params.get("remote");
const cloud = (params.get("cloud") ?? (remoteUrl ? "turso" : "none")) as CloudRemote["kind"];
const machine = params.get("machine") ?? "default";
const pushDelay = Number(params.get("pushms") ?? 2000);

// Two channels: "<name>" for the page (sessions, status calls) and "<name>:disk" for the kernel worker's
// TursoStore, so that the disk's blocks never reach the page's thread (a BroadcastChannel delivers every
// message to every listener on its name, and the page has one there to make its calls).
const rpc = new BroadcastChannel(name), rpcDisk = new BroadcastChannel(`${name}:disk`);
const status = new BroadcastChannel(`${name}:status`);
const say = (m: Record<string, unknown>) => status.postMessage({ ...m, t: Date.now() });

const remote: CloudRemote = !remoteUrl || cloud === "none" ? noneRemote() : cloud === "r2" ? r2Remote({ base: remoteUrl, machine, say }) : tursoRemote(remoteUrl, say);
const syncs = remote.kind !== "none";
let db: any;
let ls: { flush(): Promise<void> };
const state = { commits: 0, committedBytes: 0, queuedBlocks: 0, queuedBytes: 0, pushes: 0, pushMs: 0, pushBytes: 0, pulls: 0, pullMs: 0, pullBytes: 0, saves: 0, savedBytes: 0, pendingSaves: 0, lastPush: 0, error: null as string | null, remote: syncs, cloud: remote.kind, label: remote.label, machine: remote.kind === "r2" ? machine : null, leaseLost: false };

async function start() {
	ls = await installLocalStorage();
	const t0 = performance.now();
	db = await remote.open(path);
	await db.exec("CREATE TABLE IF NOT EXISTS blocks (b INTEGER PRIMARY KEY, data BLOB NOT NULL)");
	await db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
	// the suspended session (src/session.ts): its meta, the encoded snapshot's head (magic, header, input) and its
	// 64 KiB memory chunks by index and hash; each chunk gzipped, kept once, written only when new
	await db.exec("CREATE TABLE IF NOT EXISTS sess (id TEXT PRIMARY KEY, meta TEXT NOT NULL, head BLOB NOT NULL, list TEXT NOT NULL)");
	await db.exec("CREATE TABLE IF NOT EXISTS sess_chunks (hash TEXT PRIMARY KEY, data BLOB NOT NULL)");
	// the blocks committed since the last push, for a remote that does not track changes itself (r2): seq is the commit's
	if (remote.tracksChanges) {
		await db.exec("CREATE TABLE IF NOT EXISTS dirty (b INTEGER PRIMARY KEY, seq INTEGER NOT NULL)");
		seq = Number((await (await st("SELECT max(seq) AS s FROM dirty")).get())?.s ?? 0);
	}
	await remote.init?.(ctx);
	if (syncs) {
		try {
			const r = await remote.pull(ctx);
			state.pulls++; state.pullMs = r.ms; state.pullBytes = Number(r.bytes ?? 0);
			say({ type: "pulled", ...r });
		} catch (e) { state.error = `pull: ${(e as Error).message}`; say({ type: "pulled", ms: Math.round(performance.now() - t0), error: state.error }); }
	}
	await ls.flush();
	say({ type: "ready", ms: Math.round(performance.now() - t0), ...state });
	// r2: take the lease (the head, written as this device's), and send what an earlier load committed and did not push
	if (remote.tracksChanges && !state.error) schedulePush(0);
}

// Prepared statements, kept (sync-wasm's prepare() is asynchronous; a statement is reset by each run).
const stmts = new Map<string, any>();
async function st(sql: string) { let s = stmts.get(sql); if (!s) { s = await db.prepare(sql); stmts.set(sql, s); } return s; }
const getMeta = async (k: string) => {
	const r = await (await st("SELECT v FROM meta WHERE k = ?")).get(k);
	return r ? JSON.parse(r.v) : undefined;
};
const putMeta = async (k: string, v: unknown) => (v === undefined ? (await st("DELETE FROM meta WHERE k = ?")).run(k) : (await st("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)")).run(k, JSON.stringify(v)));
const newUid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const gz = async (u: Uint8Array, how: "gzip" | "gunzip") => new Uint8Array(await new Response(new Blob([u as Uint8Array<ArrayBuffer>]).stream().pipeThrough(how === "gzip" ? new CompressionStream("gzip") : new DecompressionStream("gzip"))).arrayBuffer());
const blob = (u: Uint8Array) => (u.length ? u : new Uint8Array(0));
// change tracking (remote.tracksChanges): each commit's blocks in dirty(b, seq), in the commit's transaction
let seq = 0;
/** Before a statement that rewrites the whole disk (DELETE FROM blocks), and after a seed: every block it held or holds is to push. */
const markAll = async () => { if (remote.tracksChanges) await (await st("INSERT OR REPLACE INTO dirty (b, seq) SELECT b, ? FROM blocks")).run(++seq); };

// One transaction at a time on the one connection: the operations below and drainLoop() both take this lock.
let txLock: Promise<void> = Promise.resolve();
async function locked<T>(fn: () => Promise<T>): Promise<T> {
	const prev = txLock; let release!: () => void;
	txLock = new Promise<void>((r) => { release = r; });
	await prev;
	try { return await fn(); } finally { release(); }
}
const tx = <T>(fn: () => Promise<T>): Promise<T> => locked(async () => {
	await db.exec("BEGIN");
	try { const r = await fn(); await db.exec("COMMIT"); return r; } catch (e) { await db.exec("ROLLBACK").catch(() => {}); throw e; }
});
const ctx: SyncCtx = { get db() { return db as LocalDb; }, st, locked, tx, say };

// One request at a time: the store's operations are each one transaction.
let chain: Promise<unknown> = Promise.resolve();
const ops: Record<string, (...a: any[]) => Promise<unknown>> = {
	async identity() {
		if (await getMeta("reset")) return undefined;
		return await getMeta("identity");
	},
	async meta() {
		const [identity, initialized, uid, gen, reset, fenced] = await Promise.all(["identity", "initialized", "uid", "gen", "reset", "fenced"].map(getMeta));
		return { identity, initialized: !!initialized, uid, gen: typeof gen === "number" ? gen : 0, reset: !!reset, fenced };
	},
	async open(identity: string, { onMismatch = "refuse", write = true }: { onMismatch?: string; write?: boolean } = {}) {
		return tx(async () => {
			let [id, init, gen, uid] = await Promise.all(["identity", "initialized", "gen", "uid"].map(getMeta));
			if (await getMeta("reset")) {
				if (!write) return { keys: [], initialized: false, gen: 0 };
				await markAll(); await db.exec("DELETE FROM blocks"); await db.exec("DELETE FROM meta");
				id = init = gen = uid = undefined;
			}
			if (id !== undefined && id !== identity) {
				if (onMismatch !== "clear" || !write) return { keys: [], initialized: !!init, mismatch: String(id) };
				await markAll(); await db.exec("DELETE FROM blocks");
				await putMeta("initialized", undefined); await putMeta("gen", undefined);
				const nu = newUid(); await putMeta("uid", nu); await putMeta("identity", identity);
				return { keys: [], initialized: false, cleared: String(id), gen: 0, uid: nu };
			}
			if (id === undefined && write) await putMeta("identity", identity);
			if (typeof uid !== "string" && write) await putMeta("uid", (uid = newUid()));
			const rows = await (await st("SELECT b FROM blocks")).all();
			return { keys: rows.map((r: { b: number }) => Number(r.b)), initialized: !!init, gen: typeof gen === "number" ? gen : 0, uid };
		});
	},
	async getBlocks(blocks: number[]) {
		const out: Array<[number, Uint8Array]> = [], rest: number[] = [];
		// accepted but not yet committed: the newest record wins (a deleted block is absent)
		for (const b of blocks) {
			const v = latest.get(b);
			if (v === undefined) rest.push(b);
			else if (v !== DELETED) out.push([b, v]);
		}
		blocks = rest;
		for (let i = 0; i < blocks.length; i += 512) {
			const part = blocks.slice(i, i + 512);
			const rows = await (await st(`SELECT b, data FROM blocks WHERE b IN (${part.map(() => "?").join(",")})`)).all(...part);
			for (const r of rows) out.push([Number(r.b), new Uint8Array(r.data)]);
		}
		return out;
	},
	// A save is accepted into the write-behind queue (answered at once) and committed by drainLoop().
	async save(puts: Array<[number, Uint8Array]>, dels: number[] = [], meta?: { gen: number }) {
		const entries = new Map<number, Uint8Array>();
		for (const [b, v] of puts) { const d = blob(v); entries.set(b, d); latest.set(b, d); queuedBytes += d.length; }
		for (const b of dels) { entries.set(b, DELETED); latest.set(b, DELETED); }
		saves.push({ entries, gen: meta?.gen });
		state.saves++; state.savedBytes += puts.length * 4096; state.queuedBlocks = latest.size; state.queuedBytes = queuedBytes;
		kickDrain();
		// backpressure: the flush waits while the queue is past its limit
		while (queuedBytes > QUEUE_LIMIT) await new Promise<void>((r) => drainedWaiters.push(r));
	},
	async drain() { while (saves.length) { kickDrain(); await new Promise<void>((r) => drainedWaiters.push(r)); } },
	async seed(entries: Array<[number, Uint8Array]>, identity: string) {
		const uid = newUid();
		await tx(async () => {
			await markAll(); await db.exec("DELETE FROM blocks");
			const put = (await st("INSERT INTO blocks (b, data) VALUES (?, ?)"));
			for (const [b, v] of entries) await put.run(b, blob(v));
			await markAll();
			await putMeta("identity", identity); await putMeta("initialized", true); await putMeta("uid", uid);
			await putMeta("gen", undefined); await putMeta("reset", undefined);
		});
		schedulePush();
		return uid;
	},
	async relabel(from: string, to: string, extra: Record<string, unknown> = {}) {
		return tx(async () => {
			if (await getMeta("reset") || await getMeta("identity") !== from) return false;
			await putMeta("identity", to);
			for (const [k, v] of Object.entries(extra)) await putMeta(k, v);
			schedulePush();
			return true;
		});
	},
	async putMeta(entries: Record<string, unknown>) { await tx(async () => { for (const [k, v] of Object.entries(entries)) await putMeta(k, v); }); schedulePush(); },
	async clear() { await tx(async () => { await markAll(); await db.exec("DELETE FROM blocks"); await db.exec("DELETE FROM meta"); }); schedulePush(); },
	async count() { return Number((await (await st("SELECT count(*) AS n FROM blocks")).get()).n); },
	async readAll() { return (await (await st("SELECT b, data FROM blocks")).all()).map((r: any) => [Number(r.b), new Uint8Array(r.data)]); },
	// The suspended session (src/session.ts), one at a time. Written after every save the disk had accepted is
	// committed (drain), in one transaction, and pushed at once: a device that pulls gets the session with the disk
	// it was sealed with. `bytes` is encodeSnapshot()'s: magic, u32 header length, header, input, then records of a
	// u32 chunk index and 64 KiB of memory.
	async sessionPut(meta: Record<string, unknown>, bytes: Uint8Array) {
		const t0 = performance.now();
		await ops.drain!();
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), magic = 8;
		const hlen = dv.getUint32(magic, true), header = JSON.parse(new TextDecoder().decode(bytes.subarray(magic + 4, magic + 4 + hlen)));
		const headEnd = magic + 4 + hlen + header.inputBytes, CH = 65536;
		const recs: Array<[number, Uint8Array]> = [];
		for (let p = headEnd; p < bytes.length; p += 4 + CH) recs.push([dv.getUint32(p, true), bytes.subarray(p + 4, p + 4 + CH)]);
		const hashes = await Promise.all(recs.map(async ([, d]) => hex(await crypto.subtle.digest("SHA-256", d as Uint8Array<ArrayBuffer>))));
		const have = new Set<string>();
		for (let i = 0; i < hashes.length; i += 400) {
			const part = hashes.slice(i, i + 400);
			for (const r of await (await st(`SELECT hash FROM sess_chunks WHERE hash IN (${part.map(() => "?").join(",")})`)).all(...part)) have.add(r.hash);
		}
		const fresh = new Map<string, Uint8Array>();
		recs.forEach(([, d], i) => { if (!have.has(hashes[i]!) && !fresh.has(hashes[i]!)) fresh.set(hashes[i]!, d); });
		const zipped = await Promise.all([...fresh].map(async ([h, d]) => [h, await gz(d, "gzip")] as const));
		const t1 = performance.now();
		const list = recs.map(([c], i) => [c, hashes[i]]);
		await tx(async () => {
			const put = await st("INSERT OR IGNORE INTO sess_chunks (hash, data) VALUES (?, ?)");
			for (const [h, z] of zipped) await put.run(h, z);
			await (await st("INSERT OR REPLACE INTO sess (id, meta, head, list) VALUES ('current', ?, ?, ?)")).run(JSON.stringify(meta), bytes.slice(0, headEnd), JSON.stringify(list));
			await db.exec("DELETE FROM sess_chunks WHERE hash NOT IN (SELECT json_extract(j.value, '$[1]') FROM sess, json_each(sess.list) AS j)");
		});
		const zbytes = zipped.reduce((n, [, z]) => n + z.length, 0);
		const r = { chunks: recs.length, fresh: fresh.size, gzipMiB: +(zbytes / 1048576).toFixed(2), hashMs: Math.round(t1 - t0), writeMs: Math.round(performance.now() - t1) };
		say({ type: "session-saved", ...r });
		void pushNow();
		return r;
	},
	async sessionInfo() {
		const r = await (await st("SELECT meta FROM sess WHERE id = 'current'")).get();
		return r ? JSON.parse(r.meta) : null;
	},
	async sessionGet() {
		const r = await (await st("SELECT head, list FROM sess WHERE id = 'current'")).get();
		if (!r) throw new Error("no suspended session in the state database");
		const list = JSON.parse(r.list) as Array<[number, string]>, head = new Uint8Array(r.head), CH = 65536;
		const out = new Uint8Array(head.length + list.length * (4 + CH)), dv = new DataView(out.buffer);
		out.set(head, 0);
		const data = new Map<string, Promise<Uint8Array>>();
		for (let i = 0; i < list.length; i += 400) {
			const part = [...new Set(list.slice(i, i + 400).map(([, h]) => h))].filter((h) => !data.has(h));
			if (!part.length) continue;
			for (const row of await (await st(`SELECT hash, data FROM sess_chunks WHERE hash IN (${part.map(() => "?").join(",")})`)).all(...part)) data.set(row.hash, gz(new Uint8Array(row.data), "gunzip"));
		}
		let p = head.length;
		for (const [c, h] of list) {
			const d = data.get(h); if (!d) throw new Error(`the session's chunk ${h} is missing`);
			dv.setUint32(p, c, true); out.set(await d, p + 4); p += 4 + CH;
		}
		return out;
	},
	async sessionClear(saved?: number) {
		const changed = await tx(async () => {
			if (saved !== undefined) {
				const r = await (await st("SELECT meta FROM sess WHERE id = 'current'")).get();
				if (!r || JSON.parse(r.meta).saved !== saved) return false;
			}
			await db.exec("DELETE FROM sess"); await db.exec("DELETE FROM sess_chunks");
			return true;
		});
		if (changed) schedulePush(0);
	},
	async sync() { await pushNow(); return { ...state }; },
	async pull() { const r = await remote.pull(ctx); state.pulls++; await ls.flush(); return r; },
	async stats() { return { ...state, db: await db.stats?.().catch(() => null) }; },
	async bench2(mb: number, rowKiB: number, perTx: number, pragma = "") {
		if (pragma) for (const p of pragma.split(";")) if (p) await db.exec(p);
		await db.exec("CREATE TABLE IF NOT EXISTS bench (b INTEGER PRIMARY KEY, data BLOB NOT NULL)");
		const data = new Uint8Array(rowKiB * 1024); for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, Math.min(data.length, i + 32768)));
		const n = Math.ceil((mb * 1048576) / data.length), t0 = performance.now();
		const put = await st("INSERT OR REPLACE INTO bench (b, data) VALUES (?, ?)");
		for (let i = 0; i < n; i += perTx) await tx(async () => { for (let k = i; k < Math.min(n, i + perTx); k++) { data[0] = k & 255; await put.run(k, data); } });
		const writeMs = performance.now() - t0;
		await db.exec("DROP TABLE bench");
		return { mb, rowKiB, perTx, rows: n, writeMs: Math.round(writeMs), mbps: +(mb / (writeMs / 1000)).toFixed(2), pragma };
	},
	async bench(n: number, perTx: number) {
		await db.exec("CREATE TABLE IF NOT EXISTS bench (b INTEGER PRIMARY KEY, data BLOB NOT NULL)");
		const data = new Uint8Array(4096); crypto.getRandomValues(data.subarray(0, 2048));
		const t0 = performance.now();
		for (let i = 0; i < n; i += perTx) await tx(async () => { const put = (await st("INSERT OR REPLACE INTO bench (b, data) VALUES (?, ?)")); for (let k = i; k < Math.min(n, i + perTx); k++) { data[0] = k & 255; await put.run(k, data); } });
		const writeMs = performance.now() - t0;
		const t1 = performance.now(); await (await st("SELECT sum(length(data)) AS s FROM bench")).get(); const readMs = performance.now() - t1;
		let pushMs = -1; if (remote.kind === "turso") { const t2 = performance.now(); await db.push(); pushMs = performance.now() - t2; }
		await db.exec("DROP TABLE bench"); if (remote.kind === "turso") await db.push();
		return { n, perTx, mb: (n * 4096) / 1048576, writeMs: Math.round(writeMs), mbps: +((n * 4096) / 1048576 / (writeMs / 1000)).toFixed(2), readMs: Math.round(readMs), pushMs: Math.round(pushMs) };
	},
};

// The write-behind queue: the saves accepted and not yet committed, in order, each one flush's writes (block ->
// its record; DELETED: the record goes). drainLoop() commits them in order, a save in transactions of at most
// TX_BYTES: the database then always holds every save before the one being committed and some of that one's
// writes, which is what a disk may hold after a power cut between two flushes (writes between flushes have no
// order), and ext4's journal is made for it. (One transaction for a large save was much slower: 64 MiB in one
// went at 0.3 MB/s, in 2 MiB ones at about 2: web/test/jank.mjs.) `latest` has the newest queued record of each block, for reads.
const DELETED = new Uint8Array(0) as Uint8Array & { deleted?: true };
const QUEUE_LIMIT = Number(params.get("queuemb") ?? 256) * 1048576;
const TX_BYTES = Number(params.get("txkib") ?? 2048) * 1024;
type Save = { entries: Map<number, Uint8Array>; gen?: number };
const saves: Save[] = [];
const latest = new Map<number, Uint8Array>();
let queuedBytes = 0, draining = false;
const drainedWaiters: Array<() => void> = [];
const wakeDrained = () => { for (const f of drainedWaiters.splice(0)) f(); };
function kickDrain() { if (!draining) { draining = true; void drainLoop(); } }
async function drainLoop() {
	await ready;
	while (saves.length) {
		const s = saves[0]!;
		const part: Array<[number, Uint8Array]> = [];
		let bytes = 0;
		for (const [b, v] of s.entries) { part.push([b, v]); bytes += v.length + 64; if (bytes >= TX_BYTES) break; }
		const last = part.length === s.entries.size, t0 = performance.now();
		try {
			await tx(async () => {
				const put = await st("INSERT OR REPLACE INTO blocks (b, data) VALUES (?, ?)"), del = await st("DELETE FROM blocks WHERE b = ?");
				for (const [b, v] of part) { if (v === DELETED) await del.run(b); else await put.run(b, v); }
				if (remote.tracksChanges) { const mark = await st("INSERT OR REPLACE INTO dirty (b, seq) VALUES (?, ?)"), n = ++seq; for (const [b] of part) await mark.run(b, n); }
				if (last && s.gen !== undefined) await putMeta("gen", s.gen);
			});
		} catch (e) {
			state.error = `commit: ${(e as Error).message}`; say({ type: "error", error: state.error });
			await new Promise((r) => setTimeout(r, 1000));
			continue;
		}
		for (const [b, v] of part) { s.entries.delete(b); if (latest.get(b) === v) latest.delete(b); queuedBytes -= v.length; }
		if (last) saves.shift();
		state.commits++; state.committedBytes += bytes; state.queuedBlocks = latest.size; state.queuedBytes = queuedBytes;
		say({ type: "committed", blocks: part.length, mb: +(part.reduce((n, [, v]) => n + v.length, 0) / 1048576).toFixed(2), ms: Math.round(performance.now() - t0), queued: latest.size, saves: saves.length });
		wakeDrained();
		if (!saves.length) schedulePush();
	}
	draining = false;
	wakeDrained();
}

// Pushing: after a save, once nothing was saved for pushDelay ms (or at once), one push at a time.
let pushTimer: ReturnType<typeof setTimeout> | null = null, pushing: Promise<void> | null = null, again = false;
function schedulePush(delay = pushDelay) {
	if (!syncs || state.leaseLost) return;
	if (pushTimer) clearTimeout(pushTimer);
	pushTimer = setTimeout(() => { pushTimer = null; void pushNow(); }, delay);
}
async function pushNow(): Promise<void> {
	if (!syncs || state.leaseLost) return;
	if (pushing) { again = true; return pushing; }
	pushing = (async () => {
		const t0 = performance.now(), pending = state.pendingSaves;
		say({ type: "pushing", pending });
		try {
			const r = await remote.push(ctx);
			if (r.skipped) { say({ type: "push-skipped" }); return; }
			state.pushBytes += Number(r.bytes ?? 0);
			state.pushes++; state.pendingSaves = Math.max(0, state.pendingSaves - pending); state.lastPush = Date.now(); state.error = null;
			state.pushMs = Math.round(performance.now() - t0);
			await ls.flush();
			say({ type: "pushed", ms: state.pushMs, ...state, push: r });
		} catch (e) {
			if (e instanceof LeaseLost) { state.leaseLost = true; state.error = null; say({ type: "lease-lost", ...state }); return; }
			state.error = `push: ${(e as Error).message}`;
			say({ type: "error", error: state.error });
			setTimeout(() => schedulePush(0), 5000);
		}
	})().finally(() => { pushing = null; if (again) { again = false; schedulePush(0); } });
	return pushing;
}

const ready = start().catch((e) => { state.error = `start: ${(e as Error)?.message ?? e}`; say({ type: "error", error: state.error }); throw e; });
const serve = (ch: BroadcastChannel) => (e: MessageEvent<Req>) => {
	const m = e.data;
	if (!m || typeof m.op !== "string") return;
	const run = async () => {
		await ready;
		const f = ops[m.op];
		if (!f) throw new Error(`unknown op ${m.op}`);
		return f(...(m.args ?? []));
	};
	const p = chain.then(run, run);
	chain = p.catch(() => {});
	p.then((result) => ch.postMessage({ re: m.id, ok: true, result }), (err) => ch.postMessage({ re: m.id, ok: false, error: `${(err as Error)?.name ?? "Error"}: ${(err as Error)?.message ?? err}` }));
};
rpc.onmessage = serve(rpc);
rpcDisk.onmessage = serve(rpcDisk);
self.postMessage({ type: "started", channel: name });
