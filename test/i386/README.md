<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Jeremy Su -->

# Native IA32 userspace

One kernel directly executes AArch64, x86-64 and IA32 Linux programs.
The base shell used here has no foreign binfmt_misc registration. No Box64
or QEMU is involved in the kernel, browser or performance checks.

The kernel selects ELF32's instruction mode and compat syscall ABI at exec,
constructs 32-bit argv/envp/auxv, bounds the address space at `0xffffe000`,
and translates structures and split 64-bit syscall arguments. TLS uses the
front end's GDT slots 12–14. Fork copies the mode and TLS; clone validates
its descriptor before starting a child. Exec clears the previous syscall
ABI, including an IA32 task execing an AArch64 program.

`abi.c` requires IA32 at compile time and checks pointer/long width, the
IA32 getpid syscall number, uname and auxv, three concurrent TLS threads,
old and RT signal returns, an alternate stack, FP control restoration,
stat and file operations, the address ceiling, the 68-byte ptrace register
set, strict seccomp entry-ABI selection, and fork/exec returning 37.
`mixed.c` makes one PID exec all three architectures three times, checking
each platform and COW isolation. The
runner also launches three such rings concurrently, checks each child
status, and verifies each complete transition sequence.
The runner verifies the complete architecture sequence, all libc results,
and BusyBox's digest against the host's digest of the same ELF.

`inspect.c` checks the ELF32 vDSO, AT_SYSINFO, all exported clock/getcpu
helpers, and both vDSO signal restorers with XMM restoration. It exercises
legacy GET/SETREGS, FPREGS and FPXREGS, writable FP/XSAVE/TLS regsets,
invalid MXCSR and XSAVE headers, missing-feature initialization, and the
actual x87/XMM/YMM values after the traced child resumes and exits 37.

The port adapts the IA32 parts of the fork while retaining the current
per-task ISA architecture and current front end. Source notices remain in
the kernel patch; the commit message identifies the original kernel code.

## Reproduce

Run builds, executions and measurements on a physical x86-64 host with
SHA-NI and the prerequisites in `kernel/README.md`. The commands below
assume the pinned Zig is available through `ZIG` or PATH.

```sh
pnpm install --frozen-lockfile
kernel/build.sh kernel
kernel/build.sh smp
kernel/build.sh base
# Downloads checksum-pinned i386 libc and BusyBox packages into vendor/.
test/i386/prepare.sh
node test/i386/matrix.mjs
I386_KERNEL_WIDTH=64 node test/i386/matrix.mjs
"${ZIG:-zig}" build test test-x64
"${ZIG:-zig}" build test test-x64 -Dkwemu-atomics=true
pnpm typecheck
KPATCH_UP=vendor/build/kernel/vmlinux32.wasm \
  KPATCH_SMP=vendor/build/kernel-smp/vmlinux32.wasm pnpm test:kpatch
```

For the A64 differential checks, provide `qemu-aarch64` on PATH or set
`QEMU_AARCH64`. It is a host-side functional reference, outside the kernel
execution path. Each complete suite must report 99 A64 QEMU comparisons;
a skipped comparison is not counted as passing.

The matrix keeps logs, invocation arguments, statuses and kernel hashes in
`vendor/build/i386/matrix/` (and `matrix-memory64/` for the original
memory64 modules). It runs the three-architecture/libc checks and
both existing kwtest/abitest architectures with 1/2 CPUs and JIT on/off.
The existing x86-64 abitest exits as PID 1: zero failures followed by the
expected kernel panic/status 253 is its established success condition.

The browser check uses the upstream page and a fresh browser profile:

```sh
npx playwright install chromium-headless-shell
kernel/build.sh distro alpine
node test/i386/run.mjs --pack-only
node kernel/tools/bundle.mjs vendor/build/kernel/vmlinux32.wasm \
  vendor/build/i386/test.cpio --no-gzip -o vendor/build/i386/browser.wasm
node test/i386/browser.mjs
```

