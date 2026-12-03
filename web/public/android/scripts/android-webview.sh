#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Guest side (Alpine, root): on-demand Android WebView.
#   android-webview.sh status   idle | request | ready
#   android-webview.sh enable   set the installed package as the implementation
#   android-webview.sh home     leave the Install WebView trampoline
#   android-webview.sh pin      put Install WebView on the home screen
IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}')
[ -n "$IPID" ] || { echo "idle"; exit 1; }
CH="nsenter -t $IPID -m -p -u -r -w"
cmd() { $CH /system/bin/cmd "$@"; }
pm() { $CH /system/bin/cmd package "$@"; }

case "$1" in
status)
	if pm path com.android.webview >/dev/null 2>&1; then
		echo ready
	elif $CH /system/bin/pidof app.undroid.webview >/dev/null 2>&1; then
		echo request
	elif $CH /system/bin/dumpsys activity activities 2>/dev/null | grep -q "app.undroid.webview"; then
		echo request
	else
		echo idle
	fi
	;;
enable)
	cmd webviewupdate set-webview-implementation com.android.webview >/dev/null 2>&1
	$CH /system/bin/input keyevent KEYCODE_HOME >/dev/null 2>&1
	cmd webviewupdate 2>/dev/null | head -20
	;;
home)
	$CH /system/bin/am force-stop app.undroid.webview >/dev/null 2>&1
	$CH /system/bin/input keyevent KEYCODE_HOME >/dev/null 2>&1
	;;
pin)
	# Trebuchet drops a favorite whose package is not installed yet, and it
	# does not re-read the database while it is running. The stub is on the
	# system image but this /data was prebooted before that, and PackageManager
	# does not always pick the new system APK up. Install it, then stop the
	# launcher, write the icon, and send it home.
	if ! pm path app.undroid.webview >/dev/null 2>&1; then
		mkdir -p /android/data/local/tmp
		rm -f /android/data/local/tmp/install-webview.apk
		# The copy on the system image has resources.arsc stored at a 2-byte
		# offset. targetSdk >= 30 rejects that. install-webview.apk.gz is the
		# same stub, 4-byte aligned.
		if [ -f /mnt/host/install-webview.apk.gz ]; then
			gzip -dc /mnt/host/install-webview.apk.gz > /android/data/local/tmp/install-webview.apk || {
				echo "wait package: could not unpack stub"
				exit 0
			}
		else
			apk=
			for p in /product/app/UndroidWebView/UndroidWebView.apk /system/product/app/UndroidWebView/UndroidWebView.apk; do
				$CH /system/bin/sh -c "[ -f '$p' ]" || continue
				$CH /system/bin/sh -c "cp '$p' /data/local/tmp/install-webview.apk" || {
					echo "wait package: could not copy $p"
					exit 0
				}
				apk=$p
				break
			done
			if [ -z "$apk" ]; then
				echo "wait package: stub apk is not on the system image"
				exit 0
			fi
		fi
		chmod 644 /android/data/local/tmp/install-webview.apk
		out=$(pm install -r -g /data/local/tmp/install-webview.apk 2>&1 | tr '\n' ' ')
		rm -f /android/data/local/tmp/install-webview.apk
		if ! pm path app.undroid.webview >/dev/null 2>&1; then
			echo "wait package: ${out:-install failed}"
			exit 0
		fi
	fi
	# Trebuchet on this image is 4×5: launcher_4_by_5.db, not launcher.db
	db=$($CH sh -c 'for p in \
		/data/data/com.android.launcher3/databases/launcher_4_by_5.db \
		/data/user_de/0/com.android.launcher3/databases/launcher_4_by_5.db \
		/data/data/com.android.launcher3/databases/launcher.db \
		/data/user_de/0/com.android.launcher3/databases/launcher.db; do
			[ -f "$p" ] && echo "$p" && exit 0
		done; exit 1')
	[ -n "$db" ] || { echo "wait db"; exit 0; }
	intent='#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;launchFlags=0x10200000;package=app.undroid.webview;component=app.undroid.webview/.Install;end'
	mark=/data/local/tmp/undroid-webview-shown
	if $CH /system/bin/sqlite3 "$db" "SELECT 1 FROM favorites WHERE intent LIKE '%app.undroid.webview%' LIMIT 1;" | grep -q 1 \
		&& $CH /system/bin/sh -c "[ -f $mark ]"; then
		echo "already pinned $db"
		exit 0
	fi
	$CH /system/bin/am force-stop com.android.launcher3 >/dev/null 2>&1
	i=0
	while [ $i -lt 10 ] && $CH /system/bin/pidof com.android.launcher3 >/dev/null 2>&1; do
		sleep 0.2
		i=$((i + 1))
	done
	if $CH /system/bin/sqlite3 "$db" "SELECT 1 FROM favorites WHERE intent LIKE '%app.undroid.webview%' LIMIT 1;" | grep -q 1; then
		:
	elif $CH /system/bin/sqlite3 "$db" "SELECT _id FROM favorites WHERE intent LIKE '%org.lineageos.jelly%' OR title='Browser' LIMIT 1;" | grep -q .; then
		$CH /system/bin/sqlite3 "$db" "UPDATE favorites SET title='Install WebView', intent='$intent' WHERE intent LIKE '%org.lineageos.jelly%' OR title='Browser';"
	else
		cell=$($CH /system/bin/sqlite3 "$db" "SELECT group_concat(cellX||','||cellY,';') FROM favorites WHERE container=-100 AND screen=0;")
		found=
		for y in 0 1 2 3 4; do
			for x in 0 1 2 3; do
				echo ";$cell;" | grep -q ";$x,$y;" && continue
				found=1
				break 2
			done
		done
		[ -n "$found" ] || { echo "no free cell in $db"; exit 0; }
		now=$(date +%s000)
		$CH /system/bin/sqlite3 "$db" "INSERT INTO favorites (title, intent, container, screen, cellX, cellY, spanX, spanY, itemType, appWidgetId, modified, restored, profileId, rank, options, appWidgetSource) VALUES ('Install WebView', '$intent', -100, 0, $x, $y, 1, 1, 0, -1, $now, 0, 0, 0, 0, -1);"
	fi
	$CH /system/bin/sh -c "mkdir -p /data/local/tmp; : > $mark"
	$CH /system/bin/am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null 2>&1
	echo "pinned $db"
	;;
*)
	echo "usage: android-webview.sh status|enable|home|pin" >&2
	exit 2
	;;
esac
