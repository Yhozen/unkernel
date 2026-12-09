# Notes: x86 JIT work, Dec 8–9, 2026

My engineering notes from re-syncing the fork with upstream `x86-exp`, fixing the x64 JIT's region tier and
building a perf gate. The code is on the fork's branches (see REPORT.md); upstream PR: pithings/unkernel#302.

- `REPORT.md`: what was done, measured and kept, with the before/after tables.
- `PERF-GATE.md`: formal guarantees vs continuous benchmarking, and what `bench/perfgate/` does.
- `results/`: the final gate reports (`pg-final-base` = 8a97d27, `pg-final-stack` = 1094718,
  `pg-final-th13` = 2c01dec, `pg-flagscf` = the three fixes of #302), JSON and the printed tables.
- `tests/`: small static programs, run natively and in the guest, whose output must match.
- `scripts/`: the runner and A/B scripts behind the numbers.
- `rejected/`: experiments that did not make it.
- The region-growth model is `bench/perfgate/model/grow.py` (see `bench/perfgate/model/README.md`).

## tests/

Build static, e.g. `zig cc -target x86_64-linux-musl -O2 -static cfchk.c -o cfchk-x86_64`, and copy it as
`cfchk-x86_64-jit` to run it under the JIT in the guest (the `-jit` suffix picks the JIT). riscv64 ones:
`-target riscv64-linux-musl`.

| file | checks |
|---|---|
| `cfchk.c` | CF across loop heads with lazy flags: dec/inc keep CF, adc/sbb/rcl read it (flagscf) |
| `mdchk.c` | MUL/IMUL/DIV/IDIV r32/r64: results, CF/OF, #DE (SIGFPE) in a hot loop (muldiv) |
| `mdchk2.c` | the same with memory operands, RIP-relative and stack (1094718) |
| `mhchk.c`, `mhref.c` | rv64 MULH/MULHU/MULHSU against an `__int128` reference (rv64-mulh) |
| `mb.c`, `mb2.c` | x86-64 microbenchmarks (alu, load, store, shift-by-CL, call, icall, mul, div; asm loops: ifjoin, call/ret, push/pop, `dec;jne`) |
| `cf.c` | CF after a `stc; dec` loop (expects `1 1`) |
| `rvk.c` | rv64 kernels: ifjoin, call, loop |

The semantic tests (`cfchk`, `mdchk`, `mdchk2`, `mhchk`) print one digest; it must equal the native run's (for
`mhchk`, `mhref`'s). `cfchk` and `mdchk2` were also run against a deliberately broken build to check that they
catch the bug.

## scripts/

- `gtest.mjs <unkernel> <kernel.wasm> <initrd> <wadDir|-> <boot|restore|run> [n]`: boots the guest with
  `js/node.ts`; `run` feeds stdin lines as shell commands and prints the CRC/fps/BENCH lines and JIT
  compile/fail counts; `boot n` and `restore n` time cold boots and snapshot restores.
- `ab.sh KERNEL_OLD KERNEL_NEW CMDS ROUNDS`: interleaved A/B (old, new, old, new, … each in a fresh guest).
  Env: `UK` (checkout, default this repo), `INITRD`, `WAD` (host folder mounted at `/wad`: the benchmark
  binaries, and freedoom1.wad for Doom).
- `abcm.py LOG`: CoreMark summary of an A/B log: median new/old, paired geo-mean, rounds won, Welch t, CRCs.
- `bench.py LOG`: the same for `BENCH` lines (microbenchmarks).
- `suite.sh KERNEL OUT`: the functional suite (`cmds/suite.txt`: CoreMark and Doom on every ISA, AOT and JIT),
  7 cold boots, 9 restores.
- `cmds/`: command lists used for the A/Bs (`ab`: CoreMark x64/i386 + Doom; `cg`, `rvcm`: CoreMark 6000 it;
  `dj`, `rvdoom`: Doom; `i386`; `mb`; `md`, `md2`, `mh`: semantic tests; `rv`: rv64 kernels).

Example: `INITRD=base+demo.cpio WAD=wad ./scripts/ab.sh old.wasm new.wasm scripts/cmds/cg.txt 16 > ab.txt;
python3 scripts/abcm.py ab.txt`. The gate itself: see `bench/perfgate/README.md`.

## rejected/

| diff | why it was rejected |
|---|---|
| `chainfix.diff` | reset `hits` in noteExit's same-slot case: fixed the symptom only; the real cause was lastslot (100a24b) |
| `crossgen.diff` | cheaper page-crossing guard: the guard fell from 2.2% to 0.02% of samples, but CoreMark ×1.009–1.012 (t 1.36), below the noise floor |
| `deadflags.diff` | flag liveness for variable shifts: within noise |
| `fullprune3.diff` | also prune regions that are full by member count: CoreMark x64 JIT −5.5% (0/24 rounds); replaced by v4 (53a3280), which handles cut regions only |
| `icallchk.diff` | drop call_r's duplicate canonical-target check: icall 14.2 vs 14.1 ns, noise (V8 already folds it) |
| `tlbcache.diff` | a one-entry TLB cache: i386 −6%, Doom +7.6% time |
