// SPDX-License-Identifier: MIT
// A WebSocket read on a thread of its own (browsers).
//
// The Wisp client (net-wisp.ts) runs on the kernel's thread, whose event loop turns only while the kernel
// is suspended: between stretches of 20 to 50 ms where it runs the guest, it had 5 to 20 kB taken from the
// socket, the browser's receive buffer filled, and the sender stopped until the window opened again, a
// round trip to the relay later. A guest got 150 kB/s from a relay 100 ms away that gives a page 11 MB/s.
//
// PumpedSocket has a helper worker hold the WebSocket: that thread is free, so it reads at the network's
// speed and posts each message to the kernel's thread, which takes everything queued at its next turn.
// The queue between the threads is bounded: the helper may be PUMP_AHEAD bytes ahead of what this thread
// has handled, counted in a SharedArrayBuffer it waits on beyond that (its own thread may block; it does
// so in slices, so sends still pass). Then the socket fills and the sender waits, as with a WebSocket
// read here. The same surface as the part of WebSocket the Wisp client uses (binary messages as
// ArrayBuffer).

/** Bytes the helper may have posted that this thread has not handled yet. */
const PUMP_AHEAD = 4 << 20;
const HANDLED = 1; // (the helper counts what it posted in word 0)

const HELPER = `
let ws = null, ctl = null;
const POSTED = 0, HANDLED = 1, AHEAD = ${PUMP_AHEAD};
// Too far ahead of the reader: wait here (20 ms at most, then the event loop runs: sends, close).
function throttle() {
	const handled = Atomics.load(ctl, HANDLED);
	if (((Atomics.load(ctl, POSTED) - handled) | 0) > AHEAD) Atomics.wait(ctl, HANDLED, handled, 20);
}
onmessage = (e) => {
	const m = e.data;
	if (m.t === "open") {
		ctl = new Int32Array(m.ctl);
		try { ws = new WebSocket(m.url); } catch (err) { postMessage({ t: "close", code: 1006, reason: String(err && err.message || err) }); return; }
		ws.binaryType = "arraybuffer";
		ws.onopen = () => postMessage({ t: "open" });
		ws.onerror = () => postMessage({ t: "error" });
		ws.onclose = (ev) => postMessage({ t: "close", code: ev.code, reason: ev.reason });
		ws.onmessage = (ev) => {
			if (typeof ev.data === "string") return;
			Atomics.add(ctl, POSTED, ev.data.byteLength);
			postMessage({ t: "m", d: ev.data }, [ev.data]);
			throttle();
		};
	} else if (m.t === "send") {
		try { ws.send(m.d); } catch {}
	} else if (m.t === "close") {
		try { ws.close(); } catch {}
	}
};
`;

let helperUrl: string | undefined;

/** Whether this thread can run the helper: a browser with nested workers, Blob URLs and shared memory. */
export function pumpAvailable(): boolean {
	const g = globalThis as { Worker?: unknown; Blob?: unknown; SharedArrayBuffer?: unknown; URL?: { createObjectURL?: unknown }; crossOriginIsolated?: boolean };
	return typeof g.Worker === "function" && typeof g.Blob === "function" && typeof g.SharedArrayBuffer === "function" &&
		typeof g.URL?.createObjectURL === "function" && g.crossOriginIsolated !== false;
}

export class PumpedSocket {
	binaryType = "arraybuffer";
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: ((ev: { code: number; reason: string }) => void) | null = null;
	onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
	/** What send() has handed to the helper is on its way; the helper's own queue is not seen here. */
	readonly bufferedAmount = 0;
	#w: Worker;
	#ctl: Int32Array;
	#closed = false;

	/** Throws where the helper cannot start: the caller opens a WebSocket itself. */
	constructor(url: string) {
		helperUrl ??= URL.createObjectURL(new Blob([HELPER], { type: "text/javascript" }));
		this.#ctl = new Int32Array(new SharedArrayBuffer(8));
		this.#w = new Worker(helperUrl);
		this.#w.onmessage = (e: MessageEvent) => {
			const m = e.data as { t: string; d?: ArrayBuffer; code?: number; reason?: string };
			if (m.t === "m") {
				const n = m.d!.byteLength;
				try {
					if (!this.#closed) this.onmessage?.({ data: m.d! });
				} finally {
					Atomics.add(this.#ctl, HANDLED, n);
					Atomics.notify(this.#ctl, HANDLED);
				}
			} else if (m.t === "open") {
				if (!this.#closed) this.onopen?.();
			} else if (m.t === "error") {
				if (!this.#closed) this.onerror?.();
			} else if (m.t === "close") this.#end(m.code ?? 1006, m.reason ?? "");
		};
		this.#w.onerror = () => this.#end(1006, "the socket's helper thread failed");
		this.#w.postMessage({ t: "open", url, ctl: this.#ctl.buffer });
	}

	send(data: Uint8Array): void {
		if (this.#closed) return;
		// the helper gets its own bytes: the caller's when they are a whole buffer (the client's packets are)
		const whole = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && !(data.buffer instanceof SharedArrayBuffer);
		const d = (whole ? data.buffer : data.slice().buffer) as ArrayBuffer;
		this.#w.postMessage({ t: "send", d }, [d]);
	}

	close(): void {
		if (this.#closed) return;
		this.#w.postMessage({ t: "close" });
		// the browser's close handshake may never end (a dead network): the helper goes either way
		setTimeout(() => this.#end(1000, ""), 3000);
	}

	#end(code: number, reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#w.terminate();
		this.onclose?.({ code, reason });
	}
}
