#!/bin/sh
# SPDX-License-Identifier: MIT
# Build the guest decoder (C2KwDec.cpp) into web/public/android/scripts/android-vdec.so.gz.
#   NDK=~/tools/ndk/android-ndk-r25c SRC=/tmp/kwdec/src LIBS=/tmp/kwdec/sysroot/lib64 android/vdec/build.sh
# NDK r25c (clang 14, as the image's platform); SRC: sparse checkouts of LineageOS 20 (lineage-20.0) for
# the headers: android_frameworks_av (media/codec2, media/libstagefright/foundation/include),
# android_frameworks_native (libs/ui, nativewindow, nativebase, arect, math, include), android_system_core
# (libutils, libcutils, libsystem), android_system_logging (liblog), android_hardware_libhardware, and
# AOSP's system/libbase include at android-13.0.0_r75 (fetch.sh does it). LIBS: the image's /system/lib64
# (debugfs dump from system.img) to link against. The platform's libc++ is std::__1, not the NDK's
# std::__ndk1, and is built without RTTI and exceptions: the flags below match it.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
NDK=${NDK:-$HOME/tools/ndk/android-ndk-r25c}
SRC=${SRC:-/tmp/kwdec/src}
LIBS=${LIBS:-/tmp/kwdec/sysroot/lib64}
TC=$NDK/toolchains/llvm/prebuilt/linux-x86_64
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
AV=$SRC/av/media
I="-I$AV/codec2/core/include -I$AV/codec2/vndk/include -I$AV/codec2/components/base/include
 -I$AV/libstagefright/foundation/include -I$AV/libstagefright/include -I$AV/libmedia/include
 -I$SRC/native/libs/ui/include -I$SRC/native/libs/nativewindow/include -I$SRC/native/libs/nativebase/include
 -I$SRC/native/libs/arect/include -I$SRC/native/libs/math/include -I$SRC/native/include
 -I$SRC/core/libutils/include -I$SRC/core/libcutils/include -I$SRC/core/libsystem/include
 -I$SRC/logging/liblog/include -I$SRC/libhardware/include -I$SRC/libbase/include"
# shellcheck disable=SC2086
$TC/bin/clang++ --target=aarch64-linux-android33 --sysroot=$TC/sysroot -std=c++17 -O2 -fPIC -shared \
	-D_LIBCPP_ABI_NAMESPACE=__1 -fno-rtti -fno-exceptions -fvisibility=hidden -fvisibility-inlines-hidden \
	-Wall -Wno-unused-parameter -Wno-unused-private-field $I \
	-nostdlib++ -L"$LIBS" -Wl,--no-undefined -Wl,-z,defs -Wl,--as-needed \
	-o "$out/android-vdec.so" "$here/C2KwDec.cpp" \
	-lcodec2_soft_common -lcodec2_vndk -lcodec2 -lstagefright_foundation -lutils -lcutils -llog -lc++ -lc -lm -ldl
$TC/bin/llvm-strip --strip-unneeded "$out/android-vdec.so"
gzip -9n < "$out/android-vdec.so" > "$here/../../web/public/android/scripts/android-vdec.so.gz"
ls -l "$out/android-vdec.so" "$here/../../web/public/android/scripts/android-vdec.so.gz"
