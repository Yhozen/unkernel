# A machine that lives in the cloud and runs in any browser (this fork)

This fork keeps each machine's state in an object store (Cloudflare R2 on the deployed site), and runs the
machine in whichever browser opens it. No server runs a machine: the cloud only stores objects.

A machine is three things:

- **its data disk**: `/data`, and with it every change to the root file system, the user's home included;
- **its suspended session**: the running machine (memory, CPUs, devices), when it was suspended;
- **its spec**: what it is (distro, CPUs, disk size, devices).

One browser runs a machine at a time. Another browser that opens it asks for it, and the machine moves there
running, or starts from where it was saved.

Contents: [the parts](#the-parts) · [how the state reaches the cloud](#how-the-state-reaches-the-cloud) ·
[how it comes back](#how-the-state-comes-back) · [one browser at a time](#one-browser-at-a-time) ·
[history, rollback, cleanup](#history-rollback-and-cleanup) · [forks](#forks-copy-on-write) ·
[cloud backends](#cloud-backends) · [the spec](#the-spec-and-kinds) · [layout](#the-layout-in-the-store) ·
[measured](#measured-headless-chrome-swiftshader-this-vm-dev-server-one-run-each) · [limits](#limits-and-what-is-next) ·
[run and test](#run-it-and-test-it)

## The parts

```
page (main thread)              kernel worker                                sync worker (src/sync/worker.ts)
  boot.ts, session.ts ───────────────────────────────────────────────────▶   pull before the boot, push after
  Settings: <kw-history>        OpfsDisk ── trackDisk() ── segments ───────▶   packs, sessions, checkpoints
  (Effect UI)                   (js/core/tracked-disk.ts, js/web/track.ts)      │  ObjectStore (src/sync/objects.ts)
                                                                                ▼
                                             the page's server: /_r2/<key>  (web/server/objects.ts)
                                                                                │  ObjectBackend
                                                                                ▼
                                             an R2 bucket (deploy/worker.ts) · a folder (web/server/r2-dev.ts)
```

| Where | What it does |
|---|---|
| The kernel worker | Runs the kernel. Writes the disk (upstream's `OpfsDisk`: synchronous writes into 8 MiB extent files in OPFS). Records which blocks changed. |
| The sync worker, one per page | The only code that talks to the cloud. Makes the local disk the cloud's before the boot, and sends what changed while the machine runs. Keeps the suspended session. |
| The page | Starts both, asks the user the hand-off's questions, shows History. |
| The page's server | One route, `/_r2/<key>`: GET, HEAD, and PUT with `If-Match` or `If-None-Match: *`. Plus the collector. It holds the bucket's credentials; the page has none. |

The store is chosen with `?datastore=`:

| `?datastore=` | Where the disk is kept | How it reaches the cloud |
|---|---|---|
| `sync` (the default) | upstream's OPFS disk, one per machine (`?machine=`) | the sync worker: changed blocks in packs, a head written with compare-and-swap (this page) |
| `turso` | one SQLite file in OPFS (the first version) | Turso's own sync, or packs on R2, or nothing: `?cloud=turso\|r2\|none` ([backends](#cloud-backends)) |
| `opfs`, `idb` | upstream's disks | none |

## How the state reaches the cloud

In short: the kernel worker records which 4 KiB blocks of the disk changed. Every two seconds after a change,
the sync worker asks for a **cut**: the changed blocks, read back from the disk as one point in time. It
uploads each cut as a **pack**, and then writes a new **head**, a small JSON object that lists the packs in
order. Applying the packs in that order to an empty disk gives the disk.

### 1. Recording what changed

`trackDisk()` (`js/core/tracked-disk.ts`) replaces `write`, `writeZeroes` (a discard calls it), `flush` and
`snapshotSeal` on the `OpfsDisk` instance. It is not a wrapper, so the SDK's own checks of the disk still
hold. It keeps two records:

- **Regions, on disk, written ahead.** One byte per 1 MiB region, in `kwsync/<disk>/regions` in OPFS.
  Before the first write into a clean region reaches the disk, the region is marked and the file flushed.
  A guest write lands in its extent file at once, so this order is what makes a crash safe: after one,
  every block that may have changed is in a marked region, and whole marked regions are sent again.
- **Blocks, in memory.** A bitmap of 4 KiB blocks says exactly which changed. It is lost in a crash; the
  regions cover for it.

### 2. A cut: the changed blocks at one point in time

The tracker cuts only when the sync worker asks (`{ t: "cut" }` on a `BroadcastChannel`, `js/web/track.ts`):

1. It waits for the disk requests before it, and flushes the disk.
2. It holds the guest's writes and flushes.
3. It reads the changed blocks **back from the disk** (at most 8192 blocks, 32 MiB, per cut).
4. It writes them as one **segment** file, `kwsync/<disk>/s<seq>`, and flushes it.
5. It lets the guest's writes go.

Reading from the disk after a flush means a segment never holds what the disk could lose in a crash: the
cloud is never ahead of the local disk.

A segment is `KWSEG1\n`, a u32 length, the JSON of its metadata, then the body: `KWPACK1\n` and records of
a u32 block number, a u32 length (`0xffffffff`: the block reads as zeros) and the bytes. The metadata
carries the segment's `seq`, the disk's `uid` and write generation `gen`, a CRC, and two flags:

- **`complete`**: nothing changed was left over. The segments up to a complete one give the disk as it was
  at that cut. A cut that hit the 32 MiB bound is not complete, and the next cut takes the rest.
- **`sweep`**: a full copy ended here (below).

### 3. Packs

The sync worker reads each segment file from OPFS itself, gzips its body, and uploads it as
`packs/<seq>-<device>-<sha256>`. The key holds the segment's number, the device's id and the hash of the
bytes, so a key is unique per upload and **nothing is ever overwritten**. An uploaded pack is *pending*
(recorded in IndexedDB) until a head names it; the segment file is then removed.

### 4. The head, written with compare-and-swap

`head.json` is the only object that is ever rewritten. It says what the machine is now:

```jsonc
{
  "v": 2, "seq": 41, "time": 1764950000000, "device": "k3m9…",
  "disk": {                                    // null until the first full copy is in
    "name": "kwm-default", "version": "v1", "size": 4294967296,
    "identity": "kwm-default-v1 size=4294967296 bs=4096",
    "uid": "…", "gen": 812,                    // the disk's identity; a session checks them when it resumes
    "packs": [ { "key": "packs/7-k3m9…-<sha256>", "device": "k3m9…", "seq": 7, "blocks": 5120, "bytes": 9123456 }, … ]
  },
  "session": null,                             // or the suspended session (below)
  "spec": { "v": 1, "kind": "linux", … },      // what the machine is
  "history": [ { "seq": 30, "key": "m/30-<sha256>.json", "reason": "auto", … }, … ],
  "owner": { "device": "k3m9…", "name": "Chrome on macOS", "since": 1764940000000 },
  "want": null, "offer": null, "accepted": null   // the hand-off's fields
}
```

A device writes it with `If-Match: <the ETag of the head it last read or wrote>` (a new machine's first
head with `If-None-Match: *`). If another device wrote the head since, the store answers **412**, and this
device stops pushing: it lost the machine. That one conditional write is the lease between devices, the
hand-off's coordinator, and the fork's pin. Nothing else in the cloud coordinates anything.

A push (`push()` in `src/sync/worker.ts`):

1. cuts until a cut is complete, uploading each segment as a pack;
2. takes the pending packs up to the last complete one;
3. uploads the session if it changed (below);
4. writes a checkpoint if one is due (below);
5. writes the head: the old pack list plus the new packs, with compare-and-swap.

A push is scheduled 2 s after the tracker says the disk is dirty, and runs one at a time.

### 5. Full copies and compaction (sweeps)

A list of packs that only ever grew would make a new device download every change ever made. So the
tracker can **sweep**: it sends every block of every extent file once more (zero blocks left out), dirty
blocks first, across as many cuts as that takes. The segment in which a sweep ends carries
`sweep: <the seq it started at>`. From that pack on, the packs alone rebuild the disk, so the push that
names it drops every pack before it from the head's list. The dropped packs stay in the store while a
checkpoint names them, and are collected after.

A disk tracked for the first time starts with a sweep, and a machine has no head until its first sweep
ended. So the first sync of a machine sends its whole disk, without its zero blocks.

### 6. The suspended session

Suspend (`KW.suspend()`, `src/session.ts`) saves the running machine with the SDK's `snapshot()`:

1. The page pauses the tracker, so no cut holds the disk at the snapshot point.
2. The kernel parks. Once the disks are sealed, the sync worker asks for one more cut with no bound: the
   disk whole, as the session saw it.
3. The snapshot goes to the sync worker (its bytes are moved, not copied). The worker splits the memory
   into 64 KiB chunks, hashes each (sha256), and stores the ones it does not have, gzipped, in IndexedDB
   (`kwsync:<machine>`).
4. The next push uploads the session: a small **session head** (`sess/<seq>-<device>-<sha256>`: magic,
   header, input) and **bundles** of the chunks that no bundle of the current head already holds
   (`KWSESS1\n`, then records of 32 bytes of sha256, a u32 length and the chunk gzipped; 32 MiB per
   bundle at most). A second suspend of a machine that changed little uploads little.
5. The head then names the session with the disk it was sealed with, and the machine is **released**
   (`owner: null`), so the next device takes it without asking.

### 7. Checkpoints

A checkpoint is an immutable object, `m/<seq>-<sha256>.json`: the disk's pack list, the session and the
spec, as they were. A push writes one when it is asked to (Save checkpoint, a hand-off), when the session
is new (a Suspend), or when the last one is 10 minutes old. The head lists the checkpoints it keeps
(`history`). See [history](#history-rollback-and-cleanup).

### What a crash leaves

| When | What happens next time |
|---|---|
| Between a guest write and the next cut | The region file names the regions; they are sent whole. |
| While a segment is written | Its CRC fails; it is removed and the regions are sent again. |
| After a pack is uploaded, before the head | The pack is pending in IndexedDB and goes into the next head. If it waited more than 6 h, the worker checks it still exists; if not, the whole disk is sent again. |
| The local disk is gone but the sync state stayed | The disk is made again from the cloud's packs, never a new one from the template (`web/test/sync-lost-disk.mjs`). |

## How the state comes back

Before the kernel starts, the sync worker's `start` reads the head and makes the local disk equal to it
(`pull()`):

| Case | What it does |
|---|---|
| **new**: no head | Nothing to pull. The machine's first push sends a full copy. |
| **current**: this browser wrote or read that head, and its disk is there | Nothing. |
| **fast-forward**: the cloud's pack list starts with this browser's | Downloads and applies only the packs it lacks. |
| **rebuilt**: another browser, a compacted list, or local changes the cloud never got | Formats the disk and applies every pack, in order. The cloud wins; the page says so if local changes were dropped. |

Packs are downloaded four ahead and applied in order. The disk then takes the cloud's `uid` and `gen`
(`OpfsDisk.restamp()`), so a session suspended on another device finds the disk it expects. The session's
bundles are downloaded too, only for the chunks missing here.

Then the device **claims** the machine: a head that names it as `owner`. If another device owns it, the
page asks ([below](#one-browser-at-a-time)).

Whether the session resumes or the disk boots cold is the spec's question
([the spec](#the-spec-and-kinds)): the same kernel build and enough CPUs, or a cold boot from the same disk.

## One browser at a time

### The lease

Every head a device writes carries the ETag of the one before. A device whose write gets 412 reads the
head again. If only a hand-off field or a fork's pin changed, it writes its head on top. Otherwise another
device has the machine: this one stops pushing and tells the user.

### Hand-off

The head's compare-and-swap is the only coordinator. There is no other server component:

1. **B opens a machine A owns** and asks its user: *Move it here*. B writes `want` into the head.
2. **A sees it** (it reads the head every 2 s while it owns the machine) and parks the machine: a snapshot is
   held, the disk cut whole and the session stored. It sends everything with a head that `offer`s the
   machine, then waits.
3. **B downloads it**, telling A it is still coming (`offer.seen`). It checks that it can run it, then writes
   `accepted` and resumes. A stops and says where the machine went.
4. **With no word from B for 30 s** (on A's own clock), A writes the head back to itself and goes on.
   Exactly one of the two writes can win, so the machine never runs in two places. An A that cannot reach
   the cloud stays parked.
5. **An owner that does not answer within 20 s**: B may take the machine as the cloud last had it, and the
   owner's newer changes are lost. A Suspend releases the machine (no owner), so the next device takes it
   at once.

The steps live in the sync worker's `request`, `offer`, `accept`, `decline` and `takeover`; the page's
side is `moveHere()` and `moveAway()` in `src/boot.ts`.

## History, rollback and cleanup

- **Which checkpoints are kept** (`retain()`, `src/sync/history.ts`): the last 20, the newest of each hour
  for a day, of each day for 30 days, every labelled one, and every one a fork was made from.
- **A rollback never moves the head back.** It keeps the state before it as a checkpoint ("Before a
  restore"), writes a new head with the old checkpoint's disk and session, and reloads the page, which
  rebuilds the disk from it. So a rollback can itself be rolled back.
- **Cleanup is the server's** (`POST /_r2/v2/<machine>/gc`, `web/server/r2-gc.ts`). Its policy is fixed
  there, so the route can stay open without letting a caller delete what a machine uses:
  - What the head or a kept checkpoint names stays.
  - Anything else is marked the first time it is found unnamed, in `gc.json`, which pages cannot write.
  - A marked object is deleted once it stayed unnamed for 24 h, after the head is read again.
- **Who runs it.** Nothing on the server is scheduled. A device that just wrote a checkpoint asks for a
  run, at most every 6 h (`collectSometimes()` in the sync worker). The first checkpoint a device writes
  only starts that clock. Marking and deleting are two runs at least 24 h apart, from any devices
  (`web/test/sync-collect.mjs`).

## Forks (copy on write)

*Fork* on a checkpoint in History (`KW.cloud.fork(seq)`, the sync worker's `fork`) makes a new machine
from it, and opens it in a new tab. Nothing is copied in the store.

What `fork(seq)` does, in order:

1. **Reads checkpoint `seq`** of this machine: its pack list, its session, its spec.
2. **Pins it.** With a compare-and-swap on this machine's head, the checkpoint's history entry gets the
   new machine's id in `forks`. This comes first, so the collector never sees the objects unnamed.
3. **Writes the fork's first checkpoint and head** under a new id (`<parent>-<5 characters>`), with
   `If-None-Match: *`. They name the parent's objects by keys relative to the fork's own prefix:
   `../<parent>/packs/…` and `../<parent>/sess/…`. The URL resolves them to the parent's objects.
4. **Opens `?machine=<fork>`.** That page pulls like any new browser: it builds the disk from the packs
   the head names.

```
v2/base/head.json        history: [ … { seq: 12, key: "m/12-….json", forks: ["base-x7k2p"] } … ]
v2/base/packs/…          the blocks, once
v2/base-x7k2p/head.json  disk.packs: [ "../base/packs/…", … ]   forkedFrom: { machine: "base", seq: 12 }
v2/base-x7k2p/packs/…    only what the fork wrote since
```

What follows from that:

- **The fork writes only its own packs** from then on. Its next full copy (a sweep) leaves the parent's
  packs behind. A fork of a fork keeps naming the first machine's keys.
- **The disk is the parent's at that checkpoint** under the fork's own name (`kwm-<fork>`), with the same
  `uid` and `gen`. A session suspended on the parent records the parent's disk, so the sync worker renames
  those records when it hands the session over (`adoptHeader`, `adoptMeta`), and the SDK's check of the disk
  against the snapshot holds.
- **With a session** (a Suspend's checkpoint), the fork resumes the parent's running machine: a clone, with
  the same processes, memory, hostname and keys. Without one, it boots the disk.
- **The pin holds for good.**
  - `retain()` keeps a checkpoint with `forks`, so the parent's collector keeps what it names.
  - A head the parent writes over the pin keeps it (`mergeForks()`).
  - The fork's collector lists only its own prefix, so it never deletes the parent's objects.
- **Each browser downloads a fork's disk in full.** Forks share storage in the store, not in OPFS.
- **Deleting a machine is not built**, so a parent with forks is never in the way of one.
- **Tests**: `web/test/sync-fork.mjs` makes two forks of a suspended machine. Each resumes the parent's
  running state (about 5 s) and writes a file of its own; the parent resumes as it was, with neither
  file. `web/test/fork.test.ts` covers retention, the merge and both collectors.

## Cloud backends

There are two places where the cloud can be swapped, one per store.

### The default store: any object store with a conditional write

The sync worker needs very little from the cloud: read an object, write an object, and write `head.json`
only if it is still the one it read. That is two small interfaces, one on each side of the page's server.

**In the browser**, `ObjectStore` (`web/src/sync/objects.ts`):

```ts
interface ObjectStore {
	get(key): Promise<{ bytes, etag } | null>;
	exists(key): Promise<boolean>;
	put(key, body, cond?: { ifMatch?: string; ifNoneMatch?: "*" }): Promise<{ ok: true; etag } | { ok: false; status }>;
	collect(): Promise<…>;   // ask the store to delete what the machine no longer names
}
```

Its one implementation, `httpObjects(base)`, speaks plain HTTP to the page's own server. The page never
holds a credential.

**On the server**, `ObjectBackend` (`web/server/objects.ts`). The route's logic (which keys a page may
touch, the conditional PUT, the collector) is written once in `serveObjects()`, over five calls:

```ts
interface ObjectBackend {
	get(key): Promise<{ body, etag } | null>;
	head(key): Promise<{ etag } | null>;
	put(key, body, cond: { ifMatch?: string; ifNoneMatch?: "*" }): Promise<{ etag } | null>;   // null: the condition failed
	list(prefix): Promise<string[]>;
	delete(keys): Promise<void>;
}
```

| Backend | Where | Used by |
|---|---|---|
| `r2Objects(bucket)` | `deploy/worker.ts` | the deployed site: an R2 bucket bound to the Worker |
| `dirObjects(dir)` | `web/server/r2-dev.ts` | the dev server: files in `web/.r2` (`KW_R2_DIR`) |
| `memObjects()` | `web/server/objects.ts` | tests |

**Adding one** (S3, Google Cloud Storage, Azure Blob, MinIO, a table in a database) is those five calls.
What it must give:

- `put` with `ifMatch` writes only if the object's ETag is that one, and with `ifNoneMatch: "*"` only if
  there is no object. The check and the write are one step. S3 (`If-Match` on `PutObject`), GCS
  (`ifGenerationMatch`) and Azure Blob (`If-Match`) have this.
- A read after a write sees it. Every device reads `head.json` back.
- `list` returns every key under a prefix. Only the collector uses it.

`web/test/objects.test.ts` is the contract: the same assertions run over each backend that can run in
Node. A new backend passes when it is added to that list. The route is still named `/_r2/`; that is a
name, not a dependency.

**Without a server in between** (a Node host with its own bucket credentials), the seam is `ObjectStore`
instead: one implementation that calls the bucket's API. That host is not built
([limits](#limits-and-what-is-next)).

### The first store: a SQLite file, with Turso, R2 or nothing

`?datastore=turso` keeps the machine in one SQLite file in OPFS (Turso's wasm engine): tables `blocks` and
`meta` for the disk, `sess` and `sess_chunks` for the session. How that file reaches the cloud is a
`CloudRemote` (`web/src/cloud/remote.ts`):

```ts
interface CloudRemote {
	kind: "turso" | "r2" | "none";
	tracksChanges: boolean;           // does push() need the worker to record changed blocks?
	open(path): Promise<LocalDb>;     // open the local file (a replica, or local only)
	pull(ctx): Promise<SyncStats>;    // before the boot: make the file the cloud's latest state
	push(ctx): Promise<SyncStats>;    // after commits: send what changed; throws LeaseLost
}
```

| `?cloud=` | File | How |
|---|---|---|
| `turso` | `cloud/turso.ts` | The file is a replica of a Turso Cloud database. Turso's sync tracks the changes itself, so push and pull are its own. The token stays on the server (`/_turso/*`). |
| `r2` | `cloud/r2.ts` | Changed blocks as content-addressed packs and a `head.json` written with `If-Match` (layout 1). The same route and backends as above. |
| `none` | `cloud/none.ts` | The file stays in this browser. |

The server says which clouds it offers (`/_cloud/.config`).

### What is and is not supported

| | Default store (`sync`) | First store (`turso`) |
|---|---|---|
| R2 | yes, the deployed default | yes |
| A folder (dev server) | yes | yes |
| Another object store | an `ObjectBackend` of five calls; none is written besides the three above | the same route |
| Turso | **no** | yes |
| History, rollback, forks, hand-off | yes | no: the second device takes the machine over |

Turso is not a backend of the default store, because that store's local disk is no longer a SQLite file
for Turso to replicate. Keeping the objects in a database table behind `ObjectBackend` would work in
principle; packs of up to 32 MiB as rows are a poor fit, and it was not tried. The first store was
measured at about 2 MB/s of local commits, which is why the default moved off it.

## The spec and kinds

The spec (`web/src/machine/spec.ts`) is the machine described as data: its `kind`, the page build that
made it, the settings that define it (distro, CPUs, disk size, command line, the devices a snapshot
records) and what a host needs to resume it. The device that creates a machine writes it into the head;
every head after keeps it. A page reads it before its own config, so the spec wins over the URL: a machine
made as Alpine boots Alpine when opened with `?distro=debian`.

A kind adapter (`MachineKind`) says which settings define a machine of that kind, makes a spec from a
config, and says whether a host can resume a session or must boot the disk cold, and why.

- `linux` (`web/src/machine/linux.ts`): this page. It is the one registered adapter.
- `android`: an Android device at `/android/`, on the same sync worker ([android.md](android.md)). That
  page writes its own spec with `kind: "android"`; it does not register an adapter. The Linux page
  redirects a machine of that kind there (`src/main.tsx`).
- FreeBSD would be a kind like it.

## The layout in the store

Layout 2, under `v2/<machine>/`:

| Key | What |
|---|---|
| `head.json` | The only object written with compare-and-swap. The disk (name, size, identity, `uid`, `gen`, its packs in order), the session, the spec, the history, the owner, and the hand-off's `want`, `offer` and `accepted`. |
| `packs/<seq>-<device>-<sha256>` | One segment, gzipped. |
| `sess/<seq>-<device>-<sha256>` | A session's head (magic, header, input), or a bundle of its new chunks (`KWSESS1`). |
| `m/<seq>-<sha256>.json` | A checkpoint: the disk's packs, the session and the spec, as they were. |
| `gc.json` | The collector's marks. The server's only: the route refuses it. |

Layout 1 (the first store's `?cloud=r2`): `<machine>/head.json`, `<machine>/packs/<sha256>`,
`<machine>/sess/<sha256>`.

In the browser:

| Where | What |
|---|---|
| OPFS `kwdisk/kwm-<machine>-v1/` | The disk's extent files. |
| OPFS `kwsync/kwm-<machine>-v1/` | The tracker's `regions`, `state` and segments `s<seq>`. A sibling of the disk's directory, because a format removes everything in the disk's. |
| IndexedDB `kwsync:<machine>` | The head and ETag this browser last saw, the pending packs, and the session (its chunks by sha256). |
| `localStorage` | The device's id and name, and a cached spec per machine. |

## Measured (headless Chrome, SwiftShader, this VM; dev server, one run each)

| What | PoC 2 (`sync`) | PoC 1 (`turso`, R2) |
|---|---|---|
| 64 MiB written by the guest, then synced (`jank.mjs --store sync`) | written in 0.6 s, in R2 4.7 s after the write; guest timer p99 203 ms during the cut (idle 80) | written in 1.4 s, in R2 29 s after |
| A file across browsers: new machine, another browser, fast-forward, a fresh one (`sync-files.mjs`) | 18.7 s, 30.8 s now that every device suspends before the next | 31 s |
| Suspend while `dd` writes, resume in another browser (`sync-teleport.mjs`) | in R2 2.2 s after Suspend (917 chunks, 7.9 MiB gzipped); resumed 3.6 s after opening | 6.0 s; 10.3 s |
| Hand-off between two running browsers (`sync-handoff.mjs`) | B running A's machine 7 s after opening; the owner takes it back 30 s after an asker dies | (a takeover) |
| Rollback and roll forward (`sync-rollback.mjs`), cleanup (`sync-gc.mjs`) | pass | none |
| On https://unkernel.rccpr.tech (R2 in the bucket) | files 30.9 s; teleport: resumed 4.0 s after opening; hand-off: B running 13.7 s after opening; rollback and spec pass | files 20.9 s; resumed 8.8 s after opening |

Unit tests (`node --test`): `test/tracked-disk.test.ts` (crash injection over six seeds: at every complete
cut the replica is the disk), `web/test/history.test.ts`, `web/test/r2-gc.test.ts`, `web/test/spec.test.ts`.

Unit tests (`node --test`): `test/tracked-disk.test.ts` (crash injection over six seeds: at every complete
cut the replica is the disk), `web/test/history.test.ts`, `web/test/fork.test.ts`,
`web/test/r2-gc.test.ts`, `web/test/objects.test.ts`, `web/test/spec.test.ts`.

## Limits and what is next

- **Conflicts are not resolved.** A device that diverged loses its later work: one that lost the machine
  while offline, or whose owner was taken over. The model to follow is Turso's concurrent writes
  (https://docs.turso.tech/tursodb/concurrent-writes#handling-conflicts), where writers proceed in parallel
  and the one that conflicts retries. That needs files, not disk blocks: the working directory as a
  file-level mount with a version per file. A cheaper first step is keeping the loser's work as a side
  checkpoint.
- **No host outside the browser.** A machine runs only in a page. The sync worker uses IndexedDB,
  `BroadcastChannel` and OPFS directly; only its object store is behind an interface. A Node host needs
  its local records and its signal to the owner split out first.
- **The hand-off has no model test.** It is covered by one browser test (`web/test/sync-handoff.mjs`: a
  move, an asker that dies while it downloads, an owner that is gone), not by a test of every
  interleaving.
- **A cut holds the guest's writes** while it reads (up to 32 MiB): about 200 ms at the guest timer's p99.
- **Reading the head every 2 s** while a machine is open costs R2 class B operations (about $0.50 a month per
  machine open all the time).
- **A rollback downloads the whole image**, and so does a fork in each browser.
- **Machines are never deleted.**
- **Open**: there is no auth in front of the page or `/_r2`. Anyone with the URL can read, write, move,
  fork and roll back any machine.
- **Next**: a Node host, a FreeBSD kind, encryption with the key in the URL fragment.

## Deployed on Cloudflare (`deploy/`, Alchemy 2 beta)

`cd deploy && npx alchemy deploy --stage prod --yes` builds the page against the release mirror into
`dist/` and deploys it as Workers static assets. `worker.ts` runs in front of these routes:

- `/_r2/*`: the R2 bucket, and the collector's route.
- `/_cloud/.config`: which clouds the server offers.
- `/_turso/*`: the first store's proxy to Turso Cloud (its token is a secret of the Worker).
- `/wisp/`: the guest network's relay ([android.md](android.md#network)).
- `/android/…`: the Android page's large files, from Undroid's site through the edge cache.
- `/vm/*`.

It is at https://unkernel.rccpr.tech. Open, as asked for now: no auth.

## Run it and test it

```sh
pnpm install
cd web && pnpm dev --port 8090          # http://127.0.0.1:8090/ : the objects go to web/.r2
```

The dev server uses a local kernel build when there is one, else the newest release
(`web/vite.config.ts`). Open the page, write a file, and look at `web/.r2/v2/default/`: `head.json`, `packs/`, `m/`. Open the same
URL in another browser profile to move the machine. `?machine=<id>` names another machine.

```sh
node --test web/test/*.test.ts test/tracked-disk.test.ts    # the unit tests
node web/test/sync-files.mjs --port 8090                    # a file across three browsers
node web/test/sync-teleport.mjs --port 8090                 # suspend here, resume there
node web/test/sync-handoff.mjs --port 8090                  # move a running machine
node web/test/sync-rollback.mjs --port 8090                 # roll back, and forward again
node web/test/sync-fork.mjs --port 8090                     # two forks of a suspended machine
node web/test/sync-collect.mjs --port 8090                  # the page asks for cleanup
KW_GC_GRACE_MS=3000 pnpm dev --port 8090                    # then: node web/test/sync-gc.mjs --port 8090
```

The browser tests drive headless Chrome; each "device" is a profile of its own (`web/test/sync-lib.mjs`).
`BASE=https://…` runs them against a deployed site.

## Files

| File | What |
|---|---|
| `js/core/tracked-disk.ts` | Change tracking on an `OpfsDisk`: regions, cuts, segments, sweeps; applying a pack. |
| `js/web/track.ts` | The tracker in the kernel worker, driven over a `BroadcastChannel`. |
| `web/src/sync/worker.ts` | The sync worker: pull, push, checkpoints, the session, the hand-off, rollback, fork. |
| `web/src/sync/objects.ts` | `ObjectStore`, and its HTTP implementation. |
| `web/src/sync/codec.ts` | The head's shape; session bundles; gzip and sha256. |
| `web/src/sync/history.ts` | Checkpoints, `retain()`, the fork's pin and foreign keys. |
| `web/src/sync/local.ts` | The worker's records in IndexedDB. |
| `web/src/sync/client.ts` | The page's side of the worker. |
| `web/src/machine/` | The spec and the `linux` kind. |
| `web/src/cloud-ui/history.ts` | The History panel (Effect UI, a custom element in the page's light DOM). |
| `web/server/objects.ts` | `ObjectBackend`, the route's logic, the in-memory backend. |
| `web/server/r2-dev.ts`, `deploy/worker.ts` | The folder and R2 backends. |
| `web/server/r2-gc.ts` | The collector. |
| `web/src/cloud/`, `web/src/turso/` | The first store: `CloudRemote` and its three remotes, the state worker. |
