// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for virtio-gpu 3D's device side (core/gl-gpu.ts,
// VirglGpuBackend) against a fake renderer link: a dumb-buffer KMS client
// leaves the renderer unloaded, the contexts made before it loads are made
// first when it does, what blocks a snapshot (3D
// resources, contexts that submitted commands; not a context that only had
// buffers attached, as a Wayland relay's), and how a restored device makes
// such a context again in the renderer when a command first names it. And
// the renderer side (GpuRenderer) against fake renderer cores: a lost
// WebGL2 context, the stale ids it leaves, a new renderer for the next new
// GL context, twice, and without `renew` a final loss; video() (a
// VideoFrame drawn into a resource's texture) and the state it restores.
//
//   node --test test/gl-gpu.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { GpuRenderer, VDEC_DRAW_LEVEL, VIRGL_CAPSETS, VirglGpuBackend, type GpuLink, type GpuRendererCore, type GpuRequest } from "../js/core/gl-gpu.ts";
import { GPU_CMD, GPU_RESP, type GpuBackendContext } from "../js/core/virtio-gpu.ts";

function fakeLink(formats = new Uint32Array(512)) {
	const sent: GpuRequest[] = [];
	const starts: number[] = [];
	const link: GpuLink = {
		init: Promise.resolve({ capsets: [], formats }),
		start() {
			starts.push(sent.length);
		},
		call(req) {
			sent.push(req);
			return { code: 0 };
		},
		post(req) {
			sent.push(req);
		},
		reset() {},
	};
	return { link, sent, starts };
}

const ctx: GpuBackendContext = { memory: () => new WebAssembly.Memory({ initial: 1 }), backing: () => null };

/** A command: header (type, ctx_id) and then little-endian words. */
function cmd(type: number, ctxId: number, words: number[] = []): Uint8Array {
	const b = new Uint8Array(24 + 4 * Math.max(words.length, 18));
	const dv = new DataView(b.buffer);
	dv.setUint32(0, type, true);
	dv.setUint32(16, ctxId, true);
	words.forEach((w, i) => dv.setUint32(24 + 4 * i, w, true));
	return b;
}

/** SUBMIT_3D of context `ctxId` with the virgl command words `words`. */
const submit = (ctxId: number, words: number[]) => cmd(GPU_CMD.SUBMIT_3D, ctxId, [4 * words.length, 0, ...words]);
/** virgl CREATE_OBJECT of a surface `handle` on resource `res` (the GPU may draw into it). */
const surface = (handle: number, res: number) => [1 | (8 << 8) | (5 << 16), handle, res, 2, 0, 0];

/** RESOURCE_CREATE_3D of a 64x64 B8G8R8X8 texture. */
const create3d = (id: number) => cmd(GPU_CMD.RESOURCE_CREATE_3D, 0, [id, 2, 2, 2 | 8, 64, 64, 1, 1, 0, 0, 0]);
const sentAs = (sent: GpuRequest[]) => sent.map((r) => {
	const dv = new DataView(r.cmd.buffer, r.cmd.byteOffset);
	return `${dv.getUint32(0, true).toString(16)}:${dv.getUint32(16, true)}`;
});

async function backend() {
	const { link, sent, starts } = fakeLink();
	const b = new VirglGpuBackend(link);
	await link.init;
	return { b, sent, starts };
}

test("a dumb-buffer KMS client does not load the renderer", async () => {
	const { b, sent, starts } = await backend();
	// what the driver sends for kms-dumb with virgl on: its DRM file's context
	// at the first dumb buffer (resource 2, a 2D one), the scanout off, the exit
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [2]), ctx);
	b.command(cmd(GPU_CMD.SET_SCANOUT, 0, [0, 0, 0, 0, 0, 0]), ctx);
	b.command(cmd(GPU_CMD.CTX_DETACH_RESOURCE, 1, [2]), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 1), ctx);
	// a context from before a restore, used for dumb buffers only
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 7, [3]), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 7), ctx);
	assert.deepEqual(starts, []);
	assert.deepEqual(sentAs(sent), []);
	assert.equal(b.blocker(), "");
});

