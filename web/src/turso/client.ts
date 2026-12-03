// SPDX-License-Identifier: MIT
// The page's side of the Turso worker (worker.ts): start it, call its
// operations over its BroadcastChannel, follow its status.
import workerUrl from "./worker.ts?worker&url";

export interface TursoWorker {
	channel: string;
	call<T = unknown>(op: string, ...args: unknown[]): Promise<T>;
	/** The sync worker's: call() on the worker's port, moving `transfer` and the answer's bytes rather than copying them. */
	callMoving?<T = unknown>(op: string, args: unknown[], transfer?: Transferable[]): Promise<T>;
	onStatus(fn: (s: Record<string, any>) => void): void;
	ready: Promise<Record<string, any>>;
	terminate(): void;
}

/**
 * cloud: how the state file reaches the cloud (src/cloud/): "turso" (remote: the /_turso proxy's URL), "r2" (remote:
 * the /_r2 route's URL, machine: the key prefix) or "none". Each cloud (and each R2 machine) has a file of its own.
 */
export function startTursoWorker({ cloud = "turso", remote = `${location.origin}/_turso`, machine = "default", path, pushMs = 2000 }: { cloud?: "turso" | "r2" | "none"; remote?: string | null; machine?: string; path?: string; pushMs?: number } = {}): TursoWorker {
	path ??= cloud === "r2" ? `kwdata-r2-${machine}.db` : cloud === "none" ? "kwdata-local.db" : "kwdata-turso.db";
	const channel = `kwturso-${crypto.randomUUID()}`;
	// (Vite bundles the worker and gives its URL, to which the settings are added as a query)
	const url = new URL(workerUrl, location.href);
	const qs = new URLSearchParams({ channel, path, pushms: String(pushMs), cloud, machine });
	if (remote) qs.set("remote", remote);
	for (const [k, v] of qs) url.searchParams.set(k, v);
	const w = new Worker(url, { type: "module", name: "turso" });
	const rpc = new BroadcastChannel(channel), status = new BroadcastChannel(`${channel}:status`);
	let id = 0;
	const waiting = new Map<number, [(v: any) => void, (e: Error) => void]>();
	rpc.onmessage = (e) => { const m = e.data; if (m?.re === undefined) return; const p = waiting.get(m.re); if (!p) return; waiting.delete(m.re); if (m.ok) p[0](m.result); else p[1](new Error(m.error)); };
	const listeners: Array<(s: Record<string, any>) => void> = [];
	let readyResolve!: (v: Record<string, any>) => void, readyReject!: (e: Error) => void;
	const ready = new Promise<Record<string, any>>((res, rej) => { readyResolve = res; readyReject = rej; });
	status.onmessage = (e) => { const s = e.data; if (s.type === "ready") readyResolve(s); if (s.type === "error" && /^start/.test(s.error)) readyReject(new Error(s.error)); for (const f of listeners) f(s); };
	w.addEventListener("error", (e) => readyReject(new Error(e.message || "the Turso worker failed to start")));
	return {
		channel, ready,
		call: (op, ...args) => new Promise((res, rej) => { const n = ++id; waiting.set(n, [res, rej]); rpc.postMessage({ id: n, op, args }); }),
		onStatus: (fn) => { listeners.push(fn); },
		terminate: () => { w.terminate(); rpc.close(); status.close(); },
	};
}
