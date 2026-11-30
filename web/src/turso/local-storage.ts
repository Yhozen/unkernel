// SPDX-License-Identifier: MIT
// localStorage for a worker. @tursodatabase/sync-wasm keeps its sync
// metadata (the replica's generation and revision) with localStorage, which
// a worker does not have. This one is a Map loaded from IndexedDB before the
// database opens and written through to it; a write is awaited by flush(),
// which the Turso worker calls after every sync.
const DB = "kwturso:localstorage";

function idb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const r = indexedDB.open(DB, 1);
		r.onupgradeneeded = () => r.result.createObjectStore("kv");
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});
}

export async function installLocalStorage(): Promise<{ flush(): Promise<void> }> {
	const db = await idb();
	const map = new Map<string, string>();
	await new Promise<void>((resolve, reject) => {
		const tx = db.transaction("kv", "readonly"), s = tx.objectStore("kv");
		const keys = s.getAllKeys(), vals = s.getAll();
		tx.oncomplete = () => { keys.result.forEach((k, i) => map.set(String(k), String(vals.result[i]))); resolve(); };
		tx.onerror = () => reject(tx.error);
	});
	let pending: Promise<void> = Promise.resolve();
	const put = (k: string, v: string | null) => {
		pending = pending.then(() => new Promise<void>((resolve, reject) => {
			const tx = db.transaction("kv", "readwrite", { durability: "strict" });
			if (v === null) tx.objectStore("kv").delete(k); else tx.objectStore("kv").put(v, k);
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		}));
	};
	const storage = {
		getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
		setItem: (k: string, v: string) => { map.set(k, String(v)); put(k, String(v)); },
		removeItem: (k: string) => { map.delete(k); put(k, null); },
		clear: () => { for (const k of map.keys()) put(k, null); map.clear(); },
		key: (i: number) => [...map.keys()][i] ?? null,
		get length() { return map.size; },
	};
	(globalThis as unknown as { localStorage: typeof storage }).localStorage = storage;
	return { flush: () => pending };
}
