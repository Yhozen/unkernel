// RV64 MULH/MULHU/MULHSU: random and edge operands, checksum; plus a timed kernel.
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
static double now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1e9+t.tv_nsec;}
static uint64_t rng = 88172645463325252ULL;
static uint64_t xr(void) { rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17; return rng; }
static uint64_t pick(void) { uint64_t x = xr(); switch (xr() & 7) { case 0: return x & 0xff; case 1: return (uint64_t)(int64_t)(int32_t)x;
 case 2: return x | (1ULL << 63); case 3: return (xr() & 1) ? 0x8000000000000000ULL : ~0ULL; case 4: return x & 0xffffffff; default: return x; } }
int main(int c, char **v) {
	uint64_t sum = 0;
	for (int t = 0; t < 600000; t++) {
		uint64_t a = pick(), b = pick(), h, hu, hsu;
		h = (uint64_t)(((__int128)(int64_t)a * (__int128)(int64_t)b) >> 64); hu = (uint64_t)(((unsigned __int128)a * b) >> 64);
		hsu = (uint64_t)(((__int128)(int64_t)a * (__int128)(unsigned __int128)b) >> 64);
		sum = (sum ^ h) * 0x100000001b3ULL; sum = (sum ^ hu) * 0x100000001b3ULL; sum = (sum ^ hsu) * 0x100000001b3ULL;
		a = (uint64_t)(((unsigned __int128)a * b) >> 64); sum += a;
		b = (uint64_t)(((__int128)(int64_t)b * (__int128)(int64_t)a) >> 64); sum += b;
	}
	long n = c > 1 ? atol(v[1]) : 20000000;
	uint64_t s = 12345; double t0 = now();
	for (long i = 0; i < n; i++) s += (s ^ (uint64_t)i) / 10;
	printf("BENCH mhchk %016llx div10 %.3f ns %llu\n", (unsigned long long)sum, (now() - t0) / n, (unsigned long long)s);
}
