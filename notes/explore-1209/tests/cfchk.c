// CF across loop heads with lazy flags: dec/inc keep CF; adc/sbb/rcl read it.
#include <stdio.h>
#include <stdint.h>
static uint64_t rng = 88172645463325252ULL;
static uint64_t xr(void) { rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17; return rng; }
int main(void) {
	uint64_t sum = 0;
	for (int t = 0; t < 200000; t++) {
		uint64_t a = xr(), b = xr(), d = xr(), c = xr(), n = (xr() & 7) + 1, f;
		switch (t % 5) {
		case 0: __asm__ volatile("1: dec %2\n adc %3,%0\n sub %4,%1\n dec %5\n jnz 1b\n pushfq\n pop %6"
			: "+r"(a), "+r"(b), "+r"(c), "+r"(d), "+r"(a), "+r"(n), "=r"(f) :: "cc"); break;
		case 1: __asm__ volatile("1: inc %2\n sbb %3,%0\n add %3,%1\n dec %4\n jnz 1b\n pushfq\n pop %5"
			: "+r"(a), "+r"(b), "+r"(c), "+r"(d), "+r"(n), "=r"(f) :: "cc"); break;
		case 2: __asm__ volatile("1: dec %2\n rcl $1,%0\n cmp %3,%1\n dec %4\n jnz 1b\n pushfq\n pop %5"
			: "+r"(a), "+r"(b), "+r"(c), "+r"(d), "+r"(n), "=r"(f) :: "cc"); break;
		case 3: __asm__ volatile("1: dec %2\n dec %2\n adc %3,%0\n sub %3,%1\n jnz 2f\n inc %1\n 2: dec %4\n jnz 1b\n setc %b5\n pushfq\n pop %5"
			: "+r"(a), "+r"(b), "+r"(c), "+r"(d), "+r"(n), "=r"(f) :: "cc"); break;
		case 4: __asm__ volatile("stc\n 1: dec %2\n adc $0,%0\n dec %3\n jnz 1b\n pushfq\n pop %4"
			: "+r"(a), "+r"(b), "+r"(c), "+r"(n), "=r"(f) :: "cc"); break;
		}
		sum = sum * 1000003 + a + 3 * b + 5 * c + 7 * (f & 0x8d5);
	}
	printf("BENCH cfchk %016llx\n", (unsigned long long)sum);
	return 0;
}
