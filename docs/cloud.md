# The machine's state as one file, synced to R2 or Turso (this fork)

This fork of unkernel keeps the machine's persistent state in one SQLite file
(`?datastore=turso`, the default in worker mode). That state is the data disk (`/data`, and
with it every change to the root, the user's home included) and the suspended session (the
running machine). The file lives in the browser's OPFS and is kept by a worker of its own,
the state worker. How the file reaches the cloud, and comes back on another device, is
pluggable (`?cloud=`):

| `?cloud=` | Where the state goes | Who tracks the changes | Between two devices |
|---|---|---|---|
| `r2` (default where the server has it) | content-addressed packs and a `head.json` on Cloudflare R2, through `/_r2` | the state worker (`dirty` table) | a lease: the head is written with a compare-and-swap |
| `turso` | the file is a replica of a Turso Cloud database, through `/_turso` | Turso's sync (its CDC) | none (the last push wins) |
| `none` | nowhere: this browser only | — | — |

Another browser or device that opens the page pulls the state and goes on: with the same
files after a boot, or with the same running machine after a Suspend.

## How it works

```
page (main thread)            kernel worker                         state worker (src/turso/worker.ts)
  boot.ts ── starts ─────────────────────────────────────────────▶   one SQLite file in OPFS (Turso's wasm engine)
  session.ts ── "<ch>" ──────────────────────────────────────────▶   sess, sess_chunks: the suspended session
                              CowDisk ─ TursoStore ── "<ch>:disk" ─▶   blocks, meta: the data disk
                                                                      write-behind queue ─ commit
                                                                           │
                                                                      CloudRemote (src/cloud/remote.ts)
                                                              ┌────────────┼────────────┐
                                                             r2          turso         none
                                                     /_r2 ─▶ R2     /_turso ─▶ Turso Cloud
```

- **The disk**: unkernel's `CowDisk` with an `OverlayStore` of this fork, `TursoStore`
  (`js/web/turso-store.ts`), which is only messages to the state worker over a
  BroadcastChannel. `openDataDisk({ backend: "turso", channel })` (`js/web/disk.ts`) is the
  IndexedDB path with that store. The store's name (`turso:kwdata-v1`) is the same on every
  load and every cloud, because a snapshot records it.
- **The state worker** (`web/src/turso/worker.ts`) owns the file and the network. It hides
  `WorkerGlobalScope` before it loads Turso's package, which otherwise takes any worker for
  its own I/O worker, and it gives the package a `localStorage` written through to IndexedDB
  (`src/turso/local-storage.ts`). Each cloud, and each R2 machine, has a file of its own
  (`kwdata-r2-<machine>.db`, `kwdata-turso.db`, `kwdata-local.db`).
- **Write-behind**: a save (one guest flush) goes into an ordered queue and is answered at
  once. The worker commits the saves in order, each in transactions of at most 2 MiB, so the
  file always holds every earlier flush and part of the one in progress, which is what a
  disk may hold after a power cut (ext4's journal handles it). Reads of queued blocks are
  answered from the queue. A flush waits only when the queue is past 256 MiB. A push follows
  2 s after the last commit.
- **Off the desktop's threads**: the SQL, the commits and the pushes all run in the state
  worker. The disk's blocks travel on `<channel>:disk`, which the page does not listen on.
- **The suspended session** (`web/src/session.ts`): in the same file, written once the disk's
  queue is committed, in one transaction, then pushed at once. A device that pulls gets the
  session with the disk it was sealed with. The snapshot's 64 KiB memory chunks are kept by
  sha256, gzipped, and written only when new.

## The interface (`web/src/cloud/remote.ts`)

```ts
interface CloudRemote {
  kind: "turso" | "r2" | "none";
  tracksChanges: boolean;        // does push() need the worker's dirty(b, seq) table?
  label: string | null;          // "R2", "Turso Cloud": the page's status line
  open(path): Promise<LocalDb>;  // the local SQLite file (a Turso replica, or local only)
  init?(ctx): Promise<void>;     // the remote's own tables
  pull(ctx): Promise<SyncStats>; // before the boot: the cloud's latest state into the file
  push(ctx): Promise<SyncStats>; // in the background, after commits; throws LeaseLost
}
```

`ctx` lends the remote the worker's connection, its lock (one transaction at a time) and
its status channel. With `tracksChanges`, each commit also writes `dirty(b, seq)` for its
blocks in the same transaction, and so do the operations that rewrite the whole disk
(seed, clear, a new identity). A fourth cloud (S3, a WebDAV folder, a file on a USB stick)
is another file in `src/cloud/`, with nothing else changed.

## The R2 format (`web/src/cloud/r2.ts`)

One machine is one key prefix (`?machine=`, default `default`):

| Key | What |
|---|---|
| `<machine>/head.json` | `{ v, gen, packs: [{ key, full?, blocks, bytes }], meta, session: { meta, head, list, bundles } \| null, writer, time }` |
| `<machine>/packs/<sha256>` | one push's changed blocks, gzipped: `KWPACK1\n`, then records of a u32 block, a u32 length (`0xffffffff`: deleted) and the bytes |
| `<machine>/sess/<sha256>` | a session's head (magic, header, input), or a bundle of its new chunks: `KWSESS1\n`, then records of 32 bytes of sha256, a u32 length and the chunk gzipped |

- **Push**: under the worker's lock (so no commit interleaves) it reads the blocks `dirty`
  names, the meta table and the session. It uploads one pack (or several of at most 32 MiB),
  the session's head and a bundle of the chunks R2 lacks. Then it writes `head.json` with
  `If-Match:` the etag of the head this file last read or wrote. On success it deletes the
  `dirty` rows up to the snapshot's seq (a block written again since has a later seq and
  stays). Nothing to say: no request.
