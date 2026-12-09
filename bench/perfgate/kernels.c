// SPDX-License-Identifier: GPL-2.0-or-later
// perfgate kernels: small x86-64 loops, each a known JIT/lifter cost shape.
// `kernels NAME [ITERS]` prints "BENCH NAME <ns per iteration> <checksum>".
// The same static binary runs natively and in the guest, so the ratio of the
// two times is "fraction of native speed" for exactly the same instructions.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e9 + t.tv_nsec; }
static uint8_t buf[4096] __attribute__((aligned(64)));
static uint64_t arr[512];
__attribute__((noinline)) uint64_t leaf(uint64_t x) { return x * 3 + 1; }
__attribute__((noinline)) uint64_t leaf2(uint64_t x) { return x ^ (x >> 3); }
typedef uint64_t (*fp)(uint64_t);
fp volatile fps[2] = { leaf, leaf2 };
__asm__(".globl pg_justret\npg_justret: ret\n");

typedef uint64_t (*kern)(long n, uint64_t k);
#define K(name) static uint64_t k_##name(long n, uint64_t k)
K(alu) { uint64_t s = k; for (long i = 0; i < n; i++) { s = s * 6364136223846793005ULL + 1442695040888963407ULL; s ^= s >> 17; s += i; } return s; }
K(load) { uint64_t s = k; for (long i = 0; i < n; i++) s += arr[(i * 7) & 511]; return s; }
K(store) { uint64_t s = k; for (long i = 0; i < n; i++) { arr[(i * 5) & 511] = s; s += i; } return s + arr[3]; }
K(byte) { uint64_t s = k; for (long i = 0; i < n; i++) s = s * 31 + buf[i & 4095]; return s; }
K(shiftcl) { uint64_t s = k | 1; for (long i = 0; i < n; i++) s = (s << (i & 31)) ^ (s >> ((i + k) & 31)) ^ i; return s; }
K(branch) { uint64_t s = k; for (long i = 0; i < n; i++) { if ((s ^ i) & 4) s += i; else s ^= i * 3; s = s * 5 + 1; } return s; }
K(call) { uint64_t s = k; for (long i = 0; i < n; i++) s = leaf(s); return s; }
K(icall) { uint64_t s = k; for (long i = 0; i < n; i++) s = fps[i & 1](s); return s; }
K(mulwide) { uint64_t s = k | 1; for (long i = 0; i < n; i++) { unsigned __int128 p = (unsigned __int128)s * (i | 1); s = (uint64_t)p + (uint64_t)(p >> 64); } return s; }
K(div) { uint64_t s = k; for (long i = 0; i < n; i++) s += 1000000007ULL / ((i & 255) + 1); return s; }
// Hand-written shapes (the compiler must not reshape them).
K(decloop) { long m = n; __asm__ volatile("1: dec %0\n jne 1b" : "+r"(m) :: "cc"); return k + m; }
K(addloop) { long m = n; __asm__ volatile("1: add $-1,%0\n jne 1b" : "+r"(m) :: "cc"); return k + m; }
// If-then inside a loop whose branch is always taken: the join is a block the
// loop's superblock reaches only through a side exit.
K(ifjoin) { long m = n; uint64_t a = k, c = 1, d = 0;
	__asm__ volatile("1: cmp %2,%3\n jl 3f\n add $1,%1\n 3: dec %0\n jne 1b" : "+r"(m), "+r"(a) : "r"(c), "r"(d) : "cc"); return a; }
K(callret) { long m = n; __asm__ volatile("1: call pg_justret\n dec %0\n jne 1b" : "+r"(m) :: "cc", "memory"); return k + m; }
K(pushpop) { long m = n; uint64_t x = k; __asm__ volatile("1: push %1\n pop %1\n dec %0\n jne 1b" : "+r"(m), "+r"(x) :: "cc", "memory"); return x; }

// mb.c's shape: one function with several loops, then a call loop. Its first
// compile may not fit the JIT's buffer and be cut; before 53a3280 the cut region
// never grew again and, in ~30% of fresh VMs, the call loop left it and came
// back through chaining twice per iteration (3x slower). Bimodal: see "worst".
__attribute__((noinline)) static uint64_t k_callmain(long n, uint64_t k) {
	uint64_t s = k, t = 0;
	for (long i = 0; i < n; i++) { s = s * 6364136223846793005ULL + 1442695040888963407ULL; s ^= s >> 17; s += i; }
	t += s;
	for (long i = 0; i < n; i++) s += arr[(i * 7) & 511];
	for (long i = 0; i < n; i++) { arr[(i * 5) & 511] = s; s += i; }
	for (long i = 0; i < n; i++) s = s * 31 + buf[i & 4095];
	for (long i = 0; i < n; i++) s = (s << (i & 31)) ^ (s >> ((i + k) & 31)) ^ i;
	for (long i = 0; i < n; i++) { if ((s ^ i) & 4) s += i; else s ^= i * 3; s = s * 5 + 1; }
	t += s;
	for (long i = 0; i < 4 * n; i++) s = leaf(s);
	return s + t;
}

static const struct { const char *name; kern f; long iters; } T[] = {
	{ "alu", k_alu, 20000000 }, { "load", k_load, 40000000 }, { "store", k_store, 40000000 },
	{ "byte", k_byte, 20000000 }, { "shiftcl", k_shiftcl, 10000000 }, { "branch", k_branch, 20000000 },
	{ "call", k_call, 10000000 }, { "icall", k_icall, 10000000 }, { "mulwide", k_mulwide, 5000000 },
	{ "div", k_div, 5000000 }, { "decloop", k_decloop, 20000000 }, { "addloop", k_addloop, 40000000 },
	{ "ifjoin", k_ifjoin, 10000000 }, { "callret", k_callret, 10000000 }, { "pushpop", k_pushpop, 10000000 },
	{ "callmain", k_callmain, 5000000 },
};

int main(int argc, char **argv) {
	for (int i = 0; i < 4096; i++) buf[i] = (uint8_t)(i * 7);
	for (int i = 0; i < 512; i++) arr[i] = i;
	if (argc < 2) { for (size_t i = 0; i < sizeof T / sizeof T[0]; i++) printf("%s\n", T[i].name); return 0; }
	for (size_t i = 0; i < sizeof T / sizeof T[0]; i++) {
		if (strcmp(argv[1], T[i].name) && strcmp(argv[1], "all")) continue;
		// "xK": K times the default (the gate's structural check uses x1 and x4 to subtract warm-up).
		long n = argc > 2 ? (argv[2][0] == 'x' ? T[i].iters * atol(argv[2] + 1) : atol(argv[2])) : T[i].iters;
		T[i].f(n / 100, argc); // warm-up (and, in the guest, the JIT threshold)
		double t = now();
		uint64_t s = T[i].f(n, argc);
		printf("BENCH %s %.4f %016llx\n", T[i].name, (now() - t) / n, (unsigned long long)s);
	}
	return 0;
}
