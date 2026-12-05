// SPDX-License-Identifier: MIT
// R2: the state file's changes as content-addressed objects on Cloudflare R2,
// reached through the page's server (/_r2/<key>: server/r2-dev.ts on the dev
// server, deploy/worker.ts on Cloudflare). One machine is one key prefix:
//
//   <machine>/head.json         what the machine is now: its packs in order, the meta table, the session
//   <machine>/packs/<sha256>    one push's changed blocks (gzipped records: u32 block, u32 length or
//                               0xffffffff for a deleted block, the bytes)
//   <machine>/sess/<sha256>     a session's head (magic, header, input), or a bundle of its new 64 KiB
//                               chunks (records: 32 bytes of sha256, u32 length, the chunk gzipped)
//
// A push reads, in one moment (under the worker's lock, so no commit interleaves), the blocks the
// dirty table names, the meta table and the session; uploads them as new objects; then writes
// head.json with If-Match: the etag of the head it last read or wrote. That compare-and-swap is
// the lease: when another device wrote the head since, R2 answers 412 and this device stops
// pushing (LeaseLost). A device takes the lease when it opens (pull, then a push of the head as it
// is). Pulling applies the packs this file has not applied, in order. Every 64 packs a push is
// a full pack of the disk instead, so a new device downloads the disk's live size.
import { LeaseLost, openLocal, type CloudRemote, type SyncCtx } from "./remote.ts";

const PACK_MAGIC = "KWPACK1\n", BUNDLE_MAGIC = "KWSESS1\n";
const PART = 32 << 20; // raw bytes of blocks or chunks in one object at most
const COMPACT_AT = 64;
const GONE = 0xffffffff;

type PackRef = { key: string; full?: true; blocks: number; bytes: number };
type SessRef = { meta: string; head: string; list: Array<[number, string]>; bundles: string[] };
export type Head = { v: 1; gen: number; packs: PackRef[]; meta: Record<string, string>; session: SessRef | null; writer: string; time: number };

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g)!, (h) => parseInt(h, 16));
const sha = async (u: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", u as Uint8Array<ArrayBuffer>));
const gz = async (u: Uint8Array, how: "gzip" | "gunzip") => new Uint8Array(await new Response(new Blob([u as Uint8Array<ArrayBuffer>]).stream().pipeThrough(how === "gzip" ? new CompressionStream("gzip") : new DecompressionStream("gzip"))).arrayBuffer());

/** Split records into parts of at most PART bytes (always one part at least). */
function parts<T>(items: T[], size: (t: T) => number): T[][] {
	const out: T[][] = [[]];
	let n = 0;
	for (const it of items) {
		if (n && n + size(it) > PART) { out.push([]); n = 0; }
		out[out.length - 1]!.push(it); n += size(it);
	}
	return out;
}

function encodeRecords(magic: string, recs: Array<[Uint8Array | number, Uint8Array | null]>): Uint8Array {
	const keyLen = (k: Uint8Array | number) => (typeof k === "number" ? 4 : k.length);
	let len = magic.length;
	for (const [k, v] of recs) len += keyLen(k) + 4 + (v?.length ?? 0);
	const out = new Uint8Array(len), dv = new DataView(out.buffer);
	out.set(enc.encode(magic), 0);
	let p = magic.length;
	for (const [k, v] of recs) {
		if (typeof k === "number") { dv.setUint32(p, k, true); p += 4; } else { out.set(k, p); p += k.length; }
		dv.setUint32(p, v ? v.length : GONE, true); p += 4;
		if (v) { out.set(v, p); p += v.length; }
	}
	return out;
}
function* decodeRecords(magic: string, u: Uint8Array, keyLen: 0 | 32): Generator<[Uint8Array | number, Uint8Array | null]> {
	if (new TextDecoder().decode(u.subarray(0, magic.length)) !== magic) throw new Error(`not a ${magic.trim()} object`);
	const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
	for (let p = magic.length; p < u.length;) {
		let k: Uint8Array | number;
		if (keyLen) { k = u.subarray(p, p + keyLen); p += keyLen; } else { k = dv.getUint32(p, true); p += 4; }
		const n = dv.getUint32(p, true); p += 4;
		if (n === GONE) { yield [k, null]; continue; }
		yield [k, u.subarray(p, p + n)]; p += n;
	}
}

/** Run up to `n` of the jobs at a time. */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let i = 0;
	await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]!); } }));
	return out;
}

