// The Worker in front of the page's static files (Cloudflare Workers static assets, deploy/dist): R2 for
// the machine's state (/_r2/<key>: web/server/objects.ts over an R2 bucket, the default cloud; over a folder on
// the dev server, web/server/r2-dev.ts; the same conditional PUT, which is the lease between devices), /_cloud/.config, the
// Turso proxy (/_turso/*: the data disk's database in Turso Cloud, its token a secret here, never
// sent to the page; as web/server/turso-proxy.ts on the dev server) and /vm/* (a guest preview the
// page's service worker did not answer), and the Android page's large files (/android/kernel.wasm, the
// disk images' pieces…: Undroid's, from its site through the edge cache, as web/server/android-assets.ts on
// the dev server). Everything else is the assets layer's, with _headers.
import { serveObjects, type ObjectBackend } from "../web/server/objects.ts";
import { ANDROID_IMAGE, serveImage } from "../web/server/android-images.ts";
import { wispRelay, type WispEnv } from "./wisp.ts";

interface Env extends WispEnv {
	ASSETS: { fetch(req: Request): Promise<Response> };
	/** The collector's grace in ms (default 24 h: web/server/r2-gc.ts). */
	GC_GRACE_MS?: string;
	TURSO_URL: string;
	TURSO_TOKEN: string;
	STATE?: R2Bucket;
}
interface R2Bucket {
	get(key: string): Promise<{ body: ReadableStream; httpEtag: string } | null>;
	head(key: string): Promise<{ httpEtag: string; size: number } | null>;
	put(key: string, body: ArrayBuffer | ArrayBufferView | string, opts?: { onlyIf?: Headers; httpMetadata?: { contentType?: string } }): Promise<{ httpEtag: string } | null>;
	list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
	delete(keys: string[]): Promise<void>;
}
const ISO = { "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" };
/** web/server/android-assets.ts's ANDROID_UPSTREAM: the paths under /android/ answered from the Undroid site. */
const ANDROID_UPSTREAM = /^\/android\/(kernel\.wasm|base\.cpio|data-preboot-\d+\.kwsparse\.gz|img\/[A-Za-z0-9._/-]+)$/;
const UNDROID_ORIGIN = "https://undroid.dev";

async function android(req: Request, path: string): Promise<Response> {
	if ((req.method !== "GET" && req.method !== "HEAD") || path.includes("..")) return new Response(null, { status: 405, headers: ISO });
	const headers = new Headers();
	const range = req.headers.get("range");
	if (range) headers.set("range", range);
	const r = await fetch(`${UNDROID_ORIGIN}/${path}`, { method: req.method, headers, cf: { cacheEverything: true, cacheTtl: 86400 } } as RequestInit);
	const out = new Headers();
	for (const k of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) { const v = r.headers.get(k); if (v) out.set(k, v); }
	out.set("cross-origin-resource-policy", "same-origin");
	out.set("cache-control", "no-cache");
	return new Response(r.body, { status: r.status, headers: out });
}

const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "origin", "referer", "cookie", "authorization", "cf-connecting-ip", "cf-ray", "cf-ipcountry", "cf-visitor", "x-forwarded-for", "x-forwarded-proto", "x-real-ip"]);

async function turso(req: Request, env: Env, url: URL): Promise<Response> {
	const base = env.TURSO_URL?.replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
	if (url.pathname === "/_turso/.config") return Response.json(base && env.TURSO_TOKEN ? { host: new URL(base).host } : {}, { headers: ISO });
	if (!base || !env.TURSO_TOKEN) return new Response("no Turso database configured", { status: 503, headers: ISO });
	const headers = new Headers();
	req.headers.forEach((v, k) => { if (!HOP.has(k)) headers.set(k, v); });
	headers.set("authorization", `Bearer ${env.TURSO_TOKEN}`);
	const r = await fetch(base + url.pathname.slice("/_turso".length) + url.search, {
		method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
	});
	const out = new Headers(r.headers);
	for (const [k, v] of Object.entries(ISO)) out.set(k, v);
	return new Response(r.body, { status: r.status, headers: out });
}