test("contexts made before the renderer loads are made there first when it does", async () => {
	const { b, sent, starts } = await backend();
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [2]), ctx);
	b.command(cmd(GPU_CMD.CTX_CREATE, 3), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 3), ctx);
	// a GL client (another file): its context, then the first 3D resource
	b.command(cmd(GPU_CMD.CTX_CREATE, 4), ctx);
	assert.deepEqual(starts, []);
	b.command(create3d(9), ctx);
	assert.deepEqual(starts, [0]);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 4, [9]), ctx);
	b.command(cmd(GPU_CMD.SUBMIT_3D, 4, [0, 0]), ctx);
	assert.deepEqual(sentAs(sent), ["200:1", "200:4", "204:0", "202:4", "207:4"]);
	// the held CTX_CREATE as the guest sent it (its debug name)
	assert.equal(sent[0]!.cmd.length, cmd(GPU_CMD.CTX_CREATE, 1).length);
	// once loaded, contexts go to the renderer as they come
	b.command(cmd(GPU_CMD.CTX_CREATE, 5), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 1), ctx);
	assert.deepEqual(sentAs(sent).slice(5), ["200:5", "201:1"]);
	assert.equal(b.blocker(), "virtio-gpu resources");
});

test("a context that only had buffers attached does not block a snapshot", async () => {
	const { b } = await backend();
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	assert.equal(b.blocker(), "");
	b.command(create3d(5), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [5]), ctx);
	assert.equal(b.blocker(), "virtio-gpu resources");
	b.command(cmd(GPU_CMD.CTX_DETACH_RESOURCE, 1, [5]), ctx);
	b.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [5]), ctx);
	assert.equal(b.blocker(), "");
});

test("a context that submitted blocks a snapshot until it is destroyed", async () => {
	const { b } = await backend();
	b.command(cmd(GPU_CMD.CTX_CREATE, 2), ctx);
	b.command(cmd(GPU_CMD.SUBMIT_3D, 2, [0, 0]), ctx);
	assert.equal(b.blocker(), "virtio-gpu contexts");
	b.command(cmd(GPU_CMD.CTX_DESTROY, 2), ctx);
	assert.equal(b.blocker(), "");
});

test("a restored device makes a context from before the restore again, once", async () => {
	const { b, sent } = await backend();
	// the guest's kernel still has context 7 (made before the snapshot); a
	// new client's buffer is imported by its file
	b.command(create3d(9), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 7, [9]), ctx);
	b.command(cmd(GPU_CMD.CTX_DETACH_RESOURCE, 7, [9]), ctx);
	assert.deepEqual(sentAs(sent), ["204:0", "200:7", "202:7", "203:7"]);
	const made = sent[1]!.cmd;
	assert.equal(made.length, 24 + 72);
	// a context this side saw made is not made twice
	b.command(cmd(GPU_CMD.CTX_CREATE, 8), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 8, [9]), ctx);
	assert.deepEqual(sentAs(sent).slice(4), ["200:8", "202:8"]);
	b.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [9]), ctx);
	assert.equal(b.blocker(), "");
});

/** A renderer core whose module records the commands it runs and whose context can be lost. */
function fakeCore(name: string) {
	const canvas = new EventTarget();
	let lost = false;
	const ran: string[] = [];
	const gpu = {
		buffer: (n: number) => new Uint8Array(n),
		command(c: Uint8Array) {
			const dv = new DataView(c.buffer, c.byteOffset);
			const type = dv.getUint32(0, true);
			ran.push(`${type.toString(16)}:${dv.getUint32(16, true)}${type === GPU_CMD.RESOURCE_CREATE_3D || type === GPU_CMD.RESOURCE_UNREF ? `/${dv.getUint32(24, true)}` : ""}`);
			return 0;
		},
		capset: (id: number) => {
			const c = VIRGL_CAPSETS.find((x) => x.id === id)!;
			return { version: c.version, data: new Uint8Array(c.size) };
		},
		format: () => 0x40101,
		fence: () => 1,
		fencesDone: () => 1,
		info: () => null,
		present: () => 0,
		read: () => null,
	};
	const core = { gpu, gl: { canvas, isContextLost: () => lost } } as unknown as GpuRendererCore;
	return {
		core, ran, name,
		lose() {
			lost = true;
			canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
		},
	};
}

/** Send a command as the device side would: fenced ones by call(), the others by post(). */
async function send(r: GpuRenderer, c: Uint8Array, fenced = false): Promise<number> {
	if (fenced) new DataView(c.buffer).setUint32(4, 1, true);
	if (!fenced) {
		r.post({ cmd: c });
		return 0;
	}
	return (await r.call({ cmd: c })).code;
}

