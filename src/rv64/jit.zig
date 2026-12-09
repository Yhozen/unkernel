// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gabriel Perez <gabriel@garox.org>
//! The riscv64 JIT: the ISA hooks of the ISA-neutral core
//! (src/emu/jitcore.zig; this file is its hook namespace `I`,
//! `C = jc.Jit(@This())`), translating the decoded ops of exec.zig.
//!
//! Translated: the integer ALU ops (RV64IM; MULH* and the B/K extensions
//! are handed back), integer loads and stores (data-TLB fast path inline,
//! a miss hands the op back before it runs, as on A64), every branch kind
//! (side exits, conditional terminators, followed and plain JAL, JALR,
//! goto). Everything else (FP, MULH*, B/K, generic, straddle) becomes a
//! call of exec.jitOp through the kernel's function table where the host
//! offers it (jitcore.zig, cap_table), else it is handed back to the
//! interpreter (run.zig), which finishes the pass.
//!
//! Block keys carry kwemu.rv64_key (bit 62) and so does every pc the
//! compiled code compares or leaves with (branch targets, l_npc, member
//! pcs); `storePc` strips it on the way out to regs.pc. Registers live in
//! i64 locals; x0 reads as 0 and writes to it (op rd 32, exec.zig) are
//! dropped. RISC-V has no flags, so `sync` has nothing to do.

const std = @import("std");
const exec = @import("exec.zig");
const kwemu = @import("../emu/kwemu.zig");
const jc = @import("../emu/jitcore.zig");
const Cpu = kwemu.Cpu;
const Block = kwemu.Block;
const Region = jc.Region;
const H = exec.H;
const W = jc.W;

pub const Op = exec.Op;
pub const C = jc.Jit(@This());
pub const Emit = C.Emit;

/// Compressed instructions: blocks start at any 2-byte boundary.
pub const page_step: u64 = 2;
/// The block cache's riscv64 sets (kwemu.Cpu.lookupIn).
pub const rv64_blocks = true;
const tag = kwemu.rv64_key;

/// x1..x31 (bits 1..31) read and written.
pub const Use = struct {
    read: u32 = 0,
    write: u32 = 0,

    pub fn add(u: *Use, x: Use) void {
        u.read |= x.read;
        u.write |= x.write;
    }
};

pub const EmitExt = struct {
    locals_at: usize = 0,
};

// ---- locals ---------------------------------------------------------------------

pub const l_npc: u32 = 4;
pub const l_code: u32 = 5;
pub const l_va: u32 = 6;
pub const l_e: u32 = 7;
pub const l_region: u32 = 8;
const l_t: u32 = l_region + jc.n_region_locals; // scratch
const l_xbase: u32 = l_t + 2; // x[r] in l_xbase + r (r = 1..31)

comptime {
    std.debug.assert(l_npc == jc.l_jl + 1);
}

inline fn local(r: u8) u32 {
    return l_xbase + r;
}
inline fn bit(r: u8) u32 {
    return if (r == 0 or r >= 32) 0 else @as(u32, 1) << @intCast(r);
}
fn rd_(r: u8) Use {
    return .{ .read = bit(r) };
}

/// Push x[r] (x0: 0).
fn get(e: *Emit, r: u8) void {
    if (r == 0) e.k64(0) else e.get(local(r));
}
/// Pop into x[r] (rd 32 is x0: dropped).
fn set(e: *Emit, r: u8) void {
    if (r == 0 or r >= 32) e.op(W.drop) else e.set(local(r));
}

// ---- what is translated -----------------------------------------------------------

pub fn supported(o: Op) bool {
    return native(o) or (jc.table_ok and !branchKind(o.h));
}

fn branchKind(h: H) bool {
    return switch (h) {
        .beq_x, .bne_x, .blt_x, .bge_x, .bltu_x, .bgeu_x, .jal_c, .beq, .bne, .blt, .bge, .bltu, .bgeu, .jal, .jalr, .goto => true,
        else => false,
    };
}

