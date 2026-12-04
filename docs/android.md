# An Android device in the cloud (`/android/`)

`/android/` runs Android 13 (LineageOS 20) in the tab. It uses Undroid's page, kernel and images
(https://github.com/PycKamil/undroid, MIT). The device's state is kept like a Linux machine's
([cloud.md](cloud.md)): `/data` and its suspended session go to R2. You can suspend it on one computer and
resume it on another.

| Link | What it opens |
|---|---|
| `/android/?new` | A new device, with its own `/data`. Its id goes into the URL. |
| `/android/?machine=<id>` | That device. Copy link gives this address. |
| `/android/` | The last device this browser opened. |
| `/?machine=<id>` of an Android device | Redirects to `/android/`, because the spec's `kind` is `android`. |

Settings, Storage, Other devices, *New Android device* opens one from the Linux page.

## What is kept, and how

- **`/data`**:
  - It is upstream's OPFS disk, 4 GiB, named after the device (`kwm-<id>`), and tracked by the sync worker
    (`web/src/sync/`), as a Linux machine's is.
  - A new device starts from Undroid's pre-booted template. Its first sync sends that disk whole, leaving
    out zero blocks.
  - A computer that opens the device pulls the cloud's disk before the boot.
- **The session**:
  - **Suspend** stops Android's display path in the guest first (`android-session.sh quiesce`): the SDK
    cannot save GPU state, and refuses a snapshot while a program holds virgl resources.
  - The SDK then parks the machine, and the sync worker stores the snapshot. It sends it with the next
    head, then releases the device (no owner).
  - On another computer the page pulls the head, resumes the session, and starts the display path again
    (`wake`).
  - The kernel, Alpine, Android's init and native services, your processes, `/data` and properties
    survive. Zygote, system_server, apps and SurfaceFlinger start again.
- **The spec** (`kind: "android"`): CPUs, memory, `codec2` and `wayland`, as the computer that created the
  device chose them. They are the defaults where the URL names none, so a resume elsewhere gets the
  session's settings.
- **Hand-off**: opening a device that runs on another computer asks *Move it here*. The owner parks it
  (quiesce, snapshot, hold), the sync worker offers it, and this computer accepts and resumes it.
  - If nobody answers within 20 s, *Take it* starts from the last state the cloud has.
  - The owner keeps the device if the asker goes quiet for 30 s.

## A lost local copy

If this browser loses a device's `/data` (a crash while it was written, the site's files cleared) but keeps
its sync state, the next load makes the disk again from the cloud's packs (`rebuilt`), as a new browser would
(`web/test/sync-lost-disk.mjs`). Before, the page took the cloud's head as this browser's, booted a new
`/data` from the template, and its first push replaced the device's disk in the cloud.

## Forks

