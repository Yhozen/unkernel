// SPDX-License-Identifier: MIT
// The Android page's disk images as whole files with Range requests (/android/img/NAME.img), assembled on the
// server from the 1 MiB pieces the Undroid site stores them as (img/NAME.json: size, piece size, version, the
// pieces that are all zeros and not stored, the ones stored without gzip; img/NAME/VERSION/NNNNNN). Undroid
// does this in a service worker (its web/sw.js), but the SDK reads the images from its kernel worker, whose
// script is not under /android/, so no service worker of that scope sees those requests. Shared by the dev
// server (android-assets.ts) and the Cloudflare Worker (deploy/worker.ts); `get` fetches a path of the site.

export const ANDROID_IMAGE = /^\/android\/img\/([a-z0-9_-]+)\.img$/;

interface Manifest { size: number; piece: number; version: string; encoding?: string; zero: Set<number>; plain: Set<number> }

type Get = (path: string) => Promise<Response>;

const manifests = new Map<string, Promise<Manifest>>();

async function manifest(get: Get, name: string): Promise<Manifest> {
	let m = manifests.get(name);
	if (!m) {
		m = get(`img/${name}.json`).then(async (r) => {
			if (!r.ok) throw new Error(`img/${name}.json: HTTP ${r.status}`);
			const j = await r.json() as Omit<Manifest, "zero" | "plain"> & { zero?: number[]; plain?: number[] };
			return { ...j, zero: new Set(j.zero ?? []), plain: new Set(j.plain ?? []) };
		});
		manifests.set(name, m);
		m.catch(() => manifests.delete(name));
		// A new version of the image: read the manifest again now and then.
		setTimeout(() => manifests.delete(name), 10 * 60_000);
	}
	return m;
}

async function piece(get: Get, name: string, m: Manifest, i: number): Promise<Uint8Array> {
	if (m.zero.has(i)) return new Uint8Array(Math.min(m.piece, m.size - i * m.piece));
	const r = await get(`img/${name}/${m.version}/${String(i).padStart(6, "0")}`);
	if (!r.ok) throw new Error(`img/${name} piece ${i}: HTTP ${r.status}`);
	if (m.encoding !== "gzip" || m.plain.has(i)) return new Uint8Array(await r.arrayBuffer());
	return new Uint8Array(await new Response(r.body!.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

/** Answer GET or HEAD of /android/img/NAME.img (with or without Range) from the pieces. */
export async function serveImage(get: Get, name: string, method: string, range: string | null): Promise<Response> {
	const iso = { "cross-origin-resource-policy": "same-origin", "accept-ranges": "bytes", "content-type": "application/octet-stream" };
	const m = await manifest(get, name);
	const etag = `"${m.version}"`;
	const r = /^bytes=(\d+)-(\d*)$/.exec(range ?? "");
	if (method === "HEAD") {
		return new Response(null, { status: 200, headers: { ...iso, "content-length": String(m.size), etag } });
	}
	let start = 0, end = m.size - 1;
	if (r) {
		start = Number(r[1]);
		end = r[2] !== "" ? Math.min(Number(r[2]), m.size - 1) : Math.min(m.size - 1, start + 16 * m.piece - 1);
	} else if (m.size > 64 * m.piece) {
		// no Range on a large image: its start, as 206 (as Undroid's sw.js answers)
		end = 16 * m.piece - 1;
	}
	if (start > end || start >= m.size) return new Response(null, { status: 416, headers: { ...iso, "content-range": `bytes */${m.size}` } });
	// at most 32 MiB in one answer
	end = Math.min(end, start + 32 * 1048576 - 1);
	const whole = !r && start === 0 && end === m.size - 1;
	const p0 = Math.floor(start / m.piece), p1 = Math.floor(end / m.piece);
	const parts = await Promise.all(Array.from({ length: p1 - p0 + 1 }, (_, k) => piece(get, name, m, p0 + k)));
	const out = new Uint8Array(end - start + 1);
	parts.forEach((part, k) => {
		const at = (p0 + k) * m.piece;
		const from = Math.max(start, at), to = Math.min(end, at + part.length - 1);
		out.set(part.subarray(from - at, to - at + 1), from - start);
	});
	return new Response(out, {
		status: whole ? 200 : 206,
		headers: { ...iso, "content-length": String(out.length), etag, ...(whole ? {} : { "content-range": `bytes ${start}-${end}/${m.size}` }) },
	});
}
