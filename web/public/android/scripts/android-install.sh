#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side (Alpine, root): install an app into the running Android with its
# package manager, then remove the files. The page copies the file to
# /android/data/local/tmp (Android's /data/local/tmp) first.
#   android-install.sh /android/data/local/tmp/NAME.{apk,apkm,xapk,apks}
# A .apk installs as it is. The bundles (.apkm from APKMirror, .xapk from
# APKPure, .apks from SAI or bundletool) are zip files of a base APK and its
# splits (CPU, screen density, language): the base and the splits this
# device can use install together (one install session); an .xapk's game data
# (Android/obb/PACKAGE/) goes to shared storage.
# Prints the package manager's answer: "Success" or "Failure [REASON]".
f=$1
[ -f "$f" ] || { echo "Failure [no such file: $f]"; exit 1; }
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
fail() { rm -rf "$f" "${d:-}"; echo "Failure [$1]"; exit 1; }
[ -n "$IPID" ] || fail "Android is not running"
CH="nsenter -t $IPID -m -p -u -r -w"
[ "$($CH /system/bin/getprop sys.boot_completed)" = 1 ] || fail "Android is still booting"
A=/android
# Android's path of a file under /android/data
apath() { echo "/data${1#$A/data}"; }

case "$f" in
*.apk)
	chmod 644 "$f"
	# -r: replace an installed version; -g: grant its runtime permissions
	out=$($CH /system/bin/cmd package install -r -g "$(apath "$f")" 2>&1)
	rm -f "$f"
	;;
*)
	d=${f%.*}.d
	mkdir -p "$d"
	unzip -q -o "$f" -d "$d" >/dev/null 2>&1 || fail "not a readable app bundle (an encrypted .apkm from an old APKMirror?)"
	rm -f "$f"
	# The splits for another CPU (kwemu runs 64-bit ARM only)
	other='[._](armeabi_v7a|armeabi|x86|x86_64|mips|mips64)\.apk$'
	all=$(find "$d" -name '*.apk' | sort)
	[ -n "$all" ] || fail "no APK in the bundle"
	apks=$(echo "$all" | grep -viE "$other")
	if echo "$all" | grep -qiE "$other" && ! echo "$all" | grep -qiE '[._]arm64_v8a\.apk$'; then
		fail "INSTALL_FAILED_NO_MATCHING_ABIS: the bundle has no 64-bit ARM (arm64-v8a) code"
	fi
	# One install session for all of them: create, write each, commit
	PM="$CH /system/bin/cmd package"
	out=$($PM install-create -r -g 2>&1)
	sid=$(echo "$out" | sed -n 's/.*\[\([0-9]*\)\].*/\1/p')
	[ -n "$sid" ] || fail "install session: $out"
	n=0
	for a in $apks; do
		n=$((n + 1))
		chmod 644 "$a"
		w=$($PM install-write -S "$(stat -c %s "$a")" "$sid" "$n-$(basename "$a")" "$(apath "$a")" 2>&1)
		case "$w" in *Success*) ;; *) $PM install-abandon "$sid" >/dev/null 2>&1; fail "writing $(basename "$a"): $w" ;; esac
	done
	out=$($PM install-commit "$sid" 2>&1)
	# Game data (.xapk): Android/obb/PACKAGE/ to the shared storage
	if [ -d "$d/Android/obb" ] && echo "$out" | grep -q Success; then
		mkdir -p $A/data/media/0/Android/obb
		cp -r "$d/Android/obb/." $A/data/media/0/Android/obb/
		chown -R 1023:1023 $A/data/media/0/Android/obb # media_rw
	fi
	rm -rf "$d"
	;;
esac
echo "$out" | tail -1
case "$out" in *Success*) exit 0 ;; esac
exit 1
