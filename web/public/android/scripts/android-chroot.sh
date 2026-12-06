#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side (Alpine, root): assemble an Android root from system.img
# (/dev/wdb) and apex.img (/dev/wdc) under /android, without Android's init,
# then run Android binaries in it, from the dynamic linker up to binder and
# ART. Each stage prints "STAGE name: ok|FAIL (rc)".
#   android-chroot.sh [stage...]   (default: all)

A=/android
CHROOT=$(command -v chroot)
set -o pipefail
stage() {
	name=$1; shift
	echo "---- $name: $*"
	start=$(date +%s%N 2>/dev/null || echo 0)
	"$@" 2>&1 | head -${LINES_MAX:-25}
	rc=$?
	end=$(date +%s%N 2>/dev/null || echo 0)
	[ "$rc" = 0 ] && r=ok || r=FAIL
	echo "STAGE $name: $r (rc $rc, $(( (end - start) / 1000000 )) ms)"
}
# chroot with Android's environment (init.environ.rc's exports)
ach() {
	env -i PATH=/product/bin:/apex/com.android.runtime/bin:/apex/com.android.art/bin:/system_ext/bin:/system/bin:/system/xbin:/odm/bin:/vendor/bin:/vendor/xbin \
		ANDROID_ROOT=/system ANDROID_DATA=/data ANDROID_STORAGE=/storage \
		ANDROID_ART_ROOT=/apex/com.android.art ANDROID_I18N_ROOT=/apex/com.android.i18n \
		ANDROID_TZDATA_ROOT=/apex/com.android.tzdata ANDROID_ASSETS=/system/app \
		BOOTCLASSPATH="$BCP" DEX2OATBOOTCLASSPATH="$BCP" \
		HOME=/data/local/tmp TMPDIR=/data/local/tmp \
		$CHROOT $A "$@"
}

if ! mountpoint -q $A; then
	set -e
	mkdir -p $A
	mount -o ro /dev/wdb $A
	# apex.img (unpacked APEXes) for running binaries without init/apexd
	blkid /dev/wdc 2>/dev/null | grep -q 'LABEL="apex"' && mount -o ro /dev/wdc $A/apex
	mount -t proc proc $A/proc
	mount -t sysfs sysfs $A/sys
	grep -q selinuxfs /proc/filesystems && mount -t selinuxfs selinuxfs $A/sys/fs/selinux
	mount -t tmpfs -o mode=755 tmpfs $A/dev
	for n in null:1:3 zero:1:5 full:1:7 random:1:8 urandom:1:9 tty:5:0 kmsg:1:11; do
		mknod -m 666 $A/dev/${n%%:*} c $(echo $n | cut -d: -f2) $(echo $n | cut -d: -f3)
	done
	mkdir -p $A/dev/pts $A/dev/socket $A/dev/binderfs
	mount -t devpts devpts $A/dev/pts
	mount -t binder binder $A/dev/binderfs
	# what AOSP's init.rc does (Waydroid's leaves binder to its host): the
	# nodes open to every process, as binder's own checks govern access
	chmod 0755 $A/dev/binderfs
	for b in binder hwbinder vndbinder; do chmod 0666 $A/dev/binderfs/$b; ln -s binderfs/$b $A/dev/$b; done
	mount -t tmpfs tmpfs $A/linkerconfig
	# /data: an ext4 disk labelled "data" (persistent, what installd and
	# vold expect) when attached, else a tmpfs
	data=
	for d in /dev/wdc /dev/wdd /dev/wde; do
		blkid $d 2>/dev/null | grep -q 'LABEL="data"' && data=$d
	done
	if [ -n "$data" ]; then mount -o noatime $data $A/data; else mount -t tmpfs -o mode=771 tmpfs $A/data; fi
	mkdir -p $A/data/local/tmp $A/data/dalvik-cache/arm64 $A/data/misc
	set +e
fi
# The class paths, as init gets them from derive_classpath (Android 12+).
if [ ! -s $A/data/system/environ/classpath ]; then
	mkdir -p $A/data/system/environ
	env -i PATH=/system/bin LD_LIBRARY_PATH=/apex/com.android.sdkext/lib64:/system/lib64 $CHROOT $A /apex/com.android.sdkext/bin/derive_classpath /data/system/environ/classpath 2>/dev/null
fi
BCP=$(sed -n 's/^export BOOTCLASSPATH //p' $A/data/system/environ/classpath)

want() { [ $# = 0 ] || [ -z "$STAGES" ] || echo " $STAGES " | grep -q " $1 "; }
STAGES="$*"

want linker   && stage linker   ach /system/bin/linker64 --list /system/bin/toybox
want toybox   && stage toybox   ach /system/bin/toybox uname -a
want sh       && stage sh       ach /system/bin/sh -c 'echo "mksh $KSH_VERSION"; ls /apex | wc -l'
want linkerconfig && stage linkerconfig ach /system/bin/linkerconfig --target /linkerconfig
want sha      && stage sha      ach /system/bin/sh -c 'sha256sum /system/bin/toybox'
want servicemanager && {
	ach /system/bin/servicemanager >/tmp/sm.log 2>&1 &
	sleep 2
	stage servicemanager ach /system/bin/service list
	echo "servicemanager log:"; head -20 /tmp/sm.log
}
# Without /linkerconfig (needs system properties) the linker has no APEX
# namespaces: point it at the APEX libraries.
ALD=/apex/com.android.art/lib64:/apex/com.android.i18n/lib64:/apex/com.android.runtime/lib64:/apex/com.android.os.statsd/lib64:/system/lib64
want dalvikvm && stage dalvikvm ach env LD_LIBRARY_PATH=$ALD /apex/com.android.art/bin/dalvikvm64 -showversion
want art      && cp /mnt/host/hello.dex $A/data/local/tmp/ && LINES_MAX=40 stage art ach env LD_LIBRARY_PATH=$ALD /apex/com.android.art/bin/dalvikvm64 \
	-Xusejit:false -cp /data/local/tmp/hello.dex Hello
