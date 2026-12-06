// SPDX-License-Identifier: MIT
// The sync worker's own records, in IndexedDB "kwsync:<machine>": where the
// local disk stands against the cloud, the packs uploaded but not yet in a
// head, and the suspended session (its chunks gzipped, by sha256). The disk's
// blocks are never here: they are in the OPFS disk, and the changed ones in
// the tracker's segments (js/core/tracked-disk.ts).
import type { Head, PackRef } from "./codec.ts";

export interface LocalState {
	/** The head as this device last read or wrote it, and its etag (the compare-and-swap's). */
	head: Head | null;
	etag: string | null;
	/** Uploaded segments not yet named by a head, oldest first. */
	pending: Array<PackRef & { complete: boolean; sweep?: number; gen: number; uid: string; at?: number }>;
	/** A rollback from this browser: its next pull drops local changes without calling it a conflict. */
	quiet?: boolean;
	/** When this device last asked the cloud to collect the machine's unnamed objects (worker.ts collectSometimes()). */
	gcAt?: number;
	/** Which bundle on the cloud holds a session chunk (sha256 to key), as far as this device knows. */
	bundleOf: Record<string, string>;
}

export interface LocalSession { meta: Record<string, unknown>; head: Uint8Array; list: Array<[number, string]> }

const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export class Local {
	db!: IDBDatabase;
	readonly name: string;
	constructor(name: string) { this.name = name; }

	async open(): Promise<this> {
		const r = indexedDB.open(this.name, 1);
		r.onupgradeneeded = () => {
			const db = r.result;
			db.createObjectStore("state");
			db.createObjectStore("chunks");
		};
		this.db = await req(r);
		return this;
	}

	async #run<T>(stores: string[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => Promise<T> | T): Promise<T> {
		const t = this.db.transaction(stores, mode, { durability: "strict" });
		const done = new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error ?? new Error("aborted")); });
		const out = await fn(t);
		await done;
		return out;
	}

	async state(): Promise<LocalState> {
		const s = await this.#run(["state"], "readonly", (t) => req(t.objectStore("state").get("s")));
		return (s as LocalState | undefined) ?? { head: null, etag: null, pending: [], bundleOf: {} };
	}

	setState(s: LocalState): Promise<void> {
		return this.#run(["state"], "readwrite", (t) => { t.objectStore("state").put(s, "s"); });
	}

	async session(): Promise<LocalSession | null> {
		return ((await this.#run(["state"], "readonly", (t) => req(t.objectStore("state").get("session")))) as LocalSession | undefined) ?? null;
	}

	async missing(hashes: string[]): Promise<Set<string>> {
		return this.#run(["chunks"], "readonly", async (t) => {
			const s = t.objectStore("chunks"), out = new Set<string>();
			await Promise.all([...new Set(hashes)].map(async (h) => { if ((await req(s.count(h))) === 0) out.add(h); }));
			return out;
		});
	}

	/** Store chunks (gzipped, by sha256), then the session that lists them, in one transaction; chunks no session lists go. */
	putSession(s: LocalSession | null, chunks: Array<[string, Uint8Array]>): Promise<void> {
		return this.#run(["state", "chunks"], "readwrite", async (t) => {
			const c = t.objectStore("chunks");
			for (const [h, z] of chunks) c.put(z, h);
			if (s) t.objectStore("state").put(s, "session");
			else t.objectStore("state").delete("session");
			const keep = new Set(s?.list.map(([, h]) => h) ?? []);
			for (const k of (await req(c.getAllKeys())) as string[]) if (!keep.has(k)) c.delete(k);
		});
	}

	async chunks(hashes: string[]): Promise<Map<string, Uint8Array>> {
		return this.#run(["chunks"], "readonly", async (t) => {
			const s = t.objectStore("chunks"), out = new Map<string, Uint8Array>();
			await Promise.all([...new Set(hashes)].map(async (h) => { const v = await req(s.get(h)); if (v) out.set(h, v as Uint8Array); }));
			return out;
		});
	}
}
