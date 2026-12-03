# A machine that lives in the cloud and runs in any browser (this fork)

This fork keeps each machine's state in Cloudflare R2, and runs the machine in whichever browser opens it.
A machine is its data disk (`/data`, and with it every change to the root, the user's home included), its
suspended session (the running machine) and its spec (what it is). One browser runs it at a time. Another
browser that opens it asks for it, and the machine moves there running, or starts from where it was saved.

| `?datastore=` | Where the disk is kept | How it reaches the cloud |
|---|---|---|
| `sync` (the default) | upstream's OPFS disk (extent files), one per machine (`?machine=`) | the sync worker: changed blocks in packs, a head with compare-and-swap (this page) |
| `turso` | one SQLite file in OPFS (PoC 1) | Turso's sync, or R2 packs from the file (`?cloud=`, `src/cloud/`) |
| `opfs`, `idb` | upstream's disks | none |

## How it works

```
page (main thread)              kernel worker                                  sync worker (src/sync/worker.ts)
  boot.ts, session.ts ─────────────────────────────────────────────────────▶   pull before the boot, push after
  Settings: <kw-history>        OpfsDisk ── trackDisk() ── segments ─────────▶   packs, sessions, checkpoints
  (Effect UI)                   (js/core/tracked-disk.ts, js/web/track.ts)        │
                                                                                  ▼
                                                    R2 (/_r2/v2/<machine>/: web/server/r2-dev.ts, deploy/worker.ts)
```

- **The disk** is upstream's `OpfsDisk`: synchronous writes into 8 MiB extent files, no cache. Writing
  64 MiB and syncing it takes 0.6 s; PoC 1's SQLite file needed about 28 s to commit the same.
- **Change tracking** (`trackDisk()`, `js/core/tracked-disk.ts`) replaces the disk's `write`, `writeZeroes`,
  `flush` and `snapshotSeal` on the instance:
  - **Write-ahead regions.** Before the first write into a clean 1 MiB region, that region is marked in
    `kwsync/<disk>/regions` and flushed. A crash then never loses which blocks may have changed.
  - **Cuts.** At the sync worker's request, a cut flushes the disk and holds the guest's writes while it reads
    the changed blocks back from the disk. It then writes them as one segment file (`KWSEG1` header,
    `KWPACK1` records, CRC). Data is always read from the disk after a flush, so the cloud is never ahead of
    what a crash would leave.
  - **Complete cuts.** A cut takes at most 32 MiB. It is complete when nothing changed was left over: the
    segments up to a complete one give the disk as it was at that cut.
  - **Sweeps.** A sweep sends every extent once more (zero blocks left out). From the segment where it
    began, the segments alone rebuild the disk, so older packs can go (compaction). A disk tracked for the
    first time, or replaced, starts with one.
- **The sync worker** (`web/src/sync/worker.ts`), one per page:
  - **Before the boot** it makes the local disk the cloud's. It applies only the packs it lacks
    (fast-forward), or rebuilds the disk from all of them when it is another browser, or when this browser
    has changes the cloud never got (the cloud wins). The disk takes the cloud's `uid` and `gen`, so a
    session suspended elsewhere resumes here.
  - **While the machine runs** it cuts, uploads each segment as a pack, and at a complete cut writes a new head.
- **The suspended session** is kept in IndexedDB (64 KiB chunks by sha256, gzipped, stored once) and sent
  with the next head. A Suspend pauses the tracker, so no cut holds the disk at the snapshot point. Once
  the disks are sealed, the session's own cut takes the disk whole.
- **The spec** (`web/src/machine/`): the settings that define the machine (distro, CPUs, disk size, command
  line, the devices a snapshot records). It is written by the device that created the machine and read
  before the config, so it wins over the URL. A kind adapter says whether a host can resume a session
  (the same kernel build, enough CPUs, GL, Vulkan) or must boot its disk cold. Kinds:
  - `linux`: this page.
  - `android`: an Android device at `/android/`, Undroid's page on the same sync worker
    ([android.md](android.md)). The Linux page redirects a machine of that kind there.
  - FreeBSD would be a kind like it.

## R2 layout 2 (`v2/<machine>/`)

| Key | What |
|---|---|
| `head.json` | The only object written with compare-and-swap (`If-Match`). It holds the disk (name, size, identity, `uid`, `gen`, its packs in order), the session, the spec, the history, the owner, and the hand-off's `want`, `offer` and `accepted`. |
| `packs/<seq>-<device>-<sha256>` | One segment, gzipped. Keys are unique per upload; nothing is ever overwritten. |
| `sess/<seq>-<device>-<sha256>` | A session's head (magic, header, input), or a bundle of its new chunks (`KWSESS1`). |
| `m/<seq>-<sha256>.json` | A checkpoint: the disk's packs, the session and the spec, as they were. |
| `gc.json` | The collector's marks (the server's only). |

