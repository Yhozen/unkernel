# Syncing the data disk and suspended sessions: what Turso costs, and the alternatives

Researched 2026-11-30. Prices were checked on the vendors' pages that day unless marked **[unverified]**. The
workload numbers come from the task brief: a 4 GiB ext4 disk stored as 4 KiB blocks, 1 GB used, 50 MB of changed
blocks a day, 2 devices, and snapshots of 200 MB, 5 a day, with 90% of their 64 KiB chunks unchanged. Where a figure
is my assumption rather than a measurement, it is labelled **(assumption)**.

## 0. What is actually expensive today

For one user, Turso's dollar cost is small (section 1: about $5 a month). The cost users feel is elsewhere:

- **Local writes are slow.** The wasm engine inserts at about 3 MB/s. Installing Chromium writes about 400 MB, which
  takes about 130 s of inserts before any push.
- **Pushes are slow and repeat work.** Push runs at about 10 MB/s. It sends *logical statements*, and the docs say
  "logical statements are sent, and on conflicts the strategy is 'last push wins'"
  (https://docs.turso.tech/sync/usage). A block rewritten five times between pushes may be sent five times
  **[unverified: whether the CDC log is collapsed per row before push]**.
- **The cloud database never shrinks.** With a DB token, VACUUM is refused, so a new device downloads the database's
  high-water mark, not the live data.
- **Each block write costs more than one row.** `fs_data` has `PRIMARY KEY (ino, chunk_index)` on a rowid table.
  Turso says "a single INSERT, UPDATE, or DELETE on a table with indexes counts as more than one row written"
  (https://turso.tech/pricing.md). One 4 KiB block write is therefore about 2 rows written.
- **Each block row takes about 1.15 pages.** A 4096-byte blob plus its record header is larger than the maximum local
  payload of a 4 KiB page (U-35 = 4061 bytes). Each row therefore keeps about 489 bytes in the leaf and sends the rest
  to one overflow page. That is about 1.15–1.2 pages per block before index pages (derived from the SQLite file
  format). Storage and "Embedded Syncs" are both counted in pages.

At 1,000 users the dollars matter too (section 1b).

## 1. Turso Cloud pricing that applies

Source: https://turso.tech/pricing and https://turso.tech/pricing.md, checked 2026-11-30. Turso is being acquired
by Supabase (announced 2026-10-02; https://supabase.com/blog/supabase-is-acquiring-turso). Supabase says existing
users see no changes, and I found no announced pricing change.

| Plan | $/mo (yearly / monthly) | Storage incl., overage | Rows written incl., overage | Rows read incl. | Embedded Syncs incl., overage | DBs |
|---|---|---|---|---|---|---|
| Free | 0 | 5 GB | 10 M | 500 M | 3 GB | 100 |
| Developer | 4.99 / 5.99 | 9 GB, +$0.75/GB | 25 M, +$1.00/M | 2.5 B (+$1/B) | 10 GB, +$0.35/GB | unlimited |
| Scaler | 24.92 / 29 | 24 GB, +$0.50/GB | 100 M, +$0.80/M | 100 B | 24 GB, +$0.25/GB | unlimited |
| Pro | 416.58 / 499 | 50 GB, +$0.45/GB | 250 M, +$0.75/M | 250 B | 100 GB, +$0.15/GB | unlimited |

How each item is billed:

- **Embedded Syncs:** "the amount of data, in pages, transferred between Turso Cloud and your local embedded
  database … when syncing changes in either direction" (https://turso.tech/pricing.md). Push and pull both count.
- **Rows written:** every inserted or updated row. Uncommitted writes still count
  (https://docs.turso.tech/help/usage-and-billing).
- **Storage:** measured with `dbstat` in 4 KB pages (same page). This is the high-water mark, because the database
  cannot be vacuumed.
- **Egress and bandwidth:** neither is billed separately. Syncs are the bandwidth meter.
- **Rows read:** negligible for this workload (billions are included).

### Model

The variables are:

- D = 50 MB of unique changed blocks a day.
- k = how often a dirty block is re-sent between pushes **(assumption: k = 3; k = 1 if pushes are coalesced)**.
- 2 rows written per block write (the table plus the PK index).
- 1.2 pages per block.
- 30 days a month.

Per user per month at 4 KiB rows:

- **Rows written:** 50 MB / 4 KiB = 12,800 blocks a day. × 2 × k(3) × 30 = **2.30 M**.
- **Push:** 50 MB × 3 × 30 = 4.5 GB.
- **Pull by the second device:** 50 MB × 1.2 × 30 = 1.8 GB.
- **Total syncs:** **6.3 GB**. A new-device bootstrap adds about 1.2 GB each time.
- **Storage:** 1 GB × 1.2 = **1.2 GB**, or more, because the high-water mark never falls.

**(a) 1 user.** Everything fits inside Developer: 2.3 M of 25 M rows, 6.3 of 10 GB syncs, 1.2 of 9 GB storage.
The cost is **$4.99–5.99 a month** (the Free plan's 10 M rows also fit, but its 3 GB of syncs does not).

**(b) 1,000 users.** The totals are 2,304 M rows, 6,300 GB of syncs and 1,200 GB of storage.

| Plan | base | storage | rows | syncs | **total/mo** |
|---|---|---|---|---|---|
| Developer | 4.99 | (1200−9)×0.75 = 893 | (2304−25)×1.00 = 2,279 | (6300−10)×0.35 = 2,202 | **≈ $5,380** |
| Scaler | 24.92 | (1200−24)×0.50 = 588 | (2304−100)×0.80 = 1,763 | (6300−24)×0.25 = 1,569 | **≈ $3,945** |
| Pro | 416.58 | (1200−50)×0.45 = 518 | (2304−250)×0.75 = 1,541 | (6300−100)×0.15 = 930 | **≈ $3,405** |

That is about **$3.40 per user per month** at best. With k = 1 (pushes coalesced), Pro comes to 417 + 518 + 389 +
480 = **≈ $1,800**.

**(c) Snapshots, per user.** The model:

- **New data per snapshot:** 3,200 chunks of 64 KiB, of which 10% are new: 320 chunks, or 20 MB raw. Gzipped to
  about 50% **(assumption)**, that is about 10 MB.
- **New data per day:** 5 snapshots, so 1,600 chunks and about 50 MB stored.
- **Rows:** today each chunk is an AgentFS file of about 32 KiB gzipped, so 8 `fs_data` rows plus an inode and a
  dentry, with their indexes. That is about 19 rows a chunk, ~30 k rows a day, and **≈ 0.9 M rows a month**.
- **Syncs:** 1.5 GB pushed plus 1.5 GB pulled by the other device = **3 GB a month**.
- **Storage:** about **0.5 GB**, with 7 days kept and garbage-collected. Freed pages are reused, but the database
  never shrinks below its peak.

Costs for (c):

- **One user:** (a) and (c) together still fit Developer: 3.2 M rows, 9.3 of 10 GB syncs (borderline), 1.7 GB
  storage.
- **1,000 users on Pro, added to (b):** 900 M rows × 0.75 = $675, 3,000 GB × 0.15 = $450, and 500 GB × 0.45 = $225,
  so **+ ≈ $1,350 a month**.

### Row granularity on Turso

Larger rows cut rows written, but any single dirty 4 KiB block rewrites its whole row, so bytes go up. Let a be that
byte amplification: a(64 KiB) ≈ 2 and a(1 MiB) ≈ 4 **(assumption; measure it with a block trace)**. Per user per
month, at Pro overage rates, with k = 3:

| Row size | Rows written | Syncs (push + pull) | $ rows | $ syncs | $ storage | **$/user** |
|---|---|---|---|---|---|---|
| 4 KiB | 2.30 M | 4.5 + 1.8 = 6.3 GB | 1.73 | 0.95 | 0.54 | **3.22** |
| 64 KiB | 0.29 M | 9 + 3.6 = 12.6 GB | 0.22 | 1.89 | 0.54 | **2.65** |
| 1 MiB | 0.036 M | 18 + 7.2 = 25 GB | 0.03 | 3.78 | 0.54 | **4.35** |

On Turso, granularity mostly moves the bill between the rows meter and the syncs meter. 64 KiB is slightly cheaper
and needs 16× fewer statements, which matters at 3 MB/s. 1 MiB is worse. No row size gets below about $2.50 per user.

## 2. Alternatives

### Object storage: content-addressed packs plus a manifest

Prices per GB-month, with requests per million:

| Store | Storage | Writes / Class A | Reads / Class B | Egress | Conditional PUT | Source |
|---|---|---|---|---|---|---|
| **Cloudflare R2** | $0.015 (IA $0.01) | $4.50 / M | $0.36 / M | **free** | **Yes:** `If-Match`, `If-None-Match` on PutObject and CompleteMultipartUpload; Worker binding `put(…, {onlyIf:{etagMatches}})` returns null on failure | https://developers.cloudflare.com/r2/pricing/ , https://developers.cloudflare.com/r2/api/s3/conditional-operations/ , https://developers.cloudflare.com/r2/api/workers/workers-api-reference/ |
| AWS S3 Standard | $0.023 **[unverified, page table didn't load; long-standing list price]** | $5.00 / M PUT **[unverified]** | $0.40 / M GET | $0.09/GB after 100 GB free **[unverified for us-east-1]** | **Yes:** If-None-Match (Aug 2024), If-Match (Nov 2024) | https://aws.amazon.com/s3/pricing/ , https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-s3-functionality-conditional-writes |
| Backblaze B2 | $6.95/TB ≈ $0.007 | free (Class A–C on PAYG) | free; Class D $0.004/10k | free up to 3× stored, then $0.01/GB | **[unverified: I found no If-Match support on B2's S3 API]** | https://www.backblaze.com/cloud-storage/pricing |
| Tigris | $0.02 (IA $0.01) | $5 / M (one page says $10 / M) | $0.50 / M | free | **[unverified: Tigris documents conditional ops; not checked]** | https://www.tigrisdata.com/docs/pricing , https://www.tigrisdata.com/pricing.md |
| Wasabi | $7.99/TB, **1 TB minimum**, **90-day minimum retention** | free | free | free (fair-use) | **[unverified]** | https://wasabi.com/pricing |

**Fit for a browser client:**

- **CORS:** all of these support bucket CORS. R2 says presigned URLs used from a browser need bucket CORS rules.
- **Auth:** no secret reaches the client. A tiny Worker or server checks the user's session and hands out presigned
  PUT/GET URLs, scoped to `users/<id>/…` with a short expiry (R2 allows 1 s to 7 days).
- **Upload size:** 4–16 MiB packs take one PUT each. Multipart upload is only needed above about 100 MB.
- **Resumability:** packs are immutable and content-addressed, so a retry simply re-PUTs with `If-None-Match: *`.
- **Lease and head:** the writer updates a `head` object with `If-Match: <etag>`. This is a compare-and-swap; on 412
  it re-reads and stops being the writer. The simplest way is to do this CAS in the Worker through the R2 binding's
  `onlyIf`, so conditional headers never have to be part of a presigned signature
  **[unverified: whether R2 presigned URLs pass unsigned If-Match through]**.

**Not a fit:**

- **Wasabi:** with the 90-day retention minimum, compaction churn is billed 90 days, and the 1 TB minimum applies.
- **B2:** compare-and-swap is not confirmed, so the lease would need a different mechanism.
- **S3:** it works, but egress makes it 2–3× R2 at scale.

### Cloudflare Durable Objects (SQLite) plus R2

Prices are on https://developers.cloudflare.com/durable-objects/platform/pricing/ and Workers' $5/mo minimum
(10 M requests included, +$0.30/M) on https://developers.cloudflare.com/workers/platform/pricing/.

| DO item | Included per month | Overage |
|---|---|---|
| Requests | 1 M | $0.15 / M |
| Duration | 400k GB-s | $12.50 / M GB-s |
| Rows written | 50 M | $1 / M |
| Rows read | 25 B | — |
| Storage | 5 GB | $0.20 / GB-month |

A WebSocket that qualifies for hibernation is not billed for duration.

The design is one Durable Object per user:

- **Lease:** the DO is the lease holder and is strictly serial, so there is no CAS dance.
- **Manifest:** it holds the manifest, about 16k rows for 1 GB at 64 KiB extents (≈ 1 MB).
- **Notifications:** it pushes "new generation" to the other device over a hibernating WebSocket, so there are no
  polling GETs.
- **Bulk data:** the bytes stay in R2.

This is the best fit if live hand-off between two open browsers matters. It adds roughly $5–15 a month for 1,000
users (section 4).

### Other SQLite sync products

| Product | Pricing | Fit |
|---|---|---|
| Cloudflare D1 | $0.75/GB-mo after 5 GB, $1/M rows written after 50 M (https://developers.cloudflare.com/d1/platform/pricing/); 10 GB/DB max **[unverified here]** | Row billing like Turso, no browser replica. **No.** |
| PowerSync | Pro from $49/mo; 30 GB synced, then **$1/GB** synced; 10 GB stored, then $1/GB (https://www.powersync.com/pricing) | (b) would be about 6 TB synced, so ≈ $6k a month. Built for row-level app data from Postgres. **No.** |
| ElectricSQL (Electric Cloud) | $1/M writes, $0.10/GB-mo retention, reads and egress free (https://electric.ax/pricing) | Postgres read-path sync. Blocks as rows means about 2.3 B writes a month for (b), ≈ $2.3k. **No.** |
| SQLite Cloud CloudSync | Pro $149/mo for 200 devices and 20 GB traffic (https://www.sqlite.ai/pricing) | Orders of magnitude short of the volume. **No.** |
| cr-sqlite / vlcn | open source | CRDT metadata per cell: wrong tool for opaque 4 KiB blobs with a single writer. Project activity low **[unverified]**. **No.** |
| Litestream / LiteFS | open source, server-side | The right *idea* (WAL segments or LTX files to object storage, then compaction), but Go binaries, not browser code. LiteFS Cloud was retired in 2024 **[unverified date]**. Borrow the format, not the tool. |
| libSQL `sqld` self-hosted | open source | An older protocol than `@tursodatabase/sync-*`; embedded replicas pull frames. It doesn't fix the client-side 3 MB/s. |

### Self-hosting Turso's sync server

`tursodb ./server.db --sync-server 0.0.0.0:8080` speaks the same protocol as Turso Cloud, and "no auth token is
needed for the local server" (https://docs.turso.tech/sync/local-sync-server).

What you would have to build:

- **Auth:** a reverse proxy in front of the server.
- **Multi-tenancy:** routing from each user to their own database file. The server serves one database.
- **Backups:** of your own.

What you get: you can VACUUM yourself, and a €5–10 VM with a volume holds (b)'s 1.2 TB for about $50–70 a month
**[unverified, rough Hetzner-class prices]**. What doesn't change: the client's 3 MB/s inserts, logical-statement
pushes and per-row overhead. It is cheap, but it is a server to run, and it doesn't make syncs faster.

## 3. Prior art

| System | Approach |
|---|---|
| CheerpX / WebVM | Read-only base image streamed in 128 KB blocks from HTTP or a Worker. A writable IndexedDB `OverlayDevice` caches downloaded blocks and stores the user's writes. Local only, no cross-device sync. (https://labs.leaningtech.com/blog/webvm-20 , https://labs.leaningtech.com/blog/cx-10) |
| v86 | `save_state()` returns one ArrayBuffer, a whole-image state file. It reads `.zst` states, but compression is external, and there is no dedup or delta. (https://github.com/copy/v86/blob/master/examples/save_restore.html , https://github.com/copy/v86/discussions/1242) |
| container2wasm | Same model as v86/Bochs: the image is baked in, state is a whole snapshot **[unverified detail]**. |
| Fly Machines suspend | Writes the full memory to disk on each suspend, so suspend is limited to ≤ 2 GB of RAM. Firecracker diff snapshots are noted as the way to cheapen it. (https://fly.io/docs/reference/suspend-resume/) |
| CodeSandbox (Firecracker) | Memory snapshot split into **8 KiB chunks**, lz4-compressed, with a manifest; loaded lazily via userfaultfd. (https://codesandbox.io/blog/how-we-scale-our-microvm-infrastructure-using-low-latency-memory-decompression) |
| BuildBuddy (Firecracker) | Snapshots chunked and **keyed by hash** in a remote cache, fetched lazily per chunk on fault. (https://www.buildbuddy.io/blog/fast-runners-at-scale) |
| casync / desync | Content-defined chunks, min/avg/max 16/64/256 KiB, in a content-addressed chunk store with an index file. (https://github.com/folbricht/desync) |
| restic | Rabin CDC with 512 KiB–8 MiB blobs (about 1 MiB average), **grouped into ~16 MiB pack files**. (https://restic.readthedocs.io/en/v0.13.1/design.html , https://github.com/restic/chunker/blob/master/chunker.go) |
| borg | Buzhash CDC, about 2 MiB target chunks by default **[unverified]**, in segment files. |

**For block devices and memory, use fixed-size, aligned chunks, not CDC.** CDC exists to survive insertions that
shift bytes in a file stream. A disk block and a memory page never shift, so fixed chunks dedupe just as well with no
rolling hash. The chunk size should sit between the write unit (4 KiB) and a size that keeps the index small:

- **Disk: 64 KiB extents (16 blocks).** The index is 16k entries per GB, about 0.5 MB with 32-byte hashes.
- **Memory: 64 KiB** (as now), or 8–16 KiB if fault-in latency or dedup ratio matters (CodeSandbox).

Either way, **pack** the chunks into 4–16 MiB objects, as restic does. Per-object request fees, not bytes, dominate
object-storage bills (section 4).

## 4. Recommendation

**Keep the local file as SQLite (AgentFS); replace the transport.** The OPFS file stays the source of truth and the
"one file you can take anywhere" (download, `SW_STATE`, open in any SQLite). Sync becomes a content-addressed pack
log in **Cloudflare R2**.

### Disk

1. **Mark dirty blocks.** At each guest flush, the worker adds the dirty 4 KiB blocks to a `sync_dirty` table in the
   same SQLite file.
2. **Coalesce pushes.** Push at most every 30–60 s, or on idle or `visibilitychange`. Repeated rewrites of journal
   and metadata blocks then collapse to their last version (k → 1), at no cost.
3. **Build packs.** Group dirty blocks into 64 KiB extents, hash each one (BLAKE3/SHA-256), and skip extents the
   remote already has and all-zero extents.
4. **Upload.** Zstd the new extents into one pack (≤ 16 MiB) and PUT it with `If-None-Match: *`.
5. **Publish.** PUT a small delta manifest listing the changed extent → hash/pack/offset entries. Then CAS `head`
   (`If-Match`) to the new generation. That CAS is the single-writer lease.
6. **Compact.** Every N generations, a full manifest replaces the deltas. A background compaction (client or Worker)
   rewrites sparse packs and deletes garbage, so a new device downloads only live data, compressed. That fixes the
   high-water-mark problem.
7. **Keep freed blocks out.** Run the guest with `discard` / `fstrim`, so freed ext4 blocks become zero and drop out.
8. **Pull.** The second device reads `head`, applies the deltas since its generation, range-GETs only the extents it
   lacks, and writes them into its own SQLite file.

### Session snapshots

Use the same store and the same packs. Keep 64 KiB chunks (fixed, already hashed in `web/state.mjs`). Each snapshot
uploads one pack of its new chunks plus a manifest (its 3,200 hashes, about 100 KB): 2 PUTs per snapshot instead of
one object per chunk. Retention: keep the last N and drop unreferenced packs at compaction.

### Backend choice

- **Minimum:** R2 plus a ~50-line Worker that issues presigned URLs and does the `head` CAS.
- **For live hand-off:** add **one Durable Object per user** for the lease, manifest and WebSocket "new generation"
  notifications.
- **Fallbacks:** Tigris or S3 work as drop-in replacements via the S3 API, if Cloudflare is ruled out.

### Costs side by side (per month)

R2 assumptions **(assumptions)**:

- **Disk:** a push every minute while active, 8 h a day, so ~480 pushes a day × 2 PUTs ≈ 30k Class A a month. The
  other device polls `head` every 30 s while active, plus pack GETs: ≈ 43k Class B a month. About 1.5 GB stored with
  history.
- **Snapshots:** 10 PUTs a day ≈ 300 a month, and about 0.5 GB stored.

| Scenario | Turso (Developer / Pro, k=3) | R2 + Worker | R2 + Worker + DO |
|---|---|---|---|
| (a) 1 user | $4.99–5.99 | **$0** (inside R2 free tier: 10 GB, 1 M A, 10 M B; Workers free) | $0–5 |
| (b) 1,000 users, disk | ≈ $3,405 (Pro); ≈ $1,800 with k=1 | storage 1,500 GB × 0.015 = $22.5; A 30 M × 4.5 = $135; B 43 M × 0.36 = $15.5; Workers ≈ $24.5 → **≈ $200** (≈ $60 if pushes every 5 min) | DO replaces polling (B ≈ 0) and does the CAS: requests 30 M × 0.15 ≈ $4.5, rows inside 50 M → **≈ $190** |
| (c) snapshots, 1,000 users | + ≈ $1,350 | storage 500 GB × 0.015 = $7.5; A 0.3 M × 4.5 = $1.35; B ≈ $0.4 → **+ ≈ $9** (one object per chunk instead: 48 M A → +$216) | same |
| Per user, (b)+(c) | ≈ $4.75 | **≈ $0.21** | ≈ $0.20 |

For comparison, S3 for (b) costs about $340 (egress of ~1.6 TB ≈ $135 dominates). B2 is the cheapest on paper (about
$10, all transactions free) but has no confirmed CAS.

### Speed

With this design, the local writes can move to a faster SQLite engine: the official sqlite-wasm OPFS SAH-pool VFS,
which is still the same file format **[unverified throughput; benchmark against the 3 MB/s]**. Pushes and pulls are
bounded by the network, not by row inserts. A new device downloads live, compressed data instead of a high-water
mark.

### Caveats

- Measure a and k with a block trace of a Chromium install. They decide whether 64 KiB or 16 KiB extents are right.
- Keep the Turso path as an option behind the same "sync backend" interface until R2 is proven.