*Fork* (next to Copy link) makes a new device from this one's newest checkpoint with a running state (a
Suspend makes one), copy on write ([cloud.md](cloud.md#forks-copy-on-write)), and opens it in a new tab.
For example: set up a base once (Codec2 on, the bench files in `/data/local/tmp`) and Suspend. Each test
run is then a fork of it, on any computer, and no run changes the base.

Forks of one base are clones: the same `android_id`, and the same accounts if any are signed in.

## Bring a local device to the cloud

A device that ran on Undroid's own page (undroid.dev, or a local mirror such as `http://127.0.0.1:9335`) keeps
`/data` in that origin's OPFS (`kwdisk/waydroid-data-preboot-10`). Only a page of that origin can read it. Its
running state cannot be moved: Undroid's page has no Suspend before `feat/resume`. To move `/data`:

1. **On the old origin**, close the tab running Android: it holds the disk. Then open a page there that does
   not boot (`/?idle=1`), and paste [`/android/export-data.js`](../web/public/android/export-data.js) into
   DevTools' console. It reads the disk's files (the same OpfsDisk layout in the SDK of 2026-11-30) and
   downloads `waydroid-data-preboot-10.kwsparse.gz`: only the blocks that hold data, gzipped.
2. **On unkernel.rccpr.tech**, open `/android/?new&import=1`, with the settings the device ran with (for
   example `&cpus=4&mem=2048&codec2=1`; they become the new device's spec). Choose the file. The device boots
   from it, and its first sync sends the whole disk to R2. That takes as long as your upload of the file.

Test: `web/test/android-import.mjs` (export from one profile, import in another, the file is there, the disk
reaches R2).

## Files

| File | What |
|---|---|
| `web/android/index.html`, `web/src/android/android.js` | The page, adapted from Undroid's `web/index.html` and `web/android.js` (branch `feat/resume`). |
| `web/public/android/scripts/` | The guest scripts the page copies into the guest (Undroid's `docker/`). |
| `web/server/android-assets.ts`, `deploy/worker.ts` | `/android/kernel.wasm`, `base.cpio` and the `/data` template, from https://undroid.dev. The dev server caches them on disk; the edge caches them on Cloudflare. |
| `web/server/android-images.ts` | `/android/img/NAME.img` with Range requests, assembled on the server from Undroid's 1 MiB pieces. Undroid does this in a service worker, but the SDK reads the images from its kernel worker, whose script is outside `/android/`, so that worker would not see them. |
| `js/core/gl-gpu.ts` | Undroid's patch 0003, which fits over-wide transfer boxes. Video from Codec2 needs it. |
| `web/test/android-cloud.mjs` | A boots, writes a file, starts a counter and suspends. B, another browser profile, resumes. |

## Measured (headless Chrome, SwiftShader, this VM; `web/test/android-cloud.mjs`, one run each)

| | Dev server | https://unkernel.rccpr.tech |
|---|---|---|
| A: a new device, Android ready | 163 s | 256 s |
| A: Suspend, until the session is in R2 and the device released | 17.9 s (337 MiB session; the disk in 50 packs) | 24.8 s (353 MiB) |
| B, another browser profile: resumed (the machine running) | 6.2 s after opening the link | 16.8 s |
| B: A's counter goes on; the file A wrote into `/data` is there | yes | yes |
| B: Android's display back (`sys.boot_completed`) | 112 s after opening | 211 s |

## Network

Both pages use the site's own Wisp relay, `/wisp/` (`deploy/wisp.ts`, on the Worker). The project's relay,
`wisp.unkernel.dev`, answers only unkernel.dev's pages. A Worker cannot open connections to hosts Cloudflare
serves (`connect()`), and many sites are on Cloudflare: example.com and discord.com among them.
Those connections are opened again through a second relay that is not on Workers, the site's own in a
Cloudflare Container (`wss://wisp-unkernel.rccpr.tech/`, [deploy/relay/](../deploy/relay/README.md);
`KW_WISP_FALLBACK`), by the SDK's `fallbackBackend()` (`js/core/net-fallback.ts`). The guest's TLS is end to
end, so the relays see host names and ports, not content.

A public relay is not enough: sites block their addresses. One app's device check answered
the public relay this site used first (`wisp.mercurywork.shop`, on Oracle Cloud) with Cloudflare's "Access
denied", and the app stopped at its device authorization dialog.

## Video (software decoders, gralloc locks)

A software decoder writes each frame into a GPU-backed gralloc buffer, and Android's `SoftwareRenderer`
reads it back and writes the window's buffer: three CPU locks per frame, each a virtio-gpu transfer and a
wait (Undroid's `docs/video-performance-handoff.md`). Two changes in the SDK's GPU device:

- **Uploads are answered at once.** The bytes are taken from the guest's memory when the command arrives,
  and the renderer runs the upload in order. Before, a fenced upload waited for the renderer and, as
  fenced answers go back in order, behind every other program's queued frames.
- **Readbacks of what the guest uploaded are answered here.** For a resource no command can make the GPU
  write (its submits are scanned for render targets, blits, copies, shader images), a readback of a box
  last uploaded gets those bytes, without the renderer and without `glReadPixels`.
- **Order is kept where it matters.** A fenced answer goes back ahead of pending ones only if none of them
  is a readback (`js/core/virtio-gpu.ts`).

On this Linux box (headless Chrome, SwiftShader; `web/test/android-video-bench.mjs`, median of 3) the
YV12 lock round trip went from 6.0 / 16.7 / 31.9 ms to 3.5 / 7.1 / 10.2 ms at 160×120 / 720p / 1080p. On
a Mac with Chrome's ANGLE Metal, the same round trip was 40–58 ms while a video played, mostly waiting.
That is the part these changes remove; it is not measured here.

Decoding itself is not faster. For HEVC 1920×1080 the software decoder needs
about 176% of the 4 CPUs here. When it is slower than real time, ExoPlayer drops to the next keyframe
and the picture moves once per keyframe interval. The next steps are in that handoff: lower-resolution
variants where a channel has them, and hardware decoding through WebCodecs (kwva).

## Limits

- **GPU state is lost.** A resume starts Android's framework again under a cold JIT, which takes about as
  long as a boot (minutes). `?headless=1` starts only the allocator and the codecs (docs of Undroid's
  `docs/resume.md`).
- **A session is about 500 MiB** and is sent once. Chunks are 64 KiB, deduplicated by hash, so a second
  suspend sends only what changed.
- **Same assets on every computer.** The kernel and images are Undroid's current ones, and a session
  resumes only on the same kernel build: its ETag is in the session's meta.
- **The network** goes through the site's two Wisp relays (Network, above). Undroid's own relay only answers
  undroid.dev.
- **Guest files.** `deploy/build.sh` keeps `android/scripts/*.gz` (the media stub, the audio HAL, the WebView
  installer): it drops only Vite's precompressed copies, and fails if a guest file is missing. Before, it
  dropped every `.gz`, the page fetched the site's HTML in their place, and on the deployed site Codec2 had no
  `media.resource_manager` ("Failed to find matching codec") and no sound. The page now skips a guest file
  the server answers with HTML, and logs it.
- **The `/android/` page is not Effect UI.** It is Undroid's page, kept close to upstream so that its
  changes port easily.
