// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Jeremy Su
const std = @import("std");
const O = @import("../ops.zig");
const state = @import("../state.zig");
const kwemu = @import("../../emu/kwemu.zig");
const jc = @import("../../emu/jitcore.zig");
const tier = @import("../tier.zig");
const cm = @import("common.zig");
const opexec = @import("../opexec.zig");
const Cpu = kwemu.Cpu;
const Block = kwemu.Block;
const H = O.H;
const W = jc.W;

pub const alu = @import("alu.zig");
pub const flags = @import("flags.zig");
pub const mem = @import("mem.zig");
pub const branch = @import("branch.zig");
pub const vec = @import("vec.zig");

pub const Op = O.Op;
pub const C = jc.Jit(@This());
pub const Emit = C.Emit;

pub const page_step: u64 = 1;
/// The block cache's x86 sets (kwemu.blockSetFor).
pub const x86_blocks = true;

/// A shared MMU TLB hit may have been filled by A64 for an address that
/// x86 cannot use. Require x86 validation above the low canonical half.
/// The MMU currently maps only the low 48 bits; canonical negative x86
/// addresses also hand back and retain their normal page-fault behavior.
pub fn memoryNeedsCheck(e: *Emit) void {
    e.get(cm.l_va);
    e.k64(47);
    e.op(W.i64_shr_u);
    e.op(W.i32_wrap);
}

pub const Use = struct {
    read: u16 = 0,
    write: u16 = 0,
    vread: u16 = 0,
    vwrite: u16 = 0,
    fs_read: bool = false,
    flags_read: bool = false,
    flags_write: bool = false,

    pub fn add(u: *Use, x: Use) void {
        u.read |= x.read;
        u.write |= x.write;
        u.vread |= x.vread;
        u.vwrite |= x.vwrite;
        u.fs_read = u.fs_read or x.fs_read;
        u.flags_read = u.flags_read or x.flags_read;
        u.flags_write = u.flags_write or x.flags_write;
    }

    pub fn with(u: Use, x: Use) Use {
        var r = u;
        r.add(x);
        return r;
    }
};

pub const At = struct {
    k: usize,
    pc: u64,
    b: *const Block,
    self_loop: bool,
};

pub const EmitExt = struct {
    locals_at: usize = 0,
    stale: bool = false,
    is_compat: bool = false,
    raw_off: u16 = 0,
    alu: alu.Ext = .{},
    flags: flags.Ext = .{},
    mem: mem.Ext = .{},
    branch: branch.Ext = .{},
    vec: vec.Ext = .{},
};

pub const Family = enum { alu, mem, branch, vec, none };

pub fn family(h: H) Family {
    return owner[@intFromEnum(h)];
}

const owner: [@typeInfo(H).@"enum".fields.len]Family = blk: {
    var t: [@typeInfo(H).@"enum".fields.len]Family = @splat(.none);
    var seen: [t.len]bool = @splat(false);
    for (.{ .{ Family.alu, alu.kinds }, .{ Family.mem, mem.kinds }, .{ Family.branch, branch.kinds }, .{ Family.vec, vec.kinds } }) |fk| {
        for (fk[1]) |h| {
            const i = @intFromEnum(h);
            if (seen[i]) @compileError("op kind in two JIT families: " ++ @tagName(h));
            seen[i] = true;
            t[i] = fk[0];
        }
    }
    for (@typeInfo(H).@"enum".fields, 0..) |f, i| {
        if (!seen[i] and !std.mem.eql(u8, f.name, "generic") and !std.mem.eql(u8, f.name, "step_cross") and !std.mem.eql(u8, f.name, "trap_ill") and !std.mem.eql(u8, f.name, "helper")) {
            @compileError("op kind without a JIT family: " ++ f.name);
        }
    }
    break :blk t;
};

pub fn supported(o: Op) bool {
    return switch (family(o.h)) {
        .alu => alu.supported(o),
        .mem => mem.supported(o),
        .branch => branch.supported(o),
        .vec => vec.supported(o),
        // (a helper op is called as a generic one: jitGeneric runs it)
        .none => (o.h == .generic or o.h == .helper or o.h == .step_cross) and jc.table_ok,
    };
}