export function r2Remote({ base, machine, say }: { base: string; machine: string; say: (m: Record<string, unknown>) => void }): CloudRemote {
	const writer = crypto.randomUUID();
	let lost = false, claimed = false;
	const url = (key: string) => `${base}/${machine}/${key}`;
	async function http(method: "GET" | "PUT", key: string, body?: Uint8Array | string, headers: Record<string, string> = {}): Promise<Response> {
		for (let attempt = 1; ; attempt++) {
			try {
				const r = await fetch(url(key), { method, body: body as BodyInit | undefined, headers, cache: "no-store" });
				if (r.status >= 500 && attempt < 4) throw new Error(`${method} ${key}: ${r.status}`);
				return r;
			} catch (e) {
				if (attempt >= 4) throw e;
				say({ type: "retry", what: `${method} ${key}`, attempt, error: (e as Error).message });
				await new Promise((r) => setTimeout(r, 500 * attempt));
			}
		}
	}
	async function put(key: string, body: Uint8Array) {
		const r = await http("PUT", key, body, { "content-type": "application/octet-stream" });
		if (!r.ok) throw new Error(`PUT ${key}: ${r.status} ${await r.text()}`);
	}
	async function get(key: string): Promise<Uint8Array> {
		const r = await http("GET", key);
		if (!r.ok) throw new Error(`GET ${key}: ${r.status}`);
		return new Uint8Array(await r.arrayBuffer());
	}
	const getS = async ({ st }: SyncCtx, k: string) => ((await (await st("SELECT v FROM r2_state WHERE k = ?")).get(k)) as { v: string } | undefined)?.v;
	const setS = async ({ st }: SyncCtx, k: string, v: string) => (await st("INSERT OR REPLACE INTO r2_state (k, v) VALUES (?, ?)")).run(k, v);
	/** What a push compares to skip a head that would say what the last one said. */
	const sigOf = (meta: Record<string, string>, s: { meta: string; list: string } | null) => JSON.stringify([meta, s && [s.meta, s.list]]);
	async function inBatches<T>(keys: string[], fn: (part: string[]) => Promise<T[]>): Promise<T[]> {
		const out: T[] = [];
		for (let i = 0; i < keys.length; i += 400) out.push(...(await fn(keys.slice(i, i + 400))));
		return out;
	}
	const qs = (n: number) => Array(n).fill("?").join(",");

	return {
		kind: "r2", tracksChanges: true, label: "R2",
		open: openLocal,
		async init({ db }) {
			await db.exec("CREATE TABLE IF NOT EXISTS r2_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
			// which bundle holds a session chunk on R2 (objects are never deleted, so this stays true)
			await db.exec("CREATE TABLE IF NOT EXISTS r2_chunks (hash TEXT PRIMARY KEY, bundle TEXT NOT NULL)");
		},

		async pull(ctx) {
			const { st } = ctx, t0 = performance.now();
			const r = await http("GET", "head.json");
			if (r.status === 404) return { ms: Math.round(performance.now() - t0), empty: true };
			if (!r.ok) throw new Error(`GET head.json: ${r.status}`);
			const etag = r.headers.get("etag")!, head = (await r.json()) as Head;
			if ((await getS(ctx, "etag")) === etag) return { ms: Math.round(performance.now() - t0), upToDate: true };
			const dirty = Number((await (await st("SELECT count(*) AS n FROM dirty")).get()).n);
			// this browser's changes the cloud never got, made on top of an older head: the cloud's state wins
			if (dirty) say({ type: "conflict", dropped: dirty });
			const applied = (JSON.parse((await getS(ctx, "packs")) ?? "[]") as PackRef[]).map((p) => p.key);
			const prefix = !dirty && applied.length <= head.packs.length && applied.every((k, i) => head.packs[i]!.key === k);
			const lastFull = head.packs.map((p) => !!p.full).lastIndexOf(true);
			const from = prefix ? applied.length : Math.max(0, lastFull), reset = !prefix;
			// the packs, downloaded and applied in order; each pack in transactions of a few MiB (one large
			// transaction is much slower in this engine), which is safe to redo: a record is a block's value
			let bytes = 0, blocks = 0;
			const todo = head.packs.slice(from);
			const fetched = pool(todo, 4, async (p) => { const z = await get(p.key); bytes += z.length; return gz(z, "gunzip"); });
			const packs = await fetched;
			if (reset) await ctx.tx(async () => { await (await st("DELETE FROM blocks")).run(); });
			const putB = await st("INSERT OR REPLACE INTO blocks (b, data) VALUES (?, ?)"), delB = await st("DELETE FROM blocks WHERE b = ?");
			for (const u of packs) {
				const recs = [...decodeRecords(PACK_MAGIC, u, 0)] as Array<[number, Uint8Array | null]>;
				for (const part of parts(recs, ([, v]) => (v?.length ?? 0) + 64)) {
					await ctx.tx(async () => { for (const [b, v] of part) { if (v) await putB.run(b, v); else await delB.run(b); } });
					blocks += part.length;
				}
			}
			// the session: its head, and the bundles holding the chunks this file lacks
			let sess: { head: Uint8Array; chunks: Map<string, Uint8Array>; held: Array<[string, string]> } | null = null;
			if (head.session) {
				const hashes = [...new Set(head.session.list.map(([, h]) => h))];
				const have = new Set(await inBatches(hashes, async (p) => (await (await st(`SELECT hash FROM sess_chunks WHERE hash IN (${qs(p.length)})`)).all(...p)).map((r) => r.hash as string)));
				const need = hashes.filter((h) => !have.has(h));
				const known = new Map(await inBatches(need, async (p) => (await (await st(`SELECT hash, bundle FROM r2_chunks WHERE hash IN (${qs(p.length)})`)).all(...p)).map((r) => [r.hash, r.bundle] as [string, string])));
				const want = need.some((h) => !known.has(h)) ? head.session.bundles : [...new Set(known.values())];
				const chunks = new Map<string, Uint8Array>(), held: Array<[string, string]> = [];
				const needed = new Set(need);
				await pool(want, 4, async (key) => {
					const u = await get(key); bytes += u.length;
					for (const [k, v] of decodeRecords(BUNDLE_MAGIC, u, 32)) { const h = hex(k as Uint8Array); held.push([h, key]); if (needed.has(h)) chunks.set(h, v!.slice()); }
				});
				const hb = await get(head.session.head); bytes += hb.length;
				sess = { head: hb, chunks, held };
			}
			await ctx.tx(async () => {
				await (await st("DELETE FROM meta")).run();
				const pm = await st("INSERT INTO meta (k, v) VALUES (?, ?)");
				for (const [k, v] of Object.entries(head.meta)) await pm.run(k, v);
				if (head.session && sess) {
					const pc = await st("INSERT OR IGNORE INTO sess_chunks (hash, data) VALUES (?, ?)");
					for (const [h, z] of sess.chunks) await pc.run(h, z);
					const pr = await st("INSERT OR IGNORE INTO r2_chunks (hash, bundle) VALUES (?, ?)");
					for (const [h, k] of sess.held) await pr.run(h, k);
					await (await st("INSERT OR REPLACE INTO sess (id, meta, head, list) VALUES ('current', ?, ?, ?)")).run(head.session.meta, sess.head, JSON.stringify(head.session.list));
					await (await st("DELETE FROM sess_chunks WHERE hash NOT IN (SELECT json_extract(j.value, '$[1]') FROM sess, json_each(sess.list) AS j)")).run();
				} else {
					await (await st("DELETE FROM sess")).run(); await (await st("DELETE FROM sess_chunks")).run();
				}
				await (await st("DELETE FROM dirty")).run();
				await setS(ctx, "etag", etag);
				await setS(ctx, "packs", JSON.stringify(head.packs));
				await setS(ctx, "last", sigOf(head.meta, head.session && { meta: head.session.meta, list: JSON.stringify(head.session.list) }));
			});
			return { ms: Math.round(performance.now() - t0), bytes, objects: todo.length + (head.session ? 1 : 0), packs: todo.length, blocks, reset, gen: head.gen };
		},

		async push(ctx) {
			if (lost) throw new LeaseLost("another device has this machine now");
			const { st } = ctx, t0 = performance.now();
			// one moment of the file: no commit runs while it is read
			const snap = await ctx.locked(async () => {
				const packs = JSON.parse((await getS(ctx, "packs")) ?? "[]") as PackRef[];
				const S = Number((await (await st("SELECT max(seq) AS s FROM dirty")).get())?.s ?? 0);
				const full = packs.length >= COMPACT_AT;
				const rows = (full
					? await (await st("SELECT b, data FROM blocks")).all()
					: await (await st("SELECT d.b AS b, k.data AS data FROM dirty d LEFT JOIN blocks k ON k.b = d.b WHERE d.seq <= ?")).all(S)
				).map((r) => [Number(r.b), r.data == null ? null : new Uint8Array(r.data)] as [number, Uint8Array | null]);
				const meta = Object.fromEntries((await (await st("SELECT k, v FROM meta")).all()).map((r) => [r.k, r.v])) as Record<string, string>;
				const s = (await (await st("SELECT meta, head, list FROM sess WHERE id = 'current'")).get()) as { meta: string; head: ArrayBuffer; list: string } | undefined;
				let session: { meta: string; head: Uint8Array; list: Array<[number, string]>; known: Map<string, string>; fresh: Map<string, Uint8Array> } | null = null;
				if (s) {
					const list = JSON.parse(s.list) as Array<[number, string]>, hashes = [...new Set(list.map(([, h]) => h))];
					const known = new Map(await inBatches(hashes, async (p) => (await (await st(`SELECT hash, bundle FROM r2_chunks WHERE hash IN (${qs(p.length)})`)).all(...p)).map((r) => [r.hash, r.bundle] as [string, string])));
					const missing = hashes.filter((h) => !known.has(h));
					const fresh = new Map(await inBatches(missing, async (p) => (await (await st(`SELECT hash, data FROM sess_chunks WHERE hash IN (${qs(p.length)})`)).all(...p)).map((r) => [r.hash, new Uint8Array(r.data)] as [string, Uint8Array])));
					session = { meta: s.meta, head: new Uint8Array(s.head), list, known, fresh };
				}
				return { packs, S, full, rows, meta, session, s, etag: await getS(ctx, "etag"), last: await getS(ctx, "last") };
			});
			const sig = sigOf(snap.meta, snap.s ? { meta: snap.s.meta, list: snap.s.list } : null);
			if (claimed && !snap.full && !snap.rows.length && sig === snap.last) return { ms: Math.round(performance.now() - t0), skipped: true };

			// the new objects: packs of the blocks, the session's head and a bundle of its chunks R2 lacks
			let bytes = 0;
			const newPacks: PackRef[] = [];
			const blockParts = snap.rows.length || snap.full ? parts(snap.rows, ([, v]) => (v?.length ?? 0) + 8) : [];
			await pool(blockParts, 3, async (part) => {
				const z = await gz(encodeRecords(PACK_MAGIC, part), "gzip"), key = `packs/${await sha(z)}`;
				await put(key, z); bytes += z.length;
				return { key, blocks: part.length, bytes: z.length };
			}).then((refs) => newPacks.push(...refs));
			if (snap.full && newPacks.length) newPacks[0]!.full = true;
			let session: SessRef | null = null;
			const placed = new Map<string, string>();
			if (snap.session) {
				const ss = snap.session, headKey = `sess/${await sha(ss.head)}`;
				await put(headKey, ss.head); bytes += ss.head.length;
				const bundles = ss.fresh.size ? parts([...ss.fresh], ([, z]) => z.length + 36) : [];
				await pool(bundles, 3, async (part) => {
					const u = encodeRecords(BUNDLE_MAGIC, part.map(([h, z]) => [unhex(h), z])), key = `sess/${await sha(u)}`;
					await put(key, u); bytes += u.length;
					for (const [h] of part) placed.set(h, key);
				});
				session = { meta: ss.meta, head: headKey, list: ss.list, bundles: [...new Set(ss.list.map(([, h]) => ss.known.get(h) ?? placed.get(h)!))] };
			}
			const packs = snap.full ? newPacks : [...snap.packs, ...newPacks];
			const head: Head = { v: 1, gen: Date.now(), packs, meta: snap.meta, session, writer, time: Date.now() };
			// the compare-and-swap: the head this file last read or wrote, or none yet
			const r = await http("PUT", "head.json", JSON.stringify(head), { "content-type": "application/json", ...(snap.etag ? { "if-match": snap.etag } : { "if-none-match": "*" }) });
			if (r.status === 412) {
				lost = true;
				say({ type: "lease-lost" });
				throw new LeaseLost("another device wrote this machine's state since this one read it");
			}
			if (!r.ok) throw new Error(`PUT head.json: ${r.status} ${await r.text()}`);
			const etag = r.headers.get("etag");
			if (!etag) throw new Error("PUT head.json: no etag in the answer");
			claimed = true;
			await ctx.tx(async () => {
				// a block written again since the snapshot has a later seq, and stays to push
				await (await st("DELETE FROM dirty WHERE seq <= ?")).run(snap.S);
				const pr = await st("INSERT OR IGNORE INTO r2_chunks (hash, bundle) VALUES (?, ?)");
				for (const [h, k] of placed) await pr.run(h, k);
				await setS(ctx, "etag", etag);
				await setS(ctx, "packs", JSON.stringify(packs));
				await setS(ctx, "last", sig);
			});
			return { ms: Math.round(performance.now() - t0), bytes, objects: newPacks.length + (session ? 1 + new Set(placed.values()).size : 0) + 1, blocks: snap.rows.length, full: snap.full, packs: packs.length, session: !!session };
		},
	};
}
