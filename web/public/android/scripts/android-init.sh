#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side (Alpine, root): run Android's own init (second stage) in the
# root android-chroot.sh assembles, with a minimal /vendor, then report how
# far the boot got: init's log, the running processes, properties, services.
#   android-init.sh [seconds]   (how long to let it boot, default 60)
WAIT=${1:-60}
A=/android
/mnt/host/android-chroot.sh none >/dev/null 2>&1
# With the real apexd, /apex starts empty (init mounts its tmpfs there).
[ "${FAKE_APEXD:-0}" = 1 ] || { umount $A/apex 2>/dev/null; umount $A/apex 2>/dev/null; }

# GSIs boot on a device's vendor partition: vendor.img (android-vendor.sh,
# from the AOSP emulator image) when attached as /dev/wdc, else the least
# that init and the property service read.
if ! mountpoint -q $A/vendor && blkid /dev/wdc 2>/dev/null | grep -q 'LABEL="vendor"'; then
	mount -o ro /dev/wdc $A/vendor
	echo "vendor: $(sed -n 's/^ro.vendor.build.fingerprint=//p' $A/vendor/build.prop)"
fi
if ! mountpoint -q $A/vendor; then
	mount -t tmpfs -o mode=755 tmpfs $A/vendor
	mkdir -p $A/vendor/etc/init $A/vendor/etc/selinux $A/vendor/lib64 $A/vendor/bin
	cat > $A/vendor/build.prop <<-EOF
	ro.vndk.version=33
	ro.board.api_level=33
	ro.product.vendor.device=unkernel
	ro.product.vendor.model=unkernel
	ro.product.vendor.name=unkernel
	ro.product.vendor.brand=unkernel
	ro.product.vendor.manufacturer=unkernel
	ro.vendor.build.version.sdk=33
	# kwemu runs AArch64 only: a 64-bit-only device (no 32-bit zygote, no
	# compat mmap entropy for init to set). init imports init.${ro.zygote}.rc
	# and Waydroid ships init.zygote64_32.rc, not init.zygote64.rc.
	ro.vendor.product.cpu.abilist=arm64-v8a
	ro.vendor.product.cpu.abilist32=
	ro.vendor.product.cpu.abilist64=arm64-v8a
	ro.zygote=zygote64_32
	ro.apex.updatable=false
	EOF
	# Vendor's half of the SELinux policy, which init's selinux_setup
	# compiles with the platform's (secilc): no vendor types or rules. The
	# platform's mapping/33.0.cil already declares the versioned attributes.
	V=$A/vendor/etc/selinux
	echo 33.0 > $V/plat_sepolicy_vers.txt
	for f in plat_pub_versioned.cil vendor_sepolicy.cil vendor_file_contexts vendor_property_contexts \
		vendor_seapp_contexts vendor_service_contexts vendor_hwservice_contexts; do : > $V/$f; done
	echo '<?xml version="1.0" encoding="utf-8"?><policy></policy>' > $V/vendor_mac_permissions.xml
fi
# apexd mounts each APEX on a loop + device-mapper device, and init mounts a
# tmpfs on /apex first. Stand in for apexd: mount the pre-assembled apex.img
# (/dev/wdc) on /apex in whichever mount namespace it runs in, and report the
# state init waits for.
if [ "${FAKE_APEXD:-0}" = 1 ] && ! grep -q " $A/system/bin/apexd " /proc/mounts; then
	cat > /tmp/apexd <<-EOF
	#!/system/bin/sh
	echo "fake apexd \$*" > /dev/kmsg
	if [ ! -e /apex/com.android.runtime ]; then
		[ -b /dev/block/apeximg ] || mknod /dev/block/apeximg b $(tr : ' ' < /sys/class/block/wdc/dev)
		mount -t ext4 -o ro,nodev,nosuid /dev/block/apeximg /apex > /dev/kmsg 2>&1
	fi
	case "\$1" in
	--bootstrap|--otachroot-bootstrap|--unmount-all|--snapshotde|--vm) exit 0 ;;
	esac
	setprop apexd.status starting
	setprop apexd.status activated
	setprop apexd.status ready
	exit 0
	EOF
	chmod 755 /tmp/apexd
	mount --bind /tmp/apexd $A/system/bin/apexd
