#!/bin/sh
# suite.sh KERNEL OUT: functional run (every ISA, AOT and JIT: CoreMark CRCs, Doom fnv1a), 7 cold boots, 9 restores.
#   UK, INITRD, WAD as in ab.sh; WAD must hold freedoom1.wad for the Doom lines of cmds/suite.txt.
set -e
here=$(cd "$(dirname "$0")" && pwd)
UK=${UK:-$(cd "$here/../../.." && pwd)}
: "${INITRD:?set INITRD}"
K=$1
{ echo "## $K $(date)"
  timeout 1800 node "$here/gtest.mjs" "$UK" "$K" "$INITRD" "${WAD:--}" run < "$here/cmds/suite.txt" 2>&1 | grep -E "^===|crcfinal|Iterations/Sec|kwdoom|timed|^Linux|END[0-9]+-[0-9]" || true
  timeout 600 node "$here/gtest.mjs" "$UK" "$K" "$INITRD" - boot 7 2>&1 | tail -2
  timeout 600 node "$here/gtest.mjs" "$UK" "$K" "$INITRD" - restore 9 2>&1 | tail -2
} > "$2"
