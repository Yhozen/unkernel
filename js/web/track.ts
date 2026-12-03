// SPDX-License-Identifier: MIT
// A tracked OPFS data disk in the kernel worker (DataDiskSpec.track): the
// tracker (core/tracked-disk.ts) with its files in kwsync/<id>, driven by the
// page's sync worker on BroadcastChannel `<channel>:track`. The worker only
// cuts when asked; the sync worker reads the segments from OPFS itself.
//
//   to the tracker    { t: "cut", id, all? } | { t: "sweep" } | { t: "pause", id } | { t: "resume" } | { t: "hello" }
//   from the tracker  { t: "dirty" } | { t: "ready", ...TrackerInfo } | { t: "reply", id, ok, value?, error? }
//
// Handlers run between the guest's turns (the worker yields to its event loop
// at idle and about every 20 ms), and while the kernel is parked in a snapshot.
import type { OpfsDisk } from "../core/opfs-disk.ts";
import { trackDisk, type Tracker } from "../core/tracked-disk.ts";
import { opfsSyncDir } from "./opfs.ts";

export interface TrackerInfo { id: string; uid: string; nextSeq: number; dirty: number; sweeping: boolean }

export type TrackIn =
	| { t: "cut"; id: number; all?: boolean }
	| { t: "sweep" }
	| { t: "pause"; id: number }
	| { t: "resume" }
	| { t: "hello" };

export type TrackOut =
	| { t: "dirty" }
	| ({ t: "ready" } & TrackerInfo)
	| { t: "reply"; id: number; ok: boolean; value?: unknown; error?: string };

/** Track `disk` (the data disk, id `<name>-<version>`) and answer on `<channel>:track`. */
export async function attachTracker(disk: OpfsDisk, id: string, { channel, segmentBlocks }: { channel: string; segmentBlocks?: number }, log: (m: string) => void): Promise<Tracker> {
	const bc = new BroadcastChannel(`${channel}:track`);
	const post = (m: TrackOut) => bc.postMessage(m);
	const t = await trackDisk(disk, { dir: await opfsSyncDir(id), segmentBlocks, log, onDirty: () => post({ t: "dirty" }) });
	const info = (): TrackerInfo => ({ id, uid: disk.uid ?? "", nextSeq: t.nextSeq, dirty: t.dirtyBlocks, sweeping: t.sweeping });
	bc.onmessage = (e: MessageEvent<TrackIn>) => {
		const m = e.data;
		const reply = (p: Promise<unknown>, id: number) =>
			p.then((value) => post({ t: "reply", id, ok: true, value }), (err: unknown) => post({ t: "reply", id, ok: false, error: (err as Error)?.message ?? String(err) }));
		if (m.t === "cut") void reply(t.cut({ all: m.all }), m.id);
		else if (m.t === "pause") void reply(t.pause(), m.id);
		else if (m.t === "resume") t.resume();
		else if (m.t === "sweep") t.startSweep();
		else if (m.t === "hello") post({ t: "ready", ...info() });
	};
	post({ t: "ready", ...info() });
	log(`[host] data disk: tracked (${t.dirtyBlocks} blocks to send${t.sweeping ? ", a sweep" : ""}; segments in kwsync/${id})`);
	return t;
}
