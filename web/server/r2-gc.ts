// SPDX-License-Identifier: MIT
// The collector of a synced machine's objects (layout 2, v2/<machine>/: src/sync/), run by the server only
// (POST /_r2/v2/<machine>/gc: server/r2-dev.ts, deploy/worker.ts), with its policy fixed here, so the route
// can be open without letting a caller delete what a machine uses. An object is kept while the head, or a
// checkpoint the head lists, names it. Any other object is marked the first time it is found unnamed (in
// gc.json, which pages cannot write) and deleted once it stayed unnamed for `grace` (24 h on Cloudflare):
// that covers an upload whose head is still being written, and a checkpoint just dropped from the list.
// Just before deleting, the head is read again; what a newer head names is kept. A pack is never
// re-uploaded under the same key (each key is unique per upload), so a deleted key never comes back.

export interface GcStore {
	get(key: string): Promise<{ text: string; etag: string } | null>;
	put(key: string, body: string): Promise<void>;
	list(prefix: string): Promise<string[]>;
	delete(keys: string[]): Promise<void>;
}

export interface GcResult { objects: number; named: number; unnamed: number; deleted: number; marked: number; ms: number }

type Named = { disk?: { packs: Array<{ key: string }> } | null; session?: { head: string; bundles: string[] } | null };
type HeadLike = Named & { history?: Array<{ key: string }> };

export const GC_GRACE_MS = 24 * 3600_000;
export const GC_KEY = /^v2\/[A-Za-z0-9_-]{1,64}\/gc$/;

function namedBy(x: Named, prefix: string, into: Set<string>): void {
	for (const p of x.disk?.packs ?? []) into.add(prefix + p.key);
	if (x.session) { into.add(prefix + x.session.head); for (const b of x.session.bundles) into.add(prefix + b); }
}

/** What the head and its checkpoints name (full keys), and the head's etag. */
async function named(store: GcStore, prefix: string): Promise<{ keys: Set<string>; etag: string | null }> {
	const keys = new Set<string>([`${prefix}head.json`, `${prefix}gc.json`]);
	const got = await store.get(`${prefix}head.json`);
	if (!got) return { keys, etag: null };
	const head = JSON.parse(got.text) as HeadLike;
	namedBy(head, prefix, keys);
	for (const h of head.history ?? []) {
		keys.add(prefix + h.key);
		const cp = await store.get(prefix + h.key);
		if (cp) namedBy(JSON.parse(cp.text) as Named, prefix, keys);
	}
	return { keys, etag: got.etag };
}

export async function collect(store: GcStore, machine: string, { now = Date.now(), grace = GC_GRACE_MS }: { now?: number; grace?: number } = {}): Promise<GcResult> {
	const t0 = Date.now();
	const prefix = `v2/${machine}/`;
	const marks = JSON.parse((await store.get(`${prefix}gc.json`))?.text ?? "{}") as Record<string, number>;
	let { keys, etag } = await named(store, prefix);
	const all = await store.list(prefix);
	const unnamed = all.filter((k) => !keys.has(k));
	const next: Record<string, number> = {};
	let due: string[] = [];
	for (const k of unnamed) {
		next[k] = marks[k] ?? now;
		if (now - next[k]! >= grace) due.push(k);
	}
	if (due.length) {
		// A head written meanwhile may name some of them now.
		const again = await named(store, prefix);
		if (again.etag !== etag) { keys = again.keys; etag = again.etag; due = due.filter((k) => !keys.has(k)); }
		await store.delete(due);
		for (const k of due) delete next[k];
	}
	await store.put(`${prefix}gc.json`, JSON.stringify(next));
	return { objects: all.length, named: all.length - unnamed.length, unnamed: unnamed.length, deleted: due.length, marked: Object.keys(next).length, ms: Date.now() - t0 };
}
