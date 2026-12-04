#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side (Alpine, root), called by android-init.sh before Android's init
# starts: what video and audio playback need in the image's Android.
#   UNDROID_CODEC2=1 android-media.sh
A=${A:-/android}
U=$A/system/etc/init/undroid-launcher.rc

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
