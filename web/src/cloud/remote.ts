// SPDX-License-Identifier: MIT
// Cloud persistence behind one small interface. The state worker
// (src/turso/worker.ts) keeps the machine's state in one local SQLite file in
// OPFS (Turso's wasm engine) with the same tables for every cloud: blocks and
// meta (the data disk), sess and sess_chunks (the suspended session). How that
// file reaches the cloud, and comes back on another device, is a CloudRemote:
//
//   turso  Turso's own sync: the file is a replica of a Turso Cloud database (turso.ts)
//   r2     content-addressed packs of changed blocks and a head.json on R2, written
//          with a compare-and-swap that is also the lease between devices (r2.ts)
//   none   the file stays in this browser (none.ts)
//
// The worker calls open() once, pull() before the kernel reads a block, and
// push() in the background after its commits. A remote with tracksChanges asks
// the worker to record each committed block in the table dirty(b, seq).

/** The local database, as sync-wasm's connection gives it (the worker's only use of it). */
export interface LocalDb {
	exec(sql: string): Promise<void>;
	prepare(sql: string): Promise<Stmt>;
	push?(): Promise<void>;
	pull?(): Promise<unknown>;
	stats?(): Promise<unknown>;
}
export interface Stmt {
	run(...args: unknown[]): Promise<unknown>;
	get(...args: unknown[]): Promise<any>;
	all(...args: unknown[]): Promise<any[]>;
}

/** What the worker lends a remote: its connection, its lock (one transaction at a time), its status channel. */
export interface SyncCtx {
	db: LocalDb;
	/** A cached prepared statement. */
	st(sql: string): Promise<Stmt>;
	/** Run fn alone on the connection (no commit interleaves). */
	locked<T>(fn: () => Promise<T>): Promise<T>;
	/** Run fn in one transaction, alone on the connection. */
	tx<T>(fn: () => Promise<T>): Promise<T>;
	say(m: Record<string, unknown>): void;
}

export interface SyncStats { ms: number; bytes?: number; objects?: number; skipped?: boolean; [k: string]: unknown }

export interface CloudRemote {
	readonly kind: "turso" | "r2" | "none";
	/** Does push() need the dirty(b, seq) table? (Turso's sync tracks its own changes.) */
	readonly tracksChanges: boolean;
	/** Where the state goes, for the page's status line ("Turso Cloud", "R2"), or null: nowhere. */
	readonly label: string | null;
	/** Open the local SQLite file (a Turso replica, or local only). */
	open(path: string): Promise<LocalDb>;
	/** Once the worker's tables exist: the remote's own. */
	init?(ctx: SyncCtx): Promise<void>;
	/** Before the boot: make the local file the cloud's latest state. */
	pull(ctx: SyncCtx): Promise<SyncStats>;
	/** After commits, in the background: send what changed since the last push. Throws LeaseLost when another device wrote since. */
	push(ctx: SyncCtx): Promise<SyncStats>;
}

/** Another device wrote the cloud's state after this one last read it: this one stops pushing. */
export class LeaseLost extends Error {
	override name = "LeaseLost";
}

let connectFn: ((opts: Record<string, unknown>) => Promise<LocalDb>) | null = null;
/** sync-wasm's connect(), loaded in this worker (see the note in the body). */
export async function syncWasmConnect(opts: Record<string, unknown>): Promise<LocalDb> {
	if (!connectFn) {
		// The package runs its engine on a page's thread and treats any worker as its own I/O worker
		// (database-wasm-common isWebWorker(): self instanceof WorkerGlobalScope). Here the engine is meant
		// to be in this worker, so the check must fail; the I/O worker it starts sees a normal worker scope.
		(self as unknown as { WorkerGlobalScope: unknown }).WorkerGlobalScope = undefined;
		connectFn = (await import("@tursodatabase/sync-wasm/vite")).connect as unknown as typeof connectFn;
	}
	return connectFn!(opts);
}

/** A local-only database file (no sync of Turso's own). */
export const openLocal = (path: string) => syncWasmConnect({ path, url: null });
