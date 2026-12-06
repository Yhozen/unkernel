// SPDX-License-Identifier: MIT
// The site's Wisp relay (/wisp/): the guest network of both pages (the Linux page and /android/, web/src/net.ts
// DEFAULT_WISP_SERVERS, built with KW_WISP=/wisp/ by build.sh). The guest's TCP connections, multiplexed over one
// WebSocket (Wisp v1, https://github.com/MercuryWorkshop/wisp-protocol), opened from Cloudflare's network with
// connect(). The project's relay (wisp.unkernel.dev) answers only unkernel.dev's pages, so this site needs its own.
// Adapted from Undroid's (https://github.com/PycKamil/undroid cloudflare/worker.js, MIT, Copyright (c) 2026
// Kamil Pyc), without its page-minted token (the site is open for now, docs/cloud.md).
//
// Packet: type u8 | stream id u32 LE | payload.
//   CONNECT(1): stream type u8 (1 = TCP) | port u16 LE | host (UTF-8)
//   DATA(2): bytes; CONTINUE(3): buffer remaining u32 LE; CLOSE(4): reason u8
// The SDK resolves names to stand-in addresses and sends the name here, so DNS needs nothing more. UDP
// (stream type 2) is refused: Workers have no UDP sockets.
//
// Abuse limits: Origin must be this site; a per-IP cap on opens; no mail ports; no private, loopback or
// link-local addresses; a cap on streams and traffic per WebSocket. A Worker invocation may have only 6
// outbound connections open at once; more wait for one to close.
import { connect } from "cloudflare:sockets";

const T_CONNECT = 1, T_DATA = 2, T_CONTINUE = 3, T_CLOSE = 4;
const R_NORMAL = 0x02, R_NETWORK = 0x03, R_INVALID = 0x41, R_UNREACHABLE = 0x42, R_TIMEOUT = 0x43, R_BLOCKED = 0x48, R_THROTTLED = 0x49;
const S_TCP = 0x01;
/** Packets the client may send on a stream before it must wait for CONTINUE. */
const BUFFER = 128;
/** Largest DATA payload sent (the client accepts packets up to 64 KiB). */
const MAX_PAYLOAD = 65536 - 5;
/** Streams per WebSocket (the 6 that are open at once, and those waiting for one). */
const MAX_STREAMS = 64;
/** Bytes either way per WebSocket before it is closed (video streams: a few GiB). */
const SESSION_BYTES = 4 * 1024 ** 3;
const CONNECT_TIMEOUT_MS = 10_000;
/** Opens of /wisp/ per client IP per minute (the SDK reconnects on its own). */
const RATE_LIMIT = 20;
const RATE_PERIOD_S = 60;
/** Mail submission and relay: never through this relay. */
const BLOCKED_PORTS = new Set([25, 465, 587, 2525]);

export interface WispEnv { WISP_ORIGINS?: string }

const packet = (type: number, id: number, payload?: Uint8Array) => {
	const b = new Uint8Array(5 + (payload?.length ?? 0));
	b[0] = type;
	new DataView(b.buffer).setUint32(1, id, true);
	if (payload) b.set(payload, 5);
	return b;
};
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

/** Addresses this relay must not reach: private, loopback, link-local, CGNAT, multicast, reserved. */
export function blockedHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "");
	if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
	const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
	if (m) {
		const [a, b] = [Number(m[1]), Number(m[2])];
		return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) ||
			(a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
	}
	if (h.includes(":")) return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^ff/.test(h) || h.startsWith("::ffff:");
	return false;
}

/** This site's pages (the request's own origin, and WISP_ORIGINS, comma-separated). */
function allowedOrigin(origin: string, url: URL, env: WispEnv): boolean {
	if (origin === url.origin) return true;
	return String(env.WISP_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean).includes(origin);
}

/** Per-IP cap on relay opens (Cache API counter: a soft limit, per colo). */
async function allowed(req: Request): Promise<boolean> {
	const ip = req.headers.get("CF-Connecting-IP") || "0";
	const cache = (caches as unknown as { default: Cache }).default;
	const key = new Request(new URL(`/.wisp-rl/${encodeURIComponent(ip)}`, req.url));
	const now = Date.now();
	const hit = await cache.match(key);
	let n = 1, start = now;
	if (hit) {
		const [c, t] = String(await hit.text()).split(":");
		start = Number(t) || now;
		n = (Number(c) || 0) + 1;
		if (now - start > RATE_PERIOD_S * 1000) { n = 1; start = now; }
	}
	if (n > RATE_LIMIT) return false;
	await cache.put(key, new Response(`${n}:${start}`, { headers: { "Cache-Control": `max-age=${RATE_PERIOD_S}` } }));
	return true;
}

export async function wispRelay(req: Request, env: WispEnv): Promise<Response> {
	const url = new URL(req.url);
	if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Wisp relay: WebSocket only\n", { status: 426 });
	if (!allowedOrigin(req.headers.get("Origin") ?? "", url, env)) return new Response("forbidden\n", { status: 403 });
	if (!(await allowed(req))) return new Response("rate limited\n", { status: 429 });
	const pair = new WebSocketPair();
	const [client, server] = [pair[0], pair[1]];
	server.accept();
	session(server);
	return new Response(null, { status: 101, webSocket: client } as ResponseInit);
}