pub fn usage(o: Op) Use {
    if (mulDivInline(o)) return (if ((o.aux & 0x80) != 0) mem.memAddrUse(o) else Use{ .read = cm.xbit(@intCast(o.e)) }).with(.{
        .read = cm.xbit(state.RAX) | cm.xbit(state.RDX),
        .write = cm.xbit(state.RAX) | cm.xbit(state.RDX),
        .flags_read = true,
        .flags_write = true,
    });
    return switch (family(o.h)) {
        .alu => alu.usage(o),
        .mem => mem.usage(o),
        .branch => branch.usage(o),
        .vec => vec.usage(o),
        .none => .{},
    };
}

pub fn emitOp(e: *Emit, o: Op, k: usize, pc: u64, b: *const Block, self_loop: bool) void {
    e.x.is_compat = branch.isCompatBlock(b);
    const cur_raw_off = e.x.raw_off;
    e.x.raw_off +%= o.len;

    const at: At = .{ .k = k, .pc = pc, .b = b, .self_loop = self_loop };
    if (k == 0 and self_loop and e.x.flags.enabled) e.x.alu.kind = .dynamic;
    if (@as(u32, o.off) + o.len > 4096) crossGuard(e, o, at);
    const is_simd_op = o.h == .load_v or o.h == .store_v or o.h == .vec_op;
    const fam = family(o.h);
    if (fam == .none and e.table and mulDivInline(o) and at.k + 1 < at.b.n) {
        if (e.x.stale) {
            reload(e);
            e.x.stale = false;
        }
        mulDiv(e, o, at, cur_raw_off);
        return;
    }
    if (fam == .none or (is_simd_op and !e.simd)) {
        if (e.table) {
            generic(e, o, at, cur_raw_off);
        } else {
            e.handBack(at.k, at.pc);
        }
        return;
    }

    if (e.x.stale) {
        reload(e);
        e.x.stale = false;
    }
    switch (fam) {
        .alu => alu.emit(e, o, at),
        .mem => mem.emit(e, o, at),
        .branch => branch.emit(e, o, at),
        .vec => vec.emit(e, o, at),
        .none => unreachable,
    }
}

/// An instruction that continues on the next page (a block's last, long
/// mode, tier.decodeCrossing): before it, its bytes on both pages, as mapped
/// for execution now, must still be the ones it was decoded from; else it is
/// handed back (and decoded again by tier.run).
fn crossGuard(e: *Emit, o: Op, at: At) void {
    if (!e.table) return e.handBack(at.k, at.pc);
    const c_cpu = e.cpu();
    const arena = c_cpu.opArena(Op);
    const at_op = c_cpu.opIndex(at.b.op);
    const raw: [*]const u8 = @ptrCast(arena + at_op + at.b.n);
    const avail: u64 = 4096 - @as(u64, o.off);
    const bytes = raw + (o.off - arena[at_op].off);
    var lo: u64 = 0;
    var hi: u64 = avail << 60 | @as(u64, o.len) << 56;
    for (0..o.len) |i| {
        if (i < 8) lo |= @as(u64, bytes[i]) << @intCast(8 * i) else hi |= @as(u64, bytes[i]) << @intCast(8 * (i - 8));
    }
    e.get(jc.l_cpu);
    e.k64((branch.stripKey(at.pc) & ~@as(u64, 0xfff)) +% 4096);
    e.k64(lo);
    e.k64(hi);
    e.callTable(@intFromPtr(&opexec.jitCrossOk));
    e.op(W.i64_eqz);
    e.open(W.@"if", W.void_t);
    e.handBack(at.k, at.pc);
    e.close();
}

/// MUL, IMUL, DIV and IDIV with a 32- or 64-bit operand (F7 /4../7,
/// the muldiv helper) run inline instead of through jitGeneric (which spills
/// and reloads every register). MUL and IMUL cannot fault; DIV and IDIV run
/// inline when the quotient fits and nothing traps, and otherwise call the
/// helper as before (#DE and its exact state stay the interpreter's).
fn mulDivInline(o: Op) bool {
    return o.h == .helper and O.helperKind(o) == .muldiv and (o.sz == 32 or o.sz == 64);
}

