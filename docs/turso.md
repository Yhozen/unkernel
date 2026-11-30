# The data disk and the suspended session in Turso (this fork)

This fork of unkernel keeps the machine's persistent state in one Turso database
(`?datastore=turso`, the default in worker mode). That state is the data disk (`/data`,
and with it every change to the root, the user's home included) and the suspended
session (the running machine). The database is a local replica in the browser's OPFS,
synced to Turso Cloud by a worker of its own, so another browser or device pulls it and
goes on: with the same files after a boot, or with the same running machine after a
Suspend.

## How it works

```
page (main thread)            kernel worker                         Turso worker (src/turso/worker.ts)
  boot.ts ── starts ─────────────────────────────────────────────▶   local replica in OPFS (@tursodatabase/sync-wasm)
  session.ts ── "<ch>" ──────────────────────────────────────────▶   sess, sess_chunks: the suspended session
                              CowDisk ─ TursoStore ── "<ch>:disk" ─▶   blocks, meta: the data disk
                                                                      write-behind queue ─ commit ─ push ─▶ /_turso ─▶ Turso Cloud
                                                                                                          (server/turso-proxy.ts adds the token)
```

- **The disk**: unkernel's `CowDisk` with a new `OverlayStore`, `TursoStore`
  (`js/web/turso-store.ts`), which is only messages to the Turso worker over a
  BroadcastChannel. `openDataDisk({ backend: "turso", channel })` (`js/web/disk.ts`) is
  the IndexedDB path with that store; the identity, uid, write generation and template
  seeding are unkernel's. The store's name (`turso:kwdata-v1`) is the same on every
  load, because a snapshot records it.
- **The Turso worker** (`web/src/turso/worker.ts`) owns the database and the network.
  The package runs its engine on a page's thread and treats any worker as its own I/O
  worker (`isWebWorker()`), so the worker hides `WorkerGlobalScope` before importing
  it. The package keeps its sync metadata in `localStorage`, so the worker has one of
  its own, written through to IndexedDB (`src/turso/local-storage.ts`).
- **Write-behind**: a save, one guest flush, is accepted into an ordered queue and
  answered at once. The worker commits the saves in order, each in transactions of at
  most 2 MiB. The database therefore always holds every earlier flush and part of the
  one in progress, which is what a disk may hold after a power cut, and ext4's journal
  handles it. Reads of queued blocks are answered from the queue. A flush waits only
  when the queue is past 256 MiB. A push to Turso Cloud follows 2 s after the last
  commit.
- **Off the desktop's threads**: the SQL, the commits and the pushes all run in the
  Turso worker. The disk's blocks travel on `<channel>:disk`, which the page does not
  listen on, because a BroadcastChannel delivers each message to every listener of
  its name.
- **The suspended session** (`web/src/session.ts`): in the same database, written
  after the disk's queue is committed, in one transaction, then pushed at once. A
  device that pulls gets the session and the disk it was sealed with, or neither. The
  snapshot's 64 KiB memory chunks are kept by sha256, gzipped, and written only when
  new.
- **The token never reaches the page**: `/_turso/*` is a proxy on the page's server
  that adds it (`web/server/turso-proxy.ts`, dev server only so far). Its config is
  `TURSO_URL` and `TURSO_TOKEN`, or `~/.config/unkernel-turso/turso.env`. Without one,
  the database stays local (no sync).

## Measured (headless Chrome 158, SwiftShader, this VM; one run each)

| What | Number |
|---|---|
| A file written in browser A, read in browser B (another profile) after B booted from Turso Cloud | pushed 3.6 s after the write; B booted and read it (`web/test/turso.mjs`, 30 s for A → B → A) |
| Suspend in A, resume in B: the running machine (a counter in the background, a file in tmpfs) | session 899 chunks of 64 KiB, 8 MiB gzipped, saved 7.1 s after Suspend, in the cloud at 8.1 s; B resumed 7–15 s after opening the page, the counter going on (`web/test/teleport.mjs`) |
| Local commits into the Turso replica | about 2 MB/s with 2 MiB transactions; 0.3 MB/s with one 64 MiB transaction; 3 MB/s at best in a bare benchmark (`turso-probe.html`) |
| Push to Turso Cloud | 16 MiB in 1.4 s; 64 MiB in 6.9 s |
| 64 MiB written by the guest, then committed and pushed | 36 s from the write to the push; meanwhile the guest's 50 ms timer p99 83 ms (idle 69), the page 0 long tasks (`web/test/jank.mjs`) |

## Limits

- **Local writes are the bottleneck**: Turso's wasm engine reaches OPFS through
  messages to its I/O worker, one per page. A large install (Chromium, about 400 MB)
  takes minutes to commit, and once the queue reaches 256 MiB the guest's flushes wait.
- **A new device downloads the database's high-water mark**: a Turso Cloud database
  does not shrink with a database token.
- **No lease between devices**: two devices that write the disk at once corrupt it.
  The page's one-tab lock is per browser. The suspend → resume path is safe, because
  the suspended machine has stopped.
- **The queue lives in memory**: a page killed with saves queued loses those flushes
  (the disk is as at an earlier flush). A suspend drains the queue first.
- **The first bootstrap of a fresh replica** once failed with "offset is out of
  bounds" in the sync engine's fetch. The worker retries its connect.
- **Not on the built server** (Nitro) yet: the proxy is the dev server's.

## Cheaper than Turso?

See [turso-sync-cost-research.md](turso-sync-cost-research.md), with sources. In short:
for one user Turso costs a few dollars a month. At 1,000 users it is about $3,400 a
month on Pro, because it bills rows written and synced bytes, and a block device
rewrites a lot. Content-addressed packs on Cloudflare R2 (free egress, conditional
writes for a lease) with a small Worker come to about $200 a month for the same load.
The local file can stay SQLite, and so stays one portable file.

## Deployed on Cloudflare (`deploy/`, Alchemy 2 beta)

`cd deploy && npx alchemy deploy --stage prod` runs `build.sh`, which builds the page
against the release mirror (the kernel and the distro images load from
mirror.unkernel.dev, which answers any origin). It writes `dist/` with `index.html`
(taken out of Nitro's renderer template), `_headers` (COOP, COEP, CORP) and no
precompressed copies. That directory is deployed as Workers static assets, with
`worker.ts` in front of `/_turso/*` (the Turso proxy; the token is bound as a secret)
and `/vm/*`. The stage `prod` is at
https://unkernelturso-page-prod-b3ra2vdgydwz5ipi.bold-math-f3f9.workers.dev. It is open:
there is no auth in front of the page or of `/_turso`, so anyone with the URL can read
and write the Turso database. `web/test/turso.mjs` and `web/test/teleport.mjs` pass
against it (`BASE=<url>`).
