# kwvdec: a guest video decoder on the page's WebCodecs (protocol version 1)

A guest decoder that has the compressed stream (an Android Codec2 component, `android/vdec/`) hands each
access unit to the host, which decodes it with WebCodecs' `VideoDecoder` (hardware where the browser has it:
VideoToolbox on a Mac). The decoded picture never crosses back as pixels when the guest shows it: the host
draws the `VideoFrame` into the guest's virtio-gpu resource (`GpuRenderer.video`, a texture upload on the
GPU), the one the guest then queues to its display. For a guest that needs the pixels (no display, a
`ByteBuffer` decode), `read` returns them as NV12.

Unlike kwva (`va/PROTOCOL.md`), the guest sends the bitstream as it is (Annex B), not VA-API's parsed
parameters: an Android decoder gets access units from the app.

Host: `js/core/vdec.ts` (`VdecHost`, `createKernel({ vdec: true })`, counters in `vm.vdec.stats`), on AF_VSOCK
port 1026 (`VDEC_PORT`). One stream per decoder instance; closing it ends the decoder and closes its frames.

## Framing

As kwva's: each frame is `u32 total`, `u32 json_len` (little-endian), the JSON (UTF-8), zero padding to 4
bytes, then `total - json_len - pad` binary bytes (`total` counts what follows the 8-byte header). `total` is at most 64 MiB. A request carries
`"r": N` (from 1, per stream) and its reply the same `r`; messages without `r` get no reply. Notices from
the host carry `"ev"` and no `r`.

## Guest to host