/// Translated inline (else a call of exec.jitOp).
fn native(o: Op) bool {
    return switch (o.h) {
        .addi, .addiw, .andi, .ori, .xori, .slti, .sltiu, .slli, .srli, .srai, .slliw, .srliw, .sraiw, .li, .nop => true,
        .add, .sub, .and_, .or_, .xor_, .sll, .srl, .sra, .slt, .sltu, .addw, .subw, .sllw, .srlw, .sraw => true,
        .mul, .mulw, .div, .divu, .rem, .remu, .divw, .divuw, .remw, .remuw => true,
        .mulh, .mulhu, .mulhsu => true,
        .lb, .lh, .lw, .ld, .lbu, .lhu, .lwu, .sb, .sh, .sw, .sd => true,
        .beq_x, .bne_x, .blt_x, .bge_x, .bltu_x, .bgeu_x, .jal_c, .beq, .bne, .blt, .bge, .bltu, .bgeu, .jal, .jalr, .goto => true,
        else => false,
    };
}

pub fn usage(o: Op) Use {
    return switch (o.h) {
        .addi, .addiw, .andi, .ori, .xori, .slti, .sltiu, .slli, .srli, .srai, .slliw, .srliw, .sraiw => .{ .read = bit(o.rs1), .write = bit(o.rd) },
        .li, .jal_c, .jal => .{ .write = bit(o.rd) },
        .nop, .goto => .{},
        .add, .sub, .and_, .or_, .xor_, .sll, .srl, .sra, .slt, .sltu, .addw, .subw, .sllw, .srlw, .sraw, .mul, .mulw, .div, .divu, .rem, .remu, .divw, .divuw, .remw, .remuw, .mulh, .mulhu, .mulhsu => .{ .read = bit(o.rs1) | bit(o.rs2), .write = bit(o.rd) },
        .lb, .lh, .lw, .ld, .lbu, .lhu, .lwu => .{ .read = bit(o.rs1), .write = bit(o.rd) },
        .sb, .sh, .sw, .sd => .{ .read = bit(o.rs1) | bit(o.rs2) },
        .beq_x, .bne_x, .blt_x, .bge_x, .bltu_x, .bgeu_x, .beq, .bne, .blt, .bge, .bltu, .bgeu => .{ .read = bit(o.rs1) | bit(o.rs2) },
        .jalr => .{ .read = bit(o.rs1), .write = bit(o.rd) },
        else => .{},
    };
}

pub fn blockUse(o: []const Op) Use {
    var u: Use = .{};
    for (o) |x| u.add(usage(x));
    return u;
}

// ---- emission ----------------------------------------------------------------------

/// Sign-extend the low 32 bits of the i64 on the stack.
fn sx32(e: *Emit) void {
    e.op(W.i32_wrap);
    e.op(W.i64_ext_s);
}

fn binop(e: *Emit, opc: u8) void {
    e.op(opc);
}

/// a = x[rs1] (i64), b = x[rs2] or imm, for the 32-bit forms as i32.
fn w32(e: *Emit, r: u8) void {
    get(e, r);
    e.op(W.i32_wrap);
}

/// x[r] & 0xffff_ffff or x[r] >> 32.
fn half(e: *Emit, r: u8, high: bool) void {
    get(e, r);
    if (high) {
        e.k64(32);
        e.op(W.i64_shr_u);
    } else {
        e.k64(0xffff_ffff);
        e.op(W.i64_and);
    }
}

/// Push the high 64 bits of the 128-bit product (MULH, MULHU, MULHSU) from
/// 32-bit halves: hu = a1 b1 + (a0 b1 >> 32) + (a1 b0 >> 32) + (mid >> 32),
/// mid = (a0 b0 >> 32) + (a0 b1 & m) + (a1 b0 & m); the signed forms subtract
/// b when a < 0 (MULH, MULHSU) and a when b < 0 (MULH).
fn mulHigh(e: *Emit, o: Op) void {
    const a = o.rs1;
    const b = o.rs2;
    half(e, a, false);
    half(e, b, true);
    e.op(W.i64_mul);
    e.set(l_t); // a0 b1
    half(e, a, true);
    half(e, b, false);
    e.op(W.i64_mul);
    e.set(l_t + 1); // a1 b0
    half(e, a, true);
    half(e, b, true);
    e.op(W.i64_mul);
    e.get(l_t);
    e.k64(32);
    e.op(W.i64_shr_u);
    e.op(W.i64_add);
    e.get(l_t + 1);
    e.k64(32);
    e.op(W.i64_shr_u);
    e.op(W.i64_add);
    half(e, a, false);
    half(e, b, false);
    e.op(W.i64_mul);
    e.k64(32);
    e.op(W.i64_shr_u);
    e.get(l_t);
    e.k64(0xffff_ffff);
    e.op(W.i64_and);
    e.op(W.i64_add);
    e.get(l_t + 1);
    e.k64(0xffff_ffff);
    e.op(W.i64_and);
    e.op(W.i64_add);
    e.k64(32);
    e.op(W.i64_shr_u);
    e.op(W.i64_add);
    if (o.h == .mulh or o.h == .mulhsu) {
        // - (a < 0 ? b : 0)
        get(e, b);
        get(e, a);
        e.k64(63);
        e.op(W.i64_shr_s);
        e.op(W.i64_and);
        e.op(W.i64_sub);
    }
    if (o.h == .mulh) {
        get(e, a);
        get(e, b);
        e.k64(63);
        e.op(W.i64_shr_s);
        e.op(W.i64_and);
        e.op(W.i64_sub);
    }
}

