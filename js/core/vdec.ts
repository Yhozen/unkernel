// SPDX-License-Identifier: MIT
// Guest video decoder (docs/vdec.md, kwvdec): the host side of createKernel({ vdec }).
//
//   guest app -> MediaCodec -> the guest's Codec2 component (android/vdec/)
//          -> AF_VSOCK, host CID 2, port VDEC_PORT (1026), one stream per decoder instance
//          -> VdecHost (this file, on the thread that owns the VM, in both modes)
//          -> one WebCodecs VideoDecoder per stream; each VideoFrame held until the guest
//             draws it into a virtio-gpu resource (GpuRenderer.video: on the GPU), reads it as
//             NV12 or releases it
//
// Unlike kwva (va.ts) the guest sends the compressed stream as the app has it
// (Annex B access units, VP9 frames, AV1 temporal units), so the host reads
// only what it needs from it: whether an access unit is a key frame (a
// decoder starts only there), and the codec string and size from the
// in-band SPS or sequence header (configure() at the first key frame and
// again where they change). The framing, the NV12 readback and the WebCodecs
// typing are kwva's. Where there is no VideoDecoder (Node) `vdec` is
// ignored with a log line. Not in snapshots: a restore drops the streams.

import { annexB, annexBUnits, parseSps, unescapeRbsp } from "./va-h264.ts";
import { BitReader, concat } from "./va-codec.ts";
import { hevcLevel } from "./va-hevc.ts";
import { vp9Frames } from "./va-vp9.ts";
import { encodeFrame, FrameReader, frameToNv12, nv12Layout, webCodecs, why, type VaGpu, type VideoDecoderLike, type VideoFrameLike, type WebCodecs } from "./va.ts";
import type { Vsock, VsockConnection, VsockListener } from "./vsock.ts";
import { VDEC_DRAW_LEVEL } from "./gl-gpu.ts";

/** The vsock port the host's decoder listens on (the guest's component connects to CID 2 there). */
export const VDEC_PORT = 1026;
const VERSION = 1;
/** Decoded frames a stream holds for the guest at most; beyond, the oldest is closed (a `drop`). */
const FRAMES_MAX = 32;

export type VdecCodec = "avc" | "hevc" | "vp9" | "av1";
const CODECS: VdecCodec[] = ["avc", "hevc", "vp9", "av1"];
/** What isConfigSupported is asked about for the hello (1080p; the same at 2160p for maxWidth). */
const PROBE: Record<VdecCodec, string> = { avc: "avc1.640028", hevc: "hev1.1.6.L120.90", vp9: "vp09.00.41.08", av1: "av01.0.08M.08" };

/** What the hello says: per codec, whether WebCodecs decodes it at 1080p, and whether prefer-hardware is supported. */
export interface VdecSupport {
	codecs: Record<VdecCodec, boolean>;
	hardware: Record<VdecCodec, boolean>;
	maxWidth: number;
	maxHeight: number;
	/** WebCodecs could not be asked (then every codec is false) */
	error: string | null;
}

/** vm.vdec.stats */
export interface VdecStats {
	/** Guest streams being served, and served in all. */
	streams: number;
	opened: number;
	/** Bytes from and to the guest. */
	bytesIn: number;
	bytesOut: number;
	/** Access units the guest sent, decoded frames, and frames held for the guest now. */
	aus: number;
	frames: number;
	held: number;
	/** Frames drawn into a guest resource on the GPU, and draws that failed (the guest got `err`). */
	draws: number;
	drawFails: number;
	/** Frames read back as NV12. */
	reads: number;
	/** `drop` notices (skipped before a key frame, parameter sets only, no picture, the cap, a decode error). */
	drops: number;
	/** `error` notices: a decoder that failed or could not be configured. */
	errors: number;
	/** Decode latency, `au` to `frame` (ms, the mean over every frame). */
	latencyMs: number;
}

/** @internal What createKernel({ vdec }) prepared before the boot. */
export interface VdecPrep {
	log: boolean;
}

/**
 * @internal createKernel's `vdec` before the boot (both modes, on the thread
 * that owns the VM): undefined, with a log line, where WebCodecs or vsock
 * is missing.
 */
export function prepareVdec(opt: boolean | undefined, vsock: boolean, log: (msg: string) => void): VdecPrep | undefined {
	if (!opt) return undefined;
	if (!vsock) {
		log("[host] vdec: needs the vsock device (vsock: false was given, or vsock.raw); the guest gets no video decoder");
		return undefined;
	}
	if (!webCodecs()) {
		log("[host] vdec: no WebCodecs VideoDecoder on this thread, so it is ignored");
		return undefined;
	}
	return { log: true };
}

/** @internal createKernel's `vdec` once the kernel runs: a VdecHost, or undefined. `gpu`: virtio-gpu 3D's renderer side, for `draw`. */
export function startVdec(prep: VdecPrep | undefined, vsock: Vsock | undefined, log: (msg: string) => void, gpu?: VaGpu): VdecHost | undefined {
	if (!prep || !vsock) return undefined;
	return new VdecHost(vsock, log, gpu);
}

// ---- the bitstream: key frames, codec strings, sizes ----

