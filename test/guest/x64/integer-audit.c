// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Jeremy Su
#include <stdint.h>
#include <stdio.h>

#ifdef __x86_64__
#define SAVE_FLAGS "pushfq; popq %1"
#define STACK_DOWN "lea -128(%%rsp),%%rsp; "
#define STACK_UP "; lea 128(%%rsp),%%rsp"
#define BIT_CARRY "btq $0,%3; "
#define SENTINEL UINT64_C(0x9abcdeffedcba900)
#else
#define SAVE_FLAGS "pushfl; popl %1"
#define STACK_DOWN ""
#define STACK_UP ""
#define BIT_CARRY "btl $0,%3; "
#define SENTINEL UINT32_C(0xedcba900)
#endif
static uint8_t source8;
static uint64_t count;
struct result { uintptr_t value,flags; };
typedef struct result (*byte_op)(uintptr_t,uint8_t,uintptr_t);
#define BYTE(name,insn,mask) \
static struct result name##_r(uintptr_t a,uint8_t b,uintptr_t carry){ \
    uintptr_t flags; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " %b2,%b0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "q"(b),"r"(carry) : "cc","memory"); \
    return (struct result){a,flags & mask}; \
} \
static struct result name##_m(uintptr_t a,uint8_t b,uintptr_t carry){ \
    uintptr_t flags; source8=b; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " %2,%b0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "m"(source8),"r"(carry) : "cc","memory"); \
    return (struct result){a,flags & mask}; \
} \
static struct result name##_d(uintptr_t a,uint8_t b,uintptr_t carry){ \
    uintptr_t flags; source8=a; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " %b2,%0; " SAVE_FLAGS STACK_UP \
        : "+m"(source8),"=&r"(flags) : "q"(b),"r"(carry) : "cc","memory"); \
    return (struct result){(a & ~(uintptr_t)255) | source8,flags & mask}; \
} \
static struct result name##_i(uintptr_t a,uint8_t b,uintptr_t carry){ \
    uintptr_t flags; source8=a; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " $-127,%0; " SAVE_FLAGS STACK_UP \
        : "+m"(source8),"=&r"(flags) : "q"(b),"r"(carry) : "cc","memory"); \
    return (struct result){(a & ~(uintptr_t)255) | source8,flags & mask}; \
}
BYTE(add,"addb",0x8d5) BYTE(adc,"adcb",0x8d5) BYTE(sub,"subb",0x8d5) BYTE(sbb,"sbbb",0x8d5)
BYTE(cmp,"cmpb",0x8d5) BYTE(and,"andb",0x8c5) BYTE(or,"orb",0x8c5) BYTE(xor,"xorb",0x8c5) BYTE(test,"testb",0x8c5)

static uint64_t mix(uint64_t hash,uint64_t value){return (hash ^ value)*UINT64_C(0x100000001b3);}
static const struct {const char *name;byte_op fn;} cases[]={
#define ENTRY(name) {#name "/r",name##_r},{#name "/m",name##_m},{#name "/d",name##_d},{#name "/i",name##_i},
    ENTRY(add) ENTRY(adc) ENTRY(sub) ENTRY(sbb) ENTRY(cmp) ENTRY(and) ENTRY(or) ENTRY(xor) ENTRY(test)
#undef ENTRY
};