fi
# Bring-up: SELinux stays permissive through the kernel's selinux_permissive
# boot parameter (a user build's init sets enforcing; the write is ignored).
for d in metadata cache mnt; do mountpoint -q $A/$d || mount -t tmpfs tmpfs $A/$d; done
# kwemu runs AArch64 only. Waydroid's system has no init.zygote64.rc, only
# init.zygote64_32.rc (ro.zygote=zygote64_32): keep its primary, 64-bit
# zygote and drop the 32-bit secondary (init.rc's `start zygote_secondary`
# then names no service, which init only logs).
Z=$A/system/etc/init/hw/init.zygote64_32.rc
if [ -f $Z ] && ! grep -q "^# unkernel" $Z; then
	{ echo "# unkernel: the 64-bit zygote only"; sed '/^service zygote_secondary/,$d' $Z; } > /tmp/init.zygote64_32.rc
	mount --bind /tmp/init.zygote64_32.rc $Z
fi
# init imports /system/etc/init/hw/init.${ro.zygote}.rc. The 32-bit strip set
# ro.zygote=zygote64, and Waydroid has no init.zygote64.rc, so the zygote
# service was never defined (surfaceflinger still starts). Point the property
# back at the rc above. ro.* is fixed by the first definition, which is this
# build.prop.
i=0
for prop in $A/vendor/build.prop $A/system/build.prop $A/build.prop; do
	[ -f "$prop" ] || continue
	grep -q '^ro\.zygote=zygote64$' "$prop" || continue
	i=$((i + 1))
	sed 's/^ro\.zygote=zygote64$/ro.zygote=zygote64_32/' "$prop" > /tmp/zygote-prop.$i
	mount --bind /tmp/zygote-prop.$i "$prop"
	echo "ro.zygote: zygote64_32 (${prop#$A})"
done
# ... and no 32-bit BoringSSL self-tests (their failure reboots the device)
R=$A/system/etc/init/hw/init.rc
if grep -q "exec_start boringssl_self_test.*32" $R; then
	sed '/exec_start boringssl_self_test.*32$/d' $R > /tmp/init.rc
	mount --bind /tmp/init.rc $R
fi
# Waydroid's audio HAL services are 32-bit: the HAL runs in audioserver
# instead (passthrough; waydroid-vendor.sh), and these do nothing: true, run
# once, no restarts (each restart of theirs restarts audioserver).
# init.waydroid.rc defines them (a vendor rc may not override a system one).
W=$A/system/etc/init/init.waydroid.rc
if [ -f $W ] && grep -q "^service vendor.audio-hal" $W; then
	awk '/^service /{audio = ($2 ~ /^vendor\.audio-hal/)}
		audio && /^service /{print "service " $2 " /system/bin/true"; print "    oneshot"; next}
		audio && /^ *(onrestart|oneshot|interface)/{next}
		{print}' $W > /tmp/init.waydroid.rc
	mount --bind /tmp/init.waydroid.rc $W
fi
# Overlay the launcher helper: never delete live widgets; only drop a gutted DB.
U=$A/system/etc/init/undroid-launcher.rc
if [ -f $U ]; then
	cat > /tmp/undroid-launcher.rc <<'EOF'
on post-fs-data
    exec -- /system/bin/sh /system/bin/undroid-fix-launcher.sh
EOF
	mount --bind /tmp/undroid-launcher.rc $U
fi
if [ -x $A/system/bin/sh ]; then
	cat > /tmp/undroid-fix-launcher.sh <<'EOF'
#!/system/bin/sh
for db in \
	/data/data/com.android.launcher3/databases/launcher_4_by_5.db \
	/data/user_de/0/com.android.launcher3/databases/launcher_4_by_5.db \
	/data/data/com.android.launcher3/databases/launcher.db