/** VideoDecoder.configure()'s codec string, and the size where the stream says it. */
export interface VdecConfig {
	codec: string;
	width?: number;
	height?: number;
}

/** What the host reads from an access unit. */
interface Au {
	/** it has a picture (else parameter sets only: Android's codec-config buffers) */
	picture: boolean;
	/** a decoder can start here */
	key: boolean;
	/** it decodes to no shown picture (a hidden VP9 or AV1 frame) */
	hidden: boolean;
	/** what its SPS or sequence header says, or null (none in it) */
	config: VdecConfig | null;
	/** the bytes to decode (with remembered parameter sets added before a key frame that has none) */
	data: Uint8Array;
}

const hex2 = (v: number) => v.toString(16).toUpperCase().padStart(2, "0");

/** An H.264 SPS NAL unit (header byte first): avc1.PPCCLL, and the size (cropped) where the SPS parses. */
export function avcSpsConfig(nal: Uint8Array): VdecConfig {
	const b = unescapeRbsp(nal, 1, 3);
	if (b.length < 3) throw new Error("an SPS cut short");
	const out: VdecConfig = { codec: `avc1.${hex2(b[0]!)}${hex2(b[1]!)}${hex2(b[2]!)}` };
	try {
		const s = parseSps(unescapeRbsp(nal));
		const cx = s.chromaFormatIdc === 1 || s.chromaFormatIdc === 2 ? 2 : 1, cy = (s.chromaFormatIdc === 1 ? 2 : 1) * (s.frameMbsOnly ? 1 : 2);
		const c = s.crop ?? { left: 0, right: 0, top: 0, bottom: 0 };
		out.width = s.widthMbs * 16 - cx * (c.left + c.right);
		out.height = (s.frameMbsOnly ? 1 : 2) * s.heightMapUnits * 16 - cy * (c.top + c.bottom);
	} catch {
		// (the codec string is enough to configure; the decoder reads the size itself)
	}
	return out;
}

/**
 * An HEVC SPS NAL unit (2-byte header first): hev1.[A-C]P.C.{L,H}LL.CC...
 * (ISO/IEC 14496-15 Annex E: compatibility flags bit-reversed, constraint
 * bytes without trailing zero ones) from its profile_tier_level, and the
 * size (the conformance window). "hev1": the parameter sets are in band.
 */
export function hevcSpsConfig(nal: Uint8Array): VdecConfig & { spsId: number } {
	const r = new BitReader(unescapeRbsp(nal, 2));
	r.u(4); // sps_video_parameter_set_id
	const maxSub = r.u(3);
	r.u(1);
	const space = r.u(2), tier = r.u(1), idc = r.u(5), compat = r.u(32);
	const cons: number[] = [];
	for (let i = 0; i < 6; i++) cons.push(r.u(8));
	const level = r.u(8);
	const sub: [number, number][] = [];
	for (let i = 0; i < maxSub; i++) sub.push([r.u(1), r.u(1)]);
	if (maxSub > 0) for (let i = maxSub; i < 8; i++) r.u(2);
	for (const [p, l] of sub) {
		if (p) r.skip(88);
		if (l) r.skip(8);
	}
	const spsId = r.ue(), chroma = r.ue();
	if (chroma === 3) r.u(1);
	let width = r.ue(), height = r.ue();
	if (r.u(1)) {
		const cx = chroma === 1 || chroma === 2 ? 2 : 1, cy = chroma === 1 ? 2 : 1;
		const [left, right, top, bottom] = [r.ue(), r.ue(), r.ue(), r.ue()];
		width -= cx * (left + right);
		height -= cy * (top + bottom);
	}
	let rev = 0;
	for (let i = 0, v = compat; i < 32; i++, v >>>= 1) rev = (rev * 2) + (v & 1);
	while (cons.length && cons[cons.length - 1] === 0) cons.pop();
	const codec = `hev1.${["", "A", "B", "C"][space]}${idc}.${rev.toString(16).toUpperCase()}.${tier ? "H" : "L"}${level}${cons.map((c) => "." + hex2(c)).join("")}`;
	return { codec, width, height, spsId };
}

/** HEVC Main at a level for the size, where the SPS cannot be read (progressive, non-packed, frame only: B0). */
export function hevcFallback(w: number, h: number): string {
	return `hev1.1.6.L${w > 0 && h > 0 ? hevcLevel(w, h) : 120}.B0`;
}

/** vp09.PP.LL.DD from a VP9 key frame's header (the first frame of the chunk), with its size; null for another frame. */
export function vp9KeyConfig(p: Uint8Array): VdecConfig | null {
	const r = new BitReader(p);
	if (r.u(2) !== 2) return null;
	let profile = r.u(1);
	profile |= r.u(1) << 1;
	if (profile === 3) r.u(1);
	if (r.u(1) || r.u(1)) return null; // show_existing_frame, frame_type (1: not a key frame)
	r.u(2); // show_frame, error_resilient_mode
	if (r.u(24) !== 0x498342) return null;
	let bits = 8;
	if (profile >= 2) bits = r.u(1) ? 12 : 10;
	if (r.u(3) !== 7) {
		r.u(1);
		if (profile === 1 || profile === 3) r.u(3);
	} else if (profile === 1 || profile === 3) r.u(1);
	const width = r.u(16) + 1, height = r.u(16) + 1, ps = width * height;
	// the level is not in the bitstream: the smallest whose picture size fits (the faster of each pair)
	const levels: [number, string][] = [[36864, "10"], [73728, "11"], [122880, "20"], [245760, "21"], [552960, "30"], [983040, "31"], [2228224, "41"], [8912896, "51"]];
	const level = levels.find(([n]) => ps <= n)?.[1] ?? "61";
	return { codec: `vp09.0${profile}.${level}.${String(bits).padStart(2, "0")}`, width, height };
}

