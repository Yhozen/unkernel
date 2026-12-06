#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side: Android's boot as a timeline, in seconds since the kernel
# started (uptime): when init and the key services started (init's
# ro.boottime.*), Android's boot_progress milestones, the boot animation's
# end and the launcher's first resume (the events log, with uptime stamps).
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
[ -n "$IPID" ] || { echo "no Android init"; exit 1; }
CH="nsenter -t $IPID -m -p -u -r -w"
echo "=== uptime now $(cut -d' ' -f1 /proc/uptime)s, boot_completed=$($CH /system/bin/getprop sys.boot_completed)"
echo "=== services started (s since kernel start):"
$CH /system/bin/getprop | sed -n 's/^\[ro.boottime.\([^]]*\)\]: \[\([0-9]*\)\]$/\2 \1/p' | sort -n |
	awk '$2 ~ /^(init|ueventd|logd|servicemanager|hwservicemanager|vold|apexd|surfaceflinger|vendor.hwcomposer-2-1|vendor.graphics.allocator-4-0|zygote|netd|audioserver|installd|keystore2)$/ {printf "%9.2f  %s\n", $1 / 1e9, $2}'
echo "=== milestones (s since kernel start):"
$CH /system/bin/logcat -d -b events -v monotonic 2>/dev/null |
	grep -E "boot_progress_|wm_boot_animation_done|sf_stop_bootanim|am_activity_launch_time|wm_on_resume_called.*[Ll]auncher" |
	awk '{t = $1; sub(/^ */, "", t); $1 = ""; sub(/^ +/, ""); printf "%9.2f  %s\n", t, substr($0, 1, 110)}' | head -40