do
	[ -f "$db" ] || continue
	if /system/bin/sqlite3 "$db" ".tables" 2>/dev/null | grep -q workspaceScreens; then
		continue
	fi
	rm -f "$db" "$db-wal" "$db-shm" "$db-journal"
done
exit 0
EOF
	mount --bind /tmp/undroid-fix-launcher.sh $A/system/bin/undroid-fix-launcher.sh 2>/dev/null || true
fi
# Video and audio playback (codecs, audio output)
A=$A /mnt/host/android-media.sh
# The 32-bit strip removed programs init still names (mediaserver, drmserver,
# the Waydroid composer and camera HALs). init restarts a missing program for
# the whole boot. APEX bins live under /apex, empty until init mounts it, so
# only /system and /vendor are checked.
n=0
for rc in $A/system/etc/init/*.rc $A/system/etc/init/hw/*.rc; do
	[ -f "$rc" ] || continue
	out=/tmp/rc-missing.${rc##*/}
	awk -v root="$A" '
		function gone(bin) {
			if (bin !~ /^\/(system|vendor)\//) return 0
			return system("[ -e " root bin " ]") != 0
		}
		/^service / {
			if (gone($3)) {
				print "service " $2 " /system/bin/true"
				print "    oneshot"
				skip = 1
				next
			}
			skip = 0
			print
			next
		}
		skip && /^[ \t]/ { next }
		{ skip = 0; print }
	' "$rc" > "$out"
	if ! cmp -s "$rc" "$out"; then
		mount --bind "$out" "$rc"
		n=$((n + 1))
	fi
done
[ "$n" = 0 ] || echo "rc: $n file(s) with missing programs replaced"
dmesg -c >/dev/null
# keep kernel messages off the console (read with dmesg below); KMSG=1:
# on it (init's log survives a crash of the machine)
[ "${KMSG:-0}" = 1 ] || dmesg -n 1

echo "=== starting init second_stage (waiting ${WAIT}s)"
# In its own PID namespace init is PID 1, as it expects, and its reboot()
# ends that namespace instead of the machine. In its own mount namespace
# /android becomes the real root (pivot_root, as a first-stage init does):
# a chroot would not survive init's setns() into its mount namespaces, and
# paths would then read /android/... (zygote's fd allowlist rejects them).
# The old root goes under /debug_ramdisk (a tmpfs here), which Android's
# init detaches early in its boot (taking the old root with it). Not under
# /mnt: vold unmounts every mount there at start, and the old root is busy,
# so it retried for 20 s while init waited on vdc.
mountpoint -q $A/debug_ramdisk || mount -t tmpfs -o mode=755 tmpfs $A/debug_ramdisk
mkdir -p $A/debug_ramdisk/.oldroot
# Android's VINTF check (Build.isBuildConsistent; else "There's an internal
# problem with your device") wants a kernel release and options from its
# compatibility matrix that this kernel is not: /proc/config.gz gets a config
# that has them (android-kconfig.py; kernel option PROC_CONFIG_GZ_WRITABLE),
# and Android's own UTS namespace a release it lists (UTS_NS_OSRELEASE). The
# rest of the system still sees the real release.
RELEASE=${ANDROID_KERNEL_RELEASE:-5.4.250-unkernel}
# eth0 for Android: the base system set it up statically; Android's
# EthernetService and DHCP client configure it themselves
ip addr flush dev eth0 2>/dev/null; ip route flush dev eth0 2>/dev/null
[ -f /mnt/host/android-kernel-config.gz ] && [ -w /proc/config.gz ] &&
	cat /mnt/host/android-kernel-config.gz > /proc/config.gz
# Wayland relay (wlandr) for hwcomposer.unkernel.so, when the host offers
# /dev/kwshm (browser with wland). The same start after a resume
# (android-session.sh wake).
/mnt/host/android-session.sh wlandr
# init's fatal path (a critical service crashing in a loop) ends with
# sysrq "c", which would crash the whole machine: /proc/sysrq-trigger is
# /dev/null in Android's namespace.
# After the pivot only shell built-ins are left (Alpine's tools need its
# loader): clear the environment and exec init.
unshare -p -f -m -u sh -c "{ [ -w /proc/sys/kernel/osrelease ] && echo $RELEASE > /proc/sys/kernel/osrelease || true; } &&
	mount --make-rprivate / && mount -t proc proc $A/proc && mount --bind /dev/null $A/proc/sysrq-trigger && cd $A &&
	pivot_root . debug_ramdisk/.oldroot && cd / &&
	for v in \$(export -p | sed -n 's/^export \([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do unset \$v; done &&
	export PATH=/system/bin INIT_STARTED_AT=$(date +%s)000000000 &&
	exec /system/bin/init ${INIT_STAGE:-selinux_setup}" </dev/null >/tmp/init.out 2>&1 &
INIT=$!
i=0
while [ $i -lt $WAIT ] && kill -0 $INIT 2>/dev/null; do sleep 5; i=$((i + 5)); done
kill -0 $INIT 2>/dev/null && echo "=== init still running after ${i}s" || echo "=== init exited after ${i}s"
echo "=== init stdout/stderr:"; tail -20 /tmp/init.out
echo "=== kernel log (init):"; dmesg | grep -vE "audit|EXT4|erofs" | tail -${LOG_LINES:-60}
echo "=== processes:"; ps -o pid,user,stat,args | grep -vE "\[|ps -o|grep|sleep|-sh$" | cut -c1-120 | tail -40
echo "=== selinux enforce: $(cat $A/sys/fs/selinux/enforce 2>/dev/null)"


# Inside init's mount namespace and root (where apexd mounted the APEXes).
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
CH="$(command -v nsenter) -t $IPID -m -p -r -w"
echo "=== properties:"; $CH /system/bin/getprop 2>&1 | grep -E "init.svc\.|sys.boot_completed|ro.build.version.sdk|apexd.status" | head -${PROP_LINES:-60}
echo "=== binder services:"; timeout 10 $CH /system/bin/cmd -l 2>&1 | grep -v ld.config | tr '\n' ' ' | fold -w 150; echo
echo "=== crashes (logcat -b crash):"; timeout 10 $CH /system/bin/logcat -d -b crash 2>/dev/null | grep -v ld.config | head -${CRASH_LINES:-60}
echo "=== tombstones:"; ls $A/data/tombstones 2>/dev/null | head
for t in $A/data/tombstones/tombstone_0?; do
	[ -f "$t" ] || continue
	echo "--- ${t##*/}"
	grep -E "^Cmdline|^signal|^Abort message|^Cause|^      #0[0-7]" "$t" | cut -c1-190
done
echo "=== logcat errors:"; timeout 10 $CH /system/bin/logcat -d '*:E' 2>/dev/null | grep -v ld.config | tail -${ERR_LINES:-40}
# ART: run a dex in the booted system, with the class paths init got from
# derive_classpath and the linker namespaces linkerconfig generated.
if [ -f /mnt/host/hello.dex ]; then
	cp /mnt/host/hello.dex $A/data/local/tmp/
	echo "=== ART (dalvikvm64 Hello, interpreter then JIT):"
	for jit in false true; do
		s=$(date +%s%N)
		env -i PATH=/system/bin ANDROID_ROOT=/system ANDROID_DATA=/data ANDROID_ART_ROOT=/apex/com.android.art \
			ANDROID_I18N_ROOT=/apex/com.android.i18n ANDROID_TZDATA_ROOT=/apex/com.android.tzdata \
			$(sed -n 's/^export \([A-Z_]*\) \(.*\)/\1=\2/p' $A/data/system/environ/classpath) \
			$CH /apex/com.android.art/bin/dalvikvm64 -Xusejit:$jit -cp /data/local/tmp/hello.dex Hello 2>&1 | tail -5
		echo "rc=$? jit=$jit $(( ($(date +%s%N) - s) / 1000000 )) ms"
	done
fi
