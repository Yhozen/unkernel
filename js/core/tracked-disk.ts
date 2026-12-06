// SPDX-License-Identifier: MIT
// trackDisk(): which 4 KiB blocks of an OpfsDisk changed, kept so that a
// crash never loses the knowledge, and "cuts": the changed blocks read back
// from the disk into segment files, which a sync worker uploads (web/src/sync/).
//
// The disk is used as it is (an OpfsDisk, written synchronously, no cache);
// trackDisk() replaces write(), writeZeroes() (discard() calls it), flush()
// and snapshotSeal() on the instance, so `instanceof OpfsDisk` and the
// disk's own fields keep working.
//
// Durability, in order:
//   regions   one byte per 1 MiB region: set, and flushed, before the first
//             write into a clean region reaches the disk (a write lands in
//             its extent file at once). So after a crash every block that
//             may have changed since the last segment is in a set region,
//             and the whole region is sent again. In memory a bitmap of 4 KiB
//             blocks says exactly which.
//   s<seq>    a segment: "KWSEG1\n", u32 LE length, the JSON of SegmentMeta,
//             then the body: "KWPACK1\n" and records of u32 LE block, u32 LE
//             length (0xffffffff: the block reads as zeros) and the bytes.
//             Written whole, then flushed; a torn one (its CRC) is removed
//             when the disk is tracked again.
//   state     u32 LE length, u32 LE CRC, JSON { uid, nextSeq, sweep }: the
//             disk's uid (another uid: the disk was replaced, everything is
//             sent again), the next segment's seq (taken before the segment
//             is written, so no two segments ever share one) and a sweep in
//             progress.
//
// A cut is one point in time: it waits for the requests before it (flush),
// holds the guest's writes and flushes while it reads, then lets them go.
// A cut takes at most `segmentBlocks` blocks; the rest waits for the next
// one, and the segment says `complete` only when nothing changed was left
// over. Applying the segments in order up to a complete one gives the disk as
// it was at that cut: a block taken by an earlier segment and changed since
// is in a later one. Data is always read from the disk after a flush, so a
// segment never holds what the disk could lose in a crash.
//
// A sweep sends every block of every extent file once more (zero blocks it
// leaves out), dirty blocks first. The segment in which it ends carries
// `sweep: <the seq it started at>`: from that segment on, the segments alone,
// applied to an empty disk, give the disk, so the ones before can go
// (compaction). A disk tracked for the first time, or replaced, starts with
// a sweep.
import type { MaybePromise } from "./block.ts";
import { crc32, type OpfsDisk, type OpfsDiskDir, type OpfsSyncFile } from "./opfs-disk.ts";

const BLOCK = 4096;
/** Blocks per region (1 MiB). */
export const REGION_BLOCKS = 256;
export const SEGMENT_MAGIC = "KWSEG1\n";
export const PACK_MAGIC = "KWPACK1\n";
export const DELETED = 0xffffffff;
const REGIONS = "regions";
const STATE = "state";
const enc = new TextEncoder();
const dec = new TextDecoder();

/** What a segment holds (its header). */
export interface SegmentMeta {
	seq: number;
	/** The disk's uid and write generation when it was cut. */
	uid: string;
	gen: number;
	/** Nothing changed was left over: the segments up to this one give the disk at this cut. */
	complete: boolean;
	/** A sweep ended here: from segment `sweep` on, the segments alone (on an empty disk) give the disk. */
	sweep?: number;
	/** Records, of them blocks with data, and the body's length and CRC. */
	records: number;
	blocks: number;
	bytes: number;
	crc: number;
	time: number;
}

export interface TrackOptions {
	/** The tracker's own directory (never the disk's: a format removes what else is there). */
	dir: OpfsDiskDir;
	/** Blocks a cut takes at most (default 8192: 32 MiB). */
	segmentBlocks?: number;
	log?: (msg: string) => void;
	/** Called when the first block changes after a cut (or after tracking starts with changes). */
	onDirty?: () => void;
}

