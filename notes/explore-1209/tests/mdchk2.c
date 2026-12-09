// MUL/IMUL/DIV/IDIV r32/r64 (F7 /4../7): results, CF/OF, and #DE (SIGFPE) in a hot loop.
#include <stdio.h>
#include <stdint.h>
#include <signal.h>
#include <setjmp.h>
static uint64_t rng = 88172645463325252ULL;
static uint64_t xr(void) { rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17; return rng; }
static sigjmp_buf jb;
static void onfpe(int s) { (void)s; siglongjmp(jb, 1); }
static uint64_t sum = 0, faults = 0;
volatile uint64_t g_op;
static inline void mix(uint64_t x) { sum = (sum ^ x) * 0x100000001b3ULL; }
static uint64_t pick(void) {
	uint64_t x = xr();
	switch (xr() & 7) {
	case 0: return x & 0xff;
	case 1: return (uint64_t)(int64_t)(int32_t)x;
	case 2: return x | (1ULL << 63);
	case 3: return (xr() & 1) ? 0x8000000000000000ULL : 0xffffffffffffffffULL;
	case 4: return x & 0xffffffff;
	case 5: return (xr() & 1) ? 0x80000000ULL : 0xffffffffULL;
	default: return x;
	}
}
int main(void) {
	signal(SIGFPE, onfpe);
	for (int t = 0; t < 400000; t++) {
		volatile uint64_t a = pick(), b = pick(), d = pick();
		uint64_t ra = a, rd = d, f = 0;
		int k = t % 8;
		if (k >= 4) {
			// divisors: sometimes zero, dividend high half: mostly in range
			uint64_t bb = (xr() % 61 == 0) ? 0 : b;
			uint64_t s = xr() % 7;
			if (k == 4 && s < 5) rd = bb ? (d % bb) : 0;
			if (k == 4 && s == 5) rd = 0;
			if (k == 5 && s < 5) rd = (int64_t)a < 0 ? ~0ULL : 0;
			if (k == 6 && s < 5) rd = (uint32_t)bb ? (d % (uint32_t)bb) : 0;
			if (k == 7 && s < 5) rd = (int32_t)a < 0 ? 0xffffffffULL : 0;
			ra = a;
			if (sigsetjmp(jb, 1)) { faults++; mix(0xdead ^ (uint64_t)k); continue; }
			switch (k) {
			case 4: __asm__ volatile("divq %2" : "+a"(ra), "+d"(rd) : "r"(bb) : "cc"); break;
			case 5: __asm__ volatile("idivq %2" : "+a"(ra), "+d"(rd) : "r"(bb) : "cc"); break;
			case 6: __asm__ volatile("divl %k2" : "+a"(ra), "+d"(rd) : "r"(bb) : "cc"); break;
			case 7: __asm__ volatile("idivl %k2" : "+a"(ra), "+d"(rd) : "r"(bb) : "cc"); break;
			}
		} else {
			switch (k) {
			case 0: __asm__ volatile("mulq %3\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) : "r"(b) : "cc"); break;
			case 1: __asm__ volatile("imulq %3\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) : "r"(b) : "cc"); break;
			case 2: __asm__ volatile("mull %k3\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) : "r"(b) : "cc"); break;
			case 3: __asm__ volatile("imull %k3\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) : "r"(b) : "cc"); break;
			}
			f &= 0x801;
		}
		mix(ra); mix(rd); mix(f);
	}
	// rax as divisor/multiplier (operand = RAX/RDX itself)
	for (int t = 0; t < 100000; t++) {
		uint64_t ra = pick() | 1, rd = 0, f;
		__asm__ volatile("mulq %%rax\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) :: "cc"); mix(ra); mix(rd); mix(f & 0x801);
		rd = 0; ra |= 1;
		__asm__ volatile("divq %%rax" : "+a"(ra), "+d"(rd) :: "cc"); mix(ra); mix(rd);
		rd = 3; ra = pick();
		__asm__ volatile("imulq %%rdx\n pushfq\n pop %2" : "+a"(ra), "+d"(rd), "=r"(f) :: "cc"); mix(ra); mix(rd); mix(f & 0x801);
	}
	// memory operands: a global (RIP-relative) and a stack slot
	for (int t = 0; t < 200000; t++) {
		uint64_t ra = pick(), rd, f; g_op = pick() | 1; volatile uint64_t s_op = (pick() | 1) & ~2ULL;
		switch (t % 6) {
		case 0: __asm__ volatile("mulq %3\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) : "m"(g_op) : "cc"); break;
		case 1: __asm__ volatile("imulq %3\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) : "m"(s_op) : "cc"); break;
		case 2: __asm__ volatile("imull %3\n pushfq\n pop %2" : "+a"(ra), "=d"(rd), "=r"(f) : "m"(*(volatile uint32_t *)&g_op) : "cc"); break;
		case 3: rd = 0; f = 0; __asm__ volatile("divq %2" : "+a"(ra), "+d"(rd) : "m"(g_op) : "cc"); break;
		case 4: rd = (int64_t)ra < 0 ? ~0ULL : 0; f = 0; __asm__ volatile("idivq %2" : "+a"(ra), "+d"(rd) : "m"(s_op) : "cc"); break;
		case 5: rd = 0; f = 0; __asm__ volatile("divl %2" : "+a"(ra), "+d"(rd) : "m"(*(volatile uint32_t *)&g_op) : "cc"); break;
		}
		mix(ra); mix(rd); mix(f & 0x801);
	}
	printf("BENCH mdchk %016llx faults %llu\n", (unsigned long long)sum, (unsigned long long)faults);
	return 0;
}
