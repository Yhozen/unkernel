// SPDX-License-Identifier: MIT
// A machine described as data (stored in its head on the cloud, cached in
// localStorage per machine), so that every device boots the same machine
// whatever its URL or saved settings say, and so that another kind of
// machine (Android, FreeBSD: a kernel, images and host code of its own) is a
// new adapter, not a new page. A kind's adapter says which settings define a
// machine of that kind, makes a spec from this load's config when a machine
// is created, and says whether a suspended session of the machine can resume
// on this host or must boot cold from the same disk.
import type { Config } from "../config.ts";

export interface MachineSpec {
	v: 1;
	/** The adapter (KINDS): "linux". */
	kind: string;
	created: number;
	/** The page that made it: the kernel's release tag and Linux version (__KW_BUILD__). */
	build: { kernel: string; linux: string };
	/** The settings that define the machine (config.ts names): they win over the URL's and the saved ones. */
	settings: Record<string, string>;
	/** What a host must have to resume a session of it, rather than boot the disk cold. */
	needs: { cpus: number; kernel: string; gl?: boolean; vk?: boolean };
	caps: { suspend: boolean };
}

/** What this host can do, for canResume(). */
export interface Host { kernel: string; cpuMax: number; gl: boolean; vk: boolean }

export type ResumeVerdict = { resume: true } | { resume: false; why: string };

export interface MachineKind {
	kind: string;
	/** The config.ts settings a machine of this kind is defined by. */
	settings: readonly string[];
	/** A new machine from this load's config. */
	specFrom(cfg: Config): MachineSpec;
	/** Can a session suspended on `spec` resume here, or must this host boot the disk cold (and why)? */
	canResume(spec: MachineSpec, host: Host): ResumeVerdict;
}

const kinds = new Map<string, MachineKind>();
export function registerKind(k: MachineKind): void { kinds.set(k.kind, k); }
export function kindOf(spec: MachineSpec): MachineKind | undefined { return kinds.get(spec.kind); }

export function isSpec(x: unknown): x is MachineSpec {
	const s = x as MachineSpec | null;
	return !!s && s.v === 1 && typeof s.kind === "string" && !!s.settings && typeof s.settings === "object" && !!s.needs;
}

export function canResume(spec: MachineSpec, host: Host): ResumeVerdict {
	const k = kindOf(spec);
	if (!k) return { resume: false, why: `this page has no adapter for ${spec.kind} machines` };
	if (!spec.caps.suspend) return { resume: false, why: `a ${spec.kind} machine cannot be suspended` };
	return k.canResume(spec, host);
}

/** The settings a spec fixes (only its kind's names; an unknown kind fixes none). */
export function specSettings(spec: MachineSpec): Record<string, string> {
	const k = kindOf(spec);
	if (!k) return {};
	return Object.fromEntries(Object.entries(spec.settings).filter(([n]) => k.settings.includes(n)));
}

const cacheKey = (machine: string) => `kw.spec.${machine}`;

export function cachedSpec(machine: string): MachineSpec | null {
	try {
		const s: unknown = JSON.parse(localStorage.getItem(cacheKey(machine)) ?? "null");
		return isSpec(s) ? s : null;
	} catch {
		return null;
	}
}

export function cacheSpec(machine: string, spec: MachineSpec): void {
	try { localStorage.setItem(cacheKey(machine), JSON.stringify(spec)); } catch {}
}

/**
 * ?datastore=sync: the machine's spec before the config is read: from its
 * head on the cloud (a short wait), else the one this browser cached, else
 * null (a new machine: the config makes one).
 */
export async function machineSpecFor(search: string, origin = location.origin): Promise<{ machine: string; spec: MachineSpec | null } | null> {
	const q = new URLSearchParams(search);
	// sync is the default store (config.ts datastoreFor()); another one asked for: no machine spec
	if (q.has("datastore") && q.get("datastore") !== "sync") return null;
	const machine = /^[A-Za-z0-9_-]{1,64}$/.test(q.get("machine") ?? "") ? q.get("machine")! : "default";
	try {
		const r = await fetch(`${origin}/_r2/v2/${machine}/head.json`, { cache: "no-store", signal: AbortSignal.timeout(4000) });
		if (r.status === 404) return { machine, spec: null };
		if (r.ok) {
			const head = (await r.json()) as { spec?: unknown };
			if (isSpec(head.spec)) { cacheSpec(machine, head.spec); return { machine, spec: head.spec }; }
		}
	} catch {}
	return { machine, spec: cachedSpec(machine) };
}