static uintptr_t wide_source;
typedef struct result (*wide_op)(uintptr_t,uintptr_t,uintptr_t);
#define WIDE(name,insn,mod,imm,mask) \
static struct result name##_r(uintptr_t a,uintptr_t b,uintptr_t carry){ \
    uintptr_t flags; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " %" mod "2,%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "r"(b),"r"(carry) : "cc","memory"); \
    return (struct result){a,flags & mask}; \
} \
static struct result name##_m(uintptr_t a,uintptr_t b,uintptr_t carry){ \
    uintptr_t flags; wide_source=b; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " %2,%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "m"(wide_source),"r"(carry) : "cc","memory"); \
    return (struct result){a,flags & mask}; \
} \
static struct result name##_d(uintptr_t a,uintptr_t b,uintptr_t carry){ \
    uintptr_t flags; wide_source=a; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " %" mod "2,%0; " SAVE_FLAGS STACK_UP \
        : "+m"(wide_source),"=&r"(flags) : "r"(b),"r"(carry) : "cc","memory"); \
    return (struct result){wide_source,flags & mask}; \
} \
static struct result name##_i(uintptr_t a,uintptr_t b,uintptr_t carry){ \
    uintptr_t flags; wide_source=a; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " $" imm ",%0; " SAVE_FLAGS STACK_UP \
        : "+m"(wide_source),"=&r"(flags) : "r"(b),"r"(carry) : "cc","memory"); \
    return (struct result){wide_source,flags & mask}; \
} \
static struct result name##_s(uintptr_t a,uintptr_t b,uintptr_t carry){ \
    uintptr_t flags; wide_source=a; \
    __asm__ volatile(STACK_DOWN BIT_CARRY insn " $-127,%0; " SAVE_FLAGS STACK_UP \
        : "+m"(wide_source),"=&r"(flags) : "r"(b),"r"(carry) : "cc","memory"); \
    return (struct result){wide_source,flags & mask}; \
}
#define WIDTH(suf,mod,imm) \
WIDE(add##suf,"add" #suf,mod,imm,0x8d5) WIDE(adc##suf,"adc" #suf,mod,imm,0x8d5) \
WIDE(sub##suf,"sub" #suf,mod,imm,0x8d5) WIDE(sbb##suf,"sbb" #suf,mod,imm,0x8d5) \
WIDE(cmp##suf,"cmp" #suf,mod,imm,0x8d5) WIDE(and##suf,"and" #suf,mod,imm,0x8c5) \
WIDE(or##suf,"or" #suf,mod,imm,0x8c5) WIDE(xor##suf,"xor" #suf,mod,imm,0x8c5) WIDE(test##suf,"test" #suf,mod,imm,0x8c5)
WIDTH(w,"w","0x1234") WIDTH(l,"k","0x7f001234")
#ifdef __x86_64__
WIDTH(q,"q","0x7f001234")
#define SET_FLAGS "pushq %3; popfq; "
#else
#define SET_FLAGS "pushl %3; popfl; "
#endif
static union {uint8_t b;uint16_t w;uint32_t l;uint64_t q;} move_slot;
struct move_result {uintptr_t reg,flags;uint64_t memory;};
typedef struct move_result (*move_op)(uintptr_t,uintptr_t,uintptr_t);
#define MOVE_RESULT(a,f) (struct move_result){a,f & 0x8d5,move_slot.q}
#define MOVE_WIDTH(name,field,insn,mod,srcmod,imm) \
static struct move_result mov##name##_r(uintptr_t a,uintptr_t b,uintptr_t initial){ \
    uintptr_t flags;move_slot.q=UINT64_C(0x9abcdeffedcba987) ^ b; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " %" srcmod "2,%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "c"(b),"r"(initial) : "cc","memory"); \
    return MOVE_RESULT(a,flags); \
} \
static struct move_result mov##name##_m(uintptr_t a,uintptr_t b,uintptr_t initial){ \
    uintptr_t flags;move_slot.q=UINT64_C(0x9abcdeffedcba987) ^ b; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " %2,%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "m"(move_slot.field),"r"(initial) : "cc","memory"); \
    return MOVE_RESULT(a,flags); \
} \
static struct move_result mov##name##_d(uintptr_t a,uintptr_t b,uintptr_t initial){ \
    uintptr_t flags;move_slot.q=UINT64_C(0x9abcdeffedcba987) ^ b; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " %" mod "0,%2; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags),"+m"(move_slot.field) : "r"(initial) : "cc","memory"); \
    return MOVE_RESULT(a,flags); \
} \
static struct move_result mov##name##_i(uintptr_t a,uintptr_t b,uintptr_t initial){ \
    uintptr_t flags;move_slot.q=UINT64_C(0x9abcdeffedcba987) ^ b; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " $" imm ",%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "r"(b),"r"(initial) : "cc","memory"); \
    return MOVE_RESULT(a,flags); \
} \
static struct move_result mov##name##_im(uintptr_t a,uintptr_t b,uintptr_t initial){ \
    uintptr_t flags;move_slot.q=UINT64_C(0x9abcdeffedcba987) ^ b; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " $" imm ",%2; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags),"+m"(move_slot.field) : "r"(initial) : "cc","memory"); \
    return MOVE_RESULT(a,flags); \
}
MOVE_WIDTH(b,b,"movb","b","b","-127")
MOVE_WIDTH(h,b,"movb","h","b","-127")
MOVE_WIDTH(w,w,"movw","w","w","0x8001")
MOVE_WIDTH(l,l,"movl","k","k","0x80000001")
#ifdef __x86_64__
MOVE_WIDTH(q,q,"movq","","","-2147483648")
#endif
static const struct {const char *name;move_op fn;} move_cases[]={
#define MOVE_ENTRIES(suf) {"mov" #suf "/r",mov##suf##_r},{"mov" #suf "/m",mov##suf##_m},{"mov" #suf "/d",mov##suf##_d},{"mov" #suf "/i",mov##suf##_i},{"mov" #suf "/im",mov##suf##_im},
    MOVE_ENTRIES(b) MOVE_ENTRIES(h) MOVE_ENTRIES(w) MOVE_ENTRIES(l)
#ifdef __x86_64__
    MOVE_ENTRIES(q)
#endif
};
static void move_audit(void){
    static const uintptr_t edges[]={0,1,0x7f,0x80,0xff,0x7fff,0x8000,0xffff,0x7fffffff,(uintptr_t)0x80000000,(uintptr_t)-1};
    uint64_t random=UINT64_C(0x3141592653589793),total=0;
    for(unsigned c=0;c<sizeof(move_cases)/sizeof(move_cases[0]);c++){
        uint64_t hash=UINT64_C(0xcbf29ce484222325);
        for(unsigned i=0;i<4096;i++)for(unsigned f=0;f<2;f++){
            random=random*UINT64_C(6364136223846793005)+1;
            uintptr_t a=i<sizeof(edges)/sizeof(edges[0])?edges[i]:(uintptr_t)random;
            random=random*UINT64_C(6364136223846793005)+1;
            uintptr_t b=i<sizeof(edges)/sizeof(edges[0])?edges[sizeof(edges)/sizeof(edges[0])-i-1]:(uintptr_t)random;
            const struct move_result r=move_cases[c].fn(a,b,f?0xad7:0x202);
            hash=mix(mix(mix(hash,r.reg),r.memory),r.flags);total++;
        }
        printf("integer-mov: %s cases=8192 digest=%016llx\n",move_cases[c].name,(unsigned long long)hash);
    }
    printf("integer-mov: total=%llu\n",(unsigned long long)total);
}
#define SHIFT(name,insn,mod) \
static struct result name(uintptr_t a,uintptr_t count,uintptr_t initial){ \
    uintptr_t flags; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " %%cl,%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "c"(count),"r"(initial) : "cc","memory"); \
    return (struct result){a,flags}; \
}
#define SHIFTS(suf,mod) \
SHIFT(shl##suf,"shl" #suf,mod) SHIFT(shr##suf,"shr" #suf,mod) SHIFT(sar##suf,"sar" #suf,mod) \
SHIFT(rol##suf,"rol" #suf,mod) SHIFT(ror##suf,"ror" #suf,mod) SHIFT(rcl##suf,"rcl" #suf,mod) SHIFT(rcr##suf,"rcr" #suf,mod)
SHIFTS(b,"b") SHIFTS(w,"w") SHIFTS(l,"k")
SHIFT(shlh,"shlb","h") SHIFT(shrh,"shrb","h") SHIFT(sarh,"sarb","h")
SHIFT(rolh,"rolb","h") SHIFT(rorh,"rorb","h") SHIFT(rclh,"rclb","h") SHIFT(rcrh,"rcrb","h")
#ifdef __x86_64__
SHIFTS(q,"q")
#endif
static const struct {const char *name;wide_op fn;unsigned bits;} wide_cases[]={
#define ENTRY(name,bits) {#name "/r",name##_r,bits},{#name "/m",name##_m,bits},{#name "/d",name##_d,bits},{#name "/i",name##_i,bits},{#name "/s",name##_s,bits},
#define ENTRIES(suf,bits) ENTRY(add##suf,bits) ENTRY(adc##suf,bits) ENTRY(sub##suf,bits) ENTRY(sbb##suf,bits) ENTRY(cmp##suf,bits) ENTRY(and##suf,bits) ENTRY(or##suf,bits) ENTRY(xor##suf,bits) ENTRY(test##suf,bits)
    ENTRIES(w,16) ENTRIES(l,32)
#ifdef __x86_64__
    ENTRIES(q,64)
#endif
#undef ENTRY
};
static const struct {const char *name;wide_op fn;unsigned bits,kind,high;} shift_cases[]={
#define SHIFT_ENTRIES(suf,bits,high) {"shl" #suf,shl##suf,bits,0,high},{"shr" #suf,shr##suf,bits,1,high},{"sar" #suf,sar##suf,bits,2,high},{"rol" #suf,rol##suf,bits,3,high},{"ror" #suf,ror##suf,bits,4,high},{"rcl" #suf,rcl##suf,bits,5,high},{"rcr" #suf,rcr##suf,bits,6,high},
    SHIFT_ENTRIES(b,8,0) SHIFT_ENTRIES(h,8,1) SHIFT_ENTRIES(w,16,0) SHIFT_ENTRIES(l,32,0)
#ifdef __x86_64__
    SHIFT_ENTRIES(q,64,0)
#endif
};
static uint64_t wide_count,shift_count;
static void wider_audit(void){
    const uint64_t values[]={0,1,2,3,0x7f,0x80,0xff,0x100,0x7fff,0x8000,0xffff,0x10000,
        0x7fffffff,0x80000000,0xffffffff,UINT64_C(0x100000000),UINT64_C(0x7fffffffffffffff),
        UINT64_C(0x8000000000000000),UINT64_MAX,UINT64_C(0x5555555555555555),UINT64_C(0xaaaaaaaaaaaaaaaa)};
    const unsigned n=sizeof(values)/sizeof(values[0]);
    for(unsigned i=0;i<sizeof(wide_cases)/sizeof(wide_cases[0]);i++){
        uint64_t hash=UINT64_C(0xcbf29ce484222325),random=UINT64_C(0x123456789abcdef);
        for(unsigned j=0;j<4096;j++)for(unsigned carry=0;carry<2;carry++){
            uint64_t a,b;
            if(j<n*n){a=values[j/n];b=values[j%n];}
            else{random=random*UINT64_C(6364136223846793005)+1;a=random;random=random*UINT64_C(6364136223846793005)+1;b=random;}
            if(wide_cases[i].bits==16)a=(SENTINEL & ~(uintptr_t)0xffff)|(a & 0xffff);
            const struct result r=wide_cases[i].fn(a,b,carry);
            hash=mix(mix(hash,r.value),r.flags);wide_count++;
        }
        printf("integer-wide: %s cases=8192 digest=%016llx\n",wide_cases[i].name,(unsigned long long)hash);
    }
    for(unsigned i=0;i<sizeof(shift_cases)/sizeof(shift_cases[0]);i++){
        uint64_t hash=UINT64_C(0xcbf29ce484222325);
        const unsigned bits=shift_cases[i].bits,kind=shift_cases[i].kind;
        for(unsigned j=0;j<n;j++)for(unsigned raw=0;raw<256;raw++)for(unsigned carry=0;carry<2;carry++){
            uintptr_t a=values[j];if(bits==16)a=(SENTINEL & ~(uintptr_t)0xffff)|(a & 0xffff);
            if(bits==8){unsigned shift=shift_cases[i].high?8:0;a=(SENTINEL & ~((uintptr_t)255<<shift))|((a & 255)<<shift);}
            const unsigned cnt=raw & (bits==64?63:31);
            uintptr_t defined;
            if(!cnt)defined=0x8d5;
            else if(kind<3)defined=0xc4 | ((kind==2 || cnt<bits)?1:0) | (cnt==1?0x800:0);
            else defined=0xd5 | (cnt==1?0x800:0);
            const struct result r=shift_cases[i].fn(a,raw,0x246 | carry);
            hash=mix(mix(hash,r.value),r.flags & defined);shift_count++;
        }
        printf("integer-shift: %s cases=%u digest=%016llx\n",shift_cases[i].name,n*512,(unsigned long long)hash);
    }
    printf("integer-wide: total=%llu shifts=%llu\n",(unsigned long long)wide_count,(unsigned long long)shift_count);
}

// Bit scans, BT and BZHI between registers, with the flags they define
// (BSF/BSR: ZF; BT: CF; BZHI: CF, ZF, SF, OF). A 32-bit scan of zero
// leaves its destination undefined above bit 31: only the low half counts.
#define BITOP(name,insn,mod,mask) \
static struct result name(uintptr_t a,uintptr_t b,uintptr_t initial){ \
    uintptr_t flags; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " %" mod "2,%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "c"(b),"r"(initial) : "cc","memory"); \
    return (struct result){a,flags & mask}; \
}
#define BITOP3(name,insn,mod,mask) \
static struct result name(uintptr_t a,uintptr_t b,uintptr_t initial){ \
    uintptr_t flags; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn " %" mod "0,%" mod "2,%" mod "0; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags) : "c"(b),"r"(initial) : "cc","memory"); \
    return (struct result){a,flags & mask}; \
}
BITOP(bsfl,"bsfl","k",0x40) BITOP(bsrl,"bsrl","k",0x40) BITOP(btl,"btl","k",0x1) BITOP3(bzhil,"bzhil","k",0x8c1)
#ifdef __x86_64__
BITOP(bsfq,"bsfq","q",0x40) BITOP(bsrq,"bsrq","q",0x40) BITOP(btq,"btq","q",0x1) BITOP3(bzhiq,"bzhiq","q",0x8c1)
#endif
static const struct {const char *name;wide_op fn;unsigned bits;} bit_cases[]={
    {"bsfl",bsfl,32},{"bsrl",bsrl,32},{"btl",btl,32},{"bzhil",bzhil,32},
#ifdef __x86_64__
    {"bsfq",bsfq,64},{"bsrq",bsrq,64},{"btq",btq,64},{"bzhiq",bzhiq,64},
#endif
};
static void bit_audit(void){
    const uint64_t values[]={0,1,2,3,31,32,33,63,64,65,0x7f,0x80,0xff,0x100,0x8000,0x10000,
        0x7fffffff,0x80000000,0xffffffff,UINT64_C(0x100000000),UINT64_C(0x8000000000000000),UINT64_MAX,UINT64_C(0x5555555555555555)};
    const unsigned n=sizeof(values)/sizeof(values[0]);
    uint64_t total=0;
    for(unsigned i=0;i<sizeof(bit_cases)/sizeof(bit_cases[0]);i++){
        uint64_t hash=UINT64_C(0xcbf29ce484222325),random=UINT64_C(0x2718281828459045);
        for(unsigned j=0;j<2048;j++)for(unsigned f=0;f<2;f++){
            uint64_t a,b;
            if(j<n*n){a=values[j/n];b=values[j%n];}
            else{random=random*UINT64_C(6364136223846793005)+1;a=random;random=random*UINT64_C(6364136223846793005)+1;b=random>>(random & 63);}
            struct result r=bit_cases[i].fn((uintptr_t)a,(uintptr_t)b,f?0xad7:0x202);
            if(bit_cases[i].bits==32)r.value&=0xffffffff;
            hash=mix(mix(hash,r.value),r.flags);total++;
        }
        printf("integer-bit: %s cases=4096 digest=%016llx\n",bit_cases[i].name,(unsigned long long)hash);
    }
    printf("integer-bit: total=%llu\n",(unsigned long long)total);
}

#ifdef __x86_64__
// Instructions the decoded tier runs as helper ops (opexec.execHelper), with
// register and memory operands: the registers, memory and defined flags after.
static union {uint64_t q[8];uint8_t b[64];} helper_mem __attribute__((aligned(32)));
struct helper_result {uint64_t rax,rdx,mem,flags;};
typedef struct helper_result (*helper_op)(uint64_t,uint64_t,uint64_t,uint64_t);
#define HELPER(name,insn,mask,...) \
static struct helper_result name(uint64_t a,uint64_t d,uint64_t b,uint64_t initial){ \
    uint64_t flags;helper_mem.q[0]=b;helper_mem.q[1]=b^d;helper_mem.q[2]=~b;helper_mem.q[3]=d*3;helper_mem.q[4]=a; \
    __asm__ volatile(STACK_DOWN SET_FLAGS insn "; " SAVE_FLAGS STACK_UP \
        : "+a"(a),"=&r"(flags),"+d"(d) : "r"(initial),"c"(b),"S"(&helper_mem) : "cc","memory","r8" __VA_ARGS__); \
    return (struct helper_result){a,d,helper_mem.q[0],flags & mask}; \
}
HELPER(mull_r,"mull %%ecx",0x801) HELPER(mulq_r,"mulq %%rcx",0x801) HELPER(mull_m,"mull (%%rsi)",0x801) HELPER(mulq_m,"mulq (%%rsi)",0x801)
HELPER(imull_r,"imull %%ecx",0x801) HELPER(imulq_m,"imulq (%%rsi)",0x801)
HELPER(divl_r,"divl %%ecx",0) HELPER(divq_r,"divq %%rcx",0) HELPER(divl_m,"divl (%%rsi)",0) HELPER(divq_m,"divq (%%rsi)",0)
HELPER(idivl_m,"idivl (%%rsi)",0) HELPER(idivq_r,"idivq %%rcx",0)
HELPER(cmpxchgl,"cmpxchgl %%edx,(%%rsi)",0x8d5) HELPER(cmpxchgq,"cmpxchgq %%rdx,(%%rsi)",0x8d5)
HELPER(lock_cmpxchgl,"lock cmpxchgl %%edx,(%%rsi)",0x8d5) HELPER(lock_cmpxchgq,"lock cmpxchgq %%rdx,(%%rsi)",0x8d5)
HELPER(xchgl,"xchgl %%eax,(%%rsi)",0x8d5) HELPER(xchgq,"xchgq %%rax,8(%%rsi)",0x8d5)
HELPER(push_i,"pushq $-100; pushq $0x12345678; popq %%rax; popq %%rdx",0x8d5)
HELPER(push_m,"pushq 8(%%rsi); popq %%rax",0x8d5)
HELPER(movbel,"movbel (%%rsi),%%eax",0x8d5) HELPER(movbeq,"movbeq 4(%%rsi),%%rax",0x8d5)
HELPER(setcc_m,"setb (%%rsi); setz 1(%%rsi); setl 2(%%rsi); setbe 3(%%rsi); setnp 4(%%rsi); setns 5(%%rsi); setg 6(%%rsi); setno 7(%%rsi)",0x8d5)
#define VLOAD "vmovq %%rax,%%xmm1; vpinsrq $1,%%rdx,%%xmm1,%%xmm1; vinserti128 $1,%%xmm1,%%ymm1,%%ymm1; "
#define VSTORE "; vmovq %%xmm0,%%rax; vpextrq $1,%%xmm0,%%rdx; vextracti128 $1,%%ymm0,%%xmm0; vmovq %%xmm0,%%r8; xorq %%r8,%%rax; vpextrq $1,%%xmm0,%%r8; xorq %%r8,%%rdx; vzeroupper"
HELPER(vpcmpeqb_x,VLOAD "vpcmpeqb (%%rsi),%%xmm1,%%xmm0" VSTORE,0,,"xmm0","xmm1")
HELPER(vpcmpeqb_y,VLOAD "vpcmpeqb (%%rsi),%%ymm1,%%ymm0" VSTORE,0,,"xmm0","xmm1")
HELPER(vpminub_y,VLOAD "vpminub 1(%%rsi),%%ymm1,%%ymm0" VSTORE,0,,"xmm0","xmm1")
HELPER(vpsubusb_x,VLOAD "vpsubusb (%%rsi),%%xmm1,%%xmm0" VSTORE,0,,"xmm0","xmm1")
HELPER(pcmpeqb_m,VLOAD "vmovdqa %%xmm1,%%xmm0; pcmpeqb (%%rsi),%%xmm0" VSTORE,0,,"xmm0","xmm1")
HELPER(pminub_m,VLOAD "vmovdqa %%xmm1,%%xmm0; pminub 16(%%rsi),%%xmm0" VSTORE,0,,"xmm0","xmm1")
HELPER(movhps_m,VLOAD "vmovdqa %%ymm1,%%ymm0; movhps 4(%%rsi),%%xmm0" VSTORE,0,,"xmm0","xmm1")
HELPER(movlps_m,VLOAD "vmovdqa %%ymm1,%%ymm0; movlps 2(%%rsi),%%xmm0" VSTORE,0,,"xmm0","xmm1")
HELPER(movhpd_m,VLOAD "vmovdqa %%ymm1,%%ymm0; movhpd 8(%%rsi),%%xmm0" VSTORE,0,,"xmm0","xmm1")
HELPER(movlpd_m,VLOAD "vmovdqa %%ymm1,%%ymm0; movlpd (%%rsi),%%xmm0" VSTORE,0,,"xmm0","xmm1")
static const struct {const char *name;helper_op fn;unsigned kind;} helper_cases[]={
    {"mull/r",mull_r,0},{"mulq/r",mulq_r,0},{"mull/m",mull_m,0},{"mulq/m",mulq_m,0},{"imull/r",imull_r,0},{"imulq/m",imulq_m,0},
    {"divl/r",divl_r,1},{"divq/r",divq_r,2},{"divl/m",divl_m,1},{"divq/m",divq_m,2},{"idivl/m",idivl_m,3},{"idivq/r",idivq_r,4},
    {"cmpxchgl",cmpxchgl,5},{"cmpxchgq",cmpxchgq,5},{"lock-cmpxchgl",lock_cmpxchgl,5},{"lock-cmpxchgq",lock_cmpxchgq,5},
    {"xchgl",xchgl,0},{"xchgq",xchgq,0},{"push-imm",push_i,0},{"push-mem",push_m,0},{"movbel",movbel,0},{"movbeq",movbeq,0},{"setcc-mem",setcc_m,0},
    {"vpcmpeqb/x",vpcmpeqb_x,6},{"vpcmpeqb/y",vpcmpeqb_y,6},{"vpminub/y",vpminub_y,0},{"vpsubusb/x",vpsubusb_x,0},
    {"pcmpeqb/m",pcmpeqb_m,6},{"pminub/m",pminub_m,0},{"movhps",movhps_m,0},{"movlps",movlps_m,0},{"movhpd",movhpd_m,0},{"movlpd",movlpd_m,0},
};
static void helper_audit(void){
    const uint64_t values[]={0,1,2,0x7f,0x80,0xff,0xffff,0x7fffffff,0x80000000,0xffffffff,UINT64_C(0x100000000),
        UINT64_C(0x7fffffffffffffff),UINT64_C(0x8000000000000000),UINT64_MAX,UINT64_C(0x5555555555555555),UINT64_C(0x0123456789abcdef)};
    const unsigned n=sizeof(values)/sizeof(values[0]);
    uint64_t total=0;
    for(unsigned i=0;i<sizeof(helper_cases)/sizeof(helper_cases[0]);i++){
        uint64_t hash=UINT64_C(0xcbf29ce484222325),random=UINT64_C(0x1415926535897932);
        const unsigned kind=helper_cases[i].kind;
        for(unsigned j=0;j<2048;j++)for(unsigned f=0;f<2;f++){
            uint64_t a,b,d;
            random=random*UINT64_C(6364136223846793005)+1;d=random;
            if(j<n*n){a=values[j/n];b=values[j%n];}
            else{random=random*UINT64_C(6364136223846793005)+1;a=random;random=random*UINT64_C(6364136223846793005)+1;b=random>>(random & 63);}
            // (no #DE: a quotient that fits, a divisor that is not zero)
            if(kind==1){b=(uint32_t)b|1;d=(uint32_t)d%(uint32_t)b;}
            if(kind==2){b|=1;d%=b;}
            if(kind==3){b=((uint32_t)b&0x7ffffffe)|2;a=(uint32_t)a;d=(a>>31)?0xffffffff:0;}
            if(kind==4){b=(b&INT64_MAX)|2;d=((int64_t)a<0)?UINT64_MAX:0;}
            if(kind==5&&(j&1))b=a;
            if(kind==6&&(j&1)){d=a;b=a^(d&0xff00ff0000ff00ff);}
            const struct helper_result r=helper_cases[i].fn(a,d,b,f?0xad7:0x202);
            hash=mix(mix(mix(mix(hash,r.rax),r.rdx),r.mem),r.flags);total++;
        }
        printf("integer-helper: %s cases=4096 digest=%016llx\n",helper_cases[i].name,(unsigned long long)hash);
    }
    printf("integer-helper: total=%llu\n",(unsigned long long)total);
}
#endif

int main(void){
    for(unsigned i=0;i<sizeof(cases)/sizeof(cases[0]);i++){
        uint64_t hash=UINT64_C(0xcbf29ce484222325);
        for(unsigned a=0;a<256;a++)for(unsigned b=0;b<256;b++)for(unsigned carry=0;carry<2;carry++){
            const struct result r=cases[i].fn((uintptr_t)SENTINEL | a,(uint8_t)b,carry);
            hash=mix(mix(hash,r.value),r.flags);count++;
        }
        printf("integer-byte: %s cases=131072 digest=%016llx\n",cases[i].name,(unsigned long long)hash);
    }
    printf("integer-byte: total=%llu\n",(unsigned long long)count);
    wider_audit();
    move_audit();
    bit_audit();
#ifdef __x86_64__
    helper_audit();
#endif
    return 0;
}
