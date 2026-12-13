#!/bin/bash
# REV-20: SMP kernel with upstream JIT #323 (this worktree's src/), linked against the submodule's vendor tree, output in vendor/build-jit.
. /workspace/idroid-wasmdroid/tools/env.sh
cd /workspace/idroid-wasmdroid/unkernel-rev20
[ -e vendor ] || ln -s ../wasmdroid/unkernel/vendor vendor
[ -d vendor/build-jit ] || cp -a vendor/build-android vendor/build-jit
zig build || exit 1
for s in kernel smp base; do KW_BUILD=vendor/build-jit KW_EXTRA_CONFIG=android.config kernel/build.sh $s || exit 4; done
echo BUILD_OK
