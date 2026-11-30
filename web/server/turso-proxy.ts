// SPDX-License-Identifier: MIT
// The page's way to Turso Cloud: /_turso/<path> is forwarded to the
// database's https URL with its auth token added here, so the token never
// reaches the page (src/turso/). The database and token come from
// TURSO_URL and TURSO_TOKEN, or from the file KW_TURSO_ENV (default
// ~/.config/unkernel-turso/turso.env, lines of NAME=value). Without them the
// route answers 503 and the page keeps its local replica only.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

export const TURSO_PREFIX = "/_turso";

export function tursoConfig(): { url: string; token: string } | null {
	let url = process.env.TURSO_URL, token = process.env.TURSO_TOKEN;
	if (!url || !token) {
		try {
			const file = process.env.KW_TURSO_ENV || path.join(homedir(), ".config/unkernel-turso/turso.env");
			for (const line of readFileSync(file, "utf8").split("\n")) {
				const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
				if (m?.[1] === "TURSO_URL") url ||= m[2];
				if (m?.[1] === "TURSO_TOKEN") token ||= m[2];
			}
		} catch {}
	}
	if (!url || !token) return null;
	return { url: url.replace(/^libsql:\/\//, "https://").replace(/\/$/, ""), token };
}

const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "origin", "referer", "cookie", "authorization"]);

/** Connect-style middleware (Vite's dev server; the Nitro handler wraps it). */
export function tursoProxy() {
	const cfg = tursoConfig();
	const iso = { "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" };
	return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
		if (!req.url?.startsWith(TURSO_PREFIX + "/") && req.url !== TURSO_PREFIX) return next();
		// what the page may know: whether there is a database, and its host (never the token)
		if (req.url === `${TURSO_PREFIX}/.config`) {
			res.writeHead(200, { ...iso, "content-type": "application/json" }).end(JSON.stringify(cfg ? { host: new URL(cfg.url).host } : {}));
			return;
		}
		if (!cfg) { res.writeHead(503, { ...iso, "content-type": "text/plain" }).end("no Turso database configured (TURSO_URL, TURSO_TOKEN)"); return; }
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const headers: Record<string, string> = { authorization: `Bearer ${cfg.token}` };
		for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && typeof v === "string") headers[k] = v;
		try {
			const r = await fetch(cfg.url + req.url.slice(TURSO_PREFIX.length), {
				method: req.method, headers, body: chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined,
			});
			const out: Record<string, string> = { ...iso };
			r.headers.forEach((v, k) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v; });
			res.writeHead(r.status, out);
			if (r.body) for await (const c of r.body) res.write(c);
			res.end();
		} catch (e) {
			res.writeHead(502, { ...iso, "content-type": "text/plain" }).end(`Turso: ${(e as Error).message}`);
		}
	};
}