/** The machines' objects in an R2 bucket (web/server/objects.ts): R2's own ETags and conditional PUT. */
function r2Objects(bucket: R2Bucket): ObjectBackend {
	return {
		async get(key) { const o = await bucket.get(key); return o ? { body: o.body, etag: o.httpEtag } : null; },
		async head(key) { const o = await bucket.head(key); return o ? { etag: o.httpEtag } : null; },
		async put(key, body, cond) {
			const onlyIf = new Headers();
			if (cond.ifMatch) onlyIf.set("if-match", cond.ifMatch);
			if (cond.ifNoneMatch) onlyIf.set("if-none-match", cond.ifNoneMatch);
			// a conditional put that fails returns null
			const o = await bucket.put(key, body, { onlyIf, httpMetadata: { contentType: key.endsWith(".json") ? "application/json" : "application/octet-stream" } });
			return o ? { etag: o.httpEtag } : null;
		},
		async list(prefix) {
			const out: string[] = [];
			let cursor: string | undefined;
			do { const r = await bucket.list({ prefix, cursor, limit: 1000 }); out.push(...r.objects.map((o) => o.key)); cursor = r.truncated ? r.cursor : undefined; } while (cursor);
			return out;
		},
		async delete(keys) { for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000)); },
	};
}

async function r2(req: Request, env: Env, url: URL): Promise<Response> {
	if (!env.STATE) return new Response("no R2 bucket bound", { status: 503, headers: ISO });
	const r = await serveObjects(r2Objects(env.STATE), {
		method: req.method,
		key: decodeURIComponent(url.pathname.slice("/_r2/".length)),
		header: (name) => req.headers.get(name),
		body: async () => new Uint8Array(await req.arrayBuffer()),
	}, { grace: Number(env.GC_GRACE_MS) || undefined });
	return new Response(r.body as BodyInit | undefined, { status: r.status, headers: r.headers });
}

const VM_PAGE = `<!doctype html><meta charset="utf-8"><title>unkernel preview</title><body style="font:14px ui-monospace,monospace;max-width:40rem;margin:2rem auto">
<h1 style="font-size:1rem">This is a preview of a server in an unkernel guest</h1><p>It is answered by the unkernel page that runs that kernel, through its
service worker, in this browser. Reload normally, or open the preview again from the page. <a href="/">Open unkernel</a></p>`;

export default {
	async fetch(req: Request, env: Env): Promise<Response> {
		const url = new URL(req.url);
		if (url.pathname === "/_cloud/.config") return Response.json({ turso: env.TURSO_URL && env.TURSO_TOKEN ? { host: new URL(env.TURSO_URL.replace(/^libsql:\/\//, "https://")).host } : null, r2: !!env.STATE }, { headers: ISO });
		if (url.pathname.startsWith("/_r2/")) return r2(req, env, url);
		if (url.pathname === "/_turso" || url.pathname.startsWith("/_turso/")) return turso(req, env, url);
		// Both pages' guest network (wisp.ts): the project's relay answers only unkernel.dev.
		if (url.pathname === "/wisp/" || url.pathname === "/wisp") return wispRelay(req, env);
		const img = ANDROID_IMAGE.exec(url.pathname);
		if (img) {
			const get = (p: string) => fetch(`${UNDROID_ORIGIN}/${p}`, { cf: { cacheEverything: true, cacheTtl: 86400 } } as RequestInit);
			return serveImage(get, img[1]!, req.method, req.headers.get("range")).catch((e: Error) => new Response(e.message, { status: 502, headers: ISO }));
		}
		const a = ANDROID_UPSTREAM.exec(url.pathname);
		if (a) return android(req, a[1]!);
		if (url.pathname.startsWith("/vm/")) return new Response(VM_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "cross-origin-embedder-policy": "require-corp", "cross-origin-opener-policy": "same-origin" } });
		return env.ASSETS.fetch(req);
	},
};