| op | fields | binary | reply |
| --- | --- | --- | --- |
| `hello` | `version` (1) | | `version`, `codecs` (`{ avc, hevc, vp9, av1: bool }`: what decodes here, below), `hardware` (`{ codec: bool }`: whether prefer-hardware is supported for it), `draw` (true: the host can draw frames into resources), `gpuDraw` (the level of a draw in the GPU command stream, below; 0: none), `maxWidth`, `maxHeight`; or `err` (another version) |
| `open` | `codec` (`avc`, `hevc`, `vp9`, `av1`), `width`?, `height`? (hints: the coded size until the stream says one) | | `{}`, or `err` (not supported). Another `open` on the stream starts it again (decoder, frames and remembered parameter sets dropped, no notices). |
| `au` | `ts` (a safe integer, the guest's key for this input: the chunk's timestamp, so frames come back with it; keep it unique among the inputs not answered yet), `key`? (the guest's guess, unused: the host decides from the bitstream) | one access unit: Annex B (start codes) for avc and hevc, a frame or superframe for vp9, a temporal unit of OBUs in the low-overhead format (with sizes) for av1 | none: a `frame` or `drop` notice later |
| `draw` | `fid`, `res` (a virtio-gpu resource id, a 2D texture of an RGBA8 format: R8G8B8A8/X8 or B8G8R8A8/X8), `width`, `height` (the box, top left, that gets the visible picture: cropped to it, not scaled; a box larger than the picture leaves the rest as it was) | | `{}` once drawn (the upload is queued on the renderer before any later guest command), or `err` (nothing drawn: no renderer, an unknown resource or format). The frame is closed either way. |
| `read` | `fid` | | `format` (`"NV12"`), `width`, `height`, `pitch` (`(width + 63) & ~63`), `uvOffset` (`pitch * height`), then the pixels (`pitch * (height + ceil(height / 2))` bytes); or `err`. The frame is closed. Later messages do not wait for the copy: replies may come out of order (match them by `r`). |
| `release` | `fid` | | none (`{}` if it has an `r`): the frame is closed unread |
| `flush` | | | `{}` once the decoder is reset (pending inputs are dropped without notices, frames not yet drawn are closed). The next `au` must be a key frame (others get `drop`). |
| `drain` | | | `{}` after every input sent before it has its `frame` or `drop` notice (end of stream). The next `au` must be a key frame, as after `flush` (WebCodecs wants a key chunk after `VideoDecoder.flush()`); the configuration is kept. |

## Host to guest (notices)

| ev | fields | meaning |
| --- | --- | --- |
| `frame` | `ts`, `fid` (host's id, never reused on the stream), `width`, `height` (visible size), `full` (true: full range) | a decoded picture, in presentation order. The host keeps it until `draw`, `read` or `release` (at most 32: beyond, the oldest is closed and gets a `drop` with its `fid`). |
| `drop` | `ts`, `why`, `fid` (with `why` `cap` only) | no picture for that input. `why`: `before a key frame`; `config` (parameter sets only, below); `hidden` (a VP9 or AV1 frame never shown by itself, at once); `no picture` (the decoder gave none by the end of a `drain`); `cap` (a frame already announced, closed by the cap: `fid` names it); `decode error` (with an `error` notice); `no open stream`; `ts is not an integer`; or why the access unit could not be read. |
| `error` | `msg` | the decoder failed; the stream stays open, the next key frame starts again |

## Configuration

Key frames: avc an IDR slice (NAL type 5); hevc an IRAP one (types 16 to 23); vp9 a key frame header
(frame_type 0); av1 a temporal unit with a sequence header OBU whose first frame is a KEY_FRAME. A decoder starts only at one: after `open`,
`flush`, `drain` or an `error`, other access units get `drop` until it.

The host configures `VideoDecoder` at a key frame from the stream's own headers: avc `avc1.PPCCLL` from the
SPS (profile_idc, constraint flags, level_idc, emulation prevention bytes removed); hevc
`hev1.[A-C]P.C.{L,H}LL.CC...` from the SPS's profile_tier_level (ISO/IEC 14496-15 Annex E: profile space,
profile_idc, the compatibility flags bit-reversed, tier, level_idc, the constraint bytes without trailing
zero ones; Main `hev1.1.6.L<level>.B0` if unreadable); vp9 `vp09.PP.LL.DD` from the key frame header
(profile, bit depth; the level is the smallest whose picture size fits); av1 `av01.P.LLT.DD` from the
sequence header (the first operating point's level and tier, the bit depth). The coded size is the SPS's
(cropped) or the frame header's, else the `open` hints, else none. No `description`: the chunks are Annex B
for avc and hevc. A key frame whose headers change the codec string or the size reconfigures. Hardware
acceleration "no-preference", `optimizeForLatency`.

Parameter sets: an avc or hevc access unit with no picture (SPS, PPS, VPS, SEI only: Android's
codec-config buffers), or an av1 one with no frame, is kept and put before the next access unit; its `ts`
gets `drop` with `why` `config`. The host remembers the latest parameter sets (by type and id) and puts
them before a key frame that has no SPS of its own, so the guest may send them once (or with every key
frame, as it likes).

## What decodes (`codecs`)

`VideoDecoder.isConfigSupported` at 1920x1080 says what the browser thinks it decodes. For avc and hevc the
host also decodes a test key frame (640x360, in `vdec.ts`) the way a guest's stream comes, Annex B with no
description, and offers the codec only if a picture comes out (`vdecSupport()`, asked once). A page asks it
before the boot to tell the guest which decoders to list; a codec that fails stays with the guest's own
decoder.

## Drawing in the command stream

`draw` over vsock is a round trip per frame, through the page's thread, and nothing orders it with the
guest's GPU commands. Where `hello` gives `gpuDraw` (a level, `VDEC_DRAW_LEVEL` of `gl-gpu.ts`), the guest
draws with a virtio-gpu command instead: a `TRANSFER_TO_HOST_3D` on the buffer's resource with that
`level`, `offset` the frame's `fid`, and the box `0,0 width x height`
(`DRM_IOCTL_VIRTGPU_TRANSFER_TO_HOST` on a handle of the buffer's dmabuf). The device answers it at once
and passes it to the renderer as it is; the renderer, in order with every other command, has `VdecHost`
draw the frame (`GpuRenderer.videoDraw`). So the picture is in the texture before anything that samples the
buffer afterwards, and the guest queues the buffer without waiting. Frame ids are unique across the host's
streams for this. The frame is closed either way; a failure is logged (there is no answer to carry it).

## The Android component (`android/vdec/`)

`C2KwDec.cpp` is a Codec2 component (`c2.kw.hevc.decoder`, `c2.kw.avc.decoder`) built with the NDK against
LineageOS 20's headers and the image's own libraries (`fetch.sh`, `build.sh`), shipped as
`web/public/android/scripts/android-vdec.so.gz` and installed by `android-media.sh`.

- **Where it goes.** The software store loads a fixed list of libraries, so a copy goes over
  `libcodec2_soft_mpeg2dec.so` (hevc) and `libcodec2_soft_h263dec.so` (avc), and the library names itself
  after the file it was loaded as. Its entries in `/vendor/etc/media_codecs.xml` have rank 1. The name is
  not `c2.android.*`: Waydroid's frameworks patch forces `SoftwareRenderer` (three CPU locks of GPU buffers
  a frame) for that prefix.
- **Input.** `process()` only sends the access unit; the work stays pending. The bytes are read from the
  buffer's pages (an mmap of the dmabuf), not through gralloc's lock: the input buffers are gralloc BLOB
  buffers (no ION or dma-buf heaps here), the app's upload of what it wrote may still be queued in its
  Mesa, and the lock's readback put the host's older copy over the pages (a third of the access units,
  with a surface).
- **Output.** A thread takes the host's notices as they come: an RGBA buffer of the app's surface, the
  draw in the command stream, `finish()`. Outputs must not wait for the next `process()`: Codec2 sends
  inputs only while works complete. A work is pending only after its `process()` returns, so the thread
  waits for that; a client's flush (`flush_sm`) forgets the frames of the works it returned at once.
- **No surface** (a `ByteBuffer` decode): `read`, and the NV12 copied into a YV12 block.
- **Resume on another browser.** The decoders listed are the browser's of the boot. A session records
  them (`vdec`), and a page whose browser decodes other codecs runs `android-media.sh vdec-update` before
  Android's framework starts again: the libraries and the list for this browser.

Tests: `test/vdec.test.ts` (the host, with a fake WebCodecs and real parameter sets), and
`android/vdec/test/SurfacePlay.java` (a clip onto a surface, or an ImageReader, with the frame rate or a
frame saved).