- **The lease**: the compare-and-swap is the lease. A device takes the machine when it opens
  (a pull, then a push of the head as its own). Another device that still has the machine
  gets 412 on its next push: it stops pushing, and the page says "This machine is running on
  another device now" (`web/test/lease.mjs`). Its changes since then stay in that browser
  only, and that browser's next load takes the cloud's state.
- **Pull**: GET `head.json`. Same etag: nothing to do. Otherwise it applies the packs the
  file has not applied, in order (or, from the last full pack, everything, when the lists
  differ), then the meta table and the session. Applying a pack again is harmless, so an
  interrupted pull is redone on the next load.
- **Compaction**: when the head lists 64 packs, the next push is one full pack of the disk
  and the list starts again from it. A new device then downloads the disk's live size.
- **Garbage**: objects are never deleted (packs compacted away, old sessions' bundles stay).
  An R2 lifecycle rule, or a sweep of the keys a head no longer names, would remove them.

The server's side is a few lines: `web/server/r2-dev.ts` on the dev server (a folder,
`web/.r2/`, with ETags and the same conditional PUT) and `deploy/worker.ts` on Cloudflare (an
R2 bucket binding; `put(key, body, { onlyIf })` returns null when the condition fails, which
is answered as 412). `/_cloud/.config` says which clouds the server has:
`{ turso: { host } | null, r2: boolean }`.

## Measured (headless Chrome 158, SwiftShader, this VM; one run each)

| What | R2 (dev server's folder) | Turso Cloud |
|---|---|---|
| A file written in browser A, read in browser B, then B's answer read in a third (`web/test/turso.mjs`) | 23.9 s for the three; the booted machine's disk changes are 2 packs, 29 KiB | 30 s |
| Suspend in A, resume in B (a counter in the background, a file in tmpfs: `web/test/teleport.mjs`) | 901 chunks, 8 MiB gzipped; in the cloud 6.0 s after Suspend; B resumed 10.3 s after opening the page | in the cloud 8.1 s after Suspend; B resumed 7–15 s after opening |
| Two devices on one machine at once (`web/test/lease.mjs`) | B takes it, A's push gets 412 and stops, a third device boots B's state without A's file | not possible (no lease) |
| 64 MiB written by the guest, committed and pushed (`web/test/jank.mjs`) | 29 s from the write to the push (the push 3.3 s); guest timer p99 82 ms (idle 72), the page 0 long tasks | 36 s; guest timer p99 83 ms (idle 69), the page 0 long tasks |
| The same three tests on https://unkernel.rccpr.tech (R2 in the bucket) | files: 20.9 s for the three browsers; teleport: in R2 6.3 s after Suspend, B resumed 8.8 s after opening; lease: pass | `?cloud=turso` there: files 45.6 s |
| Local commits | about 2 MB/s in 2 MiB transactions (the same file for both) | |

## Limits

- **Local writes are the bottleneck**: Turso's wasm engine reaches OPFS through messages to
  its I/O worker. A large install (Chromium, about 400 MB) takes minutes to commit, and once
  the queue reaches 256 MiB the guest's flushes wait.
- **The queue lives in memory**: a page killed with saves queued loses those flushes (the
  disk is as at an earlier flush). A suspend drains the queue first.
- **R2: a push holds what it sends in memory**, and a full pack (compaction) reads the whole
  disk under the lock (reads go on; commits wait). Fine for a desktop's changes, not for a
  disk of gigabytes.
- **R2: a lost lease loses that browser's later changes** (they are never merged), and an
  interrupted pull leaves the file partly applied until the next load finishes it.
- **Turso: a new device downloads the database's high-water mark** (a Turso Cloud database
  does not shrink with a database token), and there is no lease: two devices writing the
  disk at once corrupt it.
- **Open**: there is no auth in front of the page, `/_r2` or `/_turso`. Anyone with the URL
  can read and write any machine.

## What it costs

See [turso-sync-cost-research.md](turso-sync-cost-research.md), with sources. For one user
Turso costs a few dollars a month; at 1,000 users about $3,400 a month on Pro, because it
bills rows written and synced bytes, and a block device rewrites a lot. Content-addressed
packs on R2 (free egress, a few class A operations per push) come to about $200 a month for
the same load. Either way the local file stays SQLite, one portable file.

## Deployed on Cloudflare (`deploy/`, Alchemy 2 beta)

`cd deploy && npx alchemy deploy --stage prod` runs `build.sh`, which builds the page against
the release mirror (the kernel and the distro images load from mirror.unkernel.dev, which
answers any origin) into `dist/`, with `index.html` (taken out of Nitro's renderer template),
`_headers` (COOP, COEP, CORP) and no precompressed copies. That directory is deployed as
Workers static assets with `worker.ts` in front of `/_r2/*` (an R2 bucket, the default
cloud), `/_cloud/.config`, `/_turso/*` (the Turso proxy, its token bound as a secret, still
there with `?cloud=turso`) and `/vm/*`. It is at https://unkernel.rccpr.tech. Open, as asked
for now: no auth.