test("a lost WebGL2 context: stale ids fail, the next new GL context gets a new renderer, twice", async () => {
	const cores = [fakeCore("first"), fakeCore("second"), fakeCore("third")];
	let next = 1;
	const lines: string[] = [];
	const r = new GpuRenderer(async () => cores[0]!.core, { renew: async () => cores[next++]!.core, log: (s) => lines.push(s) });
	r.start();
	await r.init;
	const [a, b, c] = cores as [ReturnType<typeof fakeCore>, ReturnType<typeof fakeCore>, ReturnType<typeof fakeCore>];
	// a GL program (context 1, resource 5, submitted) and a relay's context 2 (never submitted)
	await send(r, cmd(GPU_CMD.CTX_CREATE, 1));
	await send(r, cmd(GPU_CMD.CTX_CREATE, 2));
	await send(r, create3d(5));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 1, [0]), true), 0);
	a.lose();
	assert.equal(r.stats.contextLost, true);
	assert.equal(r.stats.losses, 1);
	// while lost: everything fails at once, but destroy, unref, detach
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 1, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(await send(r, cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, [0, 0, 0, 1, 1, 1, 0, 0, 5]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(await send(r, cmd(GPU_CMD.CTX_DETACH_RESOURCE, 1, [5]), true), 0);
	assert.equal(r.image(5), null);
	assert.equal(r.texture(5), null);
	const ranBefore = a.ran.length;
	// a new program: its context makes a new renderer; the commands after it wait for it
	await send(r, cmd(GPU_CMD.CTX_CREATE, 3));
	await send(r, create3d(6));
	const submit = send(r, cmd(GPU_CMD.SUBMIT_3D, 3, [0]), true);
	assert.equal(await submit, 0);
	assert.equal(a.ran.length, ranBefore, "no call into the lost renderer");
	assert.equal(r.stats.contextLost, false);
	assert.equal(r.stats.renewals, 1);
	// the relay's context is made again first, then the new program's commands
	assert.deepEqual(b.ran, ["200:2", "200:3", "204:0/6", "207:3"]);
	// the old program: its context and resource are stale
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 1, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(await send(r, cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 3, [0, 0, 0, 1, 1, 1, 0, 0, 5]), true), GPU_RESP.ERR_UNSPEC);
	assert.match(r.stats.lastError, /lost: restart the program/);
	// ... and dropped where nothing is left to do
	assert.equal(await send(r, cmd(GPU_CMD.RESOURCE_UNREF, 0, [5]), true), 0);
	assert.equal(await send(r, cmd(GPU_CMD.CTX_DESTROY, 1), true), 0);
	assert.deepEqual(b.ran.slice(4), [], "stale ids never reach the new renderer");
	// the relay's context attaches a new client's buffer in the new renderer
	assert.equal(await send(r, cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 2, [6]), true), 0);
	assert.deepEqual(b.ran.slice(4), ["202:2"]);
	// a second loss and a second new renderer
	b.lose();
	assert.equal(r.stats.losses, 2);
	await send(r, cmd(GPU_CMD.CTX_CREATE, 4));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 4, [0]), true), 0);
	assert.equal(r.stats.renewals, 2);
	// context 2 never submitted: made again; 3 submitted: stale
	assert.deepEqual(c.ran, ["200:2", "200:4", "207:4"]);
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 3, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.ok(lines.some((l) => /next GL program gets a new renderer/.test(l)));
});

test("without renew a lost WebGL2 context is final", async () => {
	const a = fakeCore("only");
	const r = new GpuRenderer(async () => a.core);
	r.start();
	await r.init;
	await send(r, cmd(GPU_CMD.CTX_CREATE, 1));
	a.lose();
	await send(r, cmd(GPU_CMD.CTX_CREATE, 2));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 2, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(r.stats.contextLost, true);
	assert.equal(r.stats.renewals, 0);
	assert.deepEqual(a.ran, ["200:1"]);
});

