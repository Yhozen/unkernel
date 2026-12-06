// SPDX-License-Identifier: MIT
// Unit tests for trackDisk() (core/tracked-disk.ts) over an in-memory
// directory that stands in for OPFS (crash(): each file as at its last flush):
// the first sweep, cuts that hold the guest's writes, bounded cuts, sweeps
// for compaction, a replaced disk, and random writes, discards, flushes and
// crashes, with the segments applied to a replica after each cut: at every
// complete cut the replica is the disk.
//
//   node --test test/tracked-disk.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { DiskInUseError, OpfsDisk, type OpfsDiskDir, type OpfsSyncFile } from "../js/core/opfs-disk.ts";
import { parseSegment, packRecords, trackDisk, type SegmentMeta, type Tracker } from "../js/core/tracked-disk.ts";

const B = 4096;
const MiB = 1048576;
const named = (name: string, msg: string) => Object.assign(new Error(msg), { name });

class FakeFile {
	data = new Uint8Array(0);
	durable = new Uint8Array(0);
	open = false;
}

/** An OpfsDiskDir in memory; crash() leaves each file as at its last flush. */
class FakeDir implements OpfsDiskDir {
	files = new Map<string, FakeFile>();
	async list(): Promise<string[]> {
		return [...this.files.keys()];
	}
	async open(name: string, create: boolean): Promise<OpfsSyncFile> {
		await new Promise((r) => setTimeout(r, 0));
		let f = this.files.get(name);
		if (!f) {
			if (!create) throw named("NotFoundError", `${name}: not found`);
			f = new FakeFile();
			this.files.set(name, f);
		}
		if (f.open) throw new DiskInUseError(`${name}: open elsewhere`);
		f.open = true;
		const file = f;
		let closed = false;
		const live = () => { if (closed) throw named("InvalidStateError", "closed"); };
		return {
			read: (buf, { at }) => {
				live();
				const n = Math.max(0, Math.min(buf.length, file.data.length - at));
				buf.set(file.data.subarray(at, at + n));
				return n;
			},
			write: (buf, { at }) => {
				live();
				const end = at + buf.length;
				if (end > file.data.length) {
					const d = new Uint8Array(end);
					d.set(file.data);
					file.data = d;
				}
				file.data.set(buf, at);
				return buf.length;
			},
			getSize: () => { live(); return file.data.length; },
			flush: () => { live(); file.durable = file.data.slice(); },
			close: () => { if (!closed) { closed = true; file.open = false; } },
		};
	}
	async remove(name: string): Promise<void> {
		if (this.files.get(name)?.open) throw new DiskInUseError(`${name}: open`);
		this.files.delete(name);
	}
	crash(): void {
		for (const f of this.files.values()) {
			f.data = f.durable.slice();
			f.open = false;
		}
	}
}

const quiet = { log: () => {} };
const fill = (v: number, n = B) => new Uint8Array(n).fill(v);

/** A random block: a few distinct bytes so equal content is unlikely by chance. */
function blockOf(rand: () => number): Uint8Array {
	const b = new Uint8Array(B);
	const v = 1 + Math.floor(rand() * 250);
	b.fill(v);
	b[0] = Math.floor(rand() * 256);
	b[B - 1] = v ^ 0x5a;
	return b;
}

