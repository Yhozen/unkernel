// SPDX-License-Identifier: MIT
// A machine's cloud is an object store: opaque objects by key, read whole, written whole, with one
// conditional write (If-Match / If-None-Match: *) that the head's compare-and-swap, and so the lease between
// devices, stands on. This file is the route the pages use (/_r2/<key>) written once, over a backend of five
// calls. The backends:
//
//   r2Objects()   an R2 bucket, on Cloudflare (deploy/worker.ts)
//   dirObjects()  a folder, on the dev server (server/r2-dev.ts)
//   memObjects()  a Map, for tests (this file)
//
// Another one (S3, GCS, Azure Blob, a table in a database) is those five calls. What it must give:
//   - put() with ifMatch writes only if the object's ETag is that one, and with ifNoneMatch "*" only if
//     there is no object; the check and the write are one step (no other write between them);
//   - a read after a write sees it (head.json is read back by every device);
//   - list() returns every key under a prefix (the collector's only use of it).
// Nothing here runs Node's or Cloudflare's own APIs, so both servers import it.
import { collect, GC_GRACE_MS, GC_KEY, type GcStore } from "./r2-gc.ts";

export interface PutCond { ifMatch?: string; ifNoneMatch?: "*" }

export interface ObjectBackend {
	get(key: string): Promise<{ body: Uint8Array | ReadableStream; etag: string } | null>;
	head(key: string): Promise<{ etag: string } | null>;
	/** Write `body` at `key` if `cond` holds; null when it does not (the compare-and-swap lost: 412). */
	put(key: string, body: Uint8Array, cond: PutCond): Promise<{ etag: string } | null>;
	/** Every key that starts with `prefix`. */
	list(prefix: string): Promise<string[]>;
	delete(keys: string[]): Promise<void>;
}

/** A request for /_r2/<key>, as either server has it. */
export interface ObjectRequest {
	method: string;
	/** The path after /_r2/, decoded. */
	key: string;
	header(name: string): string | null;
	body(): Promise<Uint8Array>;
}
export interface ObjectResponse { status: number; headers: Record<string, string>; body?: Uint8Array | ReadableStream | string }

/**
 * The keys a page may read and write. Layout 1 (src/cloud/r2.ts): <machine>/head.json, <machine>/packs/<sha256>,
 * <machine>/sess/<sha256>. Layout 2 (src/sync/): v2/<machine>/head.json, v2/<machine>/(packs|sess)/<seq>-<device>-<sha256>,
 * v2/<machine>/m/<seq>-<sha256>.json. Nothing else: gc.json (the collector's marks) is the server's only.
 */
export const OBJECT_KEY = /^(?:[A-Za-z0-9_-]{1,64}\/(head\.json|(packs|sess)\/[0-9a-f]{64})|v2\/[A-Za-z0-9_-]{1,64}\/(head\.json|(packs|sess)\/\d{1,12}-[A-Za-z0-9_-]{1,40}-[0-9a-f]{64}|m\/\d{1,12}-[0-9a-f]{64}\.json))$/;
const ISO = { "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" };
const enc = new TextEncoder();

/** The collector's view of a backend (server/r2-gc.ts). */
export function gcStore(b: ObjectBackend): GcStore {
	return {
		async get(k) { const o = await b.get(k); return o ? { text: await new Response(o.body as BodyInit).text(), etag: o.etag } : null; },
		async put(k, body) { await b.put(k, enc.encode(body), {}); },
		list: (prefix) => b.list(prefix),
		delete: (keys) => b.delete(keys),
	};
}

/**
 * GET, HEAD and PUT of an object, and POST v2/<machine>/gc (the collector, its policy the server's).
 * `grace`: the collector's, in ms (24 h; tests shorten it).
 */
export async function serveObjects(b: ObjectBackend, req: ObjectRequest, { grace = GC_GRACE_MS }: { grace?: number } = {}): Promise<ObjectResponse> {
	const { method, key } = req;
	if (GC_KEY.test(key)) {
		if (method !== "POST") return { status: 405, headers: ISO };
		const r = await collect(gcStore(b), key.split("/")[1]!, { grace });
		return { status: 200, headers: { ...ISO, "content-type": "application/json" }, body: JSON.stringify(r) };
	}
	if (!OBJECT_KEY.test(key)) return { status: 400, headers: ISO, body: "bad key" };
	if (method === "GET") {
		const o = await b.get(key);
		if (!o) return { status: 404, headers: ISO };
		return { status: 200, headers: { ...ISO, etag: o.etag, "content-type": "application/octet-stream" }, body: o.body };
	}
	if (method === "HEAD") {
		const o = await b.head(key);
		if (!o) return { status: 404, headers: ISO };
		return { status: 200, headers: { ...ISO, etag: o.etag, "content-type": "application/octet-stream" } };
	}
	if (method !== "PUT") return { status: 405, headers: ISO };
	const cond: PutCond = {};
	const ifMatch = req.header("if-match"), ifNone = req.header("if-none-match");
	if (ifMatch) cond.ifMatch = ifMatch;
	if (ifNone === "*") cond.ifNoneMatch = "*";
	// a conditional PUT that fails: 412, the compare-and-swap lost (the lease is another device's)
	const o = await b.put(key, await req.body(), cond);
	if (!o) return { status: 412, headers: ISO, body: "precondition failed" };
	return { status: 200, headers: { ...ISO, etag: o.etag } };
}

/** Objects in memory (tests). */
export function memObjects(): ObjectBackend & { objects: Map<string, { body: Uint8Array; etag: string }> } {
	const objects = new Map<string, { body: Uint8Array; etag: string }>();
	let n = 0;
	return {
		objects,
		async get(key) { const o = objects.get(key); return o ? { body: o.body, etag: o.etag } : null; },
		async head(key) { const o = objects.get(key); return o ? { etag: o.etag } : null; },
		async put(key, body, cond) {
			const cur = objects.get(key);
			if ((cond.ifMatch && cur?.etag !== cond.ifMatch) || (cond.ifNoneMatch === "*" && cur)) return null;
			const etag = `"m${++n}"`;
			objects.set(key, { body: body.slice(), etag });
			return { etag };
		},
		async list(prefix) { return [...objects.keys()].filter((k) => k.startsWith(prefix)); },
		async delete(keys) { for (const k of keys) objects.delete(k); },
	};
}
