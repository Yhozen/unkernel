// SPDX-License-Identifier: MIT
// The second Wisp relay's Worker (README.md): wss://wisp-unkernel.rccpr.tech/ in front of the relay
// container (main.go). It checks the page's origin and a per-IP cap on opens, then hands the WebSocket
// to one of a few container instances. An instance sleeps after 15 minutes with no open WebSocket.
import { Container, getRandom } from "@cloudflare/containers";

interface Env { RELAY: DurableObjectNamespace<Relay>; WISP_ORIGINS: string }

/** Container instances the sessions are spread over (each its own outbound address). */
const INSTANCES = 2;
/** Opens per client IP per minute (the SDK reconnects on its own). */
const RATE_LIMIT = 20;

export class Relay extends Container<Env> {
	defaultPort = 8080;
	sleepAfter = "15m";
	constructor(ctx: DurableObjectState<{}>, env: Env) {
		super(ctx, env);
		this.envVars = { WISP_ORIGINS: env.WISP_ORIGINS };
	}
	/** Sleep only when no WebSocket is open: a session (a video) can last hours with no new request. */
	override async onActivityExpired(): Promise<void> {
		try {
			const r = await this.containerFetch("http://relay/sessions", {}, 8080);
			if (Number((await r.text()).trim()) > 0) return; // the timer is renewed by the caller
		} catch {}
		await this.stop();
	}
}

async function allowed(req: Request): Promise<boolean> {
	const ip = req.headers.get("CF-Connecting-IP") || "0";
	const cache = (caches as unknown as { default: Cache }).default;
	const key = new Request(new URL(`/.wisp-rl/${encodeURIComponent(ip)}`, req.url));
	const now = Date.now();
	const hit = await cache.match(key);
	let n = 1, start = now;
	if (hit) {
		const [c, t] = String(await hit.text()).split(":");
		start = Number(t) || now;
		n = (Number(c) || 0) + 1;
		if (now - start > 60_000) { n = 1; start = now; }
	}
	if (n > RATE_LIMIT) return false;
	await cache.put(key, new Response(`${n}:${start}`, { headers: { "Cache-Control": "max-age=60" } }));
	return true;
}

export default {
	async fetch(req: Request, env: Env): Promise<Response> {
		if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Wisp relay: WebSocket only\n", { status: 426 });
		const origins = env.WISP_ORIGINS.split(",").map((s) => s.trim());
		if (!origins.includes(req.headers.get("Origin") ?? "")) return new Response("forbidden\n", { status: 403 });
		if (!(await allowed(req))) return new Response("rate limited\n", { status: 429 });
		const relay = await getRandom(env.RELAY, INSTANCES);
		return relay.fetch(req);
	},
};