/** The OBUs of an AV1 temporal unit (low-overhead format: each with obu_has_size_field, but the last may run to the end). */
export function av1Obus(d: Uint8Array): { type: number; payload: Uint8Array }[] {
	const out: { type: number; payload: Uint8Array }[] = [];
	let i = 0;
	while (i < d.length) {
		const h = d[i]!;
		if (h & 0x80) throw new Error("not an AV1 OBU (forbidden bit set)");
		const type = (h >> 3) & 15, ext = (h >> 2) & 1, sized = (h >> 1) & 1;
		let j = i + 1 + ext, size = d.length - j;
		if (sized) {
			size = 0;
			for (let k = 0; ; k++) {
				if (j >= d.length || k === 8) throw new Error("an AV1 OBU size cut short");
				const b = d[j++]!;
				size += (b & 127) * 2 ** (7 * k);
				if (!(b & 128)) break;
			}
		}
		if (j + size > d.length) throw new Error("an AV1 OBU cut short");
		out.push({ type, payload: d.subarray(j, j + size) });
		i = j + size;
	}
	return out;
}

/** av01.P.LLT.DD from an AV1 sequence header OBU's payload (the first operating point's level and tier), with the largest frame size. */
export function av1SeqConfig(p: Uint8Array): VdecConfig {
	const r = new BitReader(p);
	const profile = r.u(3);
	r.u(1); // still_picture
	const reduced = r.u(1);
	let level = 0, tier = 0;
	if (reduced) level = r.u(5);
	else {
		let model = false, delayBits = 0;
		if (r.u(1)) {
			// timing_info: num_units_in_display_tick, time_scale, equal_picture_interval (num_ticks_per_picture_minus_1, uvlc)
			r.skip(64);
			if (r.u(1)) {
				let z = 0;
				while (!r.u(1)) z++;
				if (z < 32) r.skip(z);
			}
			model = !!r.u(1);
			if (model) {
				delayBits = r.u(5) + 1;
				r.skip(42); // num_units_in_decoding_tick, buffer_removal_time_length_minus_1, frame_presentation_time_length_minus_1
			}
		}
		const initialDelay = r.u(1), points = r.u(5) + 1;
		for (let i = 0; i < points; i++) {
			r.skip(12); // operating_point_idc
			const l = r.u(5), t = l > 7 ? r.u(1) : 0;
			if (i === 0) (level = l), (tier = t);
			if (model && r.u(1)) r.skip(2 * delayBits + 1);
			if (initialDelay && r.u(1)) r.skip(4);
		}
	}
	const wb = r.u(4) + 1, hb = r.u(4) + 1, width = r.u(wb) + 1, height = r.u(hb) + 1;
	if (!reduced && r.u(1)) r.skip(7); // frame_id_numbers_present_flag: their lengths
	r.skip(3); // use_128x128_superblock, enable_filter_intra, enable_intra_edge_filter
	if (!reduced) {
		r.skip(4); // enable_interintra_compound, enable_masked_compound, enable_warped_motion, enable_dual_filter
		const orderHint = r.u(1);
		if (orderHint) r.skip(2); // enable_jnt_comp, enable_ref_frame_mvs
		const force = r.u(1) ? 2 : r.u(1); // seq_choose_screen_content_tools, seq_force_screen_content_tools
		if (force > 0 && !r.u(1)) r.u(1); // seq_choose_integer_mv, seq_force_integer_mv
		if (orderHint) r.skip(3);
	}
	r.skip(3); // enable_superres, enable_cdef, enable_restoration
	// color_config
	const high = r.u(1), bits = profile === 2 && high ? (r.u(1) ? 12 : 10) : high ? 10 : 8;
	return { codec: `av01.${profile}.${String(level).padStart(2, "0")}${tier ? "H" : "M"}.${String(bits).padStart(2, "0")}`, width, height };
}

/** An AV1 frame header OBU's (or a frame OBU's) frame is shown: show_existing_frame, or show_frame. */
function av1Shown(p: Uint8Array): boolean {
	if (!p.length) return false;
	// show_existing_frame (1), frame_type (2), show_frame (1)
	return !!(p[0]! & 0x80) || !!(p[0]! & 0x10);
}

/** Parameter sets a stream remembers (by NAL type and id), to put before a key frame that has none. */
type Params = Map<string, Uint8Array>;

const ueAt = (rbsp: Uint8Array) => {
	try {
		return new BitReader(rbsp).ue();
	} catch {
		return 0;
	}
};