interface State { uid: string; nextSeq: number; sweep: number | null }

const segName = (seq: number) => `s${String(seq).padStart(10, "0")}`;
const isZero = (b: Uint8Array) => {
	const w = new Uint32Array(b.buffer, b.byteOffset, b.byteLength >>> 2);
	for (let i = 0; i < w.length; i++) if (w[i]) return false;
	return true;
};

function writeAll(f: OpfsSyncFile, buf: Uint8Array, at: number): void {
	let n = 0;
	while (n < buf.length) n += f.write(buf.subarray(n), { at: at + n });
}

function readAll(f: OpfsSyncFile, buf: Uint8Array, at: number): number {
	let n = 0;
	while (n < buf.length) {
		const r = f.read(buf.subarray(n), { at: at + n });
		if (r <= 0) break;
		n += r;
	}
	return n;
}

/** A file's whole content (it is opened, read and closed). */
async function readFile(dir: OpfsDiskDir, name: string): Promise<Uint8Array | null> {
	let f: OpfsSyncFile;
	try {
		f = await dir.open(name, false);
	} catch (e) {
		if ((e as Error)?.name === "NotFoundError") return null;
		throw e;
	}
	try {
		const buf = new Uint8Array(f.getSize());
		readAll(f, buf, 0);
		return buf;
	} finally {
		f.close();
	}
}

/** Replace a small file's content: written whole, then flushed. */
function rewrite(f: OpfsSyncFile, buf: Uint8Array): void {
	writeAll(f, buf, 0);
	// A shorter content leaves the old tail: readers take the length from the content itself.
	f.flush();
}

function encodeState(s: State): Uint8Array {
	const json = enc.encode(JSON.stringify(s));
	const out = new Uint8Array(8 + json.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, json.length, true);
	dv.setUint32(4, crc32(json), true);
	out.set(json, 8);
	return out;
}

function decodeState(b: Uint8Array | null): State | null {
	if (!b || b.length < 8) return null;
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const n = dv.getUint32(0, true);
	if (8 + n > b.length) return null;
	const json = b.subarray(8, 8 + n);
	if (crc32(json) !== dv.getUint32(4, true)) return null;
	try {
		const s = JSON.parse(dec.decode(json)) as State;
		return typeof s.uid === "string" && Number.isSafeInteger(s.nextSeq) ? s : null;
	} catch {
		return null;
	}
}

/** A segment's header and body, or null if it is torn or not a segment. */
export function parseSegment(b: Uint8Array): { meta: SegmentMeta; body: Uint8Array } | null {
	const m = SEGMENT_MAGIC.length;
	if (b.length < m + 4 || dec.decode(b.subarray(0, m)) !== SEGMENT_MAGIC) return null;
	const n = new DataView(b.buffer, b.byteOffset + m, 4).getUint32(0, true);
	if (m + 4 + n > b.length) return null;
	let meta: SegmentMeta;
	try {
		meta = JSON.parse(dec.decode(b.subarray(m + 4, m + 4 + n))) as SegmentMeta;
	} catch {
		return null;
	}
	const body = b.subarray(m + 4 + n);
	if (body.length !== meta.bytes || crc32(body) !== meta.crc) return null;
	return { meta, body };
}

/** The records of a pack body ("KWPACK1\n", then block, length, bytes): [block, data | null (zeros)]. */
export function* packRecords(body: Uint8Array): Generator<[number, Uint8Array | null]> {
	if (dec.decode(body.subarray(0, PACK_MAGIC.length)) !== PACK_MAGIC) throw new Error("not a pack");
	const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
	let p = PACK_MAGIC.length;
	while (p < body.length) {
		const b = dv.getUint32(p, true), n = dv.getUint32(p + 4, true);
		p += 8;
		if (n === DELETED) yield [b, null];
		else {
			yield [b, body.subarray(p, p + n)];
			p += n;
		}
	}
}

