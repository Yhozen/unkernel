// The Worker in front of the page's static files (Cloudflare Workers static assets, deploy/dist): the
// Turso proxy (/_turso/*: the data disk's database in Turso Cloud, its token a secret here, never
// sent to the page; as web/server/turso-proxy.ts on the dev server) and /vm/* (a guest preview the
// page's service worker did not answer). Everything else is the assets layer's, with _headers.
interface Env {
	ASSETS: { fetch(req: Request): Promise<Response> };
	TURSO_URL: string;
	TURSO_TOKEN: string;
}
const ISO = { "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" };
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

const VM_PAGE = `<!doctype html><meta charset="utf-8"><title>unkernel preview</title><body style="font:14px ui-monospace,monospace;max-width:40rem;margin:2rem auto">
<h1 style="font-size:1rem">This is a preview of a server in an unkernel guest</h1><p>It is answered by the unkernel page that runs that kernel, through its
service worker, in this browser. Reload normally, or open the preview again from the page. <a href="/">Open unkernel</a></p>`;

export default {
	async fetch(req: Request, env: Env): Promise<Response> {
		const url = new URL(req.url);
		if (url.pathname === "/_turso" || url.pathname.startsWith("/_turso/")) return turso(req, env, url);
		if (url.pathname.startsWith("/vm/")) return new Response(VM_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "cross-origin-embedder-policy": "require-corp", "cross-origin-opener-policy": "same-origin" } });
		return env.ASSETS.fetch(req);
	},
};