/** An Annex B access unit (H.264 or HEVC): its NAL units classified, the parameter sets remembered. */
function parseAnnexB(codec: "avc" | "hevc", d: Uint8Array, params: Params, hint: { width: number; height: number }, log: (msg: string) => void): Au {
	const units = annexBUnits(d);
	if (!units.length) throw new Error("not Annex B (no start code)");
	let picture = false, key = false, hasSps = false, config: VdecConfig | null = null;
	for (const u of units) {
		if (!u.length) continue;
		if (codec === "avc") {
			const t = u[0]! & 31;
			if (t >= 1 && t <= 5) {
				picture = true;
				if (t === 5) key = true;
			} else if (t === 7) {
				hasSps = true;
				config = avcSpsConfig(u);
				params.set(`7:${ueAt(unescapeRbsp(u, 4, 8))}`, u.slice());
			} else if (t === 8) params.set(`8:${ueAt(unescapeRbsp(u, 1, 8))}`, u.slice());
		} else {
			const t = (u[0]! >> 1) & 63;
			if (t <= 31) {
				picture = true;
				// IRAP: BLA, IDR, CRA (and the reserved IRAP types)
				if (t >= 16 && t <= 23) key = true;
			} else if (t === 32) params.set(`32:${u.length > 2 ? u[2]! >> 4 : 0}`, u.slice());
			else if (t === 33) {
				hasSps = true;
				let id = 0;
				try {
					const c = hevcSpsConfig(u);
					id = c.spsId;
					config = { codec: c.codec, width: c.width, height: c.height };
				} catch (e) {
					config = { codec: hevcFallback(hint.width, hint.height) };
					log(`[host] vdec: an HEVC SPS the host cannot read (${why(e)}): configured as ${config.codec}`);
				}
				params.set(`33:${id}`, u.slice());
			} else if (t === 34) params.set(`34:${ueAt(unescapeRbsp(u, 2, 8))}`, u.slice());
		}
	}
	let data = d;
	// a key frame without its parameter sets (Android's codec-config buffers come once, and a decoder made
	// again after a flush or an error has none): the remembered ones go first, in NAL type order
	if (key && !hasSps && params.size) {
		const ps = [...params.entries()].sort((a, b) => parseInt(a[0]) - parseInt(b[0])).map((e) => e[1]);
		data = annexB([...ps, ...units]);
	}
	return { picture, key, hidden: false, config, data };
}

// ---- one guest stream ----

const now = () => globalThis.performance?.now() ?? Date.now();

interface Pending {
	ts: number;
	t0: number;
}

/** One 640x360 key frame per codec (x264 Constrained Baseline, x265 Main; a flat colour), Annex B with its parameter sets. */
const TEST_FRAME: Record<"avc" | "hevc", string> = {
	avc: "AAAAAWdCwBbaAoC/5cBEAAADAAQAAAMACDxYuoAAAAABaM4PyAAAAWWIhDoRigACEDHAAECiOAAID8nJycnJycnJycnJycnJycnJycnJycnJycnJycnJycnJycnJycnJyddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddeA=",
	hevc: "AAAAAUABDAH//wFgAAADAJAAAAMAAAMAP5WUCQAAAAFCAQEBYAAAAwCQAAADAAADAD+gBQIBcfLllZUpMLwFoCAAAAMAIAAAAwAhAAAAAUQBwHPBiQAAASgBrExhbNYtalJQhEDM//+/UV+aav1jpwloC3aG0oFgAAAa8FalkELd2lAsAAADABRQBHpkKvJYAAADAABXQAfLSgWAAAADAADogAhQQAAAAwAAAwCfgAtAAAADAAADABdQAAADAAADAAADAsoAAAMAAAMAAErAAAADAAADAAOyAAADAAADAB2QAAADAAADALCAoFgAAAMAAAMAAAMABDQ=",
};

/** Decode TEST_FRAME as a guest's stream is decoded: null if a picture came out, else why not. */
async function tryDecode(wc: WebCodecs, codec: "avc" | "hevc", log: (msg: string) => void): Promise<string | null> {
	const data = Uint8Array.from(atob(TEST_FRAME[codec]), (ch) => ch.charCodeAt(0));
	let got = false, failed: string | null = null;
	let dec: VideoDecoderLike | undefined;
	try {
		const au = parseAnnexB(codec, data, new Map(), { width: 0, height: 0 }, log);
		if (!au.config) return "no configuration in the test frame";
		dec = new wc.VideoDecoder({
			output: (f) => {
				got = true;
				f.close();
			},
			error: (e) => (failed = why(e)),
		});
		dec.configure({ codec: au.config.codec, codedWidth: au.config.width, codedHeight: au.config.height, hardwareAcceleration: "no-preference", optimizeForLatency: true });
		dec.decode(new wc.EncodedVideoChunk({ type: "key", timestamp: 0, data: au.data }));
		await Promise.race([dec.flush(), new Promise((_, no) => setTimeout(() => no(new Error("no answer in 5 s")), 5000))]);
	} catch (e) {
		failed ??= why(e);
	} finally {
		try {
			if (dec && dec.state !== "closed") dec.close();
		} catch {}
	}
	return got ? null : failed ?? "no picture";
}