It boots the base shell with `distro=none`, `data=0`, one CPU in a worker,
runs the userspace checks through the page's VM, and compares the served
kernel SHA-256 with the supplied bundle. The prepared Alpine image satisfies
the page's normal asset discovery; it is not the booted root for this check.

## Performance protocol

`bench.c` covers static startup, an integer recurrence, dependent memory
accesses, 100,000 actual getpid syscalls, and 50 fork/exec operations.
Dynamic musl/glibc startup and Alpine's real i386 BusyBox SHA-256 of 4 MiB
complete the workload set. Integer and memory results are checked against
the physical CPU's known answers. The driver checks every child status.

The first compatibility build is retained before profiling. The initial
Node CPU profile places most active samples in compiled JIT modules, rather
than in the dispatcher. IA32's dependent-memory workload takes substantially
longer than the equivalent x86-64 workload. Inspection of those compiled
accesses identifies the general segment-check sequence as a candidate.

The accepted fast path recognizes the live, present, writable flat data
descriptor and full 32-bit limit at each access, then checks the final byte
against that limit. It retains segment-relative wrapping, nonzero bases,
alignment checks and MMU/TLB permissions. All other descriptors use the
existing general path. Tests mutate cached descriptors after compilation
and check both DS and SS accesses crossing the 4 GiB limit, including
nonzero segment bases and wrapped linear addresses.
Existing chaining and v2 support remain enabled according to host policy.

Build BEFORE and AFTER from the same completed kernel ABI and toolchain,
changing only the segment-check implementation. From a clean checkout,
use the isolated library output below so another test build cannot replace
the linked library. The final command restores the current source. Do not
time workloads concurrently with builds, regression tests or profiling.

```sh
perf_commit=$(git log -1 --format=%H --grep="x64: Fast-path full-width IA32 data-segment checks")
test -n "$perf_commit"
for variant in before after; do
  revision="$perf_commit"
  [ "$variant" = before ] && revision="$perf_commit^"
  git show "$revision:src/x64/jit/mem.zig" > src/x64/jit/mem.zig
  "${ZIG:-zig}" build -Dkwemu-jit=true --prefix vendor/build/i386-kwemu
  KWEMU="$PWD/vendor/build/i386-kwemu/lib/libkwemu.a" kernel/build.sh kernel
  cp vendor/build/kernel/vmlinux32.wasm "vendor/build/i386/kernel-$variant.wasm"
done
git restore src/x64/jit/mem.zig
```

```sh
I386_BENCH_ROUNDS=6 KW_JIT_CHAIN=1 KW_JIT_V2=0 KW_JIT_TAIL=1 KW_JIT_COST=1 \
  taskset -c 0 node test/i386/benchmark.mjs \
  vendor/build/i386/kernel-before.wasm vendor/build/i386/kernel-after.wasm
```

The timed VM has one guest CPU and 2048 MiB. The script alternates order
over three fresh boots per variant by default (`I386_BENCH_ROUNDS=6`
selects six). Each boot runs seven complete workload passes: the first pass is reported separately
(n=3 by default); the following six passes supply the warm samples (n=18
by default). Warm startup samples therefore follow a complete execution
pass through all CPU and memory workloads, rather than measuring the
host engine during its first few application launches.
“First” means a fresh guest/VM, not a host disk-cache flush. Every execution
is a new guest process. Raw samples retain both kernel hashes, run numbers
and per-boot order. Timings include fork/exec and suppress child stdout;
there is no profiler in the timed runs. Each boot also verifies the actual
4 MiB BusyBox digest against the host digest outside the timed intervals.

The dated measurements, complete matrix and retained raw samples are in
[RESULTS.md](RESULTS.md).

## Limits

This is IA32, not the Linux x32 ABI or Wine WoW64. The vDSO syscall entry
uses the architectural int 0x80 fallback. `modify_ldt` and `openat2` retain
the existing ENOSYS behavior. The distro images' existing binfmt_misc
registration policy is unchanged; disable the matching entry when using
their foreign binaries directly. No games, Wine, arm64-host TSO or
persistent data-disk migration claim is made by these checks.