fn mulDiv(e: *Emit, o: Op, at: At, raw_off: u16) void {
    const sub: u3 = @truncate(o.imm >> 32);
    const wide = o.sz == 64;
    const rax = cm.localGpr(state.RAX);
    const rdx = cm.localGpr(state.RDX);
    const a = cm.l_t + 1;
    const v = cm.l_t + 2;
    const t3 = cm.l_t + 3;
    const t4 = cm.l_t + 4;
    const t5 = cm.l_t + 5;
    const t6 = cm.l_t + 6;
    const t7 = cm.l_t + 7;
    const m32: u64 = 0xffff_ffff;
    // Both paths leave the flags exact (the helper's does too).
    alu.exactNow(e);
    e.x.vec.mxcsr_cached = false;
    if ((o.aux & 0x80) != 0) {
        // A fault hands back before the instruction: nothing written yet.
        mem.loadScalar(e, O.immediateMemAddress(o, branch.stripKey(at.pc) +% o.len, false), at, o.sz >> 3);
    } else {
        e.get(cm.localGpr(@intCast(o.e)));
    }
    e.set(v);
    e.get(rax);
    e.set(a);
    if (sub == 4 or sub == 5) {
        const signed = sub == 5;
        if (!wide) {
            // 32 x 32 -> 64 in one i64 multiply.
            for ([_]u32{ a, v }) |l| {
                e.get(l);
                if (signed) {
                    e.k64(32);
                    e.op(W.i64_shl);
                    e.k64(32);
                    e.op(W.i64_shr_s);
                } else {
                    e.k64(m32);
                    e.op(W.i64_and);
                }
            }
            e.op(W.i64_mul);
            e.set(t3);
            e.get(t3);
            e.k64(m32);
            e.op(W.i64_and);
            e.set(rax);
            e.get(t3);
            e.k64(32);
            e.op(W.i64_shr_u);
            e.set(rdx);
            // CF = OF = the product does not fit in 32 bits (as the helper).
            e.get(t3);
            if (signed) {
                e.k64(32);
                e.op(W.i64_shl);
                e.k64(32);
                e.op(W.i64_shr_s);
                e.get(t3);
                e.op(W.i64_ne);
            } else {
                e.k64(32);
                e.op(W.i64_shr_u);
                e.op(W.i64_eqz);
                e.op(W.i32_eqz);
            }
        } else {
            // 64 x 64 -> 128 from 32-bit halves: hi = a1 b1 + (a0 b1 >> 32)
            // + (a1 b0 >> 32) + (mid >> 32), mid = (a0 b0 >> 32)
            // + (a0 b1 & m) + (a1 b0 & m); signed: hi -= (a < 0 ? v : 0) + (v < 0 ? a : 0).
            e.get(a);
            e.k64(m32);
            e.op(W.i64_and);
            e.set(t3); // a0
            e.get(a);
            e.k64(32);
            e.op(W.i64_shr_u);
            e.set(t4); // a1
            e.get(v);
            e.k64(m32);
            e.op(W.i64_and);
            e.set(t5); // b0
            e.get(v);
            e.k64(32);
            e.op(W.i64_shr_u);
            e.set(t6); // b1
            e.get(t3);
            e.get(t6);
            e.op(W.i64_mul);
            e.set(t7); // a0 b1
            e.get(t4);
            e.get(t5);
            e.op(W.i64_mul);
            e.set(t5); // a1 b0
            e.get(t3);
            e.get(v);
            e.k64(m32);
            e.op(W.i64_and);
            e.op(W.i64_mul);
            e.k64(32);
            e.op(W.i64_shr_u);
            e.get(t7);
            e.k64(m32);
            e.op(W.i64_and);
            e.op(W.i64_add);
            e.get(t5);
            e.k64(m32);
            e.op(W.i64_and);
            e.op(W.i64_add);
            e.set(t3); // mid
            e.get(t4);
            e.get(t6);
            e.op(W.i64_mul);
            e.get(t7);
            e.k64(32);
            e.op(W.i64_shr_u);
            e.op(W.i64_add);
            e.get(t5);
            e.k64(32);
            e.op(W.i64_shr_u);
            e.op(W.i64_add);
            e.get(t3);
            e.k64(32);
            e.op(W.i64_shr_u);
            e.op(W.i64_add);
            if (signed) {
                e.get(v);
                e.k64(0);
                e.get(a);
                e.k64(0);
                e.op(W.i64_lt_s); // a < 0
                e.op(W.select);
                e.op(W.i64_sub);
                e.get(a);
                e.k64(0);
                e.get(v);
                e.k64(0);
                e.op(W.i64_lt_s); // v < 0
                e.op(W.select);
                e.op(W.i64_sub);
            }
            e.set(t4); // hi
            e.get(a);
            e.get(v);
            e.op(W.i64_mul);
            e.set(rax);
            e.get(t4);
            e.set(rdx);
            // CF = OF: unsigned hi != 0; signed hi != sign of lo.
            e.get(t4);
            if (signed) {
                e.get(rax);
                e.k64(63);
                e.op(W.i64_shr_s);
                e.op(W.i64_ne);
            } else {
                e.op(W.i64_eqz);
                e.op(W.i32_eqz);
            }
        }
        // rflags = rflags & ~(CF|OF) | (truncated ? CF|OF : 0)
        e.op(W.i64_ext_u);
        e.k64(0x801);
        e.op(W.i64_mul);
        e.get(cm.l_rflags);
        e.k64(~@as(u64, 0x801));
        e.op(W.i64_and);
        e.op(W.i64_or);
        e.set(cm.l_rflags);
        return;
    }

    // DIV / IDIV: ok = the helper would not raise #DE. The divisor used is 1
    // when not ok, so the wasm division cannot trap either.
    const signed = sub == 7;
    // t3 = dividend (64-bit form: rax; 32-bit form: edx:eax), t4 = divisor
    if (wide) {
        e.get(a);
        e.set(t3);
        e.get(v);
        e.set(t4);
    } else {
        e.get(rdx);
        e.k64(32);
        e.op(W.i64_shl);
        e.get(a);
        e.k64(m32);
        e.op(W.i64_and);
        e.op(W.i64_or);
        e.set(t3);
        e.get(v);
        if (signed) {
            e.k64(32);
            e.op(W.i64_shl);
            e.k64(32);
            e.op(W.i64_shr_s);
        } else {
            e.k64(m32);
            e.op(W.i64_and);
        }
        e.set(t4);
    }
    // ok (i32) into t5 as i64
    e.get(t4);
    e.op(W.i64_eqz);
    e.op(W.i32_eqz); // divisor != 0
    if (wide and !signed) {
        e.get(rdx);
        e.op(W.i64_eqz);
        e.op(W.i32_and);
    } else if (wide and signed) {
        e.get(rdx);
        e.get(a);
        e.k64(63);
        e.op(W.i64_shr_s);
        e.op(W.i64_eq);
        e.op(W.i32_and);
    } else if (!signed) {
        // quotient < 2^32 iff edx < divisor
        e.get(rdx);
        e.k64(m32);
        e.op(W.i64_and);
        e.get(t4);
        e.op(W.i64_lt_u);
        e.op(W.i32_and);
    }
    if (signed) {
        // not (dividend == min and divisor == -1)
        e.get(t3);
        e.k64(@as(u64, 1) << 63);
        e.op(W.i64_ne);
        e.get(t4);
        e.k64(~@as(u64, 0));
        e.op(W.i64_ne);
        e.op(W.i32_or);
        e.op(W.i32_and);
    }
    e.op(W.i64_ext_u);
    e.set(t5);
    // t4 = ok ? divisor : 1
    e.get(t4);
    e.k64(1);
    e.get(t5);
    e.op(W.i32_wrap);
    e.op(W.select);
    e.set(t4);
    e.get(t3);
    e.get(t4);
    e.op(if (signed) W.i64_div_s else W.i64_div_u);
    e.set(t6); // quotient
    if (!wide and signed) {
        // the quotient must fit in 32 bits (signed)
        e.get(t5);
        e.get(t6);
        e.k64(32);
        e.op(W.i64_shl);
        e.k64(32);
        e.op(W.i64_shr_s);
        e.get(t6);
        e.op(W.i64_eq);
        e.op(W.i64_ext_u);
        e.op(W.i64_and);
        e.set(t5);
    }
    e.get(t5);
    e.op(W.i32_wrap);
    e.open(W.@"if", W.void_t);
    e.get(t3);
    e.get(t4);
    e.op(if (signed) W.i64_rem_s else W.i64_rem_u);
    if (!wide) {
        e.k64(m32);
        e.op(W.i64_and);
    }
    e.set(rdx);
    e.get(t6);
    if (!wide) {
        e.k64(m32);
        e.op(W.i64_and);
    }
    e.set(rax);
    e.op(W.@"else");
    generic(e, o, at, raw_off);
    reload(e);
    e.x.stale = false;
    e.close();
    e.x.vec.mxcsr_cached = false;
}