test("a new renderer that cannot be made: the new context fails too, and nothing waits", async () => {
	const a = fakeCore("only");
	let tries = 0;
	const r = new GpuRenderer(async () => a.core, { renew: async () => { tries++; throw new Error("no WebGL2 context"); } });
	r.start();
	await r.init;
	a.lose();
	await send(r, cmd(GPU_CMD.CTX_CREATE, 2));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 2, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(tries, 1);
	assert.match(r.stats.lastError, /no new renderer could be made: no WebGL2 context/);
	// within a second the next context does not try again
	await send(r, cmd(GPU_CMD.CTX_CREATE, 3));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 3, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(tries, 1);
	assert.equal(r.stats.contextLost, true);
});

test("video(): a frame drawn into a resource's texture with the context's state restored; refusals and GL errors say why", async () => {
	const G = { TEXTURE_2D: 0xde1, TEXTURE_BINDING_2D: 0x8069, PIXEL_UNPACK_BUFFER: 0x88ec, PIXEL_UNPACK_BUFFER_BINDING: 0x88ef, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, NONE: 0,
		UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241, UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243, UNPACK_ROW_LENGTH: 0xcf2, UNPACK_SKIP_PIXELS: 0xcf4, UNPACK_SKIP_ROWS: 0xcf3, UNPACK_ALIGNMENT: 0xcf5 };
	// a guest's state left as vrend might leave it
	const state = new Map<number, unknown>([[G.UNPACK_FLIP_Y_WEBGL, false], [G.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true], [G.UNPACK_COLORSPACE_CONVERSION_WEBGL, 0x9244], [G.UNPACK_ROW_LENGTH, 77], [G.UNPACK_SKIP_PIXELS, 3], [G.UNPACK_SKIP_ROWS, 2], [G.UNPACK_ALIGNMENT, 1], [G.TEXTURE_BINDING_2D, "guest-tex"], [G.PIXEL_UNPACK_BUFFER_BINDING, "guest-pbo"]]);
	const before = new Map(state);
	const calls: unknown[][] = [];
	let error = 0, throws: Error | null = null;
	const gl = {
		...G, canvas: new EventTarget(), isContextLost: () => false,
		getParameter: (k: number) => state.get(k),
		pixelStorei: (k: number, v: unknown) => void state.set(k, v),
		bindTexture: (_t: number, x: unknown) => void state.set(G.TEXTURE_BINDING_2D, x),
		bindBuffer: (_t: number, x: unknown) => void state.set(G.PIXEL_UNPACK_BUFFER_BINDING, x),
		texSubImage2D: (...a: unknown[]) => {
			if (throws) throw throws;
			calls.push([...a.slice(0, 8), state.get(G.TEXTURE_BINDING_2D), state.get(G.PIXEL_UNPACK_BUFFER_BINDING), state.get(G.UNPACK_FLIP_Y_WEBGL), state.get(G.UNPACK_PREMULTIPLY_ALPHA_WEBGL), state.get(G.UNPACK_COLORSPACE_CONVERSION_WEBGL), state.get(G.UNPACK_ROW_LENGTH)]);
		},
		getError: () => {
			const e = error;
			error = 0;
			return e;
		},
	};
	const infos: Record<number, { texture: unknown; width: number; height: number; format: number; yTop: boolean }> = {
		5: { texture: "tex5", width: 64, height: 48, format: 2, yTop: false },
		6: { texture: "tex6", width: 64, height: 48, format: 134, yTop: true },
		7: { texture: "tex7", width: 64, height: 48, format: 64, yTop: false },
	};
	const core = { gpu: { ...fakeCore("v").core.gpu, info: (r: number) => infos[r] ?? null }, gl } as unknown as GpuRendererCore;
	const r = new GpuRenderer(async () => core);
	r.start();
	await r.init;
	const frame = { tag: "frame" };
	// B8G8R8X8: top left, cropped to the texture (a 1088-row frame into 1080 rows, here 50 into 48)
	assert.equal(r.video(5, frame, 64, 50), null);
	assert.deepEqual(calls.pop(), [G.TEXTURE_2D, 0, 0, 0, 64, 48, G.RGBA, G.UNSIGNED_BYTE, "tex5", null, false, false, G.NONE, 0]);
	assert.deepEqual(state, before, "the guest's state restored");
	// R8G8B8X8, Y_0_TOP: flipped, at the bottom rows of the texture
	assert.equal(r.video(6, frame, 60, 40), null);
	assert.deepEqual(calls.pop()!.slice(0, 6), [G.TEXTURE_2D, 0, 0, 8, 60, 40]);
	assert.equal(calls.length, 0);
	// a format not held as RGBA8, an unknown resource
	assert.match(r.video(7, frame, 64, 48)!, /format 64/);
	assert.match(r.video(9, frame, 64, 48)!, /no such texture/);
	// a GL error (cleared) and a throw: reported, the state still restored
	error = 0x502;
	assert.match(r.video(5, frame, 64, 48)!, /GL error 0x502/);
	assert.equal(gl.getError(), 0);
	throws = Object.assign(new TypeError("Overload resolution failed."), { name: "TypeError" });
	assert.match(r.video(5, frame, 64, 48)!, /texSubImage2D: TypeError/);
	assert.deepEqual(state, before);
});

