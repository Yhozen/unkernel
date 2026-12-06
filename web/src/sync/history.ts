// SPDX-License-Identifier: MIT
// A synced machine's history: checkpoints (immutable objects m/<seq>-<sha256>.json, each the disk's packs
// and the session as they were) listed in the head, newest last. Which ones a head keeps (retain()) is
// the only policy here; the server's collector (server/r2-gc.ts) keeps every object a kept checkpoint
// or the head names, and deletes the rest a grace period after it first finds them unnamed.
import type { DiskRef, SessRef } from "./codec.ts";

export type Reason = "auto" | "suspend" | "handoff" | "manual" | "before-rollback" | "rollback" | "fork";

/** A checkpoint as the head lists it. */
export interface HistoryEntry {
	seq: number;
	key: string;
	time: number;
	reason: Reason;
	label?: string;
	device: string;
	dname: string;
	session: boolean;
	/** The disk's packs' bytes (what a rollback downloads at most). */
	bytes: number;
	rolledBackFrom?: number;
	/** Machines forked from this checkpoint (their heads name its objects): it is kept for good, like a labelled one. */
	forks?: string[];
	/** A fork's first checkpoint: the machine and checkpoint it was forked from. */
	forkedFrom?: { machine: string; seq: number };
}

/** The checkpoint object. */
export interface Checkpoint {
	v: 1;
	machine: string;
	seq: number;
	parent: number | null;
	time: number;
	device: string;
	reason: Reason;
	label?: string;
	rolledBackFrom?: number;
	forkedFrom?: { machine: string; seq: number };
	spec?: unknown;
	disk: DiskRef | null;
	session: SessRef | null;
}

const HOUR = 3600_000, DAY = 24 * HOUR;

/**
 * The checkpoints a head keeps: the last `last`, the newest of each hour of the last day, the newest of
 * each day of the last 30, every labelled one, and every one a fork was made from. In seq order.
 */
export function retain(entries: HistoryEntry[], now: number, last = 20): HistoryEntry[] {
	const desc = [...entries].sort((a, b) => b.seq - a.seq);
	const keep = new Set<number>();
	desc.slice(0, last).forEach((e) => keep.add(e.seq));
	const hours = new Set<number>(), days = new Set<number>();
	for (const e of desc) {
		if (e.label || e.forks?.length) keep.add(e.seq);
		const age = now - e.time;
		const h = Math.floor(e.time / HOUR), d = Math.floor(e.time / DAY);
		if (age < DAY && !hours.has(h)) { hours.add(h); keep.add(e.seq); }
		if (age < 30 * DAY && !days.has(d)) { days.add(d); keep.add(e.seq); }
	}
	return entries.filter((e) => keep.has(e.seq)).sort((a, b) => a.seq - b.seq);
}

/** Every object a checkpoint (or a head) names: its packs, its session's head and bundles. */
export function objectsOf(x: { disk: DiskRef | null; session: SessRef | null }): string[] {
	return [...(x.disk?.packs.map((p) => p.key) ?? []), ...(x.session ? [x.session.head, ...x.session.bundles] : [])];
}

/** `mine` with the forks `theirs` (the head as another writer left it) records on the same checkpoints. */
export function mergeForks(mine: HistoryEntry[], theirs: HistoryEntry[] | undefined): HistoryEntry[] {
	const by = new Map((theirs ?? []).filter((e) => e.forks?.length).map((e) => [e.seq, e.forks!]));
	if (!by.size) return mine;
	return mine.map((e) => (by.has(e.seq) ? { ...e, forks: [...new Set([...(e.forks ?? []), ...by.get(e.seq)!])] } : e));
}

/** A key of another machine's object, as a fork's head names it: relative to the fork's own prefix (`../<machine>/<key>`). */
export const foreignKey = (machine: string, key: string): string => (key.startsWith("../") ? key : `../${machine}/${key}`);