fn generic(e: *Emit, o: Op, at: At, raw_off: u16) void {
    const u = e.use.?.*;
    if (!e.x.stale) spill(e, u);
    const c_cpu = e.cpu();
    const b_idx: u64 = (@intFromPtr(at.b) - @intFromPtr(&c_cpu.priv.blocks)) / @sizeOf(Block);
    const meta: u64 = (b_idx & 0xf_ffff) | (@as(u64, raw_off) << 20) | (@as(u64, o.len & 0x1f) << 32) | (@as(u64, at.k) << 40);
    const pc_va = branch.stripKey(at.pc);

    e.get(jc.l_x);
    e.get(jc.l_cpu);
    e.k64(meta);
    e.k64(pc_va);
    e.callTable(@intFromPtr(&opexec.jitGeneric));
    e.set(cm.l_t);
    e.x.stale = true;
    alu.exactNow(e);

    e.get(cm.l_t);
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);

    e.get(cm.l_t);
    e.k64(1);
    e.op(W.i64_eq);
    e.open(W.@"if", W.void_t);
    e.handBack(at.k, at.pc);
    e.close();

    e.get(cm.l_t);
    e.k64(2);
    e.op(W.i64_eq);
    e.open(W.@"if", W.void_t);
    const nxt_key = nextPc(o, at.pc);
    if (e.rg != null) {
        const refund = at.b.ninsn - (at.k + 1);
        if (refund > 0) {
            e.get(jc.l_jl);
            e.k64(refund);
            e.op(W.i64_add);
            e.set(jc.l_jl);
        }
        e.exit(nxt_key, jc.code_done_side);
        e.brExit();
    } else {
        e.exit(nxt_key, jc.code_side + at.k);
        e.brExit();
    }
    e.close();

    if (e.rg != null) {
        const refund = at.b.ninsn - (at.k + 1);
        if (refund > 0) {
            e.get(jc.l_jl);
            e.k64(refund);
            e.op(W.i64_add);
            e.set(jc.l_jl);
        }
    }
    e.site = 0;
    sync(e);
    e.get(jc.l_x);
    e.addr();
    e.mem(W.i64_load, 3, cm.rip_off);
    if (branch.isCompatBlock(at.b)) {
        e.k64(@as(u64, 1) << 63);
        e.op(W.i64_or);
    }
    e.set(l_npc);
    e.k64(if (e.rg != null) jc.code_done_side else jc.code_side + at.k);
    e.set(l_code);
    e.brExit();

    e.close();
    if (at.k + 1 == at.b.n) {
        e.exit(nextPc(o, at.pc), jc.code_done);
    }
}