test("a transfer box outside its resource is fitted: one over-wide row is the resource's rows, anything else is cut", async () => {
	const formats = new Uint32Array(512);
	formats[64] = 1 | (1 << 8) | (1 << 16); // 1x1 blocks, 1 byte: R8
	const { link, sent } = fakeLink(formats);
	const b = new VirglGpuBackend(link);
	await link.init;
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	// a gralloc BLOB buffer: a 4096x512 R8 texture
	b.command(cmd(GPU_CMD.RESOURCE_CREATE_3D, 0, [7, 2, 64, 2 | 8, 4096, 512, 1, 1, 0, 0, 0]), ctx);
	const box = (x: number, y: number, w: number, h: number) => cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, [x, y, 0, w, h, 1, 0, 0, 7]);
	const sentBox = () => {
		const r = sent[sent.length - 1]!;
		const dv = new DataView(r.cmd.buffer, r.cmd.byteOffset);
		return { w: dv.getUint32(36, true), h: dv.getUint32(40, true), len: r.data?.length };
	};
	// the size in bytes as a width, one row high
	await b.command(box(0, 0, 4096 * 512, 1), ctx);
	assert.deepEqual(sentBox(), { w: 4096, h: 512, len: 4096 * 512 });
	await b.command(box(0, 0, 4096 * 3, 1), ctx);
	assert.deepEqual(sentBox(), { w: 4096, h: 3, len: 4096 * 3 });
	// a box that sticks out is cut
	await b.command(box(4000, 500, 200, 40), ctx);
	assert.deepEqual(sentBox(), { w: 96, h: 12, len: 96 * 12 });
	// one inside is left alone; one with nothing inside is not sent
	await b.command(box(10, 20, 30, 40), ctx);
	assert.deepEqual(sentBox(), { w: 30, h: 40, len: 30 * 40 });
	const n = sent.length;
	assert.equal(new DataView((await b.command(box(5000, 0, 10, 10), ctx))!.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);
	assert.equal(sent.length, n);
});