/// Push the result of a RISC-V division or remainder (no traps: x / 0 and
/// the signed overflow have defined results).
fn divide(e: *Emit, o: Op) void {
    const a = o.rs1;
    const b = o.rs2;
    switch (o.h) {
        .div => {
            // b == 0: -1; a == min && b == -1: a; else a / b
            get(e, b);
            e.op(W.i64_eqz);
            e.open(W.@"if", W.i64_t);
            e.k64(std.math.maxInt(u64));
            e.op(W.@"else");
            get(e, a);
            e.k64(@as(u64, 1) << 63);
            e.op(W.i64_eq);
            get(e, b);
            e.k64(std.math.maxInt(u64));
            e.op(W.i64_eq);
            e.op(W.i32_and);
            e.open(W.@"if", W.i64_t);
            get(e, a);
            e.op(W.@"else");
            get(e, a);
            get(e, b);
            e.op(W.i64_div_s);
            e.close();
            e.close();
        },
        .divu, .rem, .remu => {
            get(e, b);
            e.op(W.i64_eqz);
            e.open(W.@"if", W.i64_t);
            if (o.h == .divu) e.k64(std.math.maxInt(u64)) else get(e, a);
            e.op(W.@"else");
            get(e, a);
            get(e, b);
            e.op(switch (o.h) {
                .divu => W.i64_div_u,
                .rem => W.i64_rem_s, // min % -1 = 0 in wasm too
                else => W.i64_rem_u,
            });
            e.close();
        },
        .divw, .divuw, .remw, .remuw => {
            // 32-bit operands widened to i64 (no overflow there), result
            // sign-extended from 32 bits.
            const signed = o.h == .divw or o.h == .remw;
            w32(e, b);
            e.op(W.i32_eqz);
            e.open(W.@"if", W.i64_t);
            if (o.h == .divw or o.h == .divuw) e.k64(std.math.maxInt(u64)) else {
                get(e, a);
                sx32(e);
            }
            e.op(W.@"else");
            w32(e, a);
            e.op(if (signed) W.i64_ext_s else W.i64_ext_u);
            w32(e, b);
            e.op(if (signed) W.i64_ext_s else W.i64_ext_u);
            e.op(switch (o.h) {
                .divw => W.i64_div_s,
                .divuw => W.i64_div_u,
                .remw => W.i64_rem_s,
                else => W.i64_rem_u,
            });
            sx32(e);
            e.close();
        },
        else => unreachable,
    }
}

/// Push an i32, nonzero when branch o is taken.
fn taken(e: *Emit, o: Op) void {
    get(e, o.rs1);
    get(e, o.rs2);
    e.op(switch (o.h) {
        .beq, .beq_x => W.i64_eq,
        .bne, .bne_x => W.i64_ne,
        .blt, .blt_x => W.i64_lt_s,
        .bge, .bge_x => W.i64_ge_s,
        .bltu, .bltu_x => W.i64_lt_u,
        .bgeu, .bgeu_x => W.i64_ge_u,
        else => unreachable,
    });
}

fn loadOp(h: H) u8 {
    return switch (h) {
        .lb => W.i64_load8_s,
        .lbu => W.i64_load8_u,
        .lh => W.i64_load16_s,
        .lhu => W.i64_load16_u,
        .lw => W.i64_load32_s,
        .lwu => W.i64_load32_u,
        else => W.i64_load,
    };
}
fn size(h: H) u64 {
    return switch (h) {
        .lb, .lbu, .sb => 1,
        .lh, .lhu, .sh => 2,
        .lw, .lwu, .sw => 4,
        else => 8,
    };
}