## History, rollback and cleanup

- **Checkpoints** are made on Suspend, on a hand-off, on Save checkpoint (an optional label), on a rollback,
  and otherwise at most every 10 minutes. The head lists the ones `retain()` keeps: the last 20, the newest
  of each hour for a day, of each day for 30 days, and every labelled one.
- **A rollback never moves the head back.** It keeps the state before it as a checkpoint ("Before a
  restore"), writes a new head with the old disk and session, and reloads the page, which rebuilds the disk
  from it.
- **Cleanup runs on the server** (`POST /_r2/v2/<machine>/gc`, `web/server/r2-gc.ts`), with its policy fixed
  there, so the route can stay open. What the head or a kept checkpoint names stays. Anything else is marked,
  and deleted once it has stayed unnamed for 24 h, after reading the head again. Packs a device uploaded more
  than 6 h ago are checked before a head names them; if one is gone, the whole disk is sent again.

## Forks (copy on write)

*Fork* on a checkpoint in History (`KW.cloud.fork(seq)`, the sync worker's `fork`) makes a new machine
from it, and opens it in a new tab. Nothing is copied:

- **The fork's head names the parent's objects**, as keys relative to its own prefix:
  `../<parent>/packs/…` and `../<parent>/sess/…`. Fetch resolves them to the parent's. A fork of a fork
  keeps naming the first machine's keys. From then on the fork writes only its own packs. Its next full
  copy (a sweep) leaves the parent's behind.
- **The disk is the parent's at that checkpoint** under the fork's own name (`kwm-<fork>`), with the same
  `uid` and `gen`. A session suspended on the parent records the parent's disk, so the sync worker renames
  those records when it hands the session over (`adoptHeader`, `adoptMeta`), and the SDK's check of the disk
  against the snapshot holds.
- **With a session** (a Suspend's checkpoint), the fork resumes the parent's running machine: a clone, with
  the same processes, memory, hostname and keys. Without one, it boots the disk.
- **The parent's checkpoint is pinned** before the fork's head is written: its entry lists the fork
  (`forks`).
  - `retain()` keeps such an entry for good, so the parent's collector keeps what it names.
  - A head the parent writes over the pin keeps it (`mergeForks()`).
  - The fork's collector lists only its own prefix, so it never deletes the parent's objects.
- **Each browser downloads a fork's disk in full.** Forks share storage in R2, not in OPFS.
- **Test**: `web/test/sync-fork.mjs` makes two forks of a suspended machine. Each resumes the parent's
  running state (about 5 s) and writes a file of its own; the parent resumes as it was, with neither
  file. `web/test/fork.test.ts` covers retention, the merge and both collectors.

## Hand-off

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

## Limits and what is next

- **Conflicts are not resolved.** A device that diverged loses its later work: one that lost the machine
  while offline, or whose owner was taken over. The model to follow is Turso's concurrent writes
  (https://docs.turso.tech/tursodb/concurrent-writes#handling-conflicts), where writers proceed in parallel
  and the one that conflicts retries. That needs files, not disk blocks: the working directory as a
  file-level mount with a version per file. A cheaper first step is keeping the loser's work as a side
  checkpoint.
- **A cut holds the guest's writes** while it reads (up to 32 MiB): about 200 ms at the guest timer's p99.
- **Reading the head every 2 s** while a machine is open costs R2 class B operations (about $0.50 a month per
  machine open all the time).
- **A rollback downloads the whole image.**
- **The hand-off's decisions** are the page's standard questions. The History panel is Effect UI
  (`web/src/cloud-ui/history.ts`, a custom element in the page's light DOM).
- **Open**: there is no auth in front of the page or `/_r2`. Anyone with the URL can read, write, move and
  roll back any machine.
- **Next**: a Node host (the same sync core behind its three interfaces: local store, object store, signal),
  Android and FreeBSD kinds, encryption with the key in the URL fragment.

## Deployed on Cloudflare (`deploy/`, Alchemy 2 beta)

`cd deploy && npx alchemy deploy --stage prod --yes` builds the page against the release mirror into
`dist/` and deploys it as Workers static assets. `worker.ts` runs in front of these routes:

- `/_r2/*`: the R2 bucket, and the collector's route.
- `/_cloud/.config`.
- `/_turso/*`: PoC 1's proxy.
- `/vm/*`.

It is at https://unkernel.rccpr.tech. PoC 1's objects stay in the bucket under their own keys and are
not read. Open, as asked for now: no auth.
