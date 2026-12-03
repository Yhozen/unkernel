#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side (Alpine, root) of the page's Suspend (web/android.js, docs/resume.md).
#
# unkernel cannot save GPU state: virgl's resources and contexts live in the
# page's WebGL2 context, and the SDK refuses a snapshot while any program
# holds one ("virtio-gpu resources in flight"). Every program on Android's
# display path does: surfaceflinger, the composer, the gralloc allocator,
# each app's HWUI, and wlandr. So Suspend stops that path, and Android's
# framework with it, takes the snapshot, and a resume starts them again. The
# rest of the machine (the kernel, Alpine, Android's init and its native
# services, media.swcodec, audioserver, the codec properties) resumes as it was.
#
#   android-session.sh quiesce   stop the display path; exit 0 once nothing holds /dev/dri
#   android-session.sh wake      start it again (ANDROID_WAYLAND=0: without wlandr)
#   android-session.sh wake media  only the allocator and media.swcodec: enough
#                                for app_process64 programs that decode or lock
#                                gralloc buffers (docs/video-perf), no display
#   android-session.sh wlandr    start the Wayland relay (android-init.sh, wake)
A=/android
# zygote first (its apps hold the GPU, and a stopped zygote takes them along),
# then the display path. media.swcodec holds the GPU once it has decoded into
# gralloc buffers. lmkd: its PSI triggers start psimon, a kernel thread that
# does not park for a snapshot ("psimon did not park").
STOP="zygote bootanim surfaceflinger vendor.hwcomposer-2-1 media.swcodec vendor.graphics.allocator-4-0 lmkd"
# The allocator before media.swcodec, as on a cold boot (where the codec
# service also restarts once the allocator runs: android-media.sh).
# surfaceflinger starts bootanim itself.
START="vendor.graphics.allocator-4-0 media.swcodec vendor.hwcomposer-2-1 surfaceflinger lmkd zygote"
MEDIA="vendor.graphics.allocator-4-0 media.swcodec"

android() {
	IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
	[ -n "$IPID" ] || { echo "no Android init"; return 1; }
	nsenter -t "$IPID" -m -p -u -r -w /system/bin/sh -c "$1"
}

# Programs with the GPU's device open, one per line
holders() {
	for p in /proc/[0-9]*; do
		ls -l $p/fd 2>/dev/null | grep -q ' -> /dev/dri/' && echo "${p#/proc/} $(tr '\0' ' ' < $p/cmdline | cut -c1-60)"
	done
}

case "$1" in
quiesce)
	# Ready is sys.boot_completed=1 again once the framework is back (the page waits for it).
	android "setprop sys.boot_completed 0; for s in $STOP; do stop \$s; done" || exit 1
	t0=$(date +%s)
	while :; do
		pkill -x wlandr 2>/dev/null
		h=$(holders)
		ps -o comm | grep -q '^psimon' && h="$h
psimon (a PSI trigger's kernel thread)"
		[ -z "$h" ] && break
		if [ $(($(date +%s) - t0)) -ge 30 ]; then
			# a program of the user's (a bench, a test) holds it: it is named, not killed
			echo "still in use after 30 s: $(echo "$h" | sed '/^$/d' | tr '\n' ';')"
			exit 1
		fi
		sleep 0.5
	done
	echo "quiet after $(($(date +%s) - t0)) s"
	;;
wlandr)
	# When the host offers /dev/kwshm (browser with wland), run wlandr in
	# Alpine outside Android's namespaces and expose its socket at
	# /dev/wayland/wayland-0 inside Android for hwcomposer.unkernel.so.
	[ "${ANDROID_WAYLAND:-1}" != 0 ] && [ -c /dev/kwshm ] && [ -x $A/vendor/bin/wlandr ] || exit 0
	pkill -x wlandr 2>/dev/null
	mkdir -p -m 0777 $A/dev/wayland
	rm -f $A/dev/wayland/wayland-0 $A/dev/wayland/wayland-0.lock
	wflags="--link vsock:2:1023 --buffers kwshm --link-on-demand --display wayland-0"
	[ -c /dev/dri/renderD128 ] && wflags="$wflags --dmabuf virtgpu:/dev/dri/renderD128 --no-fence-wait"
	XDG_RUNTIME_DIR=$A/dev/wayland setsid $A/vendor/bin/wlandr $wflags </dev/null >/tmp/wlandr.log 2>&1 &
	w=0
	while [ $w -lt 30 ] && [ ! -S $A/dev/wayland/wayland-0 ]; do sleep 0.1; w=$((w + 1)); done
	if [ -S $A/dev/wayland/wayland-0 ]; then
		chmod 0666 $A/dev/wayland/wayland-0
		echo "wlandr: ready ($wflags)"
	else
		echo "wlandr: socket did not appear ($(tail -3 /tmp/wlandr.log 2>/dev/null))"
	fi
	;;
wake)
	if [ "$2" = media ]; then set -- $MEDIA; else "$0" wlandr; set -- $START; fi
	android "for s in $*; do start \$s; done; getprop | grep -E '^\[init.svc.($(echo $* | tr ' ' '|'))\]'"
	;;
*)
	echo "usage: $0 quiesce|wake|wlandr" >&2
	exit 2
	;;
esac