/** @internal What the streams of one VdecHost share. */
interface Shared {
	stats: VdecStats;
	latencySum: number;
	/** frame ids are the host's, unique across streams: a draw in the GPU command stream names only the id */
	nextFid: number;
	owners: Map<number, VdecSession>;
	gpu?: VaGpu;
	support(): Promise<VdecSupport>;
	log: (msg: string) => void;
}

/** One guest stream: its framing, its decoder, the frames held for it. */
class VdecSession {
	#wc: WebCodecs;
	#send: (bytes: Uint8Array) => void;
	#sh: Shared;
	#stats: VdecStats;
	#frames = new FrameReader();
	#chain: Promise<void> = Promise.resolve();
	#closed = false;
	#codec: VdecCodec | null = null;
	#hint = { width: 0, height: 0 };
	#dec: VideoDecoderLike | null = null;
	/** the configuration the decoder has (null: configure at the next key frame) */
	#configured: string | null = null;
	/** the decoder takes only a key frame next (a new one, after flush, drain or an error) */
	#needKey = true;
	/** inputs decoded with no `frame` or `drop` yet, by chunk timestamp (the guest's ts) */
	#pending = new Map<number, Pending[]>();
	/** frames held for the guest, oldest first */
	#held = new Map<number, { frame: VideoFrameLike; ts: number }>();
	#params: Params = new Map();
	/** the last configuration the stream's parameter sets said, for a key frame without them */
	#lastConfig: VdecConfig | null = null;
	/** access units with no picture (parameter sets) since the last decoded one: they go before the next */
	#cfgBytes: Uint8Array[] = [];

	constructor(wc: WebCodecs, send: (bytes: Uint8Array) => void, shared: Shared) {
		this.#wc = wc;
		this.#send = send;
		this.#sh = shared;
		this.#stats = shared.stats;
	}

