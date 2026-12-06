#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest: after android-init.sh, the state of Android's graphics stack:
# services, DRM devices, the log of surfaceflinger, the composer, the
# allocator and Mesa, crashes, and what surfaceflinger reports.
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
CH="nsenter -t $IPID -m -p -u -r -w"
echo "=== graphics services:"
$CH /system/bin/getprop | grep -E "init.svc.(surfaceflinger|vendor.hwcomposer|vendor.graphics|vendor.gralloc|bootanim|zygote)|sys.boot_completed|ro.hardware.(egl|gralloc)|hwcomposer.mode|service.bootanim"
echo "=== /dev/dri:"; $CH /system/bin/ls -l /dev/dri 2>&1
echo "=== graphics log:"
timeout 30 $CH /system/bin/logcat -d -v time 2>/dev/null | grep -v ld.config > /tmp/all.log
grep -iE "hwc-unkernel|SurfaceFlinger|RenderEngine|HWComposer|RanchuHwc|DrmPresenter|ClientComposer|minigbm|gralloc|mesa|libEGL|EGL|GLES|gbm|virgl|llvmpipe|BootAnimation|allocator" /tmp/all.log \
	| grep -vE "avc:|Waited one second" | grep -v "F/DEBUG" | cut -c1-200 | head -${G:-60}
echo "=== graphics crashes (first full one of each):"
for who in composer surfaceflinger allocator; do
	awk -v who="$who" '/F DEBUG|F\/DEBUG/ && /Cmdline:/ { if (n) exit; if ($0 ~ who) n = 1 } n && /F DEBUG|F\/DEBUG/' /tmp/all.log \
		| grep -E "Cmdline|signal|Abort message|Cause|#[0-9]+ " | head -${C:-26} | sed 's/.*DEBUG *( *[0-9]*): *//' | cut -c1-190
done
echo "=== dumpsys SurfaceFlinger (head):"
timeout 30 $CH /system/bin/dumpsys SurfaceFlinger 2>&1 | grep -iE "GLES|EGL|renderer|vendor|version|Display [0-9]|resolution|refresh|composition" | head -20