/**
 * Apply a pack's records to `disk` (writes and zeroes; the caller flushes).
 * Used by the sync worker before the kernel opens the disk, and by tests.
 */
export async function applyPack(disk: Pick<OpfsDisk, "write" | "writeZeroes">, body: Uint8Array): Promise<number> {
	let n = 0;
	for (const [b, data] of packRecords(body)) {
		const r = data ? disk.write(b * BLOCK, [data]) : disk.writeZeroes(b * BLOCK, BLOCK);
		if (r instanceof Promise) await r;
		n++;
	}
	return n;
}

export class Tracker {
	readonly disk: OpfsDisk;
	readonly dir: OpfsDiskDir;
	readonly segmentBlocks: number;
	log: (msg: string) => void;
	onDirty: (() => void) | null;
	#blocks: number;
	#dirty: Uint8Array;
	#dirtyCount = 0;
	#sweepBits: Uint8Array | null = null;
	#sweepCount = 0;
	#regions: Uint8Array;
	#regionFile: OpfsSyncFile;
	#stateFile: OpfsSyncFile;
	#state: State;
	#cutting: Promise<void> | null = null;
	#chain: Promise<unknown> = Promise.resolve();
	#paused: Promise<void> | null = null;
	#go: (() => void) | null = null;
	#closed = false;
	readonly orig: {
		read: OpfsDisk["read"];
		write: OpfsDisk["write"];
		writeZeroes: OpfsDisk["writeZeroes"];
		flush: OpfsDisk["flush"];
		snapshotSeal: OpfsDisk["snapshotSeal"];
	};
	stats = { cuts: 0, segments: 0, blocksSent: 0, bytesSent: 0, heldMs: 0, maxHeldMs: 0, held: 0, regionWrites: 0 };

	/** Use trackDisk(). */
	constructor(disk: OpfsDisk, dir: OpfsDiskDir, regionFile: OpfsSyncFile, stateFile: OpfsSyncFile, state: State, opts: TrackOptions) {
		this.disk = disk;
		this.dir = dir;
		this.segmentBlocks = Math.max(1, opts.segmentBlocks ?? 8192);
		this.log = opts.log ?? ((m) => console.warn(m));
		this.onDirty = opts.onDirty ?? null;
		this.#blocks = Math.ceil(disk.size / BLOCK);
		this.#dirty = new Uint8Array(Math.ceil(this.#blocks / 8));
		this.#regions = new Uint8Array(Math.ceil(this.#blocks / REGION_BLOCKS));
		this.#regionFile = regionFile;
		this.#stateFile = stateFile;
		this.#state = state;
		this.orig = {
			read: disk.read.bind(disk),
			write: disk.write.bind(disk),
			writeZeroes: disk.writeZeroes.bind(disk),
			flush: disk.flush.bind(disk),
			snapshotSeal: disk.snapshotSeal.bind(disk),
		};
	}

	/** Blocks changed and not yet in a segment. */
	get dirtyBlocks(): number {
		return this.#dirtyCount;
	}

	/** Blocks a sweep in progress has yet to read (0: none). */
	get sweepBlocks(): number {
		return this.#sweepCount;
	}

	get sweeping(): boolean {
		return this.#state.sweep !== null;
	}

	get nextSeq(): number {
		return this.#state.nextSeq;
	}

	/** A cut is running: the guest's writes and flushes wait for it. */
	get cutting(): boolean {
		return this.#cutting !== null;
	}

	// --- marking -------------------------------------------------------------