	/** The guest's bytes. Throws for a stream that cannot go on (a bad or too large frame): the caller ends it. */
	feed(bytes: Uint8Array): void {
		this.#frames.push(bytes);
		for (let f; (f = this.#frames.next()); ) {
			const { msg, bin } = f;
			// in order: hello and open wait for WebCodecs' answers, so later messages wait for them
			this.#chain = this.#chain.then(() => this.#handle(msg, bin)).catch((e) => {
				this.#sh.log(`[host] vdec: ${msg.op}: ${why(e)}`);
				this.#reply(msg.r, { err: why(e) });
			});
		}
	}

	close(): void {
		this.#closed = true;
		this.#reset();
		this.#closeDecoder();
	}

	#out(obj: object, bin?: Uint8Array): void {
		if (!this.#closed) this.#send(encodeFrame(obj, bin));
	}

	#reply(r: unknown, obj: object, bin?: Uint8Array): void {
		if (typeof r === "number" && r > 0) this.#out({ ...obj, r }, bin);
	}

	#drop(ts: unknown, why: string, fid?: number): void {
		this.#stats.drops++;
		this.#out(fid === undefined ? { ev: "drop", ts, why } : { ev: "drop", ts, fid, why });
	}

	async #handle(m: any, bin: Uint8Array): Promise<void> {
		switch (m.op) {
			case "hello": {
				if (m.version !== VERSION) return this.#reply(m.r, { err: `the host speaks protocol version ${VERSION}, the guest ${m.version}` });
				const s = await this.#sh.support();
				return this.#reply(m.r, { version: VERSION, codecs: s.codecs, hardware: s.hardware, draw: !!this.#sh.gpu?.video, gpuDraw: this.#sh.gpu && "videoDraw" in this.#sh.gpu ? VDEC_DRAW_LEVEL : 0, maxWidth: s.maxWidth, maxHeight: s.maxHeight });
			}
			case "open": {
				const c = m.codec as VdecCodec;
				if (!CODECS.includes(c)) return this.#reply(m.r, { err: `unknown codec ${m.codec}` });
				const s = await this.#sh.support();
				if (!s.codecs[c]) return this.#reply(m.r, { err: `WebCodecs does not decode ${c} here${s.error ? ` (${s.error})` : ""}` });
				// another open on the stream starts it again
				this.#reset();
				this.#closeDecoder();
				this.#params.clear();
				this.#lastConfig = null;
				this.#codec = c;
				const w = Number(m.width), h = Number(m.height);
				this.#hint = w > 0 && h > 0 && w <= 16384 && h <= 16384 ? { width: w, height: h } : { width: 0, height: 0 };
				return this.#reply(m.r, {});
			}
			case "au":
				return this.#au(m, bin);
			case "draw":
				return this.#reply(m.r, this.#draw(m));
			case "read": {
				const h = this.#take(m.fid);
				if (!h) return this.#reply(m.r, { err: `no frame ${m.fid}` });
				// not awaited: later messages do not wait for the copy
				frameToNv12(h.frame, this.#sh.log).then(({ data, width, height }) => {
					this.#stats.reads++;
					const { pitch, offsets } = nv12Layout(width, height);
					this.#reply(m.r, { format: "NV12", width, height, pitch, uvOffset: offsets[1] }, data);
				}, (e) => this.#reply(m.r, { err: why(e) }));
				return;
			}
			case "release":
				this.#take(m.fid)?.frame.close();
				return this.#reply(m.r, {});
			case "flush":
				this.#reset();
				return this.#reply(m.r, {});
			case "drain":
				return this.#drain(m.r);
			default:
				return this.#reply(m.r, { err: `unknown op: ${m.op}` });
		}
	}

	#au(m: any, bin: Uint8Array): void {
		this.#stats.aus++;
		const ts = m.ts;
		if (typeof ts !== "number" || !Number.isSafeInteger(ts)) return this.#drop(ts ?? null, "ts is not an integer");
		if (!this.#codec) return this.#drop(ts, "no open stream");
		const data = this.#cfgBytes.length ? concat([...this.#cfgBytes, bin]) : bin;
		let au: Au;
		try {
			au = this.#parse(this.#codec, data);
		} catch (e) {
			return this.#drop(ts, why(e));
		}
		if (!au.picture) {
			// parameter sets only: kept for the next access unit (FrameReader's bytes are not ours to keep)
			this.#cfgBytes.push(bin.slice());
			return this.#drop(ts, "config");
		}
		this.#cfgBytes = [];
		if (au.config) this.#lastConfig = au.config;
		if (!au.key && (this.#needKey || !this.#dec)) return this.#drop(ts, "before a key frame");
		if (au.key) {
			const cfg = au.config ?? this.#lastConfig ?? this.#fallback();
			const id = `${cfg.codec} ${cfg.width ?? 0}x${cfg.height ?? 0}`;
			if (!this.#dec || this.#configured !== id) {
				const err = this.#configure(cfg);
				if (err) {
					this.#error(`configure(${cfg.codec}): ${err}`);
					return this.#drop(ts, "decode error");
				}
				this.#configured = id;
			}
		}
		const dec = this.#dec!;
		const p: Pending = { ts, t0: now() };
		if (!au.hidden) {
			const q = this.#pending.get(ts);
			if (q) q.push(p);
			else this.#pending.set(ts, [p]);
		}
		try {
			dec.decode(new this.#wc.EncodedVideoChunk({ type: au.key ? "key" : "delta", timestamp: ts, data: au.data }));
		} catch (e) {
			this.#forget(p);
			return this.#drop(ts, why(e));
		}
		this.#needKey = false;
		// a frame the decoder keeps for reference but never shows: no `frame` will come for it
		if (au.hidden) this.#drop(ts, "hidden");
	}

	/** Where no SPS has come before a key frame: a configuration from the codec and the open's hints (the decoder may still find its way). */
	#fallback(): VdecConfig {
		const { width, height } = this.#hint;
		const size = width ? { width, height } : {};
		const codec = this.#codec === "hevc" ? hevcFallback(width, height) : PROBE[this.#codec!];
		this.#sh.log(`[host] vdec: a ${this.#codec} key frame with no parameter sets before it: configured as ${codec}`);
		return { codec, ...size };
	}

	#parse(codec: VdecCodec, d: Uint8Array): Au {
		if (codec === "avc" || codec === "hevc") return parseAnnexB(codec, d, this.#params, this.#hint, this.#sh.log);
		if (codec === "vp9") {
			const frames = vp9Frames(d);
			const key = frames[0]!.key;
			return { picture: true, key, hidden: !frames.some((f) => f.show), config: key ? vp9KeyConfig(d) : null, data: d };
		}
		const obus = av1Obus(d);
		let config: VdecConfig | null = null, picture = false, shown = false, keyFrame = false;
		for (const o of obus) {
			if (o.type === 1) config = av1SeqConfig(o.payload);
			else if (o.type === 3 || o.type === 6) {
				// the temporal unit's first frame: show_existing_frame 0, frame_type KEY_FRAME (0)
				if (!picture) keyFrame = o.payload.length > 0 && (o.payload[0]! & 0xe0) === 0;
				picture = true;
				if (av1Shown(o.payload)) shown = true;
			} else if (o.type === 4) picture = true;
		}
		// a sequence header and a key frame (some encoders repeat the sequence header on every frame)
		return { picture, key: !!config && keyFrame, hidden: picture && !shown, config, data: d };
	}

	/** The decoder (made where there is none) configured: null, or why not. */
	#configure(cfg: VdecConfig): string | null {
		if (!this.#dec || this.#dec.state === "closed") {
			const dec: VideoDecoderLike = new this.#wc.VideoDecoder({
				output: (f) => this.#output(dec, f),
				error: (e) => {
					if (dec === this.#dec) this.#error(`the decoder failed: ${why(e)}`);
				},
			});
			this.#dec = dec;
		}
		const size = cfg.width && cfg.height ? { codedWidth: cfg.width, codedHeight: cfg.height } : this.#hint.width ? { codedWidth: this.#hint.width, codedHeight: this.#hint.height } : {};
		try {
			this.#dec.configure({ codec: cfg.codec, ...size, hardwareAcceleration: "no-preference", optimizeForLatency: true });
		} catch (e) {
			this.#closeDecoder();
			return why(e);
		}
		return null;
	}

	/** The decoder failed (or could not be configured): the guest is told, what it had is dropped, the next key frame starts again. */
	#error(msg: string): void {
		this.#stats.errors++;
		this.#sh.log(`[host] vdec: ${msg}`);
		this.#out({ ev: "error", msg });
		for (const q of this.#pending.values()) for (const p of q) this.#drop(p.ts, "decode error");
		this.#pending.clear();
		this.#closeDecoder();
	}

	#output(dec: VideoDecoderLike, f: VideoFrameLike): void {
		const q = dec === this.#dec && !this.#closed ? this.#pending.get(f.timestamp) : undefined;
		const p = q?.shift();
		// a frame from before a flush, or of a decoder since replaced
		if (!p) return f.close();
		if (!q!.length) this.#pending.delete(f.timestamp);
		const st = this.#stats;
		st.frames++;
		this.#sh.latencySum += now() - p.t0;
		st.latencyMs = this.#sh.latencySum / st.frames;
		const fid = ++this.#sh.nextFid;
		this.#held.set(fid, { frame: f, ts: p.ts });
		this.#sh.owners.set(fid, this);
		st.held++;
		const r = f.visibleRect ?? { width: f.displayWidth, height: f.displayHeight };
		this.#out({ ev: "frame", ts: p.ts, fid, width: r.width, height: r.height, full: f.colorSpace?.fullRange === true });
		while (this.#held.size > FRAMES_MAX) {
			const [old, h] = this.#held.entries().next().value!;
			this.#take(old);
			h.frame.close();
			this.#drop(h.ts, "cap", old);
		}
	}

	#take(fid: unknown): { frame: VideoFrameLike; ts: number } | undefined {
		const h = this.#held.get(fid as number);
		if (h) {
			this.#held.delete(fid as number);
			this.#sh.owners.delete(fid as number);
			this.#stats.held--;
		}
		return h;
	}

	/** @internal A draw from the GPU command stream (gl-gpu.ts VDEC_DRAW_LEVEL): no answer, so errors are logged. */
	drawFromGpu(fid: number, res: number, width: number, height: number): void {
		const r = this.#draw({ fid, res, width, height }) as { err?: string };
		if (r.err && this.#stats.drawFails <= 5) this.#sh.log(`[host] vdec: draw of frame ${fid} into resource ${res}: ${r.err}`);
	}

	#draw(m: any): object {
		const h = this.#take(m.fid);
		if (!h) return { err: `no frame ${m.fid}` };
		const f = h.frame;
		try {
			const gpu = this.#sh.gpu;
			if (!gpu?.video) return { err: "the host cannot draw frames (no virtio-gpu device with 3D)" };
			// the picture top left, cropped to the box (texSubImage2D takes the frame at its display size)
			const w = Math.min(Number(m.width) || 0, f.displayWidth), hh = Math.min(Number(m.height) || 0, f.displayHeight);
			if (!(w > 0 && hh > 0)) return { err: `an empty box ${m.width}x${m.height}` };
			const err = gpu.video(Number(m.res), f, w, hh);
			if (err) {
				this.#stats.drawFails++;
				return { err };
			}
			this.#stats.draws++;
			return {};
		} finally {
			f.close();
		}
	}

	/** Every input's notice, then the reply; the next access unit must be a key frame (WebCodecs asks for one after flush()). */
	#drain(r: unknown): void {
		const dec = this.#dec;
		const inputs = [...this.#pending.values()].flat();
		const done = () => {
			// inputs that gave no frame (and were not dropped by a flush or an error meanwhile)
			for (const p of inputs) if (this.#forget(p)) this.#drop(p.ts, "no picture");
			this.#reply(r, {});
		};
		this.#needKey = true;
		if (!dec || dec.state !== "configured") return done();
		dec.flush().then(done, done);
	}

	#forget(p: Pending): boolean {
		const q = this.#pending.get(p.ts);
		const i = q ? q.indexOf(p) : -1;
		if (i < 0) return false;
		q!.splice(i, 1);
		if (!q!.length) this.#pending.delete(p.ts);
		return true;
	}

	/** flush: the decoder reset (inputs dropped without notices), the frames held closed, a key frame next. */
	#reset(): void {
		const dec = this.#dec;
		if (dec && dec.state === "configured") {
			try {
				dec.reset?.();
			} catch {}
		}
		this.#configured = null;
		this.#needKey = true;
		this.#pending.clear();
		this.#cfgBytes = [];
		for (const fid of [...this.#held.keys()]) this.#take(fid)!.frame.close();
	}

	#closeDecoder(): void {
		const dec = this.#dec;
		this.#dec = null;
		this.#configured = null;
		this.#needKey = true;
		if (dec && dec.state !== "closed") {
			try {
				dec.close();
			} catch {}
		}
	}
}

