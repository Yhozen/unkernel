#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side (Alpine, root), called by android-init.sh before Android's init
# starts: what video and audio playback need in the image's Android.
#   UNDROID_CODEC2=1 android-media.sh
A=${A:-/android}
U=$A/system/etc/init/undroid-launcher.rc

# Video decoding on the page (kwvdec, docs/vdec.md): UNDROID_VDEC lists the codecs the browser's
# WebCodecs decodes (hevc, avc). android-vdec.so is a Codec2 component that sends the stream to the host
# and has the host draw each picture into the app's surface buffer, on the GPU. The software store
# loads a fixed list of libraries, so it goes over ones no app here needs (MPEG-2, H.263), one copy each
# (the linker loads a file once, whatever names it has), and names itself after the file it was loaded
# as. Its entries go into /vendor/etc/media_codecs.xml, rank 1 (first): the apex's own list is out of
# reach (/apex is a non-recursive bind of the flattened apex), and the parser merges both.
#   vdec_apply boot    before Android's init: binds made here, on $A
#   vdec_apply update  a resumed machine on a browser that decodes other codecs: the files again for
#                      this list, and the binds remade inside Android's mount namespace (media.swcodec
#                      and the framework are stopped then: android-session.sh starts them after)
# The files are in /data/local/tmp/undroid-vdec, which both sides see.
VD=$A/data/local/tmp/undroid-vdec
vdec_lib() { case $1 in hevc) echo libcodec2_soft_mpeg2dec.so ;; avc) echo libcodec2_soft_h263dec.so ;; esac; }
vdec_apply() {
	[ -f /mnt/host/android-vdec.so.gz ] || return 0
	mkdir -p $VD
	X=$A/vendor/etc/media_codecs.xml
	# the image's own list, kept the first time (afterwards $X is this script's)
	if [ "$1" = boot ]; then
		[ -f $X ] && cp $X $VD/media_codecs.orig.xml
	else
		# the binds of before go first: under them is the image's own list, kept if a boot before this did not
		IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
		[ -n "$IPID" ] || { echo "media: no Android init"; return 1; }
		cmd="umount /vendor/etc/media_codecs.xml 2>/dev/null"
		for c in hevc avc; do cmd="$cmd; umount /system/lib64/$(vdec_lib $c) 2>/dev/null"; done
		cmd="$cmd; [ -f /data/local/tmp/undroid-vdec/media_codecs.orig.xml ] || cp /vendor/etc/media_codecs.xml /data/local/tmp/undroid-vdec/media_codecs.orig.xml"
		nsenter -t "$IPID" -m -p -u -r -w /system/bin/sh -c "$cmd; true"
	fi
	entries="" libs=""
	for c in $(echo "${UNDROID_VDEC:-}" | tr ',' ' '); do
		lib=$(vdec_lib $c)
		[ -n "$lib" ] && [ -f $A/system/lib64/$lib ] || continue
		zcat /mnt/host/android-vdec.so.gz > $VD/$c.so
		chmod 644 $VD/$c.so
		libs="$libs $c"
		entries="$entries
        <MediaCodec name=\"c2.kw.$c.decoder\" type=\"video/$c\" rank=\"1\">
            <Limit name=\"size\" min=\"2x2\" max=\"4096x4096\" />
            <Limit name=\"alignment\" value=\"2x2\" />
            <Limit name=\"block-size\" value=\"16x16\" />
            <Limit name=\"blocks-per-second\" range=\"1-2000000\" />
            <Limit name=\"bitrate\" range=\"1-120000000\" />
            <Feature name=\"adaptive-playback\" />
        </MediaCodec>"
	done
	if [ -n "$entries" ] && [ -f $VD/media_codecs.orig.xml ]; then
		printf '    <Decoders>%s\n    </Decoders>\n' "$entries" > $VD/entries.xml
		awk 'FNR == NR { add = add $0 "\n"; next } !done && /<\/MediaCodecs>/ { printf "%s", add; done = 1 } { print }' \
			$VD/entries.xml $VD/media_codecs.orig.xml > $VD/media_codecs.xml
	fi
	if [ "$1" = boot ]; then
		for c in $libs; do mount --bind $VD/$c.so $A/system/lib64/$(vdec_lib $c); done
		[ -n "$libs" ] && mount --bind $VD/media_codecs.xml $X
	else
		cmd=true
		for c in $libs; do cmd="$cmd; mount -o bind /data/local/tmp/undroid-vdec/$c.so /system/lib64/$(vdec_lib $c)"; done
		[ -n "$libs" ] && cmd="$cmd; mount -o bind /data/local/tmp/undroid-vdec/media_codecs.xml /vendor/etc/media_codecs.xml"
		nsenter -t "$IPID" -m -p -u -r -w /system/bin/sh -c "$cmd; true"
	fi
	echo "media: decoding on the page for ${libs:- nothing} (c2.kw.*)"
}
if [ "${1:-}" = vdec-update ]; then
	vdec_apply update
	exit
