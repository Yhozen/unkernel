#!/bin/sh
# ab.sh KERNEL_OLD KERNEL_NEW CMDS ROUNDS: interleaved A/B, old then new in a fresh guest each, per round.
#   UK      the unkernel checkout whose js/node.ts boots the guest (default: this repo)
#   INITRD  initrd with the guest programs (e.g. base+demo.cpio)
#   WAD     host folder mounted read-only at /wad (benchmark binaries, freedoom1.wad); "-" for none
# Summarise CoreMark with abcm.py, BENCH lines with bench.py.
set -e
here=$(cd "$(dirname "$0")" && pwd)
UK=${UK:-$(cd "$here/../../.." && pwd)}
: "${INITRD:?set INITRD}"
for r in $(seq 1 "$4"); do for v in old new; do K=$1; [ $v = new ] && K=$2
echo "## $v r$r"; timeout 900 node "$here/gtest.mjs" "$UK" "$K" "$INITRD" "${WAD:--}" run < "$3" 2>&1 | grep -E "^===|crcfinal|Iterations/Sec|fnv1a|BENCH" || true
done; done
