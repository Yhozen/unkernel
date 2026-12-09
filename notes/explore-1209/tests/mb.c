#include <stdio.h>
#include <stdint.h>
#include <time.h>
#include <string.h>
static double now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1e9+t.tv_nsec;}
volatile uint64_t sink;
static uint8_t buf[4096] __attribute__((aligned(64)));
static uint64_t arr[512];
__attribute__((noinline)) uint64_t leaf(uint64_t x){ return x*3+1; }
__attribute__((noinline)) uint64_t leaf2(uint64_t x){ return x^(x>>3); }
typedef uint64_t (*fp)(uint64_t);
fp fps[2]={leaf,leaf2};
#define N 20000000
#define B(name, body) if (argc<2 || !strcmp(argv[1],name)) { double t=now(); uint64_t s=1; for(long i=0;i<N;i++){ body; } sink=s; printf("BENCH %-8s %6.2f ns/it\n", name, (now()-t)/N); }
int main(int argc,char**argv){
  for(int i=0;i<4096;i++) buf[i]=i*7; for(int i=0;i<512;i++) arr[i]=i;
  unsigned k=argc+(argc>1?argv[1][0]:0); volatile int dummy=0; (void)dummy;
  B("alu",   s = s*6364136223846793005ULL + 1442695040888963407ULL; s ^= s>>17; s += i);
  B("load",  s += arr[(i*7)&511] );
  B("store", arr[(i*5)&511] = s; s+=i );
  B("byte",  s = s*31 + buf[i&4095] );
  B("shiftcl", s = (s<<(i&31)) ^ (s>>((i+k)&31)) ^ i );
  B("branch", if ((s ^ i) & 4) s += i; else s ^= i*3; s = s*5+1 );
  B("call",  s = leaf(s) );
  B("icall", s = fps[i&1](s) );
  B("adc",   { unsigned __int128 p=(unsigned __int128)s*(i|1); s = (uint64_t)p + (uint64_t)(p>>64); } );
  B("div",   s += 1000000007ULL / ((i&255)+1) );
  return 0;
}
