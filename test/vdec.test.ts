// SPDX-License-Identifier: MIT
// The guest video decoder's host (js/core/vdec.ts, docs/vdec.md) without a browser: codec strings and
// sizes from real parameter sets (x264, x265, libvpx and libaom output, cut to their headers), and
// VdecHost on a fake vsock (test/va-fake.ts guest(): kwva's framing is kwvdec's) with a fake WebCodecs
// whose decoder gives one I420 frame per chunk, its Y the chunk's last byte: hello, open, au to frame
// with the guest's ts, draw into a fake GPU, read as NV12, release, the 32-frame cap, a delta frame
// before a key frame, parameter sets alone, flush, drain (every notice before its reply), errors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { annexB } from "../js/core/va-h264.ts";
import type { VaGpu, VideoFrameLike } from "../js/core/va.ts";
import { av1Obus, av1SeqConfig, avcSpsConfig, hevcFallback, hevcSpsConfig, prepareVdec, startVdec, VDEC_PORT, vp9KeyConfig, type VdecHost } from "../js/core/vdec.ts";
import { guest } from "./va-fake.ts";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((x) => parseInt(x, 16)));

// ffmpeg -f lavfi -i testsrc2=size=320x240 -c:v libx264 -profile:v high -level 3.0 (an emulation prevention byte in its VUI)
const AVC_SPS = hex("6764001eacd94141fb0110000003001000000303c0f162d960");
const AVC_PPS = hex("68ebe3cb22c0");
// libx265 at 320x240, Main and Main 10 (emulation prevention bytes in profile_tier_level)
const HEVC_SPS = hex("42010101600000030090000003000003003ca00a080f165959a4932bc05a020000030002000003003c10");
const HEVC10_SPS = hex("42010102200000030090000003000003003ca00a080f1365959a4932bc05a020000003002000000303c1");
// libvpx-vp9 320x240: a key frame's first bytes, an inter frame's
const VP9_KEY = hex("824983420013f00ef60438241c184a00");
const VP9_INTER = hex("86004092f0a14000005c7fd5f9e664fc");
// libaom 320x240: a temporal delimiter, then the sequence header OBU (low-overhead format)
const AV1_TU = hex("12000a0b000000043cffbcdaf90040");

test("codec strings and sizes from real parameter sets", () => {
	assert.deepEqual(avcSpsConfig(AVC_SPS), { codec: "avc1.64001E", width: 320, height: 240 });
	assert.deepEqual(hevcSpsConfig(HEVC_SPS), { codec: "hev1.1.6.L60.90", width: 320, height: 240, spsId: 0 });
	assert.deepEqual(hevcSpsConfig(HEVC10_SPS), { codec: "hev1.2.4.L60.90", width: 320, height: 240, spsId: 0 });
	assert.equal(hevcFallback(1920, 1080), "hev1.1.6.L120.B0");
	assert.equal(hevcFallback(0, 0), "hev1.1.6.L120.B0");
	assert.deepEqual(vp9KeyConfig(VP9_KEY), { codec: "vp09.00.20.08", width: 320, height: 240 });
	assert.equal(vp9KeyConfig(VP9_INTER), null);
	const obus = av1Obus(AV1_TU);
	assert.deepEqual(obus.map((o) => o.type), [2, 1]);
	assert.deepEqual(av1SeqConfig(obus[1]!.payload), { codec: "av01.0.00M.08", width: 320, height: 240 });
	assert.throws(() => av1Obus(hex("0a0b0000")), /cut short/);
});

// ---- a fake WebCodecs ----

interface FakeFrame extends VideoFrameLike {
	tag: number;
	closed: boolean;
}
interface FakeDec {
	configs: { codec: string; codedWidth?: number; codedHeight?: number }[];
	chunks: { type: string; timestamp: number; data: Uint8Array }[];
	resets: number;
	state: string;
	fail(e: Error): void;
}