fn spill(e: *Emit, u: Use) void {
    e.site = 4;
    alu.exactNow(e);
    for (0..16) |s| {
        if (u.write & (@as(u16, 1) << @intCast(s)) != 0) store(e, W.i64_store, 3, cm.gprOff(@intCast(s)), cm.localGpr(@intCast(s)));
    }
    if (e.simd) {
        for (0..16) |n| {
            if (u.vwrite & (@as(u16, 1) << @intCast(n)) != 0) cm.storeV(e, @intCast(n));
        }
    }
    if (u.flags_write) store(e, W.i64_store, 3, cm.rflags_off, cm.l_rflags);
}

fn reload(e: *Emit) void {
    loadRegs(e, e.use.?.*);
    e.x.vec.mxcsr_cached = false;
}

pub const l_npc = cm.l_npc;
pub const l_code = cm.l_code;
pub const l_va = cm.l_va;
pub const l_e = cm.l_e;
pub const l_region = cm.l_region;

pub fn ops(cpu: *Cpu, b: *const Block) []const Op {
    return cpu.opArena(Op)[cpu.opIndex(b.op)..][0..b.n];
}

pub fn slots(b: *const Block) u32 {
    const pc = branch.stripKey(b.pc);
    const span: u32 = @intCast((b.end_pc -% pc) & 0xfff);
    const raw_slots: u32 = if (span == 0) 1 else (span + 15) / 16;
    return @as(u32, b.n) + raw_slots;
}

/// A block's slots in the op arena, with what a block ending in a crossing
/// instruction keeps beyond its raw bytes: that instruction's decoded copy
/// (tier.crossInsn), at the offset its op's imm holds.
pub fn slotsOf(cpu: *Cpu, b: *const Block) u32 {
    const last = ops(cpu, b)[b.ninsn - 1];
    if (last.h == .step_cross) return @intCast(last.imm + tier.cross_slots);
    return slots(b);
}