fi

# Video decoders are opt in (UNDROID_CODEC2=1, which the page sets for
# ?codec2=1): they need the unkernel patch patches/unkernel/0003, which the
# npm package of unkernel does not have yet. Without it video stays black
# and decodes in software, so with the SDK from npm the default is unchanged.
if [ "${UNDROID_CODEC2:-0}" = 1 ]; then
	# Codec2 decoders. The vendor build.prop turns Codec2 off
	# (debug.stagefright.ccodec=0) and OMX is gone, so the codec list is empty
	# and apps cannot decode video. Turn it on. There is no ION or dma-buf heap
	# in this kernel, so the codec's buffers come from gralloc (BLOB buffers)
	# instead: the pool mask is ION | BUFFERQUEUE | BLOB (bits 16, 18, 19).
	P=$A/vendor/build.prop
	if [ -f $P ] && ! grep -q '^# undroid media' $P; then
		{ sed '/^debug\.stagefright\.ccodec=/d;/^debug\.stagefright\.c2-poolmask=/d' $P
		  echo '# undroid media'
		  echo 'debug.stagefright.ccodec=4'
		  echo 'debug.stagefright.c2-poolmask=851968'; } > /tmp/vendor-media.prop
		mount --bind /tmp/vendor-media.prop $P
		echo "media: Codec2 decoders on, gralloc BLOB pool"
	fi

	# media.resource_manager: mediaserver is gone with the 32-bit strip, and
	# Codec2 codecs need that service. resource-manager-stub/ is a small Java
	# service that registers it; init starts it once the boot is done. The init
	# service goes in the launcher rc android-init.sh overlays (a new rc file
	# cannot be added to the read-only system).
	if [ -f /mnt/host/android-media-rm.dex.gz ] && [ -f $U ] && ! grep -q 'service undroid-media-rm' /tmp/undroid-launcher.rc; then
		mkdir -p $A/data/local/tmp
		zcat /mnt/host/android-media-rm.dex.gz > $A/data/local/tmp/undroid-media-rm.dex
		cat >> /tmp/undroid-launcher.rc <<-'RC'

	service undroid-media-rm /system/bin/app_process64 /system/bin ResourceManagerStub
	    user root
	    setenv CLASSPATH /data/local/tmp/undroid-media-rm.dex
	    disabled

	on property:sys.boot_completed=1
	    start undroid-media-rm
	RC
		echo "media: media.resource_manager stub"
	fi

	vdec_apply boot

	# media.swcodec connects to the gralloc allocator once and keeps that
	# connection. When the allocator (minigbm over virgl) crashes, init
	# restarts it, and surfaceflinger with it, but not the codec service:
	# every later frame allocation from the decoders fails on a dead binder
	# ("Failed to allocate ... : 5", "fetchGraphicBlock ... failed with
	# status 14") and video stays black. On ANGLE/Metal the allocator crashes
	# during boot (SIGSEGV in Mesa's dri_flush, under gbm_mesa_alloc).
	# Restart the codec service whenever the allocator (re)starts.
	if [ -f $U ] && ! grep -q 'restart media.swcodec' /tmp/undroid-launcher.rc; then
		cat >> /tmp/undroid-launcher.rc <<-'RC'

	on property:init.svc.vendor.graphics.allocator-4-0=running
	    restart media.swcodec
	RC
		echo "media: media.swcodec follows allocator restarts"
	fi
fi

# Audio output. The image's primary audio HAL (audio.primary.default) is
# AOSP's stub, which drops the PCM. audio-hal/ is one that writes it to the
# sound card, /dev/snd/pcmC0D0p, which the page (web/android.js) plays
# through Web Audio. Bind it over the stub; audioserver loads it at start.
H=$A/vendor/lib64/hw/audio.primary.default.so
if [ -f /mnt/host/android-audio-hal.so.gz ] && [ -f $H ]; then
	zcat /mnt/host/android-audio-hal.so.gz > /tmp/undroid-audio.so
	chmod 644 /tmp/undroid-audio.so
	mount --bind /tmp/undroid-audio.so $H
	echo "audio: HAL writing to /dev/snd/pcmC0D0p"
fi