let supportProbe: Promise<VdecSupport> | undefined;
/** the VideoDecoder the answer is of (tests replace it) */
let supportOf: unknown;

/**
 * What this thread's WebCodecs decodes for a guest (asked once): per codec, isConfigSupported at 1080p,
 * and for avc and hevc a test key frame decoded as a guest's stream comes. A page can ask before it boots,
 * to tell the guest which decoders to list.
 */
export function vdecSupport(log: (msg: string) => void = () => {}): Promise<VdecSupport> {
	const now = webCodecs()?.VideoDecoder;
	if (supportOf !== now) supportProbe = undefined;
	supportOf = now;
	supportProbe ??= (async () => {
			const none = () => Object.fromEntries(CODECS.map((c) => [c, false])) as Record<VdecCodec, boolean>;
			const wc = webCodecs();
			if (!wc) return { codecs: none(), hardware: none(), maxWidth: 0, maxHeight: 0, error: "no VideoDecoder" };
			const ask = (codec: string, w: number, h: number, hw: string) =>
				wc.VideoDecoder.isConfigSupported({ codec, codedWidth: w, codedHeight: h, hardwareAcceleration: hw }).then((s) => !!s.supported, () => false);
			const res = await Promise.all(CODECS.map((c) => Promise.all([ask(PROBE[c], 1920, 1080, "no-preference"), ask(PROBE[c], 3840, 2160, "no-preference"), ask(PROBE[c], 1920, 1080, "prefer-hardware")])));
			const codecs = none(), hardware = none();
			CODECS.forEach((c, i) => ((codecs[c] = res[i]![0]), (hardware[c] = res[i]![2])));
			// isConfigSupported says what the browser thinks it decodes; a key frame decoded says it does, the
			// way the guest's stream comes (Annex B, no description). A codec that fails here is not offered,
			// so the guest keeps its own decoder for it.
			for (const c of ["avc", "hevc"] as const) {
				if (!codecs[c]) continue;
				const err = await tryDecode(wc, c, log);
				if (err) {
					codecs[c] = hardware[c] = false;
					log(`[host] vdec: ${c} is not offered: a test frame did not decode (${err})`);
				}
			}
			const offered = res.filter((r) => r[0]), big = offered.length > 0 && offered.every((r) => r[1]);
			log(`[host] vdec: WebCodecs decodes ${CODECS.filter((c) => codecs[c]).map((c) => c + (hardware[c] ? " (hardware offered)" : "")).join(", ") || "none of avc, hevc, vp9, av1"}${big ? " up to 4K" : " up to 1080p"}`);
			return { codecs, hardware, maxWidth: big ? 4096 : 1920, maxHeight: big ? 4096 : 1088, error: null };
		})();
	return supportProbe;
}

