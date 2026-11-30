// SPDX-License-Identifier: MIT
// The page's side of the Turso worker (worker.ts): start it, call its
// operations over its BroadcastChannel, follow its status.
export interface TursoWorker {
	channel: string;
	call<T = unknown>(op: string, ...args: unknown[]): Promise<T>;
	onStatus(fn: (s: Record<string, any>) => void): void;
	ready: Promise<Record<string, any>>;
	terminate(): void;
}

export function startTursoWorker({ remote = `${location.origin}/_turso`, path = "kwdata-turso.db", pushMs = 2000 }: { remote?: string | null; path?: string; pushMs?: number } = {}): TursoWorker {
	const channel = `kwturso-${crypto.randomUUID()}`;
	const url = new URL("./worker.ts", import.meta.url);
	const qs = new URLSearchParams({ channel, path, pushms: String(pushMs) });
	if (remote) qs.set("remote", remote);
	const w = new Worker(new URL(`${url.href}${url.search ? "&" : "?"}${qs}`), { type: "module", name: "turso" });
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