test("an over-wide row whose size is not a multiple of the width also sends its last partial row, from the right bytes", async () => {
	const formats = new Uint32Array(512);
	formats[64] = 1 | (1 << 8) | (1 << 16); // R8
	const { link, sent } = fakeLink(formats);
	const b = new VirglGpuBackend(link);
	await link.init;
	// guest memory with a byte pattern, and a 1,000,000-byte buffer at 4096 in it as the backing
	const memory = new WebAssembly.Memory({ initial: 32 });
	const mem = new Uint8Array(memory.buffer);
	for (let i = 0; i < mem.length; i++) mem[i] = (i * 7 + (i >> 8)) & 0xff;
	const big: GpuBackendContext = { memory: () => memory, backing: () => null };
	const BASE = 4096, SIZE = 1_000_000;
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), big);
	b.command(cmd(GPU_CMD.RESOURCE_CREATE_3D, 0, [7, 2, 64, 2 | 8, 4096, 512, 1, 1, 0, 0, 0]), big);
	b.command(cmd(GPU_CMD.RESOURCE_ATTACH_BACKING, 0, [7, 1, BASE, 0, SIZE, 0]), big);
	const fields = (r: GpuRequest) => {
		const dv = new DataView(r.cmd.buffer, r.cmd.byteOffset);
		return { x: dv.getUint32(24, true), y: dv.getUint32(28, true), w: dv.getUint32(36, true), h: dv.getUint32(40, true), off: dv.getBigUint64(48, true), stride: dv.getUint32(64, true) };
	};
	const n = sent.length;
	const r = await b.command(cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, [0, 0, 0, SIZE, 1, 1, 0, 0, 7]), big);
	assert.equal(new DataView(r!.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);
	// 244 full rows and then 576 bytes (1,000,000 = 244 * 4096 + 576) as a row of their own
	assert.equal(sent.length - n, 2);
	const [rows, tail] = [sent[n]!, sent[n + 1]!];
	assert.deepEqual(fields(rows), { x: 0, y: 0, w: 4096, h: 244, off: 0n, stride: 4096 });
	assert.deepEqual(fields(tail), { x: 0, y: 244, w: 576, h: 1, off: 0n, stride: 576 });
	assert.deepEqual(rows.data, mem.subarray(BASE, BASE + 244 * 4096));
	assert.deepEqual(tail.data, mem.subarray(BASE + 244 * 4096, BASE + SIZE));
	// from the host (a readback): the tail's bytes land in the backing after the rows' and nothing else is touched.
	// The resource is made a render target first, so the readback is the renderer's (not answered here).
	b.command(submit(1, surface(1, 7)), big);
	const back = new Uint8Array(SIZE).map((_, i) => (i * 13 + 5) & 0xff);
	const before = mem.slice();
	let k = 0;
	link.call = (req) => {
		sent.push(req);
		const f = fields(req);
		const len = f.w * f.h;
		return { code: 0, data: back.subarray(k, k += len) };
	};
	await b.command(cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, [0, 0, 0, SIZE, 1, 1, 0, 0, 7]), big);
	assert.deepEqual(mem.subarray(BASE, BASE + SIZE), back);
	assert.deepEqual(mem.subarray(0, BASE), before.subarray(0, BASE));
	assert.deepEqual(mem.subarray(BASE + SIZE), before.subarray(BASE + SIZE));
	// a size that is a multiple of the width has no tail; one past the resource's last row drops the rest
	const m = sent.length;
	await b.command(cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, [0, 0, 0, 4096 * 5, 1, 1, 0, 0, 7]), big);
	assert.equal(sent.length - m, 1);
	await b.command(cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, [0, 0, 0, 4096 * 512 + 100, 1, 1, 0, 0, 7]), big);
	assert.equal(sent.length - m, 2);
	assert.deepEqual(fields(sent[m + 1]!), { x: 0, y: 0, w: 4096, h: 512, off: 0n, stride: 4096 });
});

test("a readback of a resource the GPU never writes is answered here, and leaves the guest's newer bytes alone", async () => {
	const formats = new Uint32Array(512);
	formats[2] = 1 | (1 << 8) | (4 << 16); // 4 bytes per pixel
	const { link, sent } = fakeLink(formats);
	const b = new VirglGpuBackend(link);
	await link.init;
	const memory = new WebAssembly.Memory({ initial: 2 });
	const mem = new Uint8Array(memory.buffer);
	const c: GpuBackendContext = { memory: () => memory, backing: () => null };
	const BASE = 4096, SIZE = 64 * 64 * 4;
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), c);
	b.command(create3d(9), c);
	b.command(cmd(GPU_CMD.RESOURCE_ATTACH_BACKING, 0, [9, 1, BASE, 0, SIZE, 0]), c);
	const whole = [0, 0, 0, 64, 64, 1, 0, 0, 9];
	for (let i = 0; i < SIZE; i++) mem[BASE + i] = (i * 5) & 0xff;
	// a fenced upload is answered at once (not left waiting for the renderer)
	const fenced = cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, whole);
	new DataView(fenced.buffer).setUint32(4, 1, true);
	const r = b.command(fenced, c);
	assert.ok(!(r instanceof Promise), "answered now");
	// the guest writes the pages again (another process, its upload still queued) before a readback
	for (let i = 0; i < SIZE; i++) mem[BASE + i] = (i * 7 + 1) & 0xff;
	const newer = mem.slice(BASE, BASE + SIZE);
	let calls = 0;
	link.call = (req) => { calls++; sent.push(req); return { code: 0, data: new Uint8Array(SIZE).fill(0xee) }; };
	const back = b.command(cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, whole), c);
	assert.ok(!(back instanceof Promise), "answered now");
	assert.equal(calls, 0, "no renderer readback");
	assert.ok(mem.slice(BASE, BASE + SIZE).every((v, i) => v === newer[i]), "the guest's newer bytes are kept");
	assert.equal(b.shadowStats.hits, 1);
	// once the GPU may draw into it (a surface), readbacks go to the renderer, and their bytes land
	b.command(submit(1, surface(3, 9)), c);
	await b.command(cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, whole), c);
	assert.equal(calls, 1, "a render target is read back from the renderer");
	assert.ok(mem.slice(BASE, BASE + SIZE).every((v) => v === 0xee), "the renderer's bytes");
	b.command(cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, whole), c);
	await b.command(cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, whole), c);
	assert.equal(calls, 2, "and from then on");
});