/** The guest's video decoder: vsock port 1026 served on this thread (vm.vdec). */
export class VdecHost {
	/** Resolves once the host listens. */
	readonly ready: Promise<string>;
	#log: (msg: string) => void;
	#listener: VsockListener | undefined;
	#conns = new Set<VsockConnection>();
	#shared: Shared;
	#down = false;

	/** @internal Use createKernel({ vdec: true }). */
	constructor(vsock: Vsock, log: (msg: string) => void, gpu?: VaGpu) {
		this.#log = log;
		this.#shared = {
			stats: { streams: 0, opened: 0, bytesIn: 0, bytesOut: 0, aus: 0, frames: 0, held: 0, draws: 0, drawFails: 0, reads: 0, drops: 0, errors: 0, latencyMs: 0 },
			latencySum: 0,
			nextFid: 0,
			owners: new Map(),
			gpu,
			support: () => this.support(),
			log,
		};
		// draws in the guest's GPU command stream (docs/vdec.md "Drawing in the command stream")
		if (gpu && "videoDraw" in gpu) gpu.videoDraw = (res, fid, w, h) => this.#shared.owners.get(fid)?.drawFromGpu(fid, res, w, h);
		this.#listener = vsock.listen(VDEC_PORT, (conn) => this.#serve(conn));
		const what = `WebCodecs VideoDecoder on vsock port ${VDEC_PORT}; ${gpu?.video ? "frames drawn into virtio-gpu resources" : "readback only (no virtio-gpu device with 3D)"}`;
		log(`[host] vdec: ${what}`);
		this.ready = Promise.resolve(what);
	}

	/** Streams, access units, frames, draws, reads, drops, errors, decode latency. */
	get stats(): VdecStats {
		return { ...this.#shared.stats };
	}

	/** What WebCodecs decodes here (asked once, on the guest's first hello or open, or now). */
	support(): Promise<VdecSupport> {
		return vdecSupport(this.#log);
	}

	#serve(conn: VsockConnection): void {
		const wc = webCodecs();
		if (this.#down || !wc) {
			conn.reset();
			return;
		}
		const stats = this.#shared.stats;
		this.#conns.add(conn);
		stats.streams++;
		stats.opened++;
		const writer = conn.writable.getWriter();
		let broken = false;
		const fail = (what: string, e: unknown) => {
			if (broken) return;
			broken = true;
			if (!this.#down) this.#log(`[host] vdec: ${what}: ${why(e)}`);
			conn.reset();
		};
		const send = (bytes: Uint8Array) => {
			stats.bytesOut += bytes.length;
			writer.write(bytes).catch((e) => fail("a write to the guest failed", e));
		};
		const session = new VdecSession(wc, send, this.#shared);
		const run = async () => {
			const reader = conn.readable.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				stats.bytesIn += value.length;
				session.feed(value);
			}
		};
		run()
			.catch((e) => fail("the stream ended", e))
			.finally(() => {
				session.close();
				if (!broken) writer.close().catch(() => {});
				this.#conns.delete(conn);
				stats.streams--;
			});
	}

	/** @internal The kernel exited. */
	shutdown(): void {
		this.#down = true;
		this.#listener?.close();
		for (const c of this.#conns) c.reset();
	}
}
