# unkernel x86 JIT: re-sync, fixes and a perf gate (Dec 8–9, 2026)

Branches on my fork (Yhozen/unkernel); upstream PR: pithings/unkernel#302.

| branch | tip | what |
|---|---|---|
| `gabriel/resync-1208` | 8a97d27 | the fork re-synced to upstream `x86-exp` 02c840b |
| `gabriel/jitstack-1209` | 1094718 | resync-1208 + the JIT fixes below (recommended tip) |
| `gabriel/jitthreshold-1209` | 2c01dec | jitstack + a lower compile threshold (optional, a policy change) |
| `gabriel/rv64-mulh-1209` | 6ecedac | jitstack + rv64 MULH/MULHU/MULHSU inline (optional) |
| `gabriel/perfgate-1209` | 31d13bf | `bench/perfgate/`, on resync-1208 |
| `gabriel/jit-fixes-1209` | b3519d8 | lastslot x64, fullprune and flagscf cherry-picked onto upstream `x86-exp` (PR #302) |

All numbers below are interleaved A/B medians in fresh guests unless stated otherwise. CoreMark CRCs
(0xd340 / 0xcc42 / 0xa14c depending on the run) and Doom's fnv1a 3ac75f8d were checked in every run.

## Re-sync with upstream (gabriel/resync-1208)

96652a0 merges upstream `x86-exp` 02c840b (release v0.3.0-261208, main e33fa0c, plus #162, #195, #274), then:
- f67a5fd: mem.zig keeps the fork's JIT ops beside #274's flat segment fast path;
- 7d3d809: drops an extra `e.close()` the 3-way merge left in segmentCheck (124 failed JIT compiles,
  i386 about 4× slower);
- **8a97d27**: segment checks take the fork's limit-only path for ordinary data segments (patch 0014),
  about 11% faster on i386 than #274's version.

Kernel: Linux 7.3.8 + upstream's 48 patches + riscv64 (hand-ported against #274's COMPAT: TIF_RV64 = 21),
kwaot (+ fix), park-without-decoded-ops.

Patches 0001–0017: 0011 (static i386) is redundant with #274's CONFIG_COMPAT; all others kept. 0014 was first
taken as superseded by #274; measurement said otherwise, so it stays. None of the 45 fork-only commits is
upstream already (`git cherry`).

Verification: CoreMark crcfinal 0xd340 on x86_64 AOT/JIT, aarch64 AOT/JIT, riscv64 AOT/JIT and i386; Doom
fnv1a 3ac75f8d on the same six paths; 0 JIT compile failures; `zig build test-x64-unit` native + 8 Wasm configs,
110/110 each.

Before/after (old fork 06aeb91 + 7.3.4 kernel → 8a97d27 + 7.3.8), all within ±5% noise:
- boot 78.5 → 81.3 ms; restore 36.3 → 35.5 ms (n=56 each);
- CoreMark x64 AOT 28571→27778, x64 JIT 2318→2208, a64 18634→18293, a64 JIT 3405→3480, rv64 16760→16575,
  rv64 JIT 2918→2938, i386 (3000 it) 1335→1317;
- Doom x64 AOT 3723→3880 ms, x64 JIT 28382→28747 ms, a64 JIT 17400→17026 ms.

### zram and SMP
- zram (`kw.zram=50%`): works (117 MiB swap), but these workloads use ~5 MiB, so no benefit; boot +6 ms. Off.
- SMP (`kernel/build.sh smp`, `--cpus 4`): 4 guest jobs in parallel 1.30 s against 3.57 s in series (2.7×),
  CRCs right. A single program gains nothing, and a series ran ~28% slower on 4 CPUs than on 1 (per-CPU JIT
  warm-up). Only worth it for several programs at once; UP stays the default.

### Upstreaming value of the fork's x64 work (measured on pure upstream x86-exp)
- 10 perf commits (b4c789c 6c92fb5 2440673 0fabe5d e9da3f9 050ccd1 00a85bb 1accb2c f25fa14 7d43d1f, all
  apply clean): Doom x64 JIT −16% time, CoreMark x64 JIT +8%, x64 decoded tier +19%, i386 +5%.
- then 0014–0017 (689f264 eef94a1 420f313 06aeb91): i386 JIT +88% (657→1238), x64 JIT +26% (1592→2013),
  Doom neutral.
- Not covered: 7ae0306 (16 MiB CPU size; needs a kernel re-export), a6ab261 (test), 20ab880 (docs).
- That 14-commit stack passes `test-x64-unit` (native + 8 Wasm JIT configs, 110/110).

## Why the x86-64 JIT is ~12× slower than the AOT path on CoreMark
- Profiles: 79–85% of the time is in JIT code; dispatch (kw_x64_run) ~4%; the page-crossing guard 3.3% on
  CoreMark, 0.6% on Doom.
- Each load costs two dependent TLB loads, a compare and a canonical check. Loop heads check the budget and
  IRQs. Shift-by-CL computes RFLAGS eagerly. AOT does none of this.

## Microbenchmarks: the worst JIT gaps (ns per iteration, native → JIT; tests/mb.c, tests/mb2.c)
alu 1.8→4.8, load 0.25→1.5, store 0.27→1.7, shift-by-CL 0.9→6.9, call 1.1→11, icall 1.4→27, 128-bit mul
1.3→15, div 1.5→13, `dec;jne` loop 0.25→3.5 (flags helper every iteration), `add $-1;jne` 0.25→0.42, if-then
join 0.7→31.5 (stuck), and `call` stuck at 38 ns in ~30% of fresh guests in a suite.

## Kept JIT fixes (on resync-1208; each commit is a branch tip, stacked in gabriel/jitstack-1209)

| # | commit | fix | measured |
|---|---|---|---|
| 1 | 100a24b lastslot | x64 tier: noteExit gets the slot of the module that *returned* (`jc.lastSlot` after enter), not the one entered (a64 was fixed in #135) | ifjoin 31.5 → 6.8 ns; CoreMark x64 JIT +4.4% (30 rounds, 29/30, t 5.1); Doom −1.5% time |
| 2 | 2e4156b rv64-lastslot | the same in rv64/run.zig | CoreMark riscv64 JIT +6.2% paired (20 rounds, 19/20, t 7.1); Doom rv64 noise |
| 3 | 53a3280 fullprune | a region cut to fit the buffer (Overflow) was closed for good; now `page_full`: exits count, at the grow threshold it is pruned to what the member that left reaches, then grows | `call` stuck state 6/28 → 0/28 fresh guests (38.9 → 11.3 ns in-suite); CoreMark, i386, Doom neutral |
| 4 | b86b257 flagscf | INC/DEC/ADC/SBB with deferred flags call the flags helper only when CF was not kept | decloop 3.5 → 0.8 ns, pushpop 6.2 → 3.5, callret 10.0 → 7.7; CoreMark neutral (32 rounds); tests/cfchk.c = native, mutant caught |
| 5 | c0d340c / e3105d2 muldiv | MUL/IMUL/DIV/IDIV r32/r64 inline instead of jitGeneric (spill/call/reload); #DE cases still go through the helper | mulwide 15.8 → 4.3 ns, div 13.5 → 4.0; Doom x64 −1.1% time (8 rounds, 7/8); CoreMark neutral (32 rounds); tests/mdchk.c = native |
| 6 | 1094718 | the same for memory operands (RIP-relative and stack; a fault hands back before anything is written) | tests/mdchk2.c = native, mutant caught; whole stack vs 53a3280: CoreMark x64 ×12 paired +0.8%, Doom ×6 −2.3% time |

Every commit passed `zig build test-x64-unit` (native + 8 Wasm JIT configs, 110/110).

Optional, not in the stack:
- **gabriel/jitthreshold-1209 @ 2c01dec**: compile threshold 8192 retired instructions per block (was 131 072).
  Short runs paid a long decoded-tier warm-up (CoreMark 3000 it ran 13% slower per iteration than 9000 it).
  13 suite rounds: CoreMark x64 +1.3% (4/5) and +5.1% (6/8), i386 +3.4% (5/5) and +17% (8/8), Doom neutral;
  compiles per guest +60%; 32768 gave about half. A policy change, not measured on a browser host's compile
  cost or page load.
- **gabriel/rv64-mulh-1209 @ 6ecedac**: rv64 MULH/MULHU/MULHSU inline (they went through exec.jitOp; MULHU is
  how compilers divide by a constant). tests/mhchk.c against tests/mhref.c (`__int128` reference); `(s^i)/10`
  loop 6.4 → 3.7 ns; CoreMark rv64 (10 rounds) and Doom rv64 (6) neutral: a microbenchmark win only.

Upstream: lastslot x64, fullprune and flagscf are in pithings/unkernel#302 (`gabriel/jit-fixes-1209`, on
upstream `x86-exp` 02c840b; native 110 pass, 8 Wasm JIT configs 108/108). muldiv needs the fork's helper-op
decoding (e9da3f9) first, and rv64 is not on `x86-exp`.

### icall
No pathology left after lastslot. 30 M-iteration stats run: 14.6 guest instructions per iteration (call: 10),
the same cost per instruction as `call`, 0 v2 cluster transfers, ~5 run entries per Minsn in steady state.
The remaining gap (~10% of native, like call) is the region dispatch's per-hop cost (checked entry: poll,
budget, l_g bit, br_table) plus the stack TLB checks of call/ret: a design item.