pub fn emitOp(e: *Emit, o: Op, k: usize, pc: u64, b: *const Block, self_loop: bool) void {
    switch (o.h) {
        .nop => {},
        .li => {
            e.k64(o.imm);
            set(e, o.rd);
        },
        .addi, .andi, .ori, .xori, .slli, .srli, .srai => {
            get(e, o.rs1);
            e.k64(if (o.h == .slli or o.h == .srli or o.h == .srai) o.imm & 63 else o.imm);
            e.op(switch (o.h) {
                .addi => W.i64_add,
                .andi => W.i64_and,
                .ori => W.i64_or,
                .xori => W.i64_xor,
                .slli => W.i64_shl,
                .srli => W.i64_shr_u,
                else => W.i64_shr_s,
            });
            set(e, o.rd);
        },
        .slti, .sltiu => {
            get(e, o.rs1);
            e.k64(o.imm);
            e.op(if (o.h == .slti) W.i64_lt_s else W.i64_lt_u);
            e.op(W.i64_ext_u);
            set(e, o.rd);
        },
        .addiw => {
            get(e, o.rs1);
            e.k64(o.imm);
            e.op(W.i64_add);
            sx32(e);
            set(e, o.rd);
        },
        .slliw, .srliw, .sraiw => {
            w32(e, o.rs1);
            e.k32(@intCast(o.imm & 31));
            e.op(switch (o.h) {
                .slliw => W.i32_shl,
                .srliw => W.i32_shr_u,
                else => W.i32_shr_s,
            });
            e.op(W.i64_ext_s);
            set(e, o.rd);
        },
        .add, .sub, .and_, .or_, .xor_, .sll, .srl, .sra, .mul => {
            get(e, o.rs1);
            get(e, o.rs2);
            e.op(switch (o.h) {
                .add => W.i64_add,
                .sub => W.i64_sub,
                .and_ => W.i64_and,
                .or_ => W.i64_or,
                .xor_ => W.i64_xor,
                .sll => W.i64_shl, // wasm takes the count mod 64, as RV64
                .srl => W.i64_shr_u,
                .sra => W.i64_shr_s,
                else => W.i64_mul,
            });
            set(e, o.rd);
        },
        .slt, .sltu => {
            get(e, o.rs1);
            get(e, o.rs2);
            e.op(if (o.h == .slt) W.i64_lt_s else W.i64_lt_u);
            e.op(W.i64_ext_u);
            set(e, o.rd);
        },
        .addw, .subw, .mulw => {
            get(e, o.rs1);
            get(e, o.rs2);
            e.op(switch (o.h) {
                .addw => W.i64_add,
                .subw => W.i64_sub,
                else => W.i64_mul,
            });
            sx32(e);
            set(e, o.rd);
        },
        .sllw, .srlw, .sraw => {
            w32(e, o.rs1);
            w32(e, o.rs2); // count mod 32, as RV64's *W shifts
            e.op(switch (o.h) {
                .sllw => W.i32_shl,
                .srlw => W.i32_shr_u,
                else => W.i32_shr_s,
            });
            e.op(W.i64_ext_s);
            set(e, o.rd);
        },
        .div, .divu, .rem, .remu, .divw, .divuw, .remw, .remuw => {
            divide(e, o);
            set(e, o.rd);
        },
        .mulh, .mulhu, .mulhsu => {
            mulHigh(e, o);
            set(e, o.rd);
        },
        .lb, .lh, .lw, .ld, .lbu, .lhu, .lwu => {
            get(e, o.rs1);
            if (o.imm != 0) {
                e.k64(o.imm);
                e.op(W.i64_add);
            }
            e.set(l_va);
            e.tlbCheck(k, pc, jc.tlb_r_off, size(o.h));
            e.mem(loadOp(o.h), 0, 0);
            set(e, o.rd);
        },
        .sb, .sh, .sw, .sd => {
            get(e, o.rs1);
            if (o.imm != 0) {
                e.k64(o.imm);
                e.op(W.i64_add);
            }
            e.set(l_va);
            e.tlbCheck(k, pc, jc.tlb_w_off, size(o.h));
            get(e, o.rs2);
            e.mem(switch (o.h) {
                .sb => W.i64_store8,
                .sh => W.i64_store16,
                .sw => W.i64_store32,
                else => W.i64_store,
            }, 0, 0);
        },
        .beq_x, .bne_x, .blt_x, .bge_x, .bltu_x, .bgeu_x => {
            taken(e, o);
            e.open(W.@"if", W.void_t);
            if (e.rg) |rg| e.regionSide(rg, o.imm | tag, k, b) else {
                e.exit(o.imm | tag, jc.code_side + k);
                e.brExit();
            }
            e.close();
        },
        .beq, .bne, .blt, .bge, .bltu, .bgeu => {
            if (self_loop) {
                taken(e, o);
                e.open(W.@"if", W.void_t);
                e.backEdge(b);
                e.close();
                e.exit(b.end_pc | tag, jc.code_done);
            } else {
                e.k64(o.imm | tag);
                e.k64(b.end_pc | tag);
                taken(e, o);
                e.op(W.select);
                e.set(l_npc);
                e.k64(jc.code_done);
                e.set(l_code);
            }
        },
        .jal_c => {
            e.k64(o.imm);
            set(e, o.rd);
        },
        .jal, .goto => {
            if (o.h == .jal) {
                e.k64(b.end_pc);
                set(e, o.rd);
            }
            if (self_loop) e.backEdge(b) else e.exit(o.imm | tag, jc.code_done);
        },
        .jalr => {
            // The target first: JALR ra, 0(ra) jumps to the old ra.
            get(e, o.rs1);
            e.k64(o.imm);
            e.op(W.i64_add);
            e.k64(~@as(u64, 1));
            e.op(W.i64_and);
            e.k64(tag);
            e.op(W.i64_or);
            e.set(l_npc);
            e.k64(b.end_pc);
            set(e, o.rd);
            e.k64(jc.code_done);
            e.set(l_code);
        },
        else => callOp(e, o, k, pc, b),
    }
}