pub inline fn nextPc(o: Op, pc: u64) u64 {
    if ((pc >> 32) == 0x8000_0000) return ((pc +% o.len) & 0xffff_ffff) | (@as(u64, 1) << 63);
    return pc +% o.len;
}

pub fn blockUse(o: []const Op) Use {
    var u: Use = .{};
    for (o) |x| u.add(usage(x));
    return u;
}

pub fn beginMember(e: *Emit, o: []const Op) void {
    e.x.stale = false;
    e.x.raw_off = 0;
    alu.beginMember(e, o);
    mem.beginMember(e, o);
    branch.beginMember(e, o);
    vec.beginMember(e, o);
    if (e.rg != null and e.x.flags.enabled) e.x.alu.kind = .dynamic;
}

pub fn sync(e: *Emit) void {
    if (e.x.stale) reload(e);
    alu.sync(e);
    mem.sync(e);
    branch.sync(e);
    vec.sync(e);
}

/// Materialize state on an unconditional path and retain that knowledge.
/// Conditional fault/exit arms must keep using sync: their fallthrough
/// still needs the preceding lazy state when the arm is not taken.
pub fn syncExact(e: *Emit) void {
    if (e.x.stale) {
        reload(e);
        e.x.stale = false;
    }
    alu.exactNow(e);
    mem.sync(e);
    branch.sync(e);
    vec.sync(e);
}

pub fn syncHead(e: *Emit) void {
    if (e.x.stale) reload(e);
    if (e.x.flags.enabled) {
        if (!e.x.alu.head_dead) flags.deferState(e);
    } else alu.syncHead(e);
    mem.sync(e);
    branch.sync(e);
    vec.sync(e);
}

pub fn syncTransfer(e: *Emit) void {
    if (e.x.stale) reload(e);
    flags.deferState(e);
    mem.sync(e);
    branch.sync(e);
    vec.sync(e);
}

pub fn helperCount(e: *Emit, use: Use) u32 {
    // Plain exits are exact. Only regions and loops with live incoming
    // flags need a runtime representation and recovery helper.
    e.x.flags.enabled = use.flags_write and (e.rg != null or (e.self_loop and !e.x.alu.head_dead));
    return @intFromBool(e.x.flags.enabled);
}

pub fn helperParams(e: *const Emit) u8 {
    return if (e.x.flags.enabled) 5 else 3;
}

pub fn warmHelpers(e: *Emit) void {
    flags.warm(e);
}

pub fn locals(e: *Emit, region: bool) void {
    _ = region;
    e.op(if (e.simd) 0x03 else 0x01);
    e.x.locals_at = e.reserve();
    e.op(W.i64_t);
    if (!e.simd) return;
    _ = e.reserve();
    e.op(0x7b);
    _ = e.reserve();
    e.op(W.i32_t);
}

fn patchCount(e: *Emit, at: usize, n: u32) void {
    var v = n;
    for (0..5) |i| {
        e.buf[at + i] = @as(u8, @truncate(v & 0x7f)) | (if (i < 4) @as(u8, 0x80) else 0);
        v >>= 7;
    }
}

pub fn finishLocals(e: *Emit) void {
    if (!e.ok) return;
    const first = jc.l_jl + 1;
    const end = @max(e.top + 1, jc.l_jl + 2);
    if (!e.simd) {
        patchCount(e, e.x.locals_at, end - first);
    } else {
        patchCount(e, e.x.locals_at, @min(end, cm.l_vlo_base) - first);
        patchCount(e, e.x.locals_at + 6, std.math.clamp(end, cm.l_vlo_base, cm.l_w) - cm.l_vlo_base);
        patchCount(e, e.x.locals_at + 12, @max(end, cm.l_w) - cm.l_w);
    }
}

pub const emitModuleHelpers = flags.emitHelper;

pub fn setHelperBase(e: *Emit, index: u32) void {
    e.x.flags.helper_index = index;
}

pub fn emitHelpers(e: *Emit) void {
    finishLocals(e);
    emitModuleHelpers(e);
}

fn load(e: *Emit, opc: u8, alignment: u8, byte_off: u64, l: u32) void {
    e.get(jc.l_x);
    e.addr();
    e.mem(opc, alignment, byte_off);
    e.set(l);
}

fn store(e: *Emit, opc: u8, alignment: u8, byte_off: u64, l: u32) void {
    e.get(jc.l_x);
    e.addr();
    e.get(l);
    e.mem(opc, alignment, byte_off);
}