## Perf gate (gabriel/perfgate-1209; results/pg-final-*.json)
Same window, 3 rounds each, % of native (guest ns per iteration):

| workload | 8a97d27 (start) | 1094718 (stack) | 2c01dec (+threshold) |
|---|---:|---:|---:|
| coremark-aot | 94.2% | 96.9% | 96.5% |
| coremark-jit | 7.0% | 7.0% | 7.2% |
| alu | 36.2% (4.99) | 36.8% (5.03) | 36.2% (5.04) |
| load | 16.3% (1.64) | 17.0% (1.58) | 15.6% (1.63) |
| store | 15.8% (1.81) | 15.9% (1.77) | 15.6% (1.75) |
| byte | 40.3% (1.88) | 41.7% (1.88) | 41.2% (1.89) |
| shiftcl | 13.6% (7.33) | 12.9% (6.99) | 13.5% (7.11) |
| branch | 98.5% (1.75) | 99.8% (1.65) | 102.8% (1.66) |
| call | 11.5% (9.77) | 11.1% (9.54) | 10.1% (10.31) |
| icall | 10.0% (14.73) | 10.3% (14.14) | 10.7% (14.02) |
| mulwide | 8.5% (16.02) | **29.3% (4.29)** | 27.6% (4.65) |
| div | 10.6% (14.39) | **38.7% (3.90)** | 39.5% (4.01) |
| decloop | 7.1% (3.65) | **33.4% (0.77)** | 32.8% (0.80) |
| addloop | 60.6% (0.43) | 60.5% (0.43) | 60.2% (0.43) |
| ifjoin | 1.7% (31.95) | **10.8% (6.86)** | 11.9% (7.01) |
| callret | 10.4% (10.60) | **12.9% (7.92)** | 14.0% (7.93) |
| pushpop | 19.6% (6.47) | 8.9%* (3.58) | 36.8% (3.48) |
| callmain | 12.7% (72.39) | 12.7% (68.71) | 12.2% (72.51) |

