<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Jeremy Su -->

# IA32 validation and performance (2026-12-08)

The kernel directly executes IA32 ELF32 beside AArch64 and x86-64. All project
builds, executions, profiling and measurements for this report ran on the
physical x86-64 host. The laptop was used for source editing, inspection, Git
operations and file transfers.

## Environment and validation

Intel Core Ultra 7 270K Plus, 24 CPUs; Linux 7.3.6-arch1-2 x86_64 GNU/Linux;
Node v26.14.0; Zig 0.16.0; clang version 23.1.5; patched LLD 22.1.8; Binaryen
133; kwemu ABI 7.

The current base is upstream/x86-exp, Linux 7.3.8 and ABI 7; the exact base
and source tree are recorded in the environment JSON. All current tables below
were rebuilt and remeasured on that base.

| Check | Result |
| --- | --- |
| Lowered and memory64 kernels; 1/2 CPUs; JIT on/off | 40/40 matrix cases pass |
| Static musl, dynamic musl 1.2.6, dynamic glibc 2.41 | Pass in all eight kernel configurations |
| IA32 TLS threads, signals/altstack/FP controls, file structures, register width, fork+exec exit 37 | Pass |
| Strict seccomp with IA32 entries, including int80 from long mode | Disallowed calls kill the child as required |
| Versioned ELF32 vDSO, AT_SYSINFO, clock32/64, getcpu and both signal restorers | Pass, including XMM preservation across handlers without SA_RESTORER |
| Legacy GPR/FP/FPX ptrace, FP/XSAVE/TLS regsets | Read/write, resumed x87/XMM/YMM values, init state and invalid-state rejection pass |
| One PID execing AArch64 → x86-64 → IA32 three times | Complete expected sequence in all eight configurations |
| Three such exec rings running concurrently | All statuses and all 27 transitions checked in each configuration |
| Existing AArch64/x86-64 kwtest and abitest | Pass in all eight configurations |
| Front-end suite, atomics off and on | Each: native tests, 8 × 108 Wasm/JIT tests, 210 physical-CPU comparisons; no failures |
| Kernel patch export and clean-base application | Same final tree hash |
| Native IA32 ABI probe | Pass with `setarch i686` (matches this kernel's per-ISA uname policy) |
| Upstream browser page | Chromium worker, 1 guest CPU, three libc probes and three-ISA exec pass |

Machine-readable evidence: [kernel matrix](results/matrix.json), [front-end
suites](results/frontend.json), [browser](results/browser.json), [native
references](results/native.json), [kernel patch round
trip](results/patch-series.json), and [measurement
environment](results/benchmark-summary.json).

A64 was also checked against QEMU 10.0.13 as a functional reference; it is not
used to execute IA32 in the kernel or as a timing comparison.

The physical Linux host reports x86_64 to a directly launched IA32 program
unless its uname personality is changed; the native probe uses `setarch i686`
to match this kernel's deliberate per-ISA uname policy. Both native integer
and memory known-answer programs also pass. No Box64/QEMU timing comparison is
claimed. The native long-mode int80 strict-seccomp case also passes.

The x86-64 abitest intentionally exits as PID 1: its zero-failure report and
panic/status 253 are the existing success convention, not an ignored failure.
Matrix JSON records the actual statuses and each kernel hash.

A64 front-end suites: atomics off/on each pass 6/6 Wasm variants and 99/99
QEMU comparisons, respectively.

The cross-CPU IC IVAU test requires host threads and is skipped by each
single-threaded Wasm unit runner. It executes in the native suite; Wasm skips
are recorded separately and are not counted as passes.

Browser: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like
Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36`. Served bundle SHA-256 and
input bundle SHA-256 both equal
`76322bab6f074494c2f7739581cdd83e1428f7103aeb81a31a298cadbc4b8852`. The page
boots its base shell with `distro=none`, `data=0`; no persistent user disk is
opened.

## Profile and accepted change

The current compatibility kernel was saved and verified before optimization.
Its Node CPU profile covers the complete mixed-ISA workload set. Compiled JIT
modules account for 81.1% of active samples; the full sample-category counts
are in [profile.json](results/profile.json). The dependent-memory benchmark
and inspection of emitted IA32 memory accesses motivated specializing the
general segment-check sequence.

The fast path checks the live writable flat descriptor and full limit at every
access, then checks that the final byte fits. Nonzero bases and
segment-relative wrapping remain accounted for. Special descriptors use the
original path; alignment, page permissions, fault precision and instruction
semantics are unchanged. New cases cover DS/SS accesses past the 32-bit
segment limit after compilation. Existing chaining remains on; v2 and
no-tail-call paths are covered by the front-end regression suite.

## Controlled before/after measurements

The timed BEFORE and AFTER kernels use the same final kernel ABI and source
tree, differing only by the segment-check optimization (and the corresponding
build stamp). The baseline profile uses the saved BEFORE kernel. Historical
ABI 6 studies are retained separately and excluded from the current-base
claims.

One guest CPU, 2048 MiB, JIT on, host CPU 0 affinity, `I386_BENCH_ROUNDS=6
KW_JIT_CHAIN=1 KW_JIT_V2=0 KW_JIT_TAIL=1 KW_JIT_COST=1`. No tests, builds or
profiler ran concurrently with the timed boots. 6 fresh boots per variant in
alternating order; seven complete workload passes per boot. First-pass medians
have n=6; warm medians pool the next six passes (n=36). All values are
milliseconds; negative change is faster. “First” is a fresh guest/VM, not a
host disk-cache flush. Raw samples include every round and kernel SHA-256 in
[benchmark-samples.json](results/benchmark-samples.json).

| ISA | Workload | First before | First after | Warm before | Warm after | Change | Warm n |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| a64 | start | 1.0895 | 1.0755 | 0.1765 | 0.1755 | -0.6% | 36 |
| x64 | start | 16.8995 | 17.6800 | 0.1500 | 0.1510 | +0.7% | 36 |
| i386 | start | 3.7870 | 4.2170 | 0.1490 | 0.1530 | +2.7% | 36 |
| i386 dynamic musl | start | 1.5210 | 1.4895 | 0.4545 | 0.4465 | -1.8% | 36 |
| i386 dynamic glibc | start | 21.3510 | 16.8850 | 1.3350 | 1.3925 | +4.3% | 36 |
| a64 | integer | 102.7025 | 99.3510 | 32.9950 | 32.9730 | -0.1% | 36 |
| x64 | integer | 78.3865 | 81.9860 | 51.5885 | 51.6245 | +0.1% | 36 |
| i386 | integer | 34.5530 | 34.5125 | 33.3995 | 33.3985 | -0.0% | 36 |
| a64 | memory | 23.7145 | 23.8090 | 22.7475 | 22.7590 | +0.1% | 36 |
| x64 | memory | 30.6520 | 30.3335 | 28.0090 | 28.0820 | +0.3% | 36 |
| i386 | memory | 70.5190 | 62.0830 | 50.4130 | 41.7720 | -17.1% | 36 |
| a64 | syscall | 8.6270 | 8.6995 | 4.1855 | 4.1930 | +0.2% | 36 |
| x64 | syscall | 22.3995 | 21.5815 | 10.8980 | 10.8950 | -0.0% | 36 |
| i386 | syscall | 39.5150 | 39.0760 | 30.9025 | 30.3610 | -1.8% | 36 |
| a64 | fork | 9.2705 | 8.8985 | 5.5390 | 5.7790 | +4.3% | 36 |
| x64 | fork | 5.5850 | 5.5795 | 5.3620 | 5.2755 | -1.6% | 36 |
| i386 | fork | 14.9820 | 18.0430 | 6.4060 | 6.5270 | +1.9% | 36 |
| i386 | sha256sum | 355.5345 | 301.2195 | 296.0655 | 237.1375 | -19.9% | 36 |

Startup rows include process creation and loader work. Integer and memory rows
run fixed, known-answer workloads; syscall is 100,000 getpid calls; fork is 50
fork/exec pairs; SHA-256 is real dynamically linked i386 BusyBox hashing 4
MiB. Outside the timed intervals, every boot verifies the actual digest
`2b07811057df887086f06a67edc6ebf911de8b6741156e7a2eb1416a4b8b1b2e` against the
host reference. Rows for AArch64 and x86-64 are included even when they do not
improve. Small absolute startup differences should not be interpreted as broad
application speedups.

The [UP/SMP bundle patch tests and SDK typecheck](results/host-checks.json)
also pass on the current base.

Reproduce the build and check commands in [README.md](README.md), then run:

```sh
I386_BENCH_ROUNDS=6 KW_JIT_CHAIN=1 KW_JIT_V2=0 KW_JIT_TAIL=1 KW_JIT_COST=1 \
  taskset -c 0 node test/i386/benchmark.mjs BEFORE.wasm AFTER.wasm
```

## Historical measurements on the previous base

The original consecutive-per-workload protocol sampled startup before the host
engine had run the compute and memory workloads. Its six-boot study showed
musl startup 1.2515 → 3.8780 ms (+209.9%), with a broad multimodal
distribution. Both that dataset and the preceding three-boot dataset are
retained in [benchmark-early-vm.json](results/benchmark-early-vm.json) and
[benchmark-initial.json](results/benchmark-initial.json); they are not
discarded. On the current ABI 7 base, a separate 100-start diagnostic
installed 13 JIT modules before and 13 after, with no compile failures
([startup-diagnostic.json](results/startup-diagnostic.json)). It also shows
how few blocks reach the JIT during these launches; startup samples do not
isolate the new compiled segment-check path. The final protocol reports every
first-use result, then samples warm launches after one complete workload pass.
This separates early-VM behavior from steady repetition without changing
kernel settings, binaries or work sizes. The earlier full-pass study is
retained in
[benchmark-pre-entryfix.json](results/benchmark-pre-entryfix.json); its kernel
predates the final entry ABI fix and is excluded from the final claims. The
cold/first columns and any remaining startup regressions remain visible above.

The previous ABI 6 main study and repeat are retained in
[benchmark-pre-main-merge.json](results/benchmark-pre-main-merge.json) and
[benchmark-pre-main-merge-replication.json](results/benchmark-pre-main-merge-replication.json),
marked with their old upstream base. They are excluded from the current-base
results.

## Independent repeat of the final protocol

The complete six-boot-per-variant protocol was repeated without changing
kernels, settings, binaries or workload order. Each warm median below has n=36
(first-use n=6); all raw samples are retained in
[benchmark-replication.json](results/benchmark-replication.json). The original
final study above remains the primary table, including its arm64 fork/exec
result. Neither study is selected or discarded based on the sign of a result.

| ISA | Workload | First before | First after | Warm before | Warm after | Change |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| a64 | start | 1.9400 | 1.9500 | 0.1760 | 0.1710 | -2.8% |
| x64 | start | 16.3935 | 16.3185 | 0.1515 | 0.1510 | -0.3% |
| i386 | start | 4.1480 | 5.0745 | 0.1500 | 0.1485 | -1.0% |
| i386 dynamic musl | start | 1.5275 | 2.0970 | 0.4490 | 0.4400 | -2.0% |
| i386 dynamic glibc | start | 20.5890 | 22.4095 | 1.3700 | 1.4035 | +2.4% |
| a64 | integer | 99.8835 | 98.3070 | 32.9935 | 32.9990 | +0.0% |
| x64 | integer | 78.7065 | 79.3995 | 51.7315 | 51.6750 | -0.1% |
| i386 | integer | 34.9560 | 34.6360 | 33.6085 | 33.5150 | -0.3% |
| a64 | memory | 23.7395 | 23.8030 | 22.7480 | 22.7385 | -0.0% |
| x64 | memory | 30.5740 | 30.6655 | 28.0305 | 28.0565 | +0.1% |
| i386 | memory | 70.0990 | 62.1095 | 50.3800 | 41.7680 | -17.1% |
| a64 | syscall | 8.1360 | 8.6560 | 4.2050 | 4.1875 | -0.4% |
| x64 | syscall | 22.4240 | 22.2690 | 10.8575 | 10.8095 | -0.4% |
| i386 | syscall | 39.3000 | 38.5600 | 30.6175 | 30.1185 | -1.6% |
| a64 | fork | 9.5200 | 8.7375 | 5.4145 | 5.4775 | +1.2% |
| x64 | fork | 5.9905 | 5.5210 | 5.4395 | 5.3975 | -0.8% |
| i386 | fork | 18.2645 | 14.2585 | 6.4530 | 6.5460 | +1.4% |
| i386 | sha256sum | 353.9655 | 304.0365 | 295.6595 | 237.6125 | -19.6% |

Fork/exec and first-use startup show much wider sample ranges than the
dependent-memory and SHA-256 workloads. The raw records preserve these ranges
and per-boot values. The accepted claim is the repeated IA32 memory/SHA-256
improvement, not an overall three-ISA startup or fork gain.

## Verification limits

IA32 is supported; Linux x32 and Wine WoW64 are outside this change. The ELF32
vDSO syscall entry uses the architectural int 0x80 fallback. `modify_ldt` and
`openat2` retain their existing ENOSYS behavior. Existing distro binfmt_misc
handlers still take precedence until their matching registration is disabled;
the validated base shell has no such registration.

The browser result is Linux Chromium with one worker CPU and no data disk.
Other browser engines and browser SMP were not exercised here. The host is
x86-64: these runs do not establish TSO/coherence on an arm64 physical host.
Node 26 was used for this session, rather than an additional Node 24 run. None
of these unrun combinations is counted as passing.
