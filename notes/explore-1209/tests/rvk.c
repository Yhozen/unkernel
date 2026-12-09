#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
static double now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1e9+t.tv_nsec;}
__attribute__((noinline)) long justret(long x){__asm__ volatile("");return x+1;}
static long ifjoin(long n){long a=0,i=n;
 __asm__ volatile("1: andi t0,%1,3\n bnez t0,2f\n addi %0,%0,7\n2: addi %1,%1,-1\n bnez %1,1b\n":"+r"(a),"+r"(i)::"t0");return a;}
static long callk(long n){long a=0;for(long i=0;i<n;i++){a=justret(a);__asm__ volatile(""::"r"(a));}return a;}
static long loopk(long n){long i=n;__asm__ volatile("1: addi %0,%0,-1\n bnez %0,1b\n":"+r"(i));return i;}
int main(int c,char**v){const char*w=c>1?v[1]:"ifjoin";long n=c>2?atol(v[2]):100000000;
 long(*f)(long)=!strcmp(w,"call")?callk:!strcmp(w,"loop")?loopk:ifjoin;
 f(n/100);double t=now();long r=f(n);t=now()-t;printf("BENCH %s %.3f ns %ld\n",w,t/n,r);}