\* pushpop's native time is bimodal on the test machine (guest time 6.47 → 3.58 ns); the gate's guest-ns rule
passes it. The `call` stuck state (fixed by 53a3280) did not show in these 3 base runs (it hits ~10–30% of
fresh guests). The gate fails the pre-fix kernel against the new baseline on mulwide, div and decloop. Its
CoreMark JIT row uses a short run, so it moves little; the suite A/Bs are the CoreMark evidence.

The three fixes of PR #302 alone (results/pg-flagscf.txt, a separate run): decloop 31.5%, ifjoin 11.7%,
callret 11.7%, pushpop 37.5%, CoreMark AOT 97.0%, JIT 7.2%; mulwide and div unchanged (8.5%, 11.0%).

Design and rationale: PERF-GATE.md.

## Rejected experiments (rejected/)
See README.md for one line on each.

## Lesson: the environment shifts
From about 04:20 on Dec 9 the test machine ran everything differently: icall 26.5 → 14.5 ns with every
kernel (base included), native CoreMark ~7% slower, `virtio_balloon "Out of puff"` in dmesg. Every
keep decision was made by interleaved A/B in one window, and the gate baseline was refreshed after the shift.

## Next
1. Upstream the remaining fixes once their prerequisites land (muldiv after the helper ops; rv64 lastslot
   with rv64).
2. Flag liveness for variable shifts, limited to fault-free windows (the first try, rejected/deadflags.diff,
   was noise).
3. Run the perf gate nightly on one quiet dedicated machine and keep baselines only from there.
