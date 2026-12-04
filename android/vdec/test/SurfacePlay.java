// SPDX-License-Identifier: MIT
import java.lang.reflect.*;
import java.nio.ByteBuffer;
/**
 * SurfacePlay FILE [paced] [codecName]: decode FILE's video track onto a surface on top of the screen (a
 * SurfaceControl layer, as root through app_process) and report the frames rendered per second. Without
 * "paced" frames go out as fast as the decoder gives them; with it, at their presentation times.
 * Reflection only, so it builds with javac and D8, no SDK (as Undroid's docs/video-perf/Bench.java).
 */
public class SurfacePlay {
  static Object call(Object o, String m, Object... a) throws Exception {
    Class<?> c = o instanceof Class ? (Class<?>) o : o.getClass();
    for (Method x : c.getMethods()) if (x.getName().equals(m) && x.getParameterCount() == a.length) {
      try { return x.invoke(o instanceof Class ? null : o, a); } catch (IllegalArgumentException e) {}
    }
    throw new NoSuchMethodException(c.getName() + "#" + m);
  }
  /** An RGBA_8888 Image as a binary PPM (RGB). */
  static void save(Object img, String path, int w, int h) throws Exception {
    Object plane = ((Object[]) call(img, "getPlanes"))[0];
    ByteBuffer b = (ByteBuffer) call(plane, "getBuffer");
    int rs = (Integer) call(plane, "getRowStride"), ps = (Integer) call(plane, "getPixelStride");
    java.io.FileOutputStream f = new java.io.FileOutputStream(path);
    f.write(("P6\n" + w + " " + h + "\n255\n").getBytes());
    byte[] row = new byte[w * 3];
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) { int o = y * rs + x * ps; row[x * 3] = b.get(o); row[x * 3 + 1] = b.get(o + 1); row[x * 3 + 2] = b.get(o + 2); }
      f.write(row);
    }
    f.close();
  }
  public static void main(String[] args) throws Exception {
    String path = args[0];
    boolean paced = args.length > 1 && args[1].equals("paced");
    Class<?> E = Class.forName("android.media.MediaExtractor");
    Object ex = E.getConstructor().newInstance(); call(ex, "setDataSource", path);
    int n = (Integer) call(ex, "getTrackCount"); int vt = -1; Object fmt = null;
    for (int i = 0; i < n; i++) { Object f = call(ex, "getTrackFormat", i); if (((String) call(f, "getString", "mime")).startsWith("video/")) { vt = i; fmt = f; } }
    call(ex, "selectTrack", vt);
    int w = (Integer) call(fmt, "getInteger", "width"), h = (Integer) call(fmt, "getInteger", "height");
    // "image OUT.ppm": into an ImageReader instead, and frame 10 saved (RGB, binary PPM): what the decoder drew.
    boolean image = args.length > 1 && (args[1].equals("image") || args[1].equals("imagefast"));
    boolean fastImage = args.length > 1 && args[1].equals("imagefast");
    Object reader = null, surface;
    if (image) {
      Class<?> IR = Class.forName("android.media.ImageReader");
      // usage: GPU_SAMPLED_IMAGE | CPU_READ_OFTEN, as a consumer that reads the pixels
      reader = IR.getMethod("newInstance", int.class, int.class, int.class, int.class, long.class).invoke(null, w, h, 1 /* RGBA_8888 */, 4, 0x100L | 0x3L);
      surface = call(reader, "getSurface");
    } else surface = null;
    // A layer on top of everything, the clip's size, and its Surface.
    Class<?> SCB = Class.forName("android.view.SurfaceControl$Builder");
    Object b = SCB.getConstructor().newInstance();
    call(b, "setName", "kwvdec-test"); call(b, "setBufferSize", w, h); call(b, "setFormat", 1 /* RGBA_8888 */);
    Object sc = call(b, "build");
    Class<?> T = Class.forName("android.view.SurfaceControl$Transaction");
    Object t = T.getConstructor().newInstance();
    call(t, "setLayer", sc, Integer.MAX_VALUE); call(t, "setVisibility", sc, true);
    // A layer with no parent is drawn only on the display of its layer stack (hidden API): the default display's.
    try { call(t, "setLayerStack", sc, 0); } catch (Exception e) { System.out.println("no setLayerStack: " + e); }
    call(t, "apply");
    if (!image) surface = Class.forName("android.view.Surface").getConstructor(Class.forName("android.view.SurfaceControl")).newInstance(sc);
    Class<?> C = Class.forName("android.media.MediaCodec");
    String mime = (String) call(fmt, "getString", "mime");
    // the third argument names the decoder (the saved frame's path with "image")
    Object codec = args.length > 2 && !(image && !fastImage) ? C.getMethod("createByCodecName", String.class).invoke(null, args[2]) : C.getMethod("createDecoderByType", String.class).invoke(null, mime);
    Method conf = null; for (Method m : C.getMethods()) if (m.getName().equals("configure") && m.getParameterCount() == 4 && m.getParameterTypes()[1].getName().equals("android.view.Surface")) conf = m;
    conf.invoke(codec, fmt, surface, null, 0); call(codec, "start");
    Class<?> BI = Class.forName("android.media.MediaCodec$BufferInfo"); Object info = BI.getConstructor().newInstance();
    Method relTs = C.getMethod("releaseOutputBuffer", int.class, long.class);
    int out = 0; boolean eos = false, saved = false; long t0 = System.nanoTime(), tFirst = 0, tLast = 0, pts0 = -1, wall0 = 0;
    while (System.nanoTime() - t0 < 120_000_000_000L) {
      if (!eos) { int ii = (Integer) call(codec, "dequeueInputBuffer", 2000L);
        if (ii >= 0) { ByteBuffer bb = (ByteBuffer) call(codec, "getInputBuffer", ii); int sz = (Integer) call(ex, "readSampleData", bb, 0);
          if (sz < 0) { call(codec, "queueInputBuffer", ii, 0, 0, 0L, 4); eos = true; } else { call(codec, "queueInputBuffer", ii, 0, sz, (Long) call(ex, "getSampleTime"), 0); call(ex, "advance"); } } }
      int oi = (Integer) call(codec, "dequeueOutputBuffer", info, 2000L);
      if (oi >= 0) {
        boolean end = (BI.getField("flags").getInt(info) & 4) != 0; int size = BI.getField("size").getInt(info);
        long pts = BI.getField("presentationTimeUs").getLong(info);
        if (end && size == 0) { call(codec, "releaseOutputBuffer", oi, false); break; }
        if (paced) {
          if (pts0 < 0) { pts0 = pts; wall0 = System.nanoTime(); }
          relTs.invoke(codec, oi, wall0 + (pts - pts0) * 1000);
        } else call(codec, "releaseOutputBuffer", oi, true);
        out++; tLast = System.nanoTime(); if (out == 1) tFirst = tLast;
        if (fastImage) {
          // a consumer that takes each frame at once: the decoder's own rate, no compositor in the way
          for (Object img; (img = call(reader, "acquireNextImage")) != null; ) call(img, "close");
        } else if (image) {
          Thread.sleep(out == 10 ? 300 : 20);
          Object img = call(reader, "acquireLatestImage");
          if (img != null) {
            if (out >= 10 && args.length > 2 && !saved) { save(img, args[2], w, h); saved = true; }
            call(img, "close");
          }
        }
        if (end) break;
      }
    }
    if (image) System.out.println("saved=" + saved);
    double steady = out > 1 ? (out - 1) / ((tLast - tFirst) / 1e9) : 0;
    System.out.println(String.format("%s %s %dx%d %s frames=%d first=%dms fps=%.2f total=%dms", call(codec, "getName"), mime, w, h, paced ? "paced" : fastImage ? "imagefast" : "fast", out, (tFirst - t0) / 1000000, steady, (tLast - t0) / 1000000));
    System.out.flush();
    call(codec, "stop"); call(codec, "release");
    if (image) Runtime.getRuntime().halt(0); // no teardown of the ImageReader under a released codec
    Thread.sleep(300);
    call(t, "remove", sc); call(t, "apply");
  }
}