function mulberry32(seed: number) {
	return () => {
		seed |= 0;
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

async function newDisk(size: number, blocks: Array<[number, Uint8Array]> = []) {
	const disk = new FakeDir(), side = new FakeDir();
	const d = await OpfsDisk.open(disk, { name: "kwdisk:t", ...quiet });
	const indices = blocks.map(([b]) => b);
	await d.format({ identity: `t size=${size}`, size, image: { blockSize: B, indices, block: (i) => blocks[i]![1] } });
	return { disk, side, d };
}

/** The disk's content: block -> bytes, zero blocks left out. */
async function content(d: OpfsDisk): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	const n = d.size / B;
	const buf = new Uint8Array(256 * B);
	for (let b0 = 0; b0 < n; b0 += 256) {
		const k = Math.min(256, n - b0);
		const view = buf.subarray(0, k * B);
		const r = d.read(b0 * B, [view]);
		if (r instanceof Promise) await r;
		for (let i = 0; i < k; i++) {
			const blk = view.subarray(i * B, (i + 1) * B);
			if (blk.some((x) => x !== 0)) out.set(b0 + i, Buffer.from(blk).toString("base64"));
		}
	}
	return out;
}

/** What the cloud holds: every segment uploaded, in order, and the replica they make. */
class Cloud {
	log: Array<{ meta: SegmentMeta; recs: Array<[number, string | null]> }> = [];
	replica = new Map<number, string>();
	/** Upload what the tracker has (oldest first), apply, drop. */
	async upload(t: Tracker): Promise<SegmentMeta[]> {
		const got: SegmentMeta[] = [];
		for (const s of await t.segments()) {
			const p = parseSegment((await t.readSegment(s))!);
			assert.ok(p, `segment ${s} parses`);
			assert.ok(!this.log.length || p.meta.seq > this.log.at(-1)!.meta.seq, "segments arrive in seq order");
			const recs: Array<[number, string | null]> = [];
			for (const [b, data] of packRecords(p.body)) {
				const v = data ? Buffer.from(data).toString("base64") : null;
				recs.push([b, v]);
				if (v) this.replica.set(b, v);
				else this.replica.delete(b);
			}
			this.log.push({ meta: p.meta, recs });
			got.push(p.meta);
		}
		if (got.length) await t.dropSegments(got.at(-1)!.seq);
		return got;
	}
	/** The disk from segment `from` on, applied to an empty disk. */
	from(from: number): Map<number, string> {
		const m = new Map<number, string>();
		for (const { meta, recs } of this.log) {
			if (meta.seq < from) continue;
			for (const [b, v] of recs) v ? m.set(b, v) : m.delete(b);
		}
		return m;
	}
}

async function cutUntilComplete(t: Tracker, cloud: Cloud, max = 1000): Promise<SegmentMeta[]> {
	const all: SegmentMeta[] = [];
	for (let i = 0; i < max; i++) {
		const m = await t.cut();
		await cloud.upload(t);
		if (m) all.push(m);
		if (!m || (m.complete && !t.sweeping)) return all;
	}
	throw new Error("cuts never completed");
}

test("a disk tracked the first time is sent whole, as a sweep from an empty disk", async () => {
	const { side, d } = await newDisk(32 * MiB, [[0, fill(1)], [5, fill(2)], [3000, fill(3)]]);
	const t = await trackDisk(d, { dir: side, ...quiet });
	assert.equal(t.sweeping, true);
	const cloud = new Cloud();
	const segs = await cutUntilComplete(t, cloud);
	assert.equal(segs.length, 1);
	assert.equal(segs[0]!.sweep, segs[0]!.seq, "the sweep starts and ends in one segment");
	assert.equal(segs[0]!.blocks, 3, "zero blocks of a sweep are left out");
	assert.deepEqual(cloud.from(segs[0]!.seq), await content(d));
	assert.equal(await t.cut(), null, "nothing changed: no segment");
});

test("a cut holds the guest's writes and flushes, which land after it and go into the next one", async () => {
	const { side, d } = await newDisk(16 * MiB);
	const t = await trackDisk(d, { dir: side, ...quiet });
	const cloud = new Cloud();
	await cutUntilComplete(t, cloud);
	await d.write(10 * B, [fill(7)]);
	const cut = t.cut();
	await new Promise((r) => setImmediate(r));
	// The cut has begun (it waits for its flush): a write now is held.
	const page = fill(9);
	const w = d.write(10 * B, [page]);
	page.fill(0xee); // the guest reuses its page: the held write has its own copy
	assert.ok(w instanceof Promise, "held while the cut runs");
	const f = d.flush!();
	const m = (await cut)!;
	await w;
	await f;
	await cloud.upload(t);
	assert.equal(m.complete, true);
	assert.equal(cloud.replica.get(10), Buffer.from(fill(7)).toString("base64"), "the cut has the block as it was");
	const m2 = (await t.cut())!;
	await cloud.upload(t);
	assert.equal(m2.records, 1);
	assert.equal(cloud.replica.get(10), Buffer.from(fill(9)).toString("base64"), "the held write went into the next cut");
	assert.equal(t.stats.held, 2);
});

test("bounded cuts: complete only when nothing changed is left over; a seal refuses during a cut; pause() waits", async () => {
	const { side, d } = await newDisk(16 * MiB);
	const t = await trackDisk(d, { dir: side, segmentBlocks: 10, ...quiet });
	const cloud = new Cloud();
	await cutUntilComplete(t, cloud);
	for (let b = 0; b < 25; b++) await d.write(b * B, [fill(b + 1)]);
	const a = (await t.cut())!, b = (await t.cut())!;
	assert.deepEqual([a.records, a.complete, b.records, b.complete], [10, false, 10, false]);
	const running = t.cut();
	await new Promise((r) => setImmediate(r));
	assert.throws(() => d.snapshotSeal(), /cut is in progress/);
	assert.equal((await running)!.complete, true);
	await cloud.upload(t);
	assert.deepEqual(cloud.replica, await content(d));
	await t.pause();
	await d.write(0, [fill(0x42)]);
	let done = false;
	const later = t.cut().then((m) => { done = true; return m; });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(done, false, "no cut while paused");
	d.snapshotSeal(); // allowed: no cut runs
	const forced = await t.cut({ all: true }); // the snapshot's own cut runs while paused, ahead of the waiting one
	assert.equal(forced!.records, 1);
	assert.equal(done, false);
	t.resume();
	assert.equal(await later, null, "the waiting cut found nothing left");
});

test("discards are sent as zero blocks; a sweep lets the segments before it go", async () => {
	const { side, d } = await newDisk(32 * MiB, [[1, fill(1)], [2, fill(2)], [2100, fill(3)]]);
	const t = await trackDisk(d, { dir: side, segmentBlocks: 64, ...quiet });
	const cloud = new Cloud();
	await cutUntilComplete(t, cloud);
	await d.discard!(1 * B, 2 * B);
	await d.write(2200 * B, [fill(5), fill(6)]);
	await cutUntilComplete(t, cloud);
	assert.equal(cloud.replica.has(1), false);
	assert.deepEqual(cloud.replica, await content(d));
	t.startSweep();
	await d.write(4000 * B, [fill(8)]); // a change during the sweep
	const segs = await cutUntilComplete(t, cloud);
	const end = segs.find((m) => m.sweep !== undefined)!;
	assert.ok(end, "the sweep ended");
	assert.deepEqual(cloud.from(end.sweep!), await content(d), "from the sweep's first segment on, on an empty disk: the disk");
});

test("a replaced disk (another uid) is sent whole again", async () => {
	const { disk, side, d } = await newDisk(16 * MiB, [[0, fill(1)]]);
	let t = await trackDisk(d, { dir: side, ...quiet });
	const cloud = new Cloud();
	await cutUntilComplete(t, cloud);
	await t.close();
	await d.format({ identity: "t size=16", size: 16 * MiB, image: { blockSize: B, indices: [7], block: () => fill(9) } });
	t = await trackDisk(d, { dir: side, ...quiet });
	assert.equal(t.sweeping, true);
	const segs = await cutUntilComplete(t, cloud);
	assert.deepEqual(cloud.from(segs.find((m) => m.sweep !== undefined)!.sweep!), await content(d));
	void disk;
});

test("random writes, discards, flushes and crashes: at every complete cut the replica is the disk", async () => {
	for (const seed of [1, 2, 3, 4, 5, 6]) {
		const rand = mulberry32(seed);
		const size = 16 * MiB, nb = size / B;
		let { disk, side, d } = await newDisk(size, [[0, fill(1)], [9, fill(2)]]);
		let t = await trackDisk(d, { dir: side, segmentBlocks: 1 + Math.floor(rand() * 200), ...quiet });
		const cloud = new Cloud();
		let checks = 0, crashes = 0;
		for (let step = 0; step < 400; step++) {
			const r = rand();
			// Writes cluster in a few hot areas, as a file system's do.
			const at = () => (Math.floor(rand() * 4) * 1000 + Math.floor(rand() * 600)) % nb;
			if (r < 0.45) {
				const b = at(), n = 1 + Math.floor(rand() * 8);
				const views = Array.from({ length: Math.min(n, nb - b) }, () => blockOf(rand));
				await d.write(b * B, views);
			} else if (r < 0.55) {
				const b = at(), n = 1 + Math.floor(rand() * 300);
				await d.writeZeroes(b * B, Math.min(n, nb - b) * B);
			} else if (r < 0.7) {
				await d.flush!();
			} else if (r < 0.9) {
				const m = await t.cut();
				if (rand() < 0.7) await cloud.upload(t);
				if (m?.complete) {
					await cloud.upload(t);
					assert.deepEqual(cloud.replica, await content(d), `seed ${seed} step ${step}: the replica is the disk`);
					checks++;
				}
			} else if (r < 0.93) {
				// The tab dies: everything not flushed is gone, from the disk and the tracker's files alike.
				disk.crash();
				side.crash();
				crashes++;
				d = await OpfsDisk.open(disk, { name: "kwdisk:t", ...quiet });
				t = await trackDisk(d, { dir: side, segmentBlocks: 1 + Math.floor(rand() * 200), ...quiet });
			} else if (r < 0.95) {
				t.startSweep();
			}
		}
		await cutUntilComplete(t, cloud);
		assert.deepEqual(cloud.replica, await content(d), `seed ${seed}: at the end`);
		const sweep = cloud.log.findLast((x) => x.meta.sweep !== undefined);
		if (sweep) assert.deepEqual(cloud.from(sweep.meta.sweep!), await content(d), `seed ${seed}: from the last sweep on`);
		assert.ok(checks > 0, `seed ${seed}: ${checks} checks`);
		void crashes;
	}
});

test("resetTracker(): after a pull made the disk the cloud's, nothing is sent again", async () => {
	const { side, d } = await newDisk(16 * MiB, [[0, fill(1)]]);
	let t = await trackDisk(d, { dir: side, ...quiet });
	await d.write(3 * B, [fill(4)]);
	await t.close();
	const { resetTracker, trackerState } = await import("../js/core/tracked-disk.ts");
	await resetTracker(side, d.uid!);
	const st = (await trackerState(side))!;
	assert.deepEqual([st.uid, st.sweep, st.segments], [d.uid, null, []]);
	t = await trackDisk(d, { dir: side, ...quiet });
	assert.equal(t.sweeping, false);
	assert.equal(await t.cut(), null);
});
