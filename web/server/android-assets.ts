// SPDX-License-Identifier: MIT
// The Android page's large files (android/index.html, src/android/android.js): Undroid's kernel, initramfs,
// /data template and disk images (as 1 MiB pieces with a manifest, read through public/android/sw.js), taken
// from the Undroid site (https://undroid.dev, UNDROID_ORIGIN) rather than kept here. On the dev server they are
// cached on disk (KW_ANDROID_CACHE, default node_modules/.cache/undroid); on Cloudflare deploy/worker.ts proxies
// the same paths through the edge cache.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ANDROID_IMAGE, serveImage } from "./android-images.ts";

/** The paths under /android/ answered from the Undroid site (the rest of /android/ is this repo's). */
export const ANDROID_UPSTREAM = /^\/android\/(kernel\.wasm|base\.cpio|data-preboot-\d+\.kwsparse\.gz|img\/[A-Za-z0-9._/-]+)$/;
export const UNDROID_ORIGIN = process.env.UNDROID_ORIGIN || "https://undroid.dev";

export function androidAssets(dir = process.env.KW_ANDROID_CACHE || path.resolve(import.meta.dirname, "../node_modules/.cache/undroid")) {
	mkdirSync(dir, { recursive: true });
	/** A path of the Undroid site, cached on disk (the images' pieces and manifests). */
	const get = async (p: string): Promise<Response> => {
		const file = path.join(dir, createHash("sha1").update(`GET ${p} `).digest("hex"));
		if (!existsSync(file + ".json")) {
			const r = await fetch(`${UNDROID_ORIGIN}/${p}`);
			if (!r.ok) return r;
			writeFileSync(file, Buffer.from(await r.arrayBuffer()));
			writeFileSync(file + ".json", JSON.stringify({ status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "" } }));
		}
		return new Response(readFileSync(file));
	};
	return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
		const url = (req.url ?? "").split("?")[0]!;
		const img = ANDROID_IMAGE.exec(url);
		if (img && (req.method === "GET" || req.method === "HEAD")) {
			try {
				const r = await serveImage(get, img[1]!, req.method, req.headers.range ?? null);
				res.writeHead(r.status, Object.fromEntries(r.headers));
				res.end(req.method === "HEAD" ? undefined : Buffer.from(await r.arrayBuffer()));
			} catch (e) {
				res.writeHead(502, { "cross-origin-resource-policy": "same-origin" }).end(String((e as Error)?.message ?? e));
			}
			return;
		}
		const m = ANDROID_UPSTREAM.exec(url);
		if (!m || (req.method !== "GET" && req.method !== "HEAD") || m[1]!.includes("..")) return next();
		const key = createHash("sha1").update(`${req.method} ${m[1]} ${req.headers.range ?? ""}`).digest("hex");
		const file = path.join(dir, key);
		const iso = { "cross-origin-resource-policy": "same-origin", "cache-control": "no-cache" };
		try {
			if (!existsSync(file + ".json")) {
				const r = await fetch(`${UNDROID_ORIGIN}/${m[1]}`, { method: req.method, headers: req.headers.range ? { range: req.headers.range } : {} });
				const headers: Record<string, string> = {};
				for (const k of ["content-type", "content-range", "accept-ranges", "etag", "last-modified", "content-length"]) { const v = r.headers.get(k); if (v) headers[k] = v; }
				const body = req.method === "HEAD" ? Buffer.alloc(0) : Buffer.from(await r.arrayBuffer());
				if (req.method === "GET") headers["content-length"] = String(body.length);
				if (!r.ok) { res.writeHead(r.status, { ...headers, ...iso }).end(body); return; }
				writeFileSync(file, body);
				writeFileSync(file + ".json", JSON.stringify({ status: r.status, headers }));
			}
			const meta = JSON.parse(readFileSync(file + ".json", "utf8")) as { status: number; headers: Record<string, string> };
			res.writeHead(meta.status, { ...meta.headers, ...iso });
			res.end(req.method === "HEAD" ? undefined : readFileSync(file));
		} catch (e) {
			res.writeHead(502, iso).end(String((e as Error)?.message ?? e));
		}
	};
}