test("a TRANSFER_TO_HOST_3D at VDEC_DRAW_LEVEL is a decoded frame's draw: posted as it is, and the resource is GPU-written from then on", async () => {
	const formats = new Uint32Array(512);
	formats[2] = 1 | (1 << 8) | (4 << 16);
	const { link, sent } = fakeLink(formats);
	const b = new VirglGpuBackend(link);
	await link.init;
	const memory = new WebAssembly.Memory({ initial: 2 });
	const c: GpuBackendContext = { memory: () => memory, backing: () => null };
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), c);
	b.command(create3d(9), c);
	b.command(cmd(GPU_CMD.RESOURCE_ATTACH_BACKING, 0, [9, 1, 4096, 0, 64 * 64 * 4, 0]), c);
	const n = sent.length;
	// box 0,0 32x24, offset = the frame id 77, level = VDEC_DRAW_LEVEL
	const draw = cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, [0, 0, 0, 32, 24, 1, 77, 0, 9, VDEC_DRAW_LEVEL]);
	const r = b.command(draw, c);
	assert.ok(!(r instanceof Promise), "answered now");
	assert.equal(sent.length - n, 1, "posted once");
	const p = new DataView(sent[n]!.cmd.buffer, sent[n]!.cmd.byteOffset);
	assert.equal(p.getUint32(24 + 36, true), VDEC_DRAW_LEVEL);
	assert.equal(p.getBigUint64(24 + 24, true), 77n);
	assert.equal(sent[n]!.data, undefined, "no pixels from the guest");
	let calls = 0;
	link.call = () => { calls++; return { code: 0, data: new Uint8Array(64 * 64 * 4) }; };
	await b.command(cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, [0, 0, 0, 64, 64, 1, 0, 0, 9]), c);
	assert.equal(calls, 1, "its readbacks are the renderer's");
});

test("blits, copies, shader images and buffers mark their destinations; a command not followed sends every readback to the renderer", async () => {
	const formats = new Uint32Array(512);
	formats[2] = 1 | (1 << 8) | (4 << 16);
	const { link } = fakeLink(formats);
	const b = new VirglGpuBackend(link);
	await link.init;
	const memory = new WebAssembly.Memory({ initial: 2 });
	const c: GpuBackendContext = { memory: () => memory, backing: () => null };
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), c);
	for (const id of [11, 12, 13, 14, 15]) {
		b.command(create3d(id), c);
		b.command(cmd(GPU_CMD.RESOURCE_ATTACH_BACKING, 0, [id, 1, 4096, 0, 64 * 64 * 4, 0]), c);
	}
	let calls = 0;
	link.call = () => { calls++; return { code: 0, data: new Uint8Array(64 * 64 * 4) }; };
	const whole = (id: number) => [0, 0, 0, 64, 64, 1, 0, 0, id];
	const readsHere = async (id: number) => {
		b.command(cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 1, whole(id)), c);
		const before = calls;
		await b.command(cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, whole(id)), c);
		return calls === before;
	};
	const blit = [16 | (21 << 16), 0, 0, 0, 11, 0, 2, 0, 0, 0, 64, 64, 1, 12, 0, 2, 0, 0, 0, 64, 64, 1];
	const copy = [17 | (13 << 16), 13, 0, 0, 0, 0, 11, 0, 0, 0, 0, 64, 64, 1];
	const images = [36 | (7 << 16), 1, 0, 2, 0, 0, 0, 14];
	b.command(submit(1, [...blit, ...copy, ...images]), c);
	assert.equal(await readsHere(12), true, "a blit's source is still answered here");
	for (const id of [11, 13, 14]) assert.equal(await readsHere(id), false, `resource ${id} is written by the GPU`);
	assert.equal(await readsHere(15), true);
	b.command(submit(1, [54 | (1 << 16), 0]), c);
	assert.equal(await readsHere(15), false, "after a video command, every readback is the renderer's");
});
