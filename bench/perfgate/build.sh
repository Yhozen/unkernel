#!/bin/sh
# Build the perfgate kernels: one static x86-64 (musl) binary, run natively and in the guest.
set -e
cd "$(dirname "$0")"
mkdir -p out
${ZIG:-zig} cc -target x86_64-linux-musl -O2 -static -fno-pie -no-pie kernels.c -o out/pg-kernels
cp out/pg-kernels out/pg-kernels-x86_64-jit   # the guest picks the JIT by the "-jit" name
echo "built $(pwd)/out/pg-kernels"
