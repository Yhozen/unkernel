#!/bin/sh
# Guest: how far Android's boot got: boot progress events, system_server's
# last steps and errors, crashes (Java and native), and the zygote cycles.
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
CH="nsenter -t $IPID -m -p -u -r -w"
echo "=== uptime $(cut -d' ' -f1 /proc/uptime)s, boot_completed=$($CH /system/bin/getprop sys.boot_completed) bootanim.exit=$($CH /system/bin/getprop service.bootanim.exit)"
timeout 30 $CH /system/bin/logcat -d -b all -v time 2>/dev/null | grep -v ld.config > /tmp/all.log
echo "=== boot progress (events):"
grep -E "boot_progress_|am_proc_start|sf_|wm_boot" /tmp/all.log | sed 's/^[0-9-]* //' | cut -c1-140 | tail -${P:-25}
echo "=== system_server starts / deaths:"
grep -cE "System server process [0-9]+ has been created" /tmp/all.log
grep -E "Exit zygote|System server process .* has died|Watchdog|WATCHDOG|\*\*\* FATAL EXCEPTION|FATAL EXCEPTION IN SYSTEM" /tmp/all.log | cut -c1-200 | head -10
echo "=== Java crashes (first):"
awk '/FATAL EXCEPTION/{n++} n==1' /tmp/all.log | grep -E "AndroidRuntime" | head -${J:-25} | cut -c1-200
echo "=== system_server's last 30 lines (first instance):"
SS=$(sed -n 's/.*System server process \([0-9]*\) has been created.*/\1/p' /tmp/all.log | head -1)
grep -E "\( *$SS\)" /tmp/all.log | grep -vE "avc:|Waited one second" | tail -30 | cut -c1-200
echo "=== native crashes:"
grep -E "F DEBUG|F/DEBUG" /tmp/all.log | grep -E "Cmdline|Abort message" | awk '!seen[$0]++' | head -12 | cut -c1-200
