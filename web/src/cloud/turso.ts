// SPDX-License-Identifier: MIT
// Turso Cloud: the state file is a replica of a Turso Cloud database, reached
// through the page's server (/_turso, which adds the token: server/turso-proxy.ts,
// deploy/worker.ts). Turso's sync tracks the changes itself (its CDC), so
// push and pull are its own.
import { syncWasmConnect, type CloudRemote, type LocalDb } from "./remote.ts";

export function tursoRemote(url: string, say: (m: Record<string, unknown>) => void): CloudRemote {
	return {
		kind: "turso", tracksChanges: false, label: "Turso Cloud",
		async open(path) {
			// (a first connect bootstraps the replica from the cloud; it has failed once in a while with "offset is out
			// of bounds" in the sync engine's fetch, and worked when tried again)
			for (let attempt = 1; ; attempt++) {
				try {
					return await syncWasmConnect({ path, url, clientName: "unkernel-page", longPollTimeoutMs: 0 });
				} catch (e) {
					if (attempt >= 4) throw e;
					say({ type: "retry", what: "connect", attempt, error: (e as Error).message });
					await new Promise((r) => setTimeout(r, 500 * attempt));
				}
			}
		},
		async pull({ db, locked }) { const t0 = performance.now(); await locked(() => (db as Required<LocalDb>).pull()); return { ms: Math.round(performance.now() - t0) }; },
		async push({ db, locked }) { const t0 = performance.now(); await locked(() => (db as Required<LocalDb>).push()); return { ms: Math.round(performance.now() - t0) }; },
	};
}
