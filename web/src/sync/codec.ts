// SPDX-License-Identifier: MIT
// What the sync worker (worker.ts) shares: hashing, gzip, the session's
// bundle records, a bounded pool, and the head's shape (layout 2).
import type { HistoryEntry } from "./history.ts";

/** A pack: one segment of the tracked disk (js/core/tracked-disk.ts), gzipped, at packs/<seq>-<device>-<sha256>. */
export interface PackRef { key: string; device: string; seq: number; blocks: number; bytes: number }

/** The disk the packs make, applied in order to an empty disk. */
export interface DiskRef { name: string; version: string; size: number; identity: string; uid: string; gen: number; packs: PackRef[] }

/** A suspended session: its head object (magic, header, input) and the bundles that hold its 64 KiB chunks. */
export interface SessRef { meta: Record<string, unknown>; head: string; list: Array<[number, string]>; bundles: string[] }

/** Who runs the machine now (the device that last claimed it). */
export interface Owner { device: string; name: string; since: number }

/** v2/<machine>/head.json: the one object written with compare-and-swap. */
export interface Head {
	v: 2;
	seq: number;
	time: number;
	device: string;
	disk: DiskRef | null;
	session: SessRef | null;
	owner: Owner | null;
	/** What the machine is (src/machine/spec.ts): written by the device that made it, kept by every head after. */
	spec?: unknown;
	/** Its checkpoints, oldest first, as retain() keeps them (src/sync/history.ts). */
	history?: HistoryEntry[];
	/** Hand-off (worker.ts): another device asks for the machine, ... */
	want?: { device: string; name: string; id: string; at: number } | null;
	/** ... the owner, parked with its state in the head, offers it (`seen`: the asker is downloading, `declined`: it will not take it), ... */
	offer?: { id: string; to: string; at: number; seen?: number; declined?: boolean } | null;
	/** ... and the asker took it (the owner then stops). Exactly one of the two head writes, the asker's accept or the owner's taking it back, wins. */
	accepted?: string | null;
	/** A fork: the machine and checkpoint it was made from (its packs and session chunks are named as ../<machine>/…). */
	forkedFrom?: { machine: string; seq: number } | null;
}

export const BUNDLE_MAGIC = "KWSESS1\n";
export const CHUNK = 65536;
const enc = new TextEncoder();

export const hex = (b: ArrayBuffer | Uint8Array): string => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
export const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g)!, (h) => parseInt(h, 16));
export const sha = async (u: Uint8Array): Promise<string> => hex(await crypto.subtle.digest("SHA-256", u as Uint8Array<ArrayBuffer>));
export const gzip = async (u: Uint8Array): Promise<Uint8Array> => new Uint8Array(await new Response(new Blob([u as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
export const gunzip = async (u: Uint8Array): Promise<Uint8Array> => new Uint8Array(await new Response(new Blob([u as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());

/** A bundle: "KWSESS1\n", then records of 32 bytes of sha256, a u32 LE length and the chunk gzipped. */
export function encodeBundle(chunks: Array<[string, Uint8Array]>): Uint8Array {
	let n = BUNDLE_MAGIC.length;
	for (const [, z] of chunks) n += 36 + z.length;
	const out = new Uint8Array(n), dv = new DataView(out.buffer);
	out.set(enc.encode(BUNDLE_MAGIC));
	let p = BUNDLE_MAGIC.length;
	for (const [h, z] of chunks) {
		out.set(unhex(h), p);
		dv.setUint32(p + 32, z.length, true);
		out.set(z, p + 36);
		p += 36 + z.length;
	}
	return out;
}

/** A bundle's records: [sha256 hex, the chunk gzipped]. */
export function* bundleRecords(u: Uint8Array): Generator<[string, Uint8Array]> {
	if (new TextDecoder().decode(u.subarray(0, BUNDLE_MAGIC.length)) !== BUNDLE_MAGIC) throw new Error("not a session bundle");
	const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
	for (let p = BUNDLE_MAGIC.length; p < u.length;) {
		const h = hex(u.subarray(p, p + 32)), n = dv.getUint32(p + 32, true);
		yield [h, u.subarray(p + 36, p + 36 + n)];
		p += 36 + n;
	}
}

/** Run up to `n` of the jobs at a time, results in order. */
export async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let i = 0;
	await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
		while (i < items.length) { const k = i++; out[k] = await fn(items[k]!); }
	}));
	return out;
}
