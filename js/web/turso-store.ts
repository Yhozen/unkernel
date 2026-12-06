// SPDX-License-Identifier: MIT
// Overlay persistence in a Turso database (openDataDisk({ backend: "turso" })):
// the CowDisk's store, kept by the page's Turso worker (web/src/turso/worker.ts),
// which this talks to over the BroadcastChannel the page named in the disk's
// spec. The worker owns the database (a local replica in OPFS of a database in
// Turso Cloud) and the network: here there is no SQL and no sync, only the
// OverlayStore's operations as messages. A save is accepted into the worker's
// ordered write-behind queue and committed and pushed from there, so a flush
// does not wait for the database or the network (the worker holds a flush back
// only when its queue is past its memory limit).
import type { OverlayStore, StoreIndex } from "../core/block.ts";

export interface TursoStoreOptions {
	/** The BroadcastChannel the Turso worker listens on. */
	channel: string;
	log?: (msg: string) => void;
	/** How long an operation may take before it fails, ms (default 120 s: a first open may wait for a pull). */
	timeoutMs?: number;
}

export class TursoStore implements OverlayStore {
	readonly name: string;
	#bc: BroadcastChannel;
	#id = 0;
	#waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
	#timeoutMs: number;

	constructor({ channel, timeoutMs = 120_000, name = "turso:kwdata-v1" }: TursoStoreOptions & { name?: string }) {
		// the same on every load and every device (a snapshot records it: a session resumes only on the same store)
		this.name = name;
		this.#timeoutMs = timeoutMs;
		// the worker's disk channel: the page does not listen there, so blocks never cross its thread
		this.#bc = new BroadcastChannel(`${channel}:disk`);
		this.#bc.onmessage = (e: MessageEvent) => {
			const m = e.data;
			if (!m || m.re === undefined) return;
			const w = this.#waiting.get(m.re);
			if (!w) return;
			this.#waiting.delete(m.re);
			clearTimeout(w.timer);
			if (m.ok) w.resolve(m.result); else w.reject(Object.assign(new Error(String(m.error)), { name: "TursoStoreError" }));
		};
	}

	#call<T>(op: string, ...args: unknown[]): Promise<T> {
		const id = ++this.#id;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#waiting.delete(id);
				reject(Object.assign(new Error(`the Turso worker did not answer ${op} within ${this.#timeoutMs / 1000} s`), { name: "TursoStoreError" }));
			}, this.#timeoutMs);
			this.#waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
			this.#bc.postMessage({ id, op, args });
		});
	}

	async open(identity: string, opts: { onMismatch?: "clear" | "refuse"; write?: boolean } = {}): Promise<StoreIndex> {
		const r = await this.#call<Omit<StoreIndex, "keys"> & { keys: number[] }>("open", identity, opts);
		return { ...r, keys: new Set(r.keys) };
	}

	async getBlocks(blocks: number[]): Promise<Map<number, Uint8Array>> {
		if (!blocks.length) return new Map();
		return new Map(await this.#call<Array<[number, Uint8Array]>>("getBlocks", blocks));
	}

	save(puts: Array<[number, Uint8Array]>, dels: number[] = [], meta?: { gen: number }): Promise<void> {
		return this.#call<void>("save", puts, dels, meta);
	}

	seed(entries: Iterable<[number, Uint8Array]>, identity: string): Promise<string> {
		return this.#call<string>("seed", [...entries], identity);
	}

	identity(): Promise<string | undefined> {
		return this.#call<string | undefined>("identity");
	}

	meta(): Promise<{ identity?: string; initialized: boolean; uid?: string; gen: number; reset: boolean; fenced?: string }> {
		return this.#call("meta");
	}

	relabel(from: string, to: string, extra: Record<string, unknown> = {}): Promise<boolean> {
		return this.#call<boolean>("relabel", from, to, extra);
	}

	putMeta(entries: Record<string, unknown>): Promise<void> {
		return this.#call<void>("putMeta", entries);
	}

	clear(): Promise<void> {
		return this.#call<void>("clear");
	}

	count(): Promise<number> {
		return this.#call<number>("count");
	}

	async readAll(): Promise<Map<number, Uint8Array>> {
		return new Map(await this.#call<Array<[number, Uint8Array]>>("readAll"));
	}

	/** Wait until every accepted save is committed in the local database (a suspend, an export). */
	drain(): Promise<void> {
		return this.#call<void>("drain");
	}

	async close(): Promise<void> {
		for (const w of this.#waiting.values()) { clearTimeout(w.timer); w.reject(new Error("the Turso store was closed")); }
		this.#waiting.clear();
		this.#bc.close();
	}
}
