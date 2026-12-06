// SPDX-License-Identifier: MIT
// The cloud as objects (the sync worker's ObjectStore): GET, and PUT with
// If-Match / If-None-Match, on the page's server at <base>/<key>
// (/_r2/v2/<machine>/...: web/server/objects.ts, over an R2 bucket on
// Cloudflare and a folder on the dev server). A 412 is the compare-and-swap
// losing, never an error. Where the objects are kept is the server's choice
// (an ObjectBackend there); a host with no server in between (a Node host
// with its own bucket credentials) is another implementation of this interface.

export interface Got { bytes: Uint8Array; etag: string }
export type PutResult = { ok: true; etag: string } | { ok: false; status: number };

export interface ObjectStore {
	get(key: string): Promise<Got | null>;
	exists(key: string): Promise<boolean>;
	put(key: string, body: Uint8Array | string, cond?: { ifMatch?: string; ifNoneMatch?: "*" }): Promise<PutResult>;
	/** Ask the store to delete what this machine no longer names (the policy and the grace are the store's: server/r2-gc.ts). */
	collect(): Promise<Record<string, unknown> | null>;
}

export function httpObjects(base: string, onRetry?: (what: string, attempt: number, err: string) => void): ObjectStore {
	async function http(method: "GET" | "HEAD" | "PUT" | "POST", key: string, body?: Uint8Array | string, headers: Record<string, string> = {}): Promise<Response> {
		for (let attempt = 1; ; attempt++) {
			try {
				const r = await fetch(`${base}/${key}`, { method, body: body as BodyInit | undefined, headers, cache: "no-store" });
				if (r.status >= 500 && attempt < 5) throw new Error(`${method} ${key}: ${r.status}`);
				return r;
			} catch (e) {
				if (attempt >= 5) throw e;
				onRetry?.(`${method} ${key}`, attempt, (e as Error).message);
				await new Promise((r) => setTimeout(r, 400 * attempt));
			}
		}
	}
	return {
		async get(key) {
			const r = await http("GET", key);
			if (r.status === 404) return null;
			if (!r.ok) throw new Error(`GET ${key}: ${r.status}`);
			return { bytes: new Uint8Array(await r.arrayBuffer()), etag: r.headers.get("etag") ?? "" };
		},
		async exists(key) {
			const r = await http("HEAD", key);
			if (r.status === 404) return false;
			if (!r.ok) throw new Error(`HEAD ${key}: ${r.status}`);
			return true;
		},
		async put(key, body, cond = {}) {
			const headers: Record<string, string> = { "content-type": typeof body === "string" ? "application/json" : "application/octet-stream" };
			if (cond.ifMatch) headers["if-match"] = cond.ifMatch;
			if (cond.ifNoneMatch) headers["if-none-match"] = cond.ifNoneMatch;
			const r = await http("PUT", key, body, headers);
			if (r.status === 412) return { ok: false, status: 412 };
			if (!r.ok) throw new Error(`PUT ${key}: ${r.status} ${await r.text()}`);
			return { ok: true, etag: r.headers.get("etag") ?? "" };
		},
		async collect() {
			const r = await http("POST", "gc");
			return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
		},
	};
}
