// SPDX-License-Identifier: MIT
// The page's side of the sync worker (worker.ts): start it, call its
// operations over its BroadcastChannel, follow its status. The same shape as
// the Turso worker's client (src/turso/client.ts), so boot.ts and session.ts
// use either.
import workerUrl from "./worker.ts?worker&url";
import type { TursoWorker } from "../turso/client.ts";

/** This browser's device id and name (kept in localStorage; the name is the browser's, e.g. "Chrome on macOS"). */
export function deviceIdentity(): { device: string; name: string } {
	let device = localStorage.getItem("kw.device");
	if (!device || !/^[A-Za-z0-9_-]{8,40}$/.test(device)) {
		device = Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
		localStorage.setItem("kw.device", device);
	}
	const ua = navigator.userAgent;
	const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "A browser";
	const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
	return { device, name: localStorage.getItem("kw.deviceName") || `${browser}${os ? ` on ${os}` : ""}` };
}

export function startSyncWorker({ machine, base, size, spec, pushMs = 2000 }: { machine: string; base: string; size?: number; spec?: unknown; pushMs?: number }): TursoWorker {
	const channel = `kwsync-${crypto.randomUUID()}`;
	const { device, name } = deviceIdentity();
	const url = new URL(workerUrl, location.href);
	const qs = new URLSearchParams({ channel, machine, base, device, dname: name, pushms: String(pushMs) });
	if (size) qs.set("size", String(size));
	// ?gcms= on the page: how often the worker asks for cleanup (worker.ts GC_EVERY_MS; tests shorten it).
	const gcms = new URLSearchParams(location.search).get("gcms");
	if (gcms && /^\d+$/.test(gcms)) qs.set("gcms", gcms);
	for (const [k, v] of qs) url.searchParams.set(k, v);
	const w = new Worker(url, { type: "module", name: "sync" });
	const rpc = new BroadcastChannel(channel), status = new BroadcastChannel(`${channel}:status`);
	let id = 0;
	const waiting = new Map<number, [(v: any) => void, (e: Error) => void]>();
	rpc.onmessage = (e) => {
		const m = e.data;
		if (m?.re === undefined) return;
		const p = waiting.get(m.re);
		if (!p) return;
		waiting.delete(m.re);
		if (m.ok) p[0](m.result);
		else p[1](new Error(m.error));
	};
	const listeners: Array<(s: Record<string, any>) => void> = [];
	const call = <T = unknown>(op: string, ...args: unknown[]) => new Promise<T>((res, rej) => { const n = ++id; waiting.set(n, [res, rej]); rpc.postMessage({ id: n, op, args }); });
	/** call() on the worker's own port, moving `transfer` (large bytes: a session) rather than copying them; its answer is moved too. */
	const callMoving = <T = unknown>(op: string, args: unknown[], transfer: Transferable[] = []) => new Promise<T>((res, rej) => { const n = ++id; waiting.set(n, [res, rej]); w.postMessage({ id: n, op, args }, transfer); });
	w.addEventListener("message", (e) => rpc.onmessage?.(e as MessageEvent));
	status.onmessage = (e) => { for (const f of listeners) f(e.data); };
	const ready = new Promise<Record<string, any>>((res, rej) => {
		w.addEventListener("error", (e) => rej(new Error(e.message || "the sync worker failed to start")));
		// The worker's channel is up once it says "loaded"; then start (pull and claim).
		const onLoad = (e: MessageEvent) => {
			if (e.data?.type !== "loaded") return;
			status.removeEventListener("message", onLoad);
			call<Record<string, any>>("start", spec).then(res, rej);
		};
		status.addEventListener("message", onLoad);
	});
	return {
		channel, ready, call, callMoving,
		onStatus: (fn) => { listeners.push(fn); },
		terminate: () => { w.terminate(); rpc.close(); status.close(); },
	};
}
