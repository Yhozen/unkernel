#!/bin/sh
# SPDX-License-Identifier: MIT
# What build.sh needs, into $SRC (headers) and $LIBS (the image's libraries to link against):
#   SRC=/tmp/kwdec/src LIBS=/tmp/kwdec/sysroot/lib64 SYSTEM_IMG=/path/to/system.img android/vdec/fetch.sh
# Headers: sparse checkouts of LineageOS 20 (the image's platform), and AOSP's libbase at android-13.0.0_r75.
# Libraries: dumped from the image's system.img with debugfs (the page serves it whole from
# /android/img/system.img, with Range requests, 16 MiB at a time), and bionic's from the NDK's stubs.
# Also needs the NDK (r25c: https://dl.google.com/android/repository/android-ndk-r25c-linux.zip) in $NDK.
set -eu
SRC=${SRC:-/tmp/kwdec/src}
LIBS=${LIBS:-/tmp/kwdec/sysroot/lib64}
NDK=${NDK:-$HOME/tools/ndk/android-ndk-r25c}
mkdir -p "$SRC" "$LIBS"
cd "$SRC"
clone() { [ -d "$2" ] || { git clone -q --depth 1 --filter=blob:none --sparse -b lineage-20.0 "https://github.com/LineageOS/android_$1.git" "$2" && (cd "$2" && git sparse-checkout set $3); }; }
clone frameworks_av av "media/codec2 media/libstagefright/foundation/include media/libstagefright/include media/libmedia/include"
clone frameworks_native native "libs/ui/include libs/nativewindow/include libs/nativebase/include libs/arect/include libs/math/include include"
clone system_core core "libutils/include libcutils/include libsystem/include"
clone system_logging logging "liblog/include"
clone hardware_libhardware libhardware "include"
[ -d libbase/include ] || { mkdir -p libbase/include && curl -sSL "https://android.googlesource.com/platform/system/libbase/+archive/refs/tags/android-13.0.0_r75/include.tar.gz" | tar -xz -C libbase/include; }
if [ -n "${SYSTEM_IMG:-}" ]; then
	for l in libcodec2.so libcodec2_vndk.so libcodec2_soft_common.so libstagefright_foundation.so libutils.so libcutils.so liblog.so libc++.so; do
		debugfs -R "dump /system/lib64/$l $LIBS/$l" "$SYSTEM_IMG" 2>/dev/null
	done
fi
S=$NDK/toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib/aarch64-linux-android/33
cp "$S/libc.so" "$S/libm.so" "$S/libdl.so" "$LIBS/"
ls "$LIBS"