	/** Blocks [first, last] changed: their regions durable first, then the bitmap. */
	mark(first: number, last: number): void {
		last = Math.min(last, this.#blocks - 1);
		if (last < first) return;
		let wrote = false;
		for (let r = Math.floor(first / REGION_BLOCKS); r <= Math.floor(last / REGION_BLOCKS); r++) {
			if (this.#regions[r]) continue;
			this.#regions[r] = 1;
			this.#regionFile.write(this.#regions.subarray(r, r + 1), { at: r });
			wrote = true;
		}
		if (wrote) {
			this.#regionFile.flush();
			this.stats.regionWrites++;
		}
		const was = this.#dirtyCount;
		const d = this.#dirty;
		for (let b = first; b <= last; b++) {
			if ((b & 7) === 0 && b + 7 <= last) {
				// A whole byte at a time (discards of large ranges).
				const i = b >>> 3;
				if (d[i] !== 0xff) {
					this.#dirtyCount += 8 - popcount(d[i]!);
					d[i] = 0xff;
				}
				b += 7;
				continue;
			}
			const i = b >>> 3, bit = 1 << (b & 7);
			if (!(d[i]! & bit)) {
				d[i] = d[i]! | bit;
				this.#dirtyCount++;
			}
		}
		if (was === 0 && this.#dirtyCount > 0) this.onDirty?.();
	}

	/** Every block of every extent file, as a sweep (zero blocks are left out of its segments). */
	#markSweep(): void {
		const bits = new Uint8Array(this.#dirty.length);
		let count = 0;
		const per = this.disk.extent / BLOCK;
		for (let x = 0; x * per < this.#blocks; x++) {
			if (!this.disk.hasExtent(x)) continue;
			const end = Math.min(this.#blocks, (x + 1) * per);
			for (let b = x * per; b < end; b++) {
				bits[b >>> 3] = bits[b >>> 3]! | (1 << (b & 7));
				count++;
			}
		}
		this.#sweepBits = bits;
		this.#sweepCount = count;
	}

	/** Start a sweep (one in progress starts over, keeping where it began). */
	startSweep(): void {
		if (this.#state.sweep === null) {
			this.#state = { ...this.#state, sweep: this.#state.nextSeq };
			rewrite(this.#stateFile, encodeState(this.#state));
		}
		this.#markSweep();
		if (this.#sweepCount === 0 && this.#dirtyCount === 0) this.onDirty?.();
	}

	// --- the block device ----------------------------------------------------

	/** Install the replacements on the disk. */
	install(): void {
		const disk = this.disk, o = this.orig;
		const later = <T>(fn: () => MaybePromise<T>): Promise<T> => {
			this.stats.held++;
			return this.#cutting!.then(fn);
		};
		disk.write = (off: number, views: Uint8Array[]) => {
			if (this.#cutting) {
				// The guest's pages need not stay as they are while the request waits.
				const copy = views.map((v) => v.slice());
				return later(() => disk.write(off, copy));
			}
			let len = 0;
			for (const v of views) len += v.length;
			if (len) this.mark(Math.floor(off / BLOCK), Math.floor((off + len - 1) / BLOCK));
			return o.write(off, views);
		};
		disk.writeZeroes = (off: number, len: number) => {
			if (this.#cutting) return later(() => disk.writeZeroes(off, len));
			if (len > 0) this.mark(Math.floor(off / BLOCK), Math.floor((off + len - 1) / BLOCK));
			return o.writeZeroes(off, len);
		};
		disk.flush = () => {
			if (this.#cutting) return later(() => disk.flush!());
			return o.flush();
		};
		disk.snapshotSeal = () => {
			if (this.#cutting) throw new Error(`${disk.name}: a cut is in progress (pause() the tracker before a snapshot)`);
			return o.snapshotSeal();
		};
	}

	// --- cuts ----------------------------------------------------------------

	/** No cut starts until resume() (one running finishes first): before a snapshot. */
	async pause(): Promise<void> {
		this.#paused ??= new Promise<void>((r) => { this.#go = r; });
		await this.#chain.catch(() => {});
	}

	resume(): void {
		this.#paused = null;
		this.#go?.();
		this.#go = null;
	}

	/**
	 * Cut: a segment of the changed (then the sweep's) blocks, at most
	 * `segmentBlocks` of them (`all`: no limit, for a parked machine). Null if
	 * there was nothing to send. Cuts run one at a time. While paused, a cut
	 * waits for resume(), except one with `all`: the snapshot's own, made once
	 * the disks are sealed (no write can come then).
	 */
	async cut({ all = false }: { all?: boolean } = {}): Promise<SegmentMeta | null> {
		if (!all) while (this.#paused) await this.#paused;
		const run = async () => {
			if (this.#closed) throw new Error(`${this.disk.name}: not tracked any more`);
			return this.#cut(all);
		};
		const r = this.#chain.then(run, run);
		this.#chain = r.catch(() => {});
		return r;
	}

	async #cut(all: boolean): Promise<SegmentMeta | null> {
		if (this.#dirtyCount === 0 && this.#sweepCount === 0) {
			if (this.#state.sweep === null) return null;
		}
		let release!: () => void;
		this.#cutting = new Promise<void>((r) => { release = r; });
		const t0 = performance.now();
		try {
			// Everything submitted before the cut is on the disk, and durable.
			const f = this.orig.flush();
			if (f instanceof Promise) await f;
			const limit = all ? Infinity : this.segmentBlocks;
			const taken = this.#take(limit);
			const complete = this.#dirtyCount === 0;
			const sweepEnds = this.#state.sweep !== null && this.#sweepCount === 0;
			// Read them, in runs of consecutive blocks.
			const parts: Uint8Array[] = [enc.encode(PACK_MAGIC)];
			let records = 0, blocks = 0;
			const RUN = 256;
			for (let i = 0; i < taken.length;) {
				let j = i + 1;
				while (j < taken.length && j - i < RUN && taken[j]![0] === taken[j - 1]![0] + 1) j++;
				const n = j - i;
				const buf = new Uint8Array(n * BLOCK);
				const r = this.orig.read(taken[i]![0] * BLOCK, [buf]);
				if (r instanceof Promise) await r;
				for (let k = 0; k < n; k++) {
					const [b, changed] = taken[i + k]!;
					const data = buf.subarray(k * BLOCK, (k + 1) * BLOCK);
					const head = new Uint8Array(8);
					const dv = new DataView(head.buffer);
					dv.setUint32(0, b, true);
					if (isZero(data)) {
						if (!changed) continue; // a sweep leaves zeros out
						dv.setUint32(4, DELETED, true);
						parts.push(head);
					} else {
						dv.setUint32(4, BLOCK, true);
						parts.push(head, data);
						blocks++;
					}
					records++;
				}
				i = j;
			}
			const body = concat(parts);
			// The seq is taken (durably) before the segment exists.
			const seq = this.#state.nextSeq;
			const sweepFrom = sweepEnds ? this.#state.sweep! : undefined;
			this.#state = { ...this.#state, nextSeq: seq + 1 };
			rewrite(this.#stateFile, encodeState(this.#state));
			const meta: SegmentMeta = { seq, uid: this.disk.uid ?? "", gen: this.disk.gen, complete, records, blocks, bytes: body.length, crc: crc32(body), time: Date.now() };
			if (sweepFrom !== undefined) meta.sweep = sweepFrom;
			const head = enc.encode(JSON.stringify(meta));
			const pre = new Uint8Array(SEGMENT_MAGIC.length + 4);
			pre.set(enc.encode(SEGMENT_MAGIC));
			new DataView(pre.buffer).setUint32(SEGMENT_MAGIC.length, head.length, true);
			const file = await this.dir.open(segName(seq), true);
			try {
				writeAll(file, pre, 0);
				writeAll(file, head, pre.length);
				writeAll(file, body, pre.length + head.length);
				file.flush();
			} finally {
				file.close();
			}
			// The segment holds those blocks now: the regions say only what is still changed.
			this.#rewriteRegions();
			if (sweepEnds) {
				this.#state = { ...this.#state, sweep: null };
				this.#sweepBits = null;
				rewrite(this.#stateFile, encodeState(this.#state));
			}
			this.stats.cuts++;
			this.stats.segments++;
			this.stats.blocksSent += blocks;
			this.stats.bytesSent += body.length;
			return meta;
		} finally {
			const held = performance.now() - t0;
			this.stats.heldMs += held;
			this.stats.maxHeldMs = Math.max(this.stats.maxHeldMs, held);
			this.#cutting = null;
			release();
		}
	}

	/** Up to `limit` blocks, changed ones first (true) then the sweep's (false), ascending within each; their bits cleared. */
	#take(limit: number): Array<[number, boolean]> {
		const out: Array<[number, boolean]> = [];
		const d = this.#dirty, s = this.#sweepBits;
		for (let i = 0; i < d.length && out.length < limit; i++) {
			if (!d[i]) continue;
			for (let k = 0; k < 8 && out.length < limit; k++) {
				const bit = 1 << k;
				if (!(d[i]! & bit)) continue;
				d[i] = d[i]! & ~bit;
				this.#dirtyCount--;
				const b = i * 8 + k;
				if (s && s[i]! & bit) {
					s[i] = s[i]! & ~bit;
					this.#sweepCount--;
				}
				out.push([b, true]);
			}
		}
		if (s) {
			for (let i = 0; i < s.length && out.length < limit; i++) {
				if (!s[i]) continue;
				for (let k = 0; k < 8 && out.length < limit; k++) {
					const bit = 1 << k;
					if (!(s[i]! & bit)) continue;
					s[i] = s[i]! & ~bit;
					this.#sweepCount--;
					out.push([i * 8 + k, false]);
				}
			}
		}
		out.sort((a, b) => a[0] - b[0]);
		return out;
	}

	#rewriteRegions(): void {
		const r = new Uint8Array(this.#regions.length);
		const d = this.#dirty;
		const per = REGION_BLOCKS / 8;
		for (let x = 0; x < r.length; x++) {
			for (let i = x * per; i < Math.min(d.length, (x + 1) * per); i++) if (d[i]) { r[x] = 1; break; }
		}
		this.#regions = r;
		rewrite(this.#regionFile, r);
	}

	// --- segments ------------------------------------------------------------

	/** The segments waiting (valid ones), oldest first. */
	async segments(): Promise<number[]> {
		return (await this.dir.list()).filter((n) => /^s\d{10}$/.test(n)).map((n) => Number(n.slice(1))).sort((a, b) => a - b);
	}

	/** A segment's bytes (null: gone). */
	readSegment(seq: number): Promise<Uint8Array | null> {
		return readFile(this.dir, segName(seq));
	}

	/** Segments up to `seq` are in the cloud: remove them. */
	async dropSegments(upto: number): Promise<void> {
		for (const s of await this.segments()) if (s <= upto) await this.dir.remove(segName(s));
	}

	/** Stop tracking: the disk's own methods back, the tracker's files closed. */
	async close(): Promise<void> {
		this.#closed = true;
		await this.#chain.catch(() => {});
		const d = this.disk, o = this.orig;
		d.write = o.write;
		d.writeZeroes = o.writeZeroes;
		d.flush = o.flush;
		d.snapshotSeal = o.snapshotSeal;
		try { this.#regionFile.close(); } catch {}
		try { this.#stateFile.close(); } catch {}
	}

	/** After tracking starts: the regions a crash left (all their blocks), torn segments removed. */
	async recover(regions: Uint8Array | null, fresh: boolean): Promise<void> {
		for (const s of await this.segments()) {
			const b = await this.readSegment(s);
			const p = b && parseSegment(b);
			if (fresh || !p || p.meta.uid !== this.#state.uid) {
				await this.dir.remove(segName(s));
				if (!fresh && b) this.log(`[track] ${this.disk.name}: segment ${s} was torn; removed (its blocks are sent again)`);
			}
		}
		if (fresh) {
			// A disk tracked for the first time, or replaced: everything, as a sweep from an empty disk.
			this.#state = { ...this.#state, sweep: null };
			this.startSweep();
			return;
		}
		if (regions) {
			for (let r = 0; r < Math.min(regions.length, this.#regions.length); r++) {
				if (!regions[r]) continue;
				this.#regions[r] = 1;
				this.mark(r * REGION_BLOCKS, (r + 1) * REGION_BLOCKS - 1);
			}
		}
		if (this.#state.sweep !== null) this.#markSweep();
	}
}

function popcount(x: number): number {
	let n = 0;
	for (; x; x &= x - 1) n++;
	return n;
}

function concat(parts: Uint8Array[]): Uint8Array {
	let n = 0;
	for (const p of parts) n += p.length;
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

/**
 * Track `disk` (open and complete) with the tracker's files in `opts.dir`:
 * recover what a crash left, start a sweep if the disk is new to the tracker
 * (or was replaced: another uid), and install the replacements.
 */
export async function trackDisk(disk: OpfsDisk, opts: TrackOptions): Promise<Tracker> {
	if (!disk.persistent || !disk.uid) throw new Error(`${disk.name}: only a complete, attached disk can be tracked`);
	const dir = opts.dir;
	const regionBytes = await readFile(dir, REGIONS);
	const before = decodeState(await readFile(dir, STATE));
	const fresh = !before || before.uid !== disk.uid;
	const state: State = fresh ? { uid: disk.uid, nextSeq: before?.nextSeq ?? 1, sweep: null } : before;
	const regionFile = await dir.open(REGIONS, true);
	const stateFile = await dir.open(STATE, true);
	const t = new Tracker(disk, dir, regionFile, stateFile, state, opts);
	if (fresh) rewrite(stateFile, encodeState(state));
	await t.recover(fresh ? null : regionBytes, fresh);
	t.install();
	return t;
}

/**
 * Before the disk is tracked again (no tracker open on `dir`): the disk was
 * just made equal to the cloud's copy (web/src/sync/, a pull), so nothing of
 * it is to send. The segments and regions go; the state takes `uid` and keeps
 * its next seq. Local changes not yet sent are dropped with them (the cloud's
 * copy won).
 */
export async function resetTracker(dir: OpfsDiskDir, uid: string): Promise<void> {
	const before = decodeState(await readFile(dir, STATE));
	for (const n of await dir.list()) if (/^s\d{10}$/.test(n) || n === REGIONS) await dir.remove(n);
	const f = await dir.open(STATE, true);
	try {
		rewrite(f, encodeState({ uid, nextSeq: before?.nextSeq ?? 1, sweep: null }));
	} finally {
		f.close();
	}
}

/** What the tracker's files say (null: never tracked), for the sync worker before boot. */
export async function trackerState(dir: OpfsDiskDir): Promise<{ uid: string; nextSeq: number; sweep: number | null; segments: number[]; changed: boolean } | null> {
	const s = decodeState(await readFile(dir, STATE));
	if (!s) return null;
	const segments = (await dir.list()).filter((n) => /^s\d{10}$/.test(n)).map((n) => Number(n.slice(1))).sort((a, b) => a - b);
	const regions = await readFile(dir, REGIONS);
	// changed: blocks this disk has that no segment holds yet (a region marked)
	return { ...s, segments, changed: !!regions?.some((b) => b !== 0) };
}

/** Segment `seq`'s bytes from a tracker's directory (null: gone), for the sync worker. */
export function readSegmentFile(dir: OpfsDiskDir, seq: number): Promise<Uint8Array | null> {
	return readFile(dir, segName(seq));
}

/** Remove segment `seq` (it is in the cloud). */
export function removeSegmentFile(dir: OpfsDiskDir, seq: number): Promise<void> {
	return dir.remove(segName(seq));
}
