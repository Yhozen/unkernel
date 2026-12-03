#!/bin/sh
# Guest: why Build.isBuildConsistent() fails ("There's an internal problem
# with your device"): VintfObject.verifyBuildAtBoot()'s complaint.
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
CH="nsenter -t $IPID -m -p -u -r -w"
timeout 30 $CH /system/bin/logcat -d -b all -v time 2>/dev/null | grep -v ld.config > /tmp/all.log
echo "=== the log:"
grep -iE "isBuildConsistent|Vendor interface is incompatible|verifyBuildAtBoot|VintfObject|fingerprint is not consistent|libvintf|incompatib|kernel config|Runtime info" /tmp/all.log | grep -vE "servicemanager|keystore2|HidlServiceManagement" \
	| awk '{k=$0; sub(/^[0-9-]+ [0-9:.]+ /,"",k); gsub(/\( *[0-9]+\)/,"",k); if (!seen[k]++) print}' | head -40 | fold -w 220
echo "=== as Android sees it: uname -r $($CH /system/bin/uname -r), /proc/config.gz $($CH /system/bin/toybox wc -c /proc/config.gz 2>&1)"
echo "=== vintf check (dump):"
timeout 60 $CH /system/bin/vintf 2>&1 | grep -iE "compatib|error|fail|kernel|incompat" | head -30 | fold -w 220