fn loadRegs(e: *Emit, use: Use) void {
    const live = use.read | use.write;
    for (0..16) |s| {
        if (live & (@as(u16, 1) << @intCast(s)) != 0) load(e, W.i64_load, 3, cm.gprOff(@intCast(s)), cm.localGpr(@intCast(s)));
    }
    if (e.simd) {
        const vlive = use.vread | use.vwrite;
        for (0..16) |n| {
            if (vlive & (@as(u16, 1) << @intCast(n)) != 0) cm.loadV(e, @intCast(n));
        }
    }
    if (use.fs_read) load(e, W.i64_load, 3, cm.fsbase_off, cm.l_fsbase);
    if (use.flags_read or use.flags_write) load(e, W.i64_load, 3, cm.rflags_off, cm.l_rflags);
}

pub fn prologue(e: *Emit, use: Use) void {
    e.get(jc.l_x);
    e.addr();
    e.k64(0);
    e.mem(W.i64_store, 3, @offsetOf(state.Regs, "interrupt_shadow"));
    // RF only inhibits the resumed instruction. No specialized op sets RF;
    // IRET executes through the generic control-transfer path.
    e.get(jc.l_x);
    e.addr();
    e.get(jc.l_x);
    e.addr();
    e.mem(W.i64_load, 3, cm.rflags_off);
    e.k64(~@as(u64, 0x10000));
    e.op(W.i64_and);
    e.mem(W.i64_store, 3, cm.rflags_off);

    loadRegs(e, use);
}

pub fn epilogue(e: *Emit, use: Use) void {
    for (0..16) |s| {
        if (use.write & (@as(u16, 1) << @intCast(s)) != 0) store(e, W.i64_store, 3, cm.gprOff(@intCast(s)), cm.localGpr(@intCast(s)));
    }
    if (e.simd) {
        for (0..16) |n| {
            if (use.vwrite & (@as(u16, 1) << @intCast(n)) != 0) cm.storeV(e, @intCast(n));
        }
    }
    if (use.flags_write) store(e, W.i64_store, 3, cm.rflags_off, cm.l_rflags);
}

pub fn storePc(e: *Emit) void {
    e.get(jc.l_x);
    e.addr();
    e.get(l_npc);
    if (e.x.is_compat) {
        e.k64(0xffff_ffff);
        e.op(W.i64_and);
    }
    e.mem(W.i64_store, 3, cm.rip_off);
}

pub const selfLoop = branch.selfLoop;
pub const targets = branch.targets;
pub const clusterEdges = branch.clusterEdges;
pub const memberTail = branch.memberTail;
pub const indirect = branch.indirect;

const x64_off = jc.priv_off + @offsetOf(@FieldType(Cpu, "priv"), "x64");

// A generic instruction can leave an interrupt shadow or change debug
// state. The outer loop must process that boundary before another module
// clears RF/shadow in its prologue.
pub fn chainPoll(e: *Emit) void {
    poll(e);
    e.get(jc.l_cpu);
    e.addr();
    e.mem(W.i64_load8_u, 0, x64_off + @offsetOf(state.Priv, "debug_changed"));
    e.op(W.i32_wrap);
    e.op(W.i32_or);
    e.get(jc.l_x);
    e.addr();
    e.mem(W.i64_load, 3, @offsetOf(state.Regs, "interrupt_shadow"));
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    e.op(W.i32_or);
}

pub fn poll(e: *Emit) void {
    e.irqWord();
    if (!tier.multi_cpu) return;
    e.get(jc.l_cpu);
    e.addr();
    e.mem(W.i64_load, 3, x64_off + @offsetOf(state.Priv, "epoch_ptr"));
    e.addr();
    e.mem(W.i64_load, 3, 0);
    e.get(jc.l_cpu);
    e.addr();
    e.mem(W.i64_load, 3, x64_off + @offsetOf(state.Priv, "seen_epoch"));
    e.op(W.i64_ne);
    e.op(W.i32_or);
}

test "x64 jit: every op kind has one family" {
    inline for (@typeInfo(H).@"enum".fields) |f| {
        const h: H = @enumFromInt(f.value);
        const is_none = std.mem.eql(u8, f.name, "generic") or std.mem.eql(u8, f.name, "step_cross") or std.mem.eql(u8, f.name, "trap_ill") or std.mem.eql(u8, f.name, "helper");
        try std.testing.expect((family(h) == .none) == is_none);
    }
}