/// The first 8 bytes of an op (exec.zig, `word`).
fn word(o: Op) u64 {
    return @as(u64, @intFromEnum(o.h)) | (@as(u64, o.rd) << 8) | (@as(u64, o.rs1) << 16) | (@as(u64, o.rs2) << 24) | (@as(u64, o.raw) << 32);
}

/// An op without a translation: exec.jitOp runs it on the registers in
/// memory (written back before the call, loaded again after it).
fn callOp(e: *Emit, o: Op, k: usize, pc: u64, b: *const Block) void {
    if (!e.table) return e.handBack(k, pc);
    const u = e.use.?.*;
    epilogue(e, u);
    e.get(jc.l_x);
    e.get(jc.l_cpu);
    e.k64(word(o));
    e.k64(o.imm);
    e.callTable(@intFromPtr(&exec.jitOp));
    e.set(l_t);
    prologue(e, u);
    e.get(l_t);
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    // 1: not executed
    e.get(l_t);
    e.k64(1);
    e.op(W.i64_eq);
    e.open(W.@"if", W.void_t);
    e.handBack(k, pc);
    e.close();
    e.forgetChecks();
    // 2: retired, the block ends after it
    e.get(l_t);
    e.k64(2);
    e.op(W.i64_eq);
    e.open(W.@"if", W.void_t);
    const next = nextPc(o, pc);
    if (e.rg) |rg| e.regionSide(rg, next, k, b) else {
        e.exit(next, jc.code_side + k);
        e.brExit();
    }
    e.close();
    // 3: retired and jumped: leave with its pc
    if (e.rg != null) {
        const refund = b.ninsn - (k + 1);
        if (refund > 0) {
            e.get(jc.l_jl);
            e.k64(refund);
            e.op(W.i64_add);
            e.set(jc.l_jl);
        }
    }
    e.get(jc.l_x);
    e.addr();
    e.mem(W.i64_load, 3, 32 * 8);
    e.k64(tag);
    e.op(W.i64_or);
    e.set(l_npc);
    e.k64(if (e.rg != null) jc.code_done_side else jc.code_side + k);
    e.set(l_code);
    e.brExit();
    e.close();
}

// ---- the core's other hooks ----------------------------------------------------------

pub fn ops(cpu: *Cpu, b: *const Block) []const Op {
    return cpu.opArena(Op)[cpu.opIndex(b.op)..][0..b.n];
}

/// The raw bits are in the ops (run.zig, Blocks).
pub fn slots(b: *const Block) u32 {
    return b.n;
}

pub fn nextPc(o: Op, pc: u64) u64 {
    if (o.h == .jal_c) return exec.jalTarget(o.raw, pc);
    return pc +% (if (o.raw & 3 == 3) @as(u64, 4) else 2);
}

