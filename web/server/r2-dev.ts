// SPDX-License-Identifier: MIT
// The dev server's object store: /_r2/<key> (server/objects.ts) kept as files in KW_R2_DIR (default
// web/.r2), with ETags and the conditional PUT that R2 has (If-Match, If-None-Match: *; 412 when the
// condition fails), which is the lease between devices. On Cloudflare deploy/worker.ts answers the same
// route from an R2 bucket. Also /_cloud/.config: which clouds the page may use
// ({ turso: { host } | null, r2: true }).
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { serveObjects, type ObjectBackend } from "./objects.ts";
import { tursoConfig } from "./turso-proxy.ts";

/** Objects as files under `dir` (one process writes them: the check and the write have no await between them). */
export function dirObjects(dir: string): ObjectBackend {
	const file = (key: string) => path.join(dir, key);
	const etagOf = (u: Buffer) => `"${createHash("sha256").update(u).digest("hex").slice(0, 32)}"`;
	const read = (key: string) => { try { return readFileSync(file(key)); } catch { return null; } };
	return {
		async get(key) { const b = read(key); return b ? { body: b, etag: etagOf(b) } : null; },
		async head(key) { const b = read(key); return b ? { etag: etagOf(b) } : null; },
		async put(key, body, cond) {
			const cur = read(key);
			if ((cond.ifMatch && (!cur || etagOf(cur) !== cond.ifMatch)) || (cond.ifNoneMatch === "*" && cur)) return null;
			mkdirSync(path.dirname(file(key)), { recursive: true });
			const tmp = `${file(key)}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(tmp, body); renameSync(tmp, file(key));
			return { etag: etagOf(Buffer.from(body.buffer, body.byteOffset, body.byteLength)) };
		},
		async list(prefix) {
			const out: string[] = [];
			const walk = (rel: string) => {
				let names: string[] = [];
				try { names = readdirSync(file(rel)); } catch { return; }
				for (const n of names) {
					const k = `${rel}${n}`;
					if (statSync(file(k)).isDirectory()) walk(`${k}/`);
					else if (!n.endsWith(".tmp")) out.push(k);
				}
			};
			walk(prefix);
			return out;
		},
		async delete(keys) { for (const k of keys) rmSync(file(k), { force: true }); },
	};
}

export function r2Dev(dir = process.env.KW_R2_DIR || path.resolve(import.meta.dirname, "../.r2")) {
	const objects = dirObjects(dir);
	return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
		const u = req.url?.split("?")[0] ?? "";
		if (u === "/_cloud/.config") {
			const t = tursoConfig();
			res.writeHead(200, { "cross-origin-resource-policy": "same-origin", "cache-control": "no-store", "content-type": "application/json" }).end(JSON.stringify({ turso: t ? { host: new URL(t.url).host } : null, r2: true }));
			return;
		}
		if (!u.startsWith("/_r2/")) return next();
		const r = await serveObjects(objects, {
			method: req.method ?? "GET",
			key: decodeURIComponent(u.slice("/_r2/".length)),
			header: (name) => { const v = req.headers[name]; return typeof v === "string" ? v : null; },
			body: async () => { const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer); return Buffer.concat(chunks); },
			// KW_GC_GRACE_MS shortens the collector's grace for tests
		}, { grace: Number(process.env.KW_GC_GRACE_MS) || undefined });
		const body = r.body as Uint8Array | string | undefined;
		res.writeHead(r.status, { ...r.headers, ...(body !== undefined ? { "content-length": Buffer.byteLength(body as string | Buffer) } : {}) });
		res.end(body);
	};
}
