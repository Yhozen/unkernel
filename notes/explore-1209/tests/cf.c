#include <stdio.h>
int main(int argc,char**argv){
  unsigned long r=0, x=argc+5; long n=3;
  __asm__ volatile("stc\n1: dec %1\n jne 1b\n setc %b0" : "+r"(r), "+r"(n) :: "cc");
  unsigned long r2=0; long m=1000000;
  __asm__ volatile("stc\n1: dec %1\n jne 1b\n setc %b0" : "+r"(r2), "+r"(m) :: "cc");
  printf("BENCH CF after stc;dec loop: %lu %lu (expect 1 1)\n", r, r2);
  (void)x; return 0;
}