/** One frame per chunk (none for a chunk ending in 0xEE), `delay` ms after it; a delta chunk first fails as WebCodecs does. */
function fakeWebCodecs(opts: { delay?: number; supported?: (codec: string) => boolean; failTest?: (codec: string) => boolean } = {}) {
	const decoders: FakeDec[] = [];
	const frames: FakeFrame[] = [];
	class EncodedVideoChunk {
		type: string;
		timestamp: number;
		data: Uint8Array;
		constructor(i: { type: string; timestamp: number; data: Uint8Array }) {
			this.type = i.type;
			this.timestamp = i.timestamp;
			this.data = i.data.slice();
		}
	}
	class VideoDecoder implements FakeDec {
		state = "unconfigured";
		configs: FakeDec["configs"] = [];
		chunks: FakeDec["chunks"] = [];
		resets = 0;
		#out: (f: FakeFrame) => void;
		#err: (e: Error) => void;
		#keyed = false;
		#gen = 0;
		#queue: Promise<void> = Promise.resolve();
		#w = 64;
		#h = 48;
		/** the host's test decode before it offers a codec (640x360): not one of the streams' decoders */
		#probe = false;
		#listed = false;
		constructor(i: { output: (f: FakeFrame) => void; error: (e: Error) => void }) {
			this.#out = i.output;
			this.#err = i.error;
		}
		static async isConfigSupported(c: { codec: string }) {
			return { supported: (opts.supported ?? ((x: string) => x.startsWith("avc1.") || x.startsWith("hev1.")))(c.codec) };
		}
		configure(c: FakeDec["configs"][number]) {
			if (this.state === "closed") throw new Error("configure on a closed decoder");
			if (!this.#listed) {
				this.#listed = true;
				this.#probe = c.codedWidth === 640 && c.codedHeight === 360;
				if (!this.#probe) decoders.push(this);
			}
			if (this.#probe && opts.failTest?.(c.codec)) throw new Error("no decoder for it after all");
			this.configs.push(c);
			this.state = "configured";
			this.#keyed = false;
			if (c.codedWidth) (this.#w = c.codedWidth), (this.#h = c.codedHeight!);
		}
		decode(ch: EncodedVideoChunk) {
			if (this.state !== "configured") throw new Error(`decode on a ${this.state} decoder`);
			if (!this.#keyed && ch.type !== "key") throw new Error("A key frame is required");
			this.#keyed = true;
			this.chunks.push(ch);
			const gen = this.#gen, w = this.#w, h = this.#h, tag = ch.data[ch.data.length - 1]!;
			this.#queue = this.#queue.then(async () => {
				await new Promise((r) => setTimeout(r, opts.delay ?? 0));
				if (gen !== this.#gen || this.state === "closed" || tag === 0xee) return;
				const f: FakeFrame = {
					format: "I420", timestamp: ch.timestamp, visibleRect: { x: 0, y: 0, width: w, height: h }, displayWidth: w, displayHeight: h, colorSpace: { fullRange: false }, tag, closed: false,
					async copyTo(dst: Uint8Array, o?: { layout?: { offset: number; stride: number }[] }) {
						const [Y, U, V] = o!.layout!;
						for (let y = 0; y < h; y++) dst.fill(tag, Y!.offset + y * Y!.stride, Y!.offset + y * Y!.stride + w);
						for (let y = 0; y < h / 2; y++) dst.fill(100, U!.offset + y * U!.stride, U!.offset + y * U!.stride + w / 2), dst.fill(200, V!.offset + y * V!.stride, V!.offset + y * V!.stride + w / 2);
						return o!.layout!;
					},
					close() {
						f.closed = true;
					},
				};
				if (!this.#probe) frames.push(f);
				this.#out(f);
			});
		}
		async flush() {
			const gen = this.#gen;
			await this.#queue;
			if (gen !== this.#gen) throw Object.assign(new Error("reset"), { name: "AbortError" });
			this.#keyed = false;
		}
		reset() {
			this.#gen++;
			this.resets++;
			this.state = "unconfigured";
		}
		close() {
			this.#gen++;
			this.state = "closed";
		}
		fail(e: Error) {
			this.#gen++;
			this.state = "closed";
			this.#err(e);
		}
	}
	return { VideoDecoder, EncodedVideoChunk, decoders, frames };
}

const nal = (type: number, tag: number) => Uint8Array.of(type === 5 ? 0x65 : 0x41, 0x88, 0x80, tag);
/** an H.264 access unit: an IDR with the parameter sets, or a delta frame; its last byte is the fake's tag */
const idr = (tag: number, params = true) => annexB([...(params ? [AVC_SPS, AVC_PPS] : []), nal(5, tag)]);
const delta = (tag: number) => annexB([nal(1, tag)]);

async function withHost(fn: (g: ReturnType<typeof guest>, wc: ReturnType<typeof fakeWebCodecs>, host: VdecHost, gpu: VaGpu & { calls: unknown[][] }) => Promise<void>, opts: { delay?: number; supported?: (c: string) => boolean; failTest?: (c: string) => boolean } = {}) {
	const glob = globalThis as Record<string, unknown>;
	const wc = fakeWebCodecs(opts);
	Object.assign(glob, { VideoDecoder: wc.VideoDecoder, EncodedVideoChunk: wc.EncodedVideoChunk });
	const calls: unknown[][] = [];
	const gpu = {
		calls,
		write: () => false,
		video(res: number, f: VideoFrameLike, w: number, h: number) {
			calls.push([res, (f as FakeFrame).tag, (f as FakeFrame).closed, w, h]);
			return res === 99 ? "no such texture" : null;
		},
	};
	const g = guest();
	const host = startVdec(prepareVdec(true, true, () => {}), g.vsock, () => {}, gpu)!;
	try {
		assert.equal(g.port(), VDEC_PORT);
		g.connect();
		await fn(g, wc, host, gpu);
	} finally {
		host.shutdown();
		delete glob.VideoDecoder;
		delete glob.EncodedVideoChunk;
	}
}

const body = ({ r: _, ...rest }: Record<string, unknown>) => rest;
const notice = (g: ReturnType<typeof guest>, ev: string, ts: number) => g.next((x) => x.json.ev === ev && x.json.ts === ts);

test("VdecHost: hello, open, au to frame, draw, read, release", async () => {
	await withHost(async (g, wc, host, gpu) => {
		assert.match((await g.call({ op: "hello", version: 2 })).json.err, /version 1/);
		const hello = (await g.call({ op: "hello", version: 1 })).json;
		assert.deepEqual(hello.codecs, { avc: true, hevc: true, vp9: false, av1: false });
		assert.deepEqual([hello.version, hello.draw, hello.maxWidth, hello.maxHeight], [1, true, 4096, 4096]);
		assert.match((await g.call({ op: "open", codec: "vp9" })).json.err, /does not decode vp9/);
		assert.match((await g.call({ op: "open", codec: "mpeg2" })).json.err, /unknown codec/);
		assert.equal((await g.call({ op: "open", codec: "avc", width: 320, height: 240 })).json.err, undefined);

		g.send({ op: "au", ts: 1000, key: true }, idr(11));
		g.send({ op: "au", ts: 1001 }, delta(12));
		g.send({ op: "au", ts: 1002 }, delta(13));
		const f1 = (await notice(g, "frame", 1000)).json, f2 = (await notice(g, "frame", 1001)).json, f3 = (await notice(g, "frame", 1002)).json;
		assert.deepEqual(f1, { ev: "frame", ts: 1000, fid: 1, width: 320, height: 240, full: false });
		assert.deepEqual([f2.fid, f3.fid], [2, 3]);
		const dec = wc.decoders[0]!;
		assert.deepEqual(dec.configs[0], { codec: "avc1.64001E", codedWidth: 320, codedHeight: 240, hardwareAcceleration: "no-preference", optimizeForLatency: true });
		assert.deepEqual(dec.chunks.map((c) => [c.type, c.timestamp]), [["key", 1000], ["delta", 1001], ["delta", 1002]]);

		// draw: the box clamped to the picture, the frame closed after; a second draw of it fails
		assert.deepEqual(body((await g.call({ op: "draw", fid: 1, res: 7, width: 1920, height: 1088 })).json), {});
		assert.deepEqual(gpu.calls[0], [7, 11, false, 320, 240]);
		assert.ok(wc.frames[0]!.closed);
		assert.match((await g.call({ op: "draw", fid: 1, res: 7, width: 320, height: 240 })).json.err, /no frame 1/);
		// a draw that fails: err, and the frame closed anyway
		assert.match((await g.call({ op: "draw", fid: 2, res: 99, width: 320, height: 240 })).json.err, /no such texture/);
		assert.ok(wc.frames[1]!.closed);

		// read: NV12, pitch a multiple of 64, CbCr right after Y
		const rd = await g.call({ op: "read", fid: 3 });
		assert.deepEqual(body(rd.json), { format: "NV12", width: 320, height: 240, pitch: 320, uvOffset: 320 * 240 });
		assert.equal(rd.bin.length, 320 * 240 * 3 / 2);
		assert.deepEqual([rd.bin[0], rd.bin[320 * 240 - 1], rd.bin[320 * 240], rd.bin[320 * 240 + 1]], [13, 13, 100, 200]);
		assert.ok(wc.frames[2]!.closed);

		// release: closed, no reply without r
		g.send({ op: "au", ts: 1003 }, delta(14));
		const f4 = (await notice(g, "frame", 1003)).json;
		g.send({ op: "release", fid: f4.fid });
		await g.call({ op: "hello", version: 1 });
		assert.ok(wc.frames[3]!.closed);

		const st = host.stats;
		assert.deepEqual([st.streams, st.aus, st.frames, st.held, st.draws, st.drawFails, st.reads, st.drops, st.errors], [1, 4, 4, 0, 1, 1, 1, 0, 0]);
		assert.ok(st.latencyMs >= 0);
	});
});

test("VdecHost: odd widths read back with a padded pitch", async () => {
	await withHost(async (g) => {
		// a key frame with no parameter sets ever: configured from the open's hints
		await g.call({ op: "open", codec: "avc", width: 100, height: 50 });
		g.send({ op: "au", ts: 5, key: true }, idr(9, false));
		const f = (await notice(g, "frame", 5)).json;
		assert.deepEqual([f.width, f.height], [100, 50]);
		const rd = await g.call({ op: "read", fid: f.fid });
		assert.deepEqual([rd.json.pitch, rd.json.uvOffset], [128, 128 * 50]);
		assert.equal(rd.bin.length, 128 * 75);
	});
});

test("VdecHost: delta frames before a key frame, parameter sets alone, the 32-frame cap", async () => {
	await withHost(async (g, wc, host) => {
		await g.call({ op: "open", codec: "avc" });
		g.send({ op: "au", ts: 1 }, delta(1));
		assert.deepEqual((await notice(g, "drop", 1)).json, { ev: "drop", ts: 1, why: "before a key frame" });
		// Android's codec-config buffer (SPS and PPS) alone: dropped as "config", then put before the IDR
		g.send({ op: "au", ts: 2 }, annexB([AVC_SPS, AVC_PPS]));
		assert.equal((await notice(g, "drop", 2)).json.why, "config");
		g.send({ op: "au", ts: 3 }, idr(3, false));
		await notice(g, "frame", 3);
		const dec = wc.decoders[0]!;
		assert.equal(dec.configs[0]!.codec, "avc1.64001E");
		assert.deepEqual(dec.chunks[0]!.data, idr(3), "the parameter sets went first");
		// held frames beyond 32: the oldest closed, with a drop naming it
		for (let i = 4; i < 4 + 32; i++) g.send({ op: "au", ts: i }, delta(i));
		const cap = (await g.next((x) => x.json.ev === "drop" && x.json.why === "cap")).json;
		assert.deepEqual(cap, { ev: "drop", ts: 3, fid: 1, why: "cap" });
		assert.ok(wc.frames[0]!.closed && !wc.frames[1]!.closed);
		assert.match((await g.call({ op: "read", fid: 1 })).json.err, /no frame 1/);
		assert.equal(host.stats.held, 32);
		// an IDR without parameter sets later (a decoder made again): the remembered ones go first
		await g.call({ op: "flush" });
		assert.equal(host.stats.held, 0);
		g.send({ op: "au", ts: 50 }, idr(50, false));
		await notice(g, "frame", 50);
		assert.deepEqual(dec.chunks.at(-1)!.data, idr(50));
	});
});

test("VdecHost: flush resets the decoder, drops what is pending without notices, closes the frames, wants a key frame", async () => {
	await withHost(async (g, wc) => {
		await g.call({ op: "open", codec: "avc" });
		g.send({ op: "au", ts: 1 }, idr(1));
		const f1 = (await notice(g, "frame", 1)).json;
		g.send({ op: "au", ts: 2 }, delta(2));
		assert.deepEqual(body((await g.call({ op: "flush" })).json), {});
		const dec = wc.decoders[0]!;
		assert.equal(dec.resets, 1);
		assert.ok(wc.frames[0]!.closed, "a frame not drawn is closed");
		assert.match((await g.call({ op: "draw", fid: f1.fid, res: 1, width: 1, height: 1 })).json.err, /no frame/);
		g.send({ op: "au", ts: 3 }, delta(3));
		assert.equal((await notice(g, "drop", 3)).json.why, "before a key frame");
		g.send({ op: "au", ts: 4 }, idr(4));
		await notice(g, "frame", 4);
		assert.equal(dec.configs.length, 2, "configured again at the key frame");
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(!g.frames.some((x) => x.json.ts === 2), "nothing for the input the flush dropped");
		assert.equal(wc.decoders.length, 1, "the same decoder");
	}, { delay: 5 });
});

test("VdecHost: drain answers after every input's notice; a key frame next", async () => {
	await withHost(async (g, wc) => {
		await g.call({ op: "open", codec: "avc" });
		g.send({ op: "au", ts: 10 }, idr(1));
		g.send({ op: "au", ts: 11 }, delta(2));
		g.send({ op: "au", ts: 12 }, delta(0xee)); // no picture from the decoder
		g.send({ op: "au", ts: 13 }, delta(4));
		const reply = await g.call({ op: "drain" });
		// every notice came before the reply (guest() keeps frames in arrival order; the reply was taken out)
		const order = g.frames.map((x) => [x.json.ev, x.json.ts, x.json.why]);
		assert.deepEqual(order, [["frame", 10, undefined], ["frame", 11, undefined], ["frame", 13, undefined], ["drop", 12, "no picture"]]);
		assert.deepEqual(body(reply.json), {});
		g.frames.length = 0;
		g.send({ op: "au", ts: 14 }, delta(5));
		assert.equal((await notice(g, "drop", 14)).json.why, "before a key frame");
		g.send({ op: "au", ts: 15 }, idr(6));
		await notice(g, "frame", 15);
		assert.equal(wc.decoders[0]!.configs.length, 1, "a drain keeps the configuration");
		// a drain with nothing pending answers at once
		assert.deepEqual(body((await g.call({ op: "drain" })).json), {});
	}, { delay: 10 });
});

test("VdecHost: a decoder error is a notice, its inputs drop, the next key frame starts again", async () => {
	await withHost(async (g, wc, host) => {
		await g.call({ op: "open", codec: "avc" });
		g.send({ op: "au", ts: 1 }, idr(1));
		g.send({ op: "au", ts: 2 }, delta(2));
		await g.call({ op: "hello", version: 1 });
		wc.decoders[0]!.fail(Object.assign(new Error("Decoding error."), { name: "EncodingError" }));
		const err = (await g.next((x) => x.json.ev === "error")).json;
		assert.match(err.msg, /Decoding error/);
		assert.equal((await notice(g, "drop", 1)).json.why, "decode error");
		assert.equal((await notice(g, "drop", 2)).json.why, "decode error");
		g.send({ op: "au", ts: 3 }, delta(3));
		assert.equal((await notice(g, "drop", 3)).json.why, "before a key frame");
		g.send({ op: "au", ts: 4 }, idr(4, false));
		await notice(g, "frame", 4);
		assert.equal(wc.decoders.length, 2, "a new decoder");
		assert.equal(host.stats.errors, 1);
	}, { delay: 200 });
});

test("VdecHost: HEVC configured from its SPS; VP9 and AV1 key frames", async () => {
	await withHost(async (g, wc) => {
		await g.call({ op: "open", codec: "hevc" });
		const vps = hex("40010c01ffff01600000030090000003000003003c959809"), pps = hex("4401c172b46240");
		const cra = Uint8Array.of(21 << 1, 1, 0xaf, 7), trail = Uint8Array.of(1 << 1, 1, 0xd0, 8);
		g.send({ op: "au", ts: 1 }, annexB([trail]));
		assert.equal((await notice(g, "drop", 1)).json.why, "before a key frame");
		g.send({ op: "au", ts: 2 }, annexB([vps, HEVC_SPS, pps, cra]));
		await notice(g, "frame", 2);
		assert.deepEqual(wc.decoders[0]!.configs[0], { codec: "hev1.1.6.L60.90", codedWidth: 320, codedHeight: 240, hardwareAcceleration: "no-preference", optimizeForLatency: true });

		await g.call({ op: "open", codec: "vp9" });
		g.send({ op: "au", ts: 3 }, VP9_INTER);
		assert.equal((await notice(g, "drop", 3)).json.why, "before a key frame");
		g.send({ op: "au", ts: 4 }, VP9_KEY);
		await notice(g, "frame", 4);
		assert.equal(wc.decoders.at(-1)!.configs[0]!.codec, "vp09.00.20.08");

		await g.call({ op: "open", codec: "av1" });
		// a frame OBU, shown (show_existing_frame 0, frame_type 0, show_frame 1), after the sequence header
		g.send({ op: "au", ts: 5 }, Uint8Array.from([...AV1_TU, 0x32, 0x02, 0x10, 0x09]));
		await notice(g, "frame", 5);
		assert.equal(wc.decoders.at(-1)!.configs[0]!.codec, "av01.0.00M.08");
		// a sequence header before an inter frame (frame_type 1) is not a key frame
		g.send({ op: "au", ts: 7 }, Uint8Array.from([...AV1_TU, 0x32, 0x02, 0x30, 0x0b]));
		await notice(g, "frame", 7);
		assert.equal(wc.decoders.at(-1)!.chunks.at(-1)!.type, "delta");
		// a frame shown later (show_frame 0): decoded, and dropped as hidden at once
		g.send({ op: "au", ts: 6 }, Uint8Array.of(0x12, 0x00, 0x32, 0x02, 0x20, 0x0a));
		assert.equal((await notice(g, "drop", 6)).json.why, "hidden");
	}, { supported: () => true });
});

test("prepareVdec: ignored with a log line without WebCodecs or vsock", () => {
	const logs: string[] = [];
	assert.equal(prepareVdec(true, true, (m) => logs.push(m)), undefined);
	assert.match(logs[0]!, /no WebCodecs/);
	assert.equal(prepareVdec(true, false, (m) => logs.push(m)), undefined);
	assert.match(logs[1]!, /needs the vsock device/);
	assert.equal(prepareVdec(undefined, true, (m) => logs.push(m)), undefined);
	assert.equal(logs.length, 2);
});

test("VdecHost: a codec whose test frame does not decode is not offered", async () => {
	// isConfigSupported says yes to both, but hevc's decoder cannot be made: the guest keeps its own decoder for it
	await withHost(async (g) => {
		const hello = (await g.call({ op: "hello", version: 1 })).json;
		assert.deepEqual(hello.codecs, { avc: true, hevc: false, vp9: false, av1: false });
		assert.match((await g.call({ op: "open", codec: "hevc" })).json.err, /does not decode hevc/);
		assert.equal((await g.call({ op: "open", codec: "avc" })).json.err, undefined);
	}, { failTest: (c) => c.startsWith("hev1.") });
});
