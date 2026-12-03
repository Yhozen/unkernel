#!/bin/sh
# Guest: Android's crash buffer (Java and native crashes), first lines of each.
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
CH="nsenter -t $IPID -m -p -u -r -w"
echo "=== uname -r as Android sees it: $($CH /system/bin/uname -r)"
timeout 30 $CH /system/bin/logcat -d -b crash -v time 2>/dev/null | grep -v ld.config \
	| grep -E "FATAL EXCEPTION|Process:|Exception|Caused by|^\S+ \S+ [EF]/AndroidRuntime.*\tat |Cmdline|Abort message|signal" \
	| awk '{k=$0; sub(/^[0-9-]+ [0-9:.]+ /,"",k); gsub(/\( *[0-9]+\)/,"",k); if (!seen[k]++) print}' | head -${N:-60} | cut -c1-230