interface Stream { socket: ReturnType<typeof connect> | null; chain: Promise<void>; writer?: WritableStreamDefaultWriter<Uint8Array>; written: number; pending: number }

function session(ws: WebSocket): void {
	const streams = new Map<number, Stream>();
	let bytes = 0, closed = false;
	const send = (b: Uint8Array) => { if (closed) return; try { ws.send(b); } catch { closed = true; } };
	const count = (n: number) => {
		bytes += n;
		if (bytes > SESSION_BYTES && !closed) {
			for (const id of streams.keys()) send(packet(T_CLOSE, id, Uint8Array.of(R_THROTTLED)));
			closed = true;
			try { ws.close(1008, "traffic limit"); } catch {}
		}
	};
	const finish = (id: number, reason: number) => {
		const st = streams.get(id);
		if (!st) return;
		streams.delete(id);
		send(packet(T_CLOSE, id, Uint8Array.of(reason)));
		try { st.socket?.close(); } catch {}
	};
	send(packet(T_CONTINUE, 0, u32(BUFFER)));
	// Binary messages may come as an ArrayBuffer, a view or a Blob (reading a Blob is asynchronous): a queue keeps them in order.
	const bytesOf = (d: unknown): Uint8Array | Promise<Uint8Array> | null => d instanceof ArrayBuffer ? new Uint8Array(d)
		: ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
		: d instanceof Blob ? d.arrayBuffer().then((b) => new Uint8Array(b)) : null;
	let inbox = Promise.resolve();
	ws.addEventListener("message", (ev: MessageEvent) => {
		if (closed || typeof ev.data === "string") return;
		const got = bytesOf(ev.data);
		if (!got) return;
		inbox = inbox.then(() => got).then(handle).catch(() => {});
	});
	const end = () => { closed = true; for (const st of streams.values()) try { st.socket?.close(); } catch {} streams.clear(); };
	ws.addEventListener("close", end);
	ws.addEventListener("error", end);

	function handle(data: Uint8Array) {
		if (closed || data.length < 5) return;
		const type = data[0]!;
		const id = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
		if (type === T_CONNECT) open(id, data);
		else if (type === T_DATA) write(id, data.subarray(5));
		else if (type === T_CLOSE) { const st = streams.get(id); if (st) { streams.delete(id); try { st.socket?.close(); } catch {} } }
	}

	function open(id: number, data: Uint8Array) {
		if (data.length < 9 || streams.has(id)) return send(packet(T_CLOSE, id, Uint8Array.of(R_INVALID)));
		const kind = data[5], port = data[6]! | (data[7]! << 8);
		const host = new TextDecoder().decode(data.subarray(8));
		if (kind !== S_TCP) return send(packet(T_CLOSE, id, Uint8Array.of(R_INVALID)));
		if (!host || port === 0 || BLOCKED_PORTS.has(port) || blockedHost(host)) return send(packet(T_CLOSE, id, Uint8Array.of(R_BLOCKED)));
		if (streams.size >= MAX_STREAMS) return send(packet(T_CLOSE, id, Uint8Array.of(R_THROTTLED)));
		const st: Stream = { socket: null, chain: Promise.resolve(), written: 0, pending: 0 };
		streams.set(id, st);
		let socket: ReturnType<typeof connect>;
		try { socket = connect({ hostname: host, port }, { allowHalfOpen: false }); } catch { return finish(id, R_UNREACHABLE); }
		st.socket = socket;
		const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), CONNECT_TIMEOUT_MS));
		const opened = Promise.race([socket.opened, timeout]);
		st.writer = socket.writable.getWriter();
		st.chain = opened.then(() => {});
		opened.then(async () => {
			// socket -> page
			const reader = socket.readable.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done || !streams.has(id)) break;
				for (let off = 0; off < value.length; off += MAX_PAYLOAD) {
					const part = value.subarray(off, off + MAX_PAYLOAD);
					count(part.length);
					send(packet(T_DATA, id, part));
				}
			}
			finish(id, R_NORMAL);
		}).catch((e: Error) => finish(id, /timeout/.test(String(e?.message)) ? R_TIMEOUT : streams.has(id) && st.written === 0 ? R_UNREACHABLE : R_NETWORK));
	}

	function write(id: number, payload: Uint8Array) {
		const st = streams.get(id);
		if (!st) return;
		count(payload.length);
		st.pending++;
		// page -> socket, in order; more credit after each quarter of the buffer
		st.chain = st.chain.then(async () => {
			await st.writer!.write(payload.slice());
			st.written++;
			st.pending--;
			if (st.written % (BUFFER / 4) === 0) send(packet(T_CONTINUE, id, u32(Math.max(0, BUFFER - st.pending))));
		}).catch(() => finish(id, R_NETWORK));
	}
}
