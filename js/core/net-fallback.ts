// SPDX-License-Identifier: MIT
// A network backend over two: each TCP connection goes through `primary`, and if primary says the host is
// unreachable, refused or blocked before the remote side sent anything, it is opened again through
// `secondary` with what the guest wrote so far: the guest sees one connection. Hosts that needed secondary
// go there directly for a while.
//
// The case it is for: a Wisp relay on Cloudflare Workers (connect()) cannot open TCP connections to hosts
// that Cloudflare itself serves, which is a large part of the web; a second relay that is not on Workers
// reaches them. Names are resolved here (stand-in addresses, as wispBackend's), so both backends get the
// name, never an address only one of them knows.
import type { NetBackend, NetConnection, NetConnectionEvents, NetDatagramEvents, NetDatagramSocket } from "./net.ts";

/** Bytes of the guest's kept for a replay; a connection that wrote more before any answer is not moved. */
const REPLAY_MAX = 1 << 20;
/** How long a host that needed secondary goes there directly. */
const STICKY_MS = 30 * 60_000;
const FAKE_BASE = (198 << 24 | 19 << 16) >>> 0, FAKE_SIZE = 1 << 16;
/** Close reasons (wispBackend's messages) that say primary could not reach the host at all. */
const MOVE = /host unreachable|connection refused|blocked by the proxy|connect timed out/;

export interface FallbackBackendOptions {
	log?: (msg: string) => void;
	/** Where a connection goes (for the log): "primary" or "secondary". */
	onRoute?: (host: string, port: number, via: "primary" | "secondary") => void;
}

export function fallbackBackend(primary: NetBackend, secondary: NetBackend, opts: FallbackBackendOptions = {}): NetBackend {
	const log = opts.log ?? (() => {});
	const nameToIp = new Map<string, string>(), ipToName = new Map<string, string>();
	let next = 1;
	const sticky = new Map<string, number>();
	const nameOf = (host: string) => ipToName.get(host) ?? host;

	return {
		lookup(name) {
			if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return Promise.resolve([name]);
			let ip = nameToIp.get(name);
			if (!ip) {
				const n = (FAKE_BASE + (next++ % FAKE_SIZE)) >>> 0;
				ip = `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
				const old = ipToName.get(ip);
				if (old) nameToIp.delete(old);
				nameToIp.set(name, ip);
				ipToName.set(ip, name);
			}
			return Promise.resolve([ip]);
		},

		connect({ host, port }, ev): NetConnection {
			const name = nameOf(host);
			const until = sticky.get(name);
			const direct = until !== undefined && until > Date.now();
			let sent: Uint8Array[] | null = direct ? null : [], sentBytes = 0, answered = false, ended = false, paused = false, closed = false;
			let via: "primary" | "secondary" = direct ? "secondary" : "primary";
			let connected = false;
			let conn!: NetConnection;
			const events = (which: "primary" | "secondary"): NetConnectionEvents => ({
				onConnect: () => { if (which === via && !connected) { connected = true; ev.onConnect(); } },
				onData: (d) => { if (which !== via) return; answered = true; sent = null; ev.onData(d); },
				onEnd: () => { if (which === via) ev.onEnd(); },
				onDrain: () => { if (which === via) ev.onDrain(); },
				onClose: (err) => {
					if (which !== via || closed) return;
					if (which === "primary" && err && !answered && sent && MOVE.test(err.message)) {
						// Primary cannot reach it: the same connection through secondary, with what the guest wrote.
						via = "secondary";
						sticky.set(name, Date.now() + STICKY_MS);
						log(`[net] ${name}:${port}: ${err.message} through the first relay; through the second`);
						opts.onRoute?.(name, port, "secondary");
						conn = secondary.connect({ host: name, port }, events("secondary"));
						for (const d of sent) conn.write(d);
						sent = null;
						if (ended) conn.end();
						if (paused) conn.pause();
						return;
					}
					closed = true;
					ev.onClose(err);
				},
			});
			opts.onRoute?.(name, port, via);
			conn = (direct ? secondary : primary).connect({ host: name, port }, events(via));
			return {
				write(d) {
					if (sent) {
						sentBytes += d.length;
						if (sentBytes <= REPLAY_MAX) sent.push(d.slice());
						else sent = null; // too much to replay: this connection stays where it is
					}
					conn.write(d);
				},
				end() { ended = true; conn.end(); },
				destroy() { closed = true; conn.destroy(); },
				pause() { paused = true; conn.pause(); },
				resume() { paused = false; conn.resume(); },
				get buffered() { return conn.buffered; },
			};
		},

		...(primary.udp ? {
			udp({ host, port }: { host: string; port: number }, ev: NetDatagramEvents): NetDatagramSocket {
				return primary.udp!({ host: nameOf(host), port }, ev);
			},
		} : {}),
		ping: primary.ping?.bind(primary),
		close() { primary.close?.(); secondary.close?.(); },
	};
}
