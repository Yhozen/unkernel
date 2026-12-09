#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <time.h>
static double now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1e9+t.tv_nsec;}
__asm__(".globl justret\njustret: ret\n");
#define N 20000000L
#define R(name, asmbody) if (argc<2||!strcmp(argv[1],name)) { double t=now(); long n=N; __asm__ volatile("1:\n" asmbody "\n dec %0\n jne 1b" : "+r"(n) :: "rax","rcx","rdx","memory","cc"); printf("BENCH %-8s %6.2f ns/it\n", name, (now()-t)/N); }
int main(int argc,char**argv){
  R("empty", "");
  R("emptyadd", "add $-1,%%rcx");
  R("cmpjl", "cmp %%rcx,%%rdx\n jl 3f\n 3:");
  R("ifskip", "cmp %%rcx,%%rdx\n jl 3f\n add $1,%%rax\n 3:");
  R("ifskip2", "cmp %%rcx,%%rdx\n jl 3f\n add $1,%%rax\n 3:\n add $-1,%%rcx");
  R("pushpop", "push %%rax\n pop %%rcx");
  R("ldstk", "mov 8(%%rsp),%%rax");
  R("ststk", "mov %%rax,-8(%%rsp)");
  R("callret", "call justret");
  R("call2", "call justret\n call justret");
  R("jmpind", "lea 2f(%%rip),%%rax\n jmp *%%rax\n 2:");
  R("addmem", "addq $1,-16(%%rsp)");
  return 0;
}
