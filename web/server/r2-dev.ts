// SPDX-License-Identifier: MIT
// The dev server's stand-in for R2 (src/cloud/r2.ts): /_r2/<key> GET and PUT,
// kept as files in KW_R2_DIR (default web/.r2), with ETags and the conditional
// PUT that R2 has (If-Match, If-None-Match: *; 412 when the condition fails),
// which is the lease between devices. On Cloudflare deploy/worker.ts answers
// the same route from an R2 bucket. Also /_cloud/.config: which clouds the
// page may use ({ turso: { host } | null, r2: true }).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tursoConfig } from "./turso-proxy.ts";

/**
 * The keys a page may read and write. Layout 1 (src/cloud/r2.ts): <machine>/head.json, <machine>/packs/<sha256>,
 * <machine>/sess/<sha256>. Layout 2 (src/sync/): v2/<machine>/head.json, v2/<machine>/(packs|sess)/<seq>-<device>-<sha256>.
 */
export const R2_KEY = /^(?:[A-Za-z0-9_-]{1,64}\/(head\.json|(packs|sess)\/[0-9a-f]{64})|v2\/[A-Za-z0-9_-]{1,64}\/(head\.json|(packs|sess)\/\d{1,12}-[A-Za-z0-9_-]{1,40}-[0-9a-f]{64}))$/;
const ISO = { "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" };

export function r2Dev(dir = process.env.KW_R2_DIR || path.resolve(import.meta.dirname, "../.r2")) {
	const file = (key: string) => path.join(dir, key);
	const etagOf = (u: Buffer) => `"${createHash("sha256").update(u).digest("hex").slice(0, 32)}"`;
	const read = (key: string) => { try { return readFileSync(file(key)); } catch { return null; } };
	return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
		const u = req.url?.split("?")[0] ?? "";
		if (u === "/_cloud/.config") {
			const t = tursoConfig();
			res.writeHead(200, { ...ISO, "content-type": "application/json" }).end(JSON.stringify({ turso: t ? { host: new URL(t.url).host } : null, r2: true }));
			return;
		}
		if (!u.startsWith("/_r2/")) return next();
		const key = decodeURIComponent(u.slice("/_r2/".length));
		if (!R2_KEY.test(key)) { res.writeHead(400, ISO).end("bad key"); return; }
		if (req.method === "GET" || req.method === "HEAD") {
			const b = read(key);
			if (!b) { res.writeHead(404, ISO).end(); return; }
			res.writeHead(200, { ...ISO, etag: etagOf(b), "content-type": "application/octet-stream", "content-length": b.length });
			res.end(req.method === "HEAD" ? undefined : b);
			return;
		}
		if (req.method !== "PUT") { res.writeHead(405, ISO).end(); return; }
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = Buffer.concat(chunks);
		// the check and the write with no await between them: one PUT at a time on this process
		const cur = read(key), ifMatch = req.headers["if-match"], ifNone = req.headers["if-none-match"];
		if ((ifMatch && (!cur || etagOf(cur) !== ifMatch)) || (ifNone === "*" && cur)) { res.writeHead(412, ISO).end("precondition failed"); return; }
		mkdirSync(path.dirname(file(key)), { recursive: true });
		const tmp = `${file(key)}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, body); renameSync(tmp, file(key));
		res.writeHead(200, { ...ISO, etag: etagOf(body) }).end();
	};
}