pub fn beginMember(e: *Emit, o: []const Op) void {
    _ = .{ e, o };
}

pub fn sync(e: *Emit) void {
    _ = e;
}

pub fn helperCount(e: *Emit, use: Use) u32 {
    _ = .{ e, use };
    return 0;
}

pub fn locals(e: *Emit, region: bool) void {
    _ = region;
    e.op(0x01);
    e.x.locals_at = e.reserve();
    e.op(W.i64_t);
}

pub fn emitHelpers(e: *Emit) void {
    if (!e.ok) return;
    const first = jc.l_jl + 1;
    const end = @max(e.top + 1, jc.l_jl + 2);
    var v: u32 = end - first;
    for (0..5) |i| {
        e.buf[e.x.locals_at + i] = @as(u8, @truncate(v & 0x7f)) | (if (i < 4) @as(u8, 0x80) else 0);
        v >>= 7;
    }
}

pub fn prologue(e: *Emit, use: Use) void {
    const live = use.read | use.write;
    for (1..32) |r| {
        if (live & (@as(u32, 1) << @intCast(r)) != 0) {
            e.get(jc.l_x);
            e.addr();
            e.mem(W.i64_load, 3, 8 * r);
            e.set(local(@intCast(r)));
        }
    }
}

pub fn epilogue(e: *Emit, use: Use) void {
    for (1..32) |r| {
        if (use.write & (@as(u32, 1) << @intCast(r)) != 0) {
            e.get(jc.l_x);
            e.addr();
            e.get(local(@intCast(r)));
            e.mem(W.i64_store, 3, 8 * r);
        }
    }
}

/// regs.pc = l_npc without the block-key tag.
pub fn storePc(e: *Emit) void {
    e.get(jc.l_x);
    e.addr();
    e.get(l_npc);
    e.k64(~tag);
    e.op(W.i64_and);
    e.mem(W.i64_store, 3, 32 * 8);
}

pub fn poll(e: *Emit) void {
    e.irqWord();
}

// ---- region hooks --------------------------------------------------------------------

pub fn selfLoop(last: Op, b: *const Block) bool {
    return switch (last.h) {
        .beq, .bne, .blt, .bge, .bltu, .bgeu, .jal, .goto => (last.imm | tag) == b.pc,
        else => false,
    };
}

pub fn targets(o: Op, b: *const Block) [2]?u64 {
    return switch (o.h) {
        .beq_x, .bne_x, .blt_x, .bge_x, .bltu_x, .bgeu_x, .goto => .{ o.imm | tag, null },
        .beq, .bne, .blt, .bge, .bltu, .bgeu, .jal => .{ o.imm | tag, b.end_pc | tag },
        .jal_c => .{ o.imm | tag, null }, // the return site
        .jalr => .{ b.end_pc | tag, null },
        else => .{ null, null },
    };
}

pub const Edges = struct { t: [2]?u64 = .{ null, null }, all: bool = false };
pub fn clusterEdges(o: Op, b: *const Block) Edges {
    return switch (o.h) {
        .beq_x, .bne_x, .blt_x, .bge_x, .bltu_x, .bgeu_x, .goto => .{ .t = .{ o.imm | tag, null } },
        .beq, .bne, .blt, .bge, .bltu, .bgeu => .{ .t = .{ o.imm | tag, b.end_pc | tag } },
        .jal => if (o.rd == 32) .{ .t = .{ o.imm | tag, null } } else .{ .t = .{ b.end_pc | tag, o.imm | tag } },
        .jalr => if (o.rd == 32) .{ .all = o.rs1 != 1 } else .{ .t = .{ b.end_pc | tag, null } },
        else => .{},
    };
}

pub fn memberTail(e: *Emit, rg: *Region, b: *const Block, last: Op) void {
    switch (last.h) {
        .jal, .goto => if (rg.memberAt(last.imm | tag)) |t| e.toMember(rg, t),
        .beq, .bne, .blt, .bge, .bltu, .bgeu => {
            for ([_]u64{ last.imm | tag, b.end_pc | tag }) |pt| {
                if (rg.memberAt(pt)) |t| e.targetIf(rg, t);
            }
        },
        .jalr => for (0..rg.n) |t| e.targetIf(rg, t),
        else => {},
    }
}

pub fn indirect(last: Op) bool {
    return last.h == .jalr;
}
