// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Jeremy Su
// Copyright (C) 2026 Gabriel Pérez
const std = @import("std");
const c = @import("state.zig");
const d = @import("decode.zig");
const alu = @import("alu.zig");
const ctl = @import("ctrl.zig");
const sse_avx = @import("sse_avx.zig");
const so = @import("simd_ops.zig");
const ops = @import("ops.zig");
const tier = @import("tier.zig");
const kwemu = @import("../emu/kwemu.zig");
const jc = @import("../emu/jitcore.zig");
const Op = ops.Op;
const Cpu = kwemu.Cpu;
const Regs = c.Regs;

/// A profiling key groups operand registers together, but keeps ModRM.reg
/// when it selects an instruction. Otherwise a few hot SIMD families can
/// exhaust the dictionary before the largest remaining families appear.
pub fn genericEncoding(insn: d.Insn) u64 {
    const group = switch (insn.map) {
        .one => switch (insn.op) {
            0x80...0x83, 0x8f, 0xc0, 0xc1, 0xc6, 0xc7, 0xd0...0xd3, 0xd8...0xdf, 0xf6, 0xf7, 0xfe, 0xff => true,
            else => false,
        },
        .of => switch (insn.op) {
            0x00, 0x01, 0x0d, 0x18, 0x71...0x73, 0xae, 0xba, 0xc7 => true,
            else => false,
        },
        .of38 => insn.op == 0xf3,
        .of3a => false,
    };
    const raw: u32 = @as(u32, @intFromEnum(insn.map)) << 8 | insn.op |
        @as(u32, @intFromBool(insn.is_vex)) << 10 |
        @as(u32, insn.vex_pp) << 11 |
        @as(u32, @intFromBool(insn.p_66)) << 13 |
        @as(u32, @intFromBool(insn.p_f2)) << 14 |
        @as(u32, @intFromBool(insn.p_f3)) << 15 |
        @as(u32, @intFromBool(insn.isReg())) << 16 |
        @as(u32, if (group) (insn.modrm >> 3) & 7 else 0) << 17;
    return @as(u64, raw) | 2 << 32;
}

fn countGeneric(cpu: *Cpu, insn: d.Insn, from_jit: bool) void {
    if (!kwemu.stats_on) return;
    kwemu.count(cpu, "generic_ops", 1);
    countEncoding(cpu, genericEncoding(insn), from_jit);
}

/// Page-crossing instruction dispatches, separate from a budget tail.
/// Tags 4/5 in bits 48-63 retain the full 48-bit PC for long/compat mode.
/// These keys remain exactly representable by the SDK's numeric words.
pub fn countCrossStep(cpu: *Cpu, pc: u64, compat: bool) void {
    if (!kwemu.stats_on) return;
    const tag: u64 = if (compat) 5 else 4;
    countEncoding(cpu, tag << 48 | (pc & 0xffff_ffff_ffff), false);
}

fn countFp(cpu: *Cpu, r: *const Regs, kind: u8) void {
    if (!kwemu.stats_on) return;
    // Decoded scalar arithmetic, including compiled-code handbacks. Keep
    // MXCSR controls and sticky flags distinct from instruction families.
    countEncoding(cpu, 3 << 32 | @as(u64, kind) << 16 | r.mxcsr, false);
}

fn countEncoding(cpu: *Cpu, key: u64, from_jit: bool) void {
    const raw: u32 = @truncate(key);
    const table = &cpu.priv.stats.jit.gen_words;
    var i: usize = @intCast((raw *% 0x9e37_79b1) >> 24);
    for (0..16) |_| {
        if (i == kwemu.gen_words_n - 1) i = 0;
        if (table[3 * i] == 0) table[3 * i] = key;
        if (table[3 * i] == key) {
            table[3 * i + 1 + @intFromBool(from_jit)] += 1;
            return;
        }
        i += 1;
    }
    table[3 * (kwemu.gen_words_n - 1) + 1 + @as(usize, @intFromBool(from_jit))] += 1;
}

pub const Next = enum { done, side, fault, trap, cross };

/// What runOps and tier.run share about the block being run: runOps goes on
/// with the next block itself where it can (see the end of its loop), so the
/// block, the budget left after it was charged, and the self-loop allowance
/// its pass started with are run's again when runOps returns.
pub const Chain = struct {
    blk: *kwemu.Block,
    left: u64,
    cap: u64,
};

pub const Result = struct {
    next: Next,
    op: [*]const Op,
    left: u64,
};

inline fn accessError(s: c.St, err: c.Error, op: [*]const Op, left: u64) Result {
    if (err != error.PageFault) {
        _ = c.accessTrap(s, err);
        return .{ .next = .trap, .op = op, .left = left };
    }
    return .{ .next = .fault, .op = op, .left = left };
}

pub const RawReader = struct {
    ptr: [*]const u8,
    pos: usize = 0,
    len: usize,

    pub inline fn next(self: *RawReader) d.DecodeError!u8 {
        if (self.pos >= self.len) return error.TooLong;
        const b = self.ptr[self.pos];
        self.pos += 1;
        return b;
    }

    pub inline fn peek(self: *RawReader) d.DecodeError!u8 {
        if (self.pos >= self.len) return error.TooLong;
        return self.ptr[self.pos];
    }
};

inline fn widthMask(size: u8) u64 {
    return switch (size) {
        8 => 0xff,
        16 => 0xffff,
        32 => 0xffff_ffff,
        else => 0xffff_ffff_ffff_ffff,
    };
}

inline fn signBit(size: u8) u64 {
    return switch (size) {
        8 => 0x80,
        16 => 0x8000,
        32 => 0x8000_0000,
        else => 0x8000_0000_0000_0000,
    };
}

inline fn sextVal(v: u64, bits: u8) u64 {
    return switch (bits) {
        8 => @bitCast(@as(i64, @as(i8, @bitCast(@as(u8, @truncate(v)))))),
        16 => @bitCast(@as(i64, @as(i16, @bitCast(@as(u16, @truncate(v)))))),
        32 => @bitCast(@as(i64, @as(i32, @bitCast(@as(u32, @truncate(v)))))),
        else => v,
    };
}

inline fn readGprCode(r: *const Regs, code: u8) u64 {
    if (code >= 16) return (r.gpr[code - 16] >> 8) & 0xff;
    return r.gpr[code];
}

inline fn writeGpr8Code(r: *Regs, code: u8, val: u64) void {
    if (code >= 16) {
        const idx = code - 16;
        r.gpr[idx] = (r.gpr[idx] & ~@as(u64, 0xff00)) | ((val & 0xff) << 8);
    } else {
        r.gpr[code] = (r.gpr[code] & ~@as(u64, 0xff)) | (val & 0xff);
    }
}

inline fn writeGprSized(r: *Regs, idx: u8, size: u8, val: u64) void {
    if (size == 8) {
        writeGpr8Code(r, idx, val);
    } else if (size == 16) {
        r.gpr[idx] = (r.gpr[idx] & ~@as(u64, 0xffff)) | (val & 0xffff);
    } else if (size == 32) {
        r.gpr[idx] = val & 0xffff_ffff;
    } else {
        r.gpr[idx] = val;
    }
}

inline fn calcEa(s: c.St, op: Op) u64 {
    const r = s.r;
    const base_code: u8 = op.e & 0x1f;
    const scale: u6 = @truncate((op.e >> 5) & 3);
    const addr32 = (op.e & 0x80) != 0;
    const idx_code: u8 = op.aux & 0x1f;
    const fs_seg = (op.aux & 0x20) != 0;

    var addr: u64 = 0;
    if (base_code < 16) {
        addr = if (addr32) (r.gpr[base_code] & 0xffff_ffff) else r.gpr[base_code];
    }
    if (idx_code < 16) {
        const iv = if (addr32) (r.gpr[idx_code] & 0xffff_ffff) else r.gpr[idx_code];
        addr +%= iv << scale;
    }
    addr +%= op.imm;
    if (addr32) addr &= 0xffff_ffff;
    const segment: u8 = if (op.h == .lea_m) 0 else if (fs_seg) 5 else if (base_code == 4 or base_code == 5 or base_code == 12 or base_code == 13) 3 else 4;
    return c.segmentAddress(s, segment, addr);
}

inline fn readScalar(s: c.St, va: u64, size: u8) c.Error!u64 {
    return switch (size) {
        8 => try c.readMem(s, u8, va),
        16 => try c.readMem(s, u16, va),
        32 => try c.readMem(s, u32, va),
        else => try c.readMem(s, u64, va),
    };
}

inline fn writeScalar(s: c.St, va: u64, size: u8, value: u64) c.Error!void {
    switch (size) {
        8 => try c.writeMem(s, u8, va, @truncate(value)),
        16 => try c.writeMem(s, u16, va, @truncate(value)),
        32 => try c.writeMem(s, u32, va, @truncate(value)),
        else => try c.writeMem(s, u64, va, value),
    }
}

fn branchTarget(s: c.St, op: Op) c.Error!u64 {
    if (op.h == .jmp_r or op.h == .call_r) return c.maskVa(s.r, s.r.gpr[op.d]);
    const va = calcEa(s, op);
    return if (op.sz == 32) try c.readMem(s, u32, va) else try c.readMem(s, u64, va);
}

inline fn execShiftOp(r: *Regs, op_d: u8, kind: u8, size: u8, raw_cnt: u64) void {
    if (size < 32) return execNarrowShiftOp(r, op_d, kind, size, raw_cnt);
    const mask_cnt: u64 = if (size == 64) 63 else 31;
    const count: u8 = @intCast(raw_cnt & mask_cnt);
    if (count == 0) {
        if (size == 32) r.gpr[op_d] &= 0xffff_ffff;
        return;
    }
    if (kind >= 3) {
        const old = r.gpr[op_d];
        const v = if (size == 32)
            @as(u64, if (kind == 3) std.math.rotl(u32, @truncate(old), count) else std.math.rotr(u32, @truncate(old), count))
        else if (kind == 3) std.math.rotl(u64, old, count) else std.math.rotr(u64, old, count);
        writeGprSized(r, op_d, size, v);
        const cf = if (kind == 3) (v & 1) else (v >> @intCast(size - 1));
        const of = if (kind == 3) (v >> @intCast(size - 1)) ^ cf else (v >> @intCast(size - 1)) ^ (v >> @intCast(size - 2));
        r.rflags = (r.rflags & ~(c.CF | c.OF)) | cf | (if (count == 1) (of & 1) << 11 else 0);
        return;
    }
    const m = widthMask(size);
    const sb = signBit(size);
    var v = r.gpr[op_d] & m;
    var cf = false;
    var of = false;
    const sh: u6 = @intCast(count);
    switch (kind) {
        0 => {
            cf = ((v >> @intCast(size - count)) & 1) != 0;
            v = (v << sh) & m;
            of = ((v & sb) != 0) != cf;
        },
        1 => {
            of = (v & sb) != 0;
            cf = ((v >> @intCast(count - 1)) & 1) != 0;
            v = v >> sh;
        },
        else => {
            of = false;
            cf = ((v >> @intCast(count - 1)) & 1) != 0;
            const sx = sextVal(v, size);
            v = @as(u64, @bitCast(@as(i64, @bitCast(sx)) >> sh)) & m;
        },
    }
    writeGprSized(r, op_d, size, v);
    var f = r.rflags & ~(c.CF | c.OF | c.SF | c.ZF | c.PF | c.AF);
    if (cf) f |= c.CF;
    if (count == 1 and of) f |= c.OF;
    if (v == 0) f |= c.ZF;
    if ((v & sb) != 0) f |= c.SF;
    f |= c.parity8(@truncate(v));
    r.rflags = f;
}

// Keep narrow alias and oversized-count handling out of the wide shift
// and central dispatch code. Those paths retain their specialized rotates.
noinline fn execNarrowShiftOp(r: *Regs, op_d: u8, kind: u8, size: u8, raw_cnt: u64) void {
    std.debug.assert(size == 8 or size == 16);
    const count: u8 = @intCast(raw_cnt & 31);
    if (count == 0) return;
    if (kind >= 3) {
        const old = readGprCode(r, op_d) & widthMask(size);
        const turn = count % size;
        const v = if (turn == 0) old else blk: {
            const sh: u6 = @intCast(turn);
            const other: u6 = @intCast(size - turn);
            break :blk (if (kind == 3) (old << sh) | (old >> other) else (old >> sh) | (old << other)) & widthMask(size);
        };
        writeGprSized(r, op_d, size, v);
        const cf = if (kind == 3) (v & 1) else (v >> @intCast(size - 1));
        const of = if (kind == 3) (v >> @intCast(size - 1)) ^ cf else (v >> @intCast(size - 1)) ^ (v >> @intCast(size - 2));
        r.rflags = (r.rflags & ~(c.CF | c.OF)) | cf | (if (count == 1) (of & 1) << 11 else 0);
        return;
    }
    const m = widthMask(size);
    const sb = signBit(size);
    var v = readGprCode(r, op_d) & m;
    var cf = false;
    var of = false;
    const sh: u6 = @intCast(count);
    switch (kind) {
        0 => {
            if (count >= size) {
                cf = count == size and (v & 1) != 0;
                v = 0;
            } else {
                cf = ((v >> @intCast(size - count)) & 1) != 0;
                v = (v << sh) & m;
            }
            of = ((v & sb) != 0) != cf;
        },
        1 => {
            of = (v & sb) != 0;
            if (count >= size) {
                cf = count == size and (v & sb) != 0;
                v = 0;
            } else {
                cf = ((v >> @intCast(count - 1)) & 1) != 0;
                v = v >> sh;
            }
        },
        else => {
            of = false;
            if (count >= size) {
                cf = (v & sb) != 0;
                v = if (cf) m else 0;
            } else {
                cf = ((v >> @intCast(count - 1)) & 1) != 0;
                const sx = sextVal(v, size);
                v = @as(u64, @bitCast(@as(i64, @bitCast(sx)) >> sh)) & m;
            }
        },
    }
    writeGprSized(r, op_d, size, v);
    var f = r.rflags & ~(c.CF | c.OF | c.SF | c.ZF | c.PF | c.AF);
    if (cf) f |= c.CF;
    if (count == 1 and of) f |= c.OF;
    if (v == 0) f |= c.ZF;
    if ((v & sb) != 0) f |= c.SF;
    f |= c.parity8(@truncate(v));
    r.rflags = f;
}

inline fn mulSigned64(a: u64, b: u64) struct { hi: u64, lo: u64 } {
    const p = c.fpu.mul64(a, b);
    var hi = p.hi;
    if (@as(i64, @bitCast(a)) < 0) hi -%= b;
    if (@as(i64, @bitCast(b)) < 0) hi -%= a;
    return .{ .hi = hi, .lo = p.lo };
}

inline fn execImul(r: *Regs, dst: u8, a_in: u64, b_in: u64, size: u8) void {
    const a = sextVal(a_in, size);
    const b = sextVal(b_in, size);
    const p = mulSigned64(a, b);
    const res = p.lo & widthMask(size);
    const trunc = sextVal(res, size) != p.lo or ((@as(i64, @bitCast(p.lo)) < 0) and p.hi != 0xffff_ffff_ffff_ffff) or ((@as(i64, @bitCast(p.lo)) >= 0) and p.hi != 0);
    writeGprSized(r, dst, size, res);
    var f = r.rflags & ~(c.CF | c.OF);
    if (trunc) f |= (c.CF | c.OF);
    r.rflags = f;
}

inline fn execBit(r: *Regs, op: Op) void {
    const bk: ops.BitKind = @enumFromInt(op.aux);
    const size = op.sz;
    const m = widthMask(size);
    const sb = signBit(size);
    const s1_reg: u8 = op.e >> 4;
    const s2_reg: u8 = op.e & 0xf;
    switch (bk) {
        .bswap => {
            if (size == 64) {
                r.gpr[op.d] = @byteSwap(r.gpr[op.d]);
            } else {
                const v: u32 = @truncate(r.gpr[op.d]);
                r.gpr[op.d] = @byteSwap(v);
            }
        },
        .popcnt => {
            const v = r.gpr[op.e] & m;
            const cnt: u64 = @popCount(v);
            writeGprSized(r, op.d, size, cnt);
            var f = r.rflags & ~(c.CF | c.OF | c.SF | c.ZF | c.AF | c.PF);
            if (cnt == 0) f |= c.ZF;
            r.rflags = f;
        },
        .lzcnt => {
            const v = r.gpr[op.e] & m;
            const cnt: u64 = if (v == 0) size else if (size == 32) @clz(@as(u32, @truncate(v))) else @clz(v);
            writeGprSized(r, op.d, size, cnt);
            var f = r.rflags & ~(c.CF | c.ZF);
            if (v == 0) f |= c.CF;
            if (cnt == 0) f |= c.ZF;
            r.rflags = f;
        },
        .tzcnt => {
            const v = r.gpr[op.e] & m;
            const cnt: u64 = if (v == 0) size else if (size == 32) @ctz(@as(u32, @truncate(v))) else @ctz(v);
            writeGprSized(r, op.d, size, cnt);
            var f = r.rflags & ~(c.CF | c.ZF);
            if (v == 0) f |= c.CF;
            if (cnt == 0) f |= c.ZF;
            r.rflags = f;
        },
        .andn => {
            const v1 = r.gpr[s1_reg] & m;
            const v2 = r.gpr[s2_reg] & m;
            const res = ((~v1) & v2) & m;
            writeGprSized(r, op.d, size, res);
            var f = r.rflags & ~(c.CF | c.OF | c.ZF | c.SF);
            if (res == 0) f |= c.ZF;
            if ((res & sb) != 0) f |= c.SF;
            r.rflags = f;
        },
        .shlx => {
            const sh: u6 = @intCast(r.gpr[s1_reg] & (size - 1));
            const res = ((r.gpr[s2_reg] & m) << sh) & m;
            writeGprSized(r, op.d, size, res);
        },
        .shrx => {
            const sh: u6 = @intCast(r.gpr[s1_reg] & (size - 1));
            const res = (r.gpr[s2_reg] & m) >> sh;
            writeGprSized(r, op.d, size, res);
        },
        .sarx => {
            const sh: u6 = @intCast(r.gpr[s1_reg] & (size - 1));
            const sx = sextVal(r.gpr[s2_reg] & m, size);
            const res = @as(u64, @bitCast(@as(i64, @bitCast(sx)) >> sh)) & m;
            writeGprSized(r, op.d, size, res);
        },
        .rorx => {
            const v = r.gpr[op.e] & m;
            const cnt: u6 = @intCast(op.imm & (size - 1));
            const res = if (size == 64) std.math.rotr(u64, v, cnt) else std.math.rotr(u32, @truncate(v), @as(u5, @intCast(cnt)));
            writeGprSized(r, op.d, size, res);
        },
        .bsf, .bsr => {
            const v = r.gpr[op.e] & m;
            if (v == 0) {
                r.rflags |= c.ZF;
                if (size == 32) r.gpr[op.d] &= 0xffff_ffff;
            } else {
                r.rflags &= ~c.ZF;
                r.gpr[op.d] = if (bk == .bsf) @ctz(v) else 63 - @as(u64, @clz(v));
            }
        },
        .bzhi => {
            const idx: u8 = @truncate(r.gpr[s1_reg]);
            const v = r.gpr[s2_reg] & m;
            const res = if (idx >= size) v else v & ((@as(u64, 1) << @intCast(idx)) - 1);
            writeGprSized(r, op.d, size, res);
            var f = r.rflags & ~(c.CF | c.OF | c.ZF | c.SF);
            if (idx >= size) f |= c.CF;
            if (res == 0) f |= c.ZF;
            if ((res & sb) != 0) f |= c.SF;
            r.rflags = f;
        },
        .bt => {
            const bit: u6 = @intCast(r.gpr[s1_reg] & (size - 1));
            r.rflags = (r.rflags & ~c.CF) | ((r.gpr[s2_reg] >> bit) & 1);
        },
        .blsi, .blsmsk, .blsr => {
            const v = r.gpr[op.e] & m;
            const res = switch (bk) {
                .blsr => (v & (v -% 1)) & m,
                .blsmsk => (v ^ (v -% 1)) & m,
                else => (v & (0 -% v)) & m,
            };
            writeGprSized(r, op.d, size, res);
            var f = r.rflags & ~(c.CF | c.OF | c.ZF | c.SF);
            if (bk == .blsi) {
                if (v != 0) f |= c.CF;
            } else {
                if (v == 0) f |= c.CF;
            }
            if (res == 0) f |= c.ZF;
            if ((res & sb) != 0) f |= c.SF;
            r.rflags = f;
        },
    }
}

inline fn writeVecOut(r: *Regs, dst: u4, is_vex: bool, is_256: bool, v: [4]u64) void {
    if (!is_vex) {
        r.ymm[dst][0] = v[0];
        r.ymm[dst][1] = v[1];
    } else if (!is_256) {
        r.ymm[dst] = .{ v[0], v[1], 0, 0 };
    } else {
        r.ymm[dst] = v;
    }
}

inline fn getL8(v: [4]u64, i: usize) u8 {
    return @truncate(v[i >> 3] >> @intCast((i & 7) * 8));
}
inline fn setL8(v: *[4]u64, i: usize, val: u8) void {
    const sh: u6 = @intCast((i & 7) * 8);
    v[i >> 3] = (v[i >> 3] & ~(@as(u64, 0xff) << sh)) | (@as(u64, val) << sh);
}
inline fn getL16(v: [4]u64, i: usize) u16 {
    return @truncate(v[i >> 2] >> @intCast((i & 3) * 16));
}
inline fn setL16(v: *[4]u64, i: usize, val: u16) void {
    const sh: u6 = @intCast((i & 3) * 16);
    v[i >> 2] = (v[i >> 2] & ~(@as(u64, 0xffff) << sh)) | (@as(u64, val) << sh);
}
inline fn getL32(v: [4]u64, i: usize) u32 {
    return @truncate(v[i >> 1] >> @intCast((i & 1) * 32));
}
inline fn setL32(v: *[4]u64, i: usize, val: u32) void {
    const sh: u6 = @intCast((i & 1) * 32);
    v[i >> 1] = (v[i >> 1] & ~(@as(u64, 0xffff_ffff) << sh)) | (@as(u64, val) << sh);
}

inline fn saturatingAddSub(comptime T: type, comptime subtract: bool, a: T, b: T, signed: bool) T {
    if (signed) {
        const S = if (T == u8) i8 else i16;
        const x: S = @bitCast(a);
        const y: S = @bitCast(b);
        return @bitCast(if (subtract) x -| y else x +| y);
    }
    return if (subtract) a -| b else a +| b;
}

// Vector temporaries otherwise enlarge the central dispatch's Wasm frame,
// slowing integer-only blocks as well as vector execution.
pub fn execVecOp(r: *Regs, op: Op) void {
    execVecOpWith(r, op, r.ymm[op.e & 0xf]);
}

/// execVecOp with the second source b (a register's, or memory's for a vec_m helper op).
noinline fn execVecOpWith(r: *Regs, op: Op, b: [4]u64) void {
    const is_vex = (op.sz & 0x80) != 0;
    const is_256 = (op.sz & 0x40) != 0;
    const vk: ops.VecKind = @enumFromInt(op.sz & 0x3f);
    const dst: u4 = @truncate(op.d);
    const s1: u4 = @truncate(op.e >> 4);
    const s2: u4 = @truncate(op.e & 0xf);
    const nlanes32: usize = if (is_256) 8 else 4;
    const nlanes64: usize = if (is_256) 4 else 2;
    const nbytes: usize = if (is_256) 32 else 16;
    const a = r.ymm[s1];
    var out: [4]u64 = .{ 0, 0, 0, 0 };

    switch (vk) {
        .vmov => writeVecOut(r, dst, is_vex, is_256, b),
        .movq => writeVecOut(r, dst, is_vex, false, .{ b[0], 0, 0, 0 }),
        .unpack => {
            switch (@as(u3, @truncate(op.aux))) {
                inline 0...7 => |control| {
                    const mask: @Vector(16, i32) = comptime blk: {
                        var m: [16]i32 = undefined;
                        for (ops.unpackMask(control), 0..) |index, i| m[i] = if (index < 16) index else ~@as(i32, index - 16);
                        break :blk m;
                    };
                    for (0..(if (is_256) @as(usize, 2) else 1)) |lane| {
                        const av: @Vector(16, u8) = @bitCast([2]u64{ a[lane * 2], a[lane * 2 + 1] });
                        const bv: @Vector(16, u8) = @bitCast([2]u64{ b[lane * 2], b[lane * 2 + 1] });
                        const q: [2]u64 = @bitCast(@shuffle(u8, av, bv, mask));
                        out[lane * 2] = q[0];
                        out[lane * 2 + 1] = q[1];
                    }
                },
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .fp_s => {
            // lane 0 from the operation (or from b), the rest of the low 128 bits from a
            out = a;
            const is_f64 = (op.aux & 4) != 0;
            if ((op.aux & 8) != 0) {
                if (is_f64) out[0] = b[0] else setL32(&out, 0, getL32(b, 0));
            } else if (is_f64) {
                out[0] = switch (op.aux & 3) {
                    0 => so.f64Op(r, a[0], b[0], .add),
                    1 => so.f64Op(r, a[0], b[0], .sub),
                    2 => so.f64Op(r, a[0], b[0], .mul),
                    else => so.f64Op(r, a[0], b[0], .div),
                };
            } else {
                const x = getL32(a, 0);
                const y = getL32(b, 0);
                setL32(&out, 0, switch (op.aux & 3) {
                    0 => so.f32Op(r, x, y, .add),
                    1 => so.f32Op(r, x, y, .sub),
                    2 => so.f32Op(r, x, y, .mul),
                    else => so.f32Op(r, x, y, .div),
                });
            }
            writeVecOut(r, dst, is_vex, false, out);
        },
        .vzero => {
            if (op.aux == 0) {
                for (0..16) |i| c.zeroYmmHi(r, @intCast(i));
            } else {
                for (0..16) |i| r.ymm[i] = .{ 0, 0, 0, 0 };
            }
        },
        .vand => {
            for (0..nlanes64) |i| out[i] = a[i] & b[i];
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .vandn => {
            for (0..nlanes64) |i| out[i] = (~a[i]) & b[i];
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .vor => {
            for (0..nlanes64) |i| out[i] = a[i] | b[i];
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .vxor => {
            for (0..nlanes64) |i| out[i] = a[i] ^ b[i];
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .paddb => {
            if (op.aux == 0) {
                for (0..nbytes) |i| setL8(&out, i, getL8(a, i) +% getL8(b, i));
            } else {
                for (0..nbytes) |i| setL8(&out, i, saturatingAddSub(u8, false, getL8(a, i), getL8(b, i), op.aux == 2));
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .paddw => {
            if (op.aux == 0) {
                for (0..nbytes / 2) |i| setL16(&out, i, getL16(a, i) +% getL16(b, i));
            } else {
                for (0..nbytes / 2) |i| setL16(&out, i, saturatingAddSub(u16, false, getL16(a, i), getL16(b, i), op.aux == 2));
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .paddd => {
            for (0..nlanes32) |i| setL32(&out, i, getL32(a, i) +% getL32(b, i));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .paddq => {
            for (0..nlanes64) |i| out[i] = a[i] +% b[i];
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .psubb => {
            if (op.aux == 0) {
                for (0..nbytes) |i| setL8(&out, i, getL8(a, i) -% getL8(b, i));
            } else {
                for (0..nbytes) |i| setL8(&out, i, saturatingAddSub(u8, true, getL8(a, i), getL8(b, i), op.aux == 2));
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .psubw => {
            if (op.aux == 0) {
                for (0..nbytes / 2) |i| setL16(&out, i, getL16(a, i) -% getL16(b, i));
            } else {
                for (0..nbytes / 2) |i| setL16(&out, i, saturatingAddSub(u16, true, getL16(a, i), getL16(b, i), op.aux == 2));
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .psubd => {
            for (0..nlanes32) |i| setL32(&out, i, getL32(a, i) -% getL32(b, i));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .psubq => {
            for (0..nlanes64) |i| out[i] = a[i] -% b[i];
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpeqb => {
            for (0..nlanes64) |i| out[i] = sse_avx.eqLanes(8, a[i], b[i]);
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpeqw => {
            for (0..nlanes64) |i| out[i] = sse_avx.eqLanes(16, a[i], b[i]);
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpeqd => {
            for (0..nlanes64) |i| out[i] = sse_avx.eqLanes(32, a[i], b[i]);
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpeqq => {
            for (0..nlanes64) |i| out[i] = if (a[i] == b[i]) 0xffff_ffff_ffff_ffff else 0;
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpgtb => {
            for (0..nbytes) |i| setL8(&out, i, if (@as(i8, @bitCast(getL8(a, i))) > @as(i8, @bitCast(getL8(b, i)))) 0xff else 0);
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpgtw => {
            for (0..nbytes / 2) |i| setL16(&out, i, if (@as(i16, @bitCast(getL16(a, i))) > @as(i16, @bitCast(getL16(b, i)))) 0xffff else 0);
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpgtd => {
            for (0..nlanes32) |i| setL32(&out, i, if (@as(i32, @bitCast(getL32(a, i))) > @as(i32, @bitCast(getL32(b, i)))) 0xffff_ffff else 0);
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pcmpgtq => {
            for (0..nlanes64) |i| out[i] = if (@as(i64, @bitCast(a[i])) > @as(i64, @bitCast(b[i]))) 0xffff_ffff_ffff_ffff else 0;
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pminub => {
            for (0..nbytes) |i| setL8(&out, i, @min(getL8(a, i), getL8(b, i)));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pmaxub => {
            for (0..nbytes) |i| setL8(&out, i, @max(getL8(a, i), getL8(b, i)));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pminsb => {
            for (0..nbytes) |i| setL8(&out, i, @bitCast(@min(@as(i8, @bitCast(getL8(a, i))), @as(i8, @bitCast(getL8(b, i))))));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pmaxsb => {
            for (0..nbytes) |i| setL8(&out, i, @bitCast(@max(@as(i8, @bitCast(getL8(a, i))), @as(i8, @bitCast(getL8(b, i))))));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pminsw => {
            for (0..nbytes / 2) |i| setL16(&out, i, @bitCast(@min(@as(i16, @bitCast(getL16(a, i))), @as(i16, @bitCast(getL16(b, i))))));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pmaxsw => {
            for (0..nbytes / 2) |i| setL16(&out, i, @bitCast(@max(@as(i16, @bitCast(getL16(a, i))), @as(i16, @bitCast(getL16(b, i))))));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pminud => {
            for (0..nlanes32) |i| setL32(&out, i, @min(getL32(a, i), getL32(b, i)));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pmaxud => {
            for (0..nlanes32) |i| setL32(&out, i, @max(getL32(a, i), getL32(b, i)));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pminsd => {
            for (0..nlanes32) |i| setL32(&out, i, @bitCast(@min(@as(i32, @bitCast(getL32(a, i))), @as(i32, @bitCast(getL32(b, i))))));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pmaxsd => {
            for (0..nlanes32) |i| setL32(&out, i, @bitCast(@max(@as(i32, @bitCast(getL32(a, i))), @as(i32, @bitCast(getL32(b, i))))));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pmovmskb => {
            var mask: u32 = 0;
            for (0..nbytes) |i| {
                if ((getL8(b, i) & 0x80) != 0) mask |= @as(u32, 1) << @intCast(i);
            }
            r.gpr[dst] = mask;
        },
        .pshufb => {
            for (0..(if (is_256) @as(usize, 2) else @as(usize, 1))) |l128| {
                const base = l128 * 16;
                for (0..16) |i| {
                    const ctrl = getL8(b, base + i);
                    setL8(&out, base + i, if ((ctrl & 0x80) != 0) 0 else getL8(a, base + (ctrl & 15)));
                }
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pshufw => {
            const imm: u8 = @truncate(op.imm);
            const first: usize = if (op.imm & 0x100 != 0) 4 else 0;
            out = b;
            for (0..(if (is_256) @as(usize, 2) else 1)) |lane| {
                const base = lane * 8 + first;
                for (0..4) |i| setL16(&out, base + i, getL16(b, base + ((imm >> @intCast(i * 2)) & 3)));
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .palignr => {
            const imm: usize = @intCast(op.imm & 0xff);
            if (imm < 32) {
                for (0..(if (is_256) @as(usize, 2) else 1)) |lane| {
                    const base = lane * 16;
                    for (0..16) |i| {
                        const at = imm + i;
                        setL8(&out, base + i, if (at < 16) getL8(b, base + at) else if (at < 32) getL8(a, base + at - 16) else 0);
                    }
                }
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pshufd => {
            const imm: u8 = @truncate(op.imm);
            for (0..(if (is_256) @as(usize, 2) else @as(usize, 1))) |l128| {
                const base = l128 * 4;
                for (0..4) |i| setL32(&out, base + i, getL32(b, base + ((imm >> @intCast(i * 2)) & 3)));
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .psllw_i, .psrlw_i, .psraw_i => {
            const sh_imm = op.imm;
            const sh: u4 = @truncate(@min(sh_imm, 16));
            for (0..nbytes / 2) |i| {
                const x = getL16(b, i);
                const rv: u16 = switch (vk) {
                    .psrlw_i => if (sh_imm >= 16) 0 else x >> sh,
                    .psraw_i => if (sh_imm >= 16) @as(u16, @bitCast(@as(i16, @bitCast(x)) >> 15)) else @bitCast(@as(i16, @bitCast(x)) >> sh),
                    else => if (sh_imm >= 16) 0 else x << sh,
                };
                setL16(&out, i, rv);
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pslld_i, .psrld_i, .psrad_i => {
            const sh_imm = op.imm;
            const sh: u5 = @truncate(@min(sh_imm, 32));
            for (0..nlanes32) |i| {
                const x = getL32(b, i);
                const rv: u32 = switch (vk) {
                    .psrld_i => if (sh_imm >= 32) 0 else x >> sh,
                    .psrad_i => if (sh_imm >= 32) @as(u32, @bitCast(@as(i32, @bitCast(x)) >> 31)) else @bitCast(@as(i32, @bitCast(x)) >> sh),
                    else => if (sh_imm >= 32) 0 else x << sh,
                };
                setL32(&out, i, rv);
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .psllq_i, .psrlq_i => {
            const sh_imm = op.imm;
            const sh: u6 = @truncate(@min(sh_imm, 63));
            for (0..nlanes64) |i| out[i] = if (sh_imm >= 64) 0 else if (vk == .psrlq_i) b[i] >> sh else b[i] << sh;
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .vpbroadcastb => {
            const v = getL8(b, 0);
            for (0..nbytes) |i| setL8(&out, i, v);
            writeVecOut(r, dst, true, is_256, out);
        },
        .vpbroadcastw => {
            const v = getL16(b, 0);
            for (0..nbytes / 2) |i| setL16(&out, i, v);
            writeVecOut(r, dst, true, is_256, out);
        },
        .vpbroadcastd => {
            const v = getL32(b, 0);
            for (0..nlanes32) |i| setL32(&out, i, v);
            writeVecOut(r, dst, true, is_256, out);
        },
        .vpbroadcastq => {
            for (0..nlanes64) |i| out[i] = b[0];
            writeVecOut(r, dst, true, is_256, out);
        },
        .mov_g2x => {
            const v = if (op.aux == 64) r.gpr[s2] else (r.gpr[s2] & 0xffff_ffff);
            writeVecOut(r, dst, is_vex, false, .{ v, 0, 0, 0 });
        },
        .mov_x2g => {
            const v = b[0];
            writeGprSized(r, dst, op.aux, v);
        },
        .aesenc => {
            const res = so.aesEnc(.{ a[0], a[1] }, .{ b[0], b[1] }, false);
            writeVecOut(r, dst, is_vex, false, .{ res[0], res[1], 0, 0 });
        },
        .aesenclast => {
            const res = so.aesEnc(.{ a[0], a[1] }, .{ b[0], b[1] }, true);
            writeVecOut(r, dst, is_vex, false, .{ res[0], res[1], 0, 0 });
        },
        .aesdec => {
            const res = so.aesDec(.{ a[0], a[1] }, .{ b[0], b[1] }, false);
            writeVecOut(r, dst, is_vex, false, .{ res[0], res[1], 0, 0 });
        },
        .aesdeclast => {
            const res = so.aesDec(.{ a[0], a[1] }, .{ b[0], b[1] }, true);
            writeVecOut(r, dst, is_vex, false, .{ res[0], res[1], 0, 0 });
        },
        .aesimc => {
            const res = so.aesImc(.{ b[0], b[1] });
            writeVecOut(r, dst, is_vex, false, .{ res[0], res[1], 0, 0 });
        },
        .sha256rnds2 => {
            const res = so.sha256Rnds2(.{ a[0], a[1] }, .{ b[0], b[1] }, .{ r.ymm[0][0], r.ymm[0][1] });
            writeVecOut(r, dst, false, false, .{ res[0], res[1], 0, 0 });
        },
        .sha256msg1 => {
            const res = so.sha256Msg1(.{ a[0], a[1] }, .{ b[0], b[1] });
            writeVecOut(r, dst, false, false, .{ res[0], res[1], 0, 0 });
        },
        .sha256msg2 => {
            const res = so.sha256Msg2(.{ a[0], a[1] }, .{ b[0], b[1] });
            writeVecOut(r, dst, false, false, .{ res[0], res[1], 0, 0 });
        },
        .pmulld => {
            for (0..nlanes32) |i| setL32(&out, i, getL32(a, i) *% getL32(b, i));
            writeVecOut(r, dst, is_vex, is_256, out);
        },
        .pmul_wide => {
            if (op.aux == 0) {
                for (0..nlanes64) |i| out[i] = @as(u64, getL32(a, i * 2)) * @as(u64, getL32(b, i * 2));
            } else {
                for (0..nlanes32) |i| {
                    const a0: i32 = @as(i16, @bitCast(getL16(a, i * 2)));
                    const a1: i32 = @as(i16, @bitCast(getL16(a, i * 2 + 1)));
                    const b0: i32 = @as(i16, @bitCast(getL16(b, i * 2)));
                    const b1: i32 = @as(i16, @bitCast(getL16(b, i * 2 + 1)));
                    setL32(&out, i, @bitCast(a0 * b0 +% a1 * b1));
                }
            }
            writeVecOut(r, dst, is_vex, is_256, out);
        },
    }
}

/// A helper op's memory operand (see ops.HelperKind), checked as
/// decode.effectiveAddress checks it.
inline fn helperEa(s: c.St, op: Op, next_va: u64) c.Error!u64 {
    return c.checkAccessVa(s, calcEa(s, ops.immediateMemAddress(op, next_va, false)));
}

/// Runs a helper op as decode.execInsn runs its instruction: the same
/// accesses in the same order, and no change to registers or flags when one
/// faults. The caller has called beginInstruction.
pub fn execHelper(s: c.St, op: Op, next_va: u64) c.Error!c.Exit {
    const r = s.r;
    const mem = (op.aux & 0x80) != 0;
    const size = op.sz;
    switch (ops.helperKind(op)) {
        .muldiv => {
            const val = if (mem) try readScalar(s, try helperEa(s, op, next_va), size) else r.gpr[op.e] & widthMask(size);
            return alu.mulDiv(s, @truncate(op.imm >> 32), size, val);
        },
        .cmpxchg => {
            // (ctrl.execCmpxchg)
            const locked = (op.aux & 0x40) != 0;
            if (locked) ctl.lockPair();
            defer if (locked) ctl.unlockPair();
            const new_val = r.gpr[op.d] & widthMask(size);
            const acc = r.gpr[c.RAX] & widthMask(size);
            const va = try helperEa(s, op, next_va);
            if (locked and c.smp and (va & ((size >> 3) - 1)) == 0 and (va & 0xfff) + (size >> 3) <= 4096) {
                const ptr = try s.m.rmwPtr(u8, va);
                const fail_val: ?u64 = if (size == 32)
                    (if (@cmpxchgStrong(u32, @as(*allowzero volatile u32, @ptrCast(@alignCast(ptr))), @truncate(acc), @truncate(new_val), .seq_cst, .seq_cst)) |v| @as(u64, v) else null)
                else
                    @cmpxchgStrong(u64, @as(*allowzero volatile u64, @ptrCast(@alignCast(ptr))), acc, new_val, .seq_cst, .seq_cst);
                const old = fail_val orelse acc;
                _ = alu.subWithBorrow(r, acc, old, 0, size);
                if (fail_val != null) writeGprSized(r, c.RAX, size, old);
                return .next;
            }
            const dst = try readScalar(s, va, size);
            const old_flags = r.rflags;
            _ = alu.subWithBorrow(r, acc, dst, 0, size);
            if ((r.rflags & c.ZF) != 0) {
                writeScalar(s, va, size, new_val) catch |err| {
                    r.rflags = old_flags;
                    return err;
                };
            } else {
                writeGprSized(r, c.RAX, size, dst);
            }
            return .next;
        },
        .xchg => {
            // (ctrl.execXchgRm)
            ctl.lockPair();
            defer ctl.unlockPair();
            const va = try helperEa(s, op, next_va);
            const reg_val = r.gpr[op.d] & widthMask(size);
            if (c.smp and (va & ((size >> 3) - 1)) == 0 and (va & 0xfff) + (size >> 3) <= 4096) {
                const ptr = try s.m.rmwPtr(u8, va);
                const old: u64 = if (size == 32)
                    @atomicRmw(u32, @as(*allowzero volatile u32, @ptrCast(@alignCast(ptr))), .Xchg, @truncate(reg_val), .seq_cst)
                else
                    @atomicRmw(u64, @as(*allowzero volatile u64, @ptrCast(@alignCast(ptr))), .Xchg, reg_val, .seq_cst);
                writeGprSized(r, op.d, size, old);
                return .next;
            }
            const old = try readScalar(s, va, size);
            try writeScalar(s, va, size, reg_val);
            writeGprSized(r, op.d, size, old);
            return .next;
        },
        .push_i, .push_m => {
            // (ctrl.execPushImm, ctrl.execGrp5 /6: the read first, then the push)
            const v = if (mem) try c.readMem(s, u64, try helperEa(s, op, next_va)) else sextVal(op.imm, 32);
            const new_sp = r.gpr[c.RSP] -% 8;
            try c.writeMem(s, u64, c.segmentAddress(s, 3, new_sp), v);
            r.gpr[c.RSP] = new_sp;
            return .next;
        },
        .vec_m => {
            const va = try helperEa(s, op, next_va);
            const b: [4]u64 = if ((op.sz & 0x40) != 0) try c.readMem256(s, va) else blk: {
                const x = try c.readMem128(s, va);
                break :blk .{ x[0], x[1], 0, 0 };
            };
            var vop = op;
            vop.d = op.d & 0xf;
            vop.e = op.d & 0xf0;
            vop.aux = @truncate(op.imm >> 32);
            vop.imm = vop.aux;
            execVecOpWith(r, vop, b);
            return .next;
        },
        .movbe => {
            const raw = try readScalar(s, try helperEa(s, op, next_va), size);
            writeGprSized(r, op.d, size, if (size == 32) @byteSwap(@as(u32, @truncate(raw))) else @byteSwap(raw));
            return .next;
        },
        .setcc_m => {
            const v: u8 = @intFromBool(c.evalCc(r.rflags, @truncate(op.imm >> 32)));
            try c.writeMem(s, u8, try helperEa(s, op, next_va), v);
            return .next;
        },
        .mov_half => {
            const v = try c.readMem(s, u64, try helperEa(s, op, next_va));
            r.ymm[op.d & 0xf][@intCast((op.imm >> 32) & 1)] = v;
            return .next;
        },
    }
}

fn genericOp(s: c.St, o: [*]const Op, first_op: [*]const Op, raw_base: [*]const u8, vpage: u64, cap: u64) ?Result {
    const r = s.r;
    const cpu = s.m;
    const is_compat = r.is_compat != 0;
    const cur_va = vpage + o[0].off;
    const next_va = c.maskVa(r, cur_va +% o[0].len);
    // (an op that falls back here keeps other data in imm; its bytes follow the block's previous ones)
    const raw_at: usize = if (o[0].h == .generic) @intCast(o[0].imm) else o[0].off - first_op[0].off;
    var rr: RawReader = .{ .ptr = raw_base + raw_at, .len = o[0].len };
    const insn = d.decode(&rr, is_compat) catch {
        _ = c.ill(s, 0);
        return .{ .next = .trap, .op = o, .left = cap };
    };
    countGeneric(cpu, insn, false);
    const ex = d.execInsn(s, insn, next_va) catch |err| return accessError(s, err, o, cap);
    switch (ex) {
        .next => {
            if (cpu.priv.smc != 0 or cpu.priv.x64.debug_changed or r.interrupt_shadow != 0) {
                r.rip = next_va;
                return .{ .next = .side, .op = o, .left = cap };
            }
            if (@intFromPtr(o + 1) == @intFromPtr(raw_base)) {
                r.rip = next_va;
                return .{ .next = .done, .op = o, .left = cap };
            }
        },
        .jump => return .{ .next = .side, .op = o, .left = cap },
        .trap => return .{ .next = .trap, .op = o, .left = cap },
    }
    return null;
}

// The fast path of runOps. A long-mode task with alignment checks off (the
// state of every 64-bit program that has not set EFLAGS.AC) needs none of
// what the general handlers do around each access: no segment has a base
// or a limit but FS and GS, and no access raises #AC. `fast` in runOps says
// so, and the handlers of the commonest ops then take the short way below
// for an address in `lm_fast_top`; anything else (another mode, AC set, the
// address-size prefix, an address near or past the canonical boundary)
// takes the general code, which decides the exception.
//
// beginInstruction() resets what one instruction may leave for the next
// (the access's segment, RF, the interrupt shadow). Ops of the fast path
// change none of the three, so after one of them it is not called again
// (`dirty`).

/// An address below this is canonical together with the last byte of any
/// scalar access at it: one compare for both of readMem's canonical checks.
const lm_fast_top: u64 = 0x0000_7fff_ffff_f000;

/// calcEa in long mode without the address-size prefix: no segment
/// bookkeeping, FS's base where the operand has the FS prefix.
inline fn eaLm(r: *const Regs, op: Op) u64 {
    const base_code: u8 = op.e & 0x1f;
    const idx_code: u8 = op.aux & 0x1f;
    var addr: u64 = op.imm;
    if (base_code < 16) addr +%= r.gpr[base_code];
    if (idx_code < 16) addr +%= r.gpr[idx_code] << @as(u6, @truncate((op.e >> 5) & 3));
    if ((op.aux & 0x20) != 0) addr +%= r.fs_base;
    return addr;
}

inline fn sizeIndex(size: u8) u2 {
    return switch (size) {
        8 => 0,
        16 => 1,
        32 => 2,
        else => 3,
    };
}

/// alu.aluOp and the write of its result, with the operation and the width
/// as cases known at compile time: each of the 32 is straight-line code.
inline fn aluSized(r: *Regs, dst: u8, op: u3, size: u8, a: u64, b: u64) void {
    switch (@as(u5, op) | @as(u5, sizeIndex(size)) << 3) {
        inline else => |k| {
            const cop: u3 = comptime @truncate(k);
            const csz: u8 = comptime @as(u8, 8) << @as(u2, @truncate(k >> 3));
            const res = alu.aluOpSized(r, cop, csz, a, b);
            if (cop != 7) writeGprSized(r, dst, csz, res);
        },
    }
}

/// alu.setLogicFlags with the width as a case known at compile time.
inline fn logicFlagsSized(r: *Regs, v: u64, size: u8) void {
    switch (sizeIndex(size)) {
        inline else => |k| alu.setLogicFlagsSized(r, v, comptime @as(u8, 8) << k),
    }
}

/// The op of this block's instruction at page offset `off`, if the block
/// decoded one there: a taken jcc_side then goes on with it instead of
/// leaving the block (15 % of the side exits of a GTK start jump forward
/// within their block, 13 % back). The ops are in address order. Forward,
/// the instructions jumped over are given back to the budget; back, the
/// rest of the pass is given back and a new pass is charged, as a jump to
/// the block's start does (the allowance `cap`, an interrupt check).
inline fn inBlock(o: [*]const Op, first_op: [*]const Op, ninsn: u16, off: u16) ?[*]const Op {
    var q = if (off > o[0].off) o + 1 else first_op;
    const last = first_op + ninsn;
    while (q != last and q[0].off < off) q += 1;
    return if (q != last and q[0].off == off) q else null;
}

inline fn opNumber(q: [*]const Op, first_op: [*]const Op) u64 {
    return (@intFromPtr(q) - @intFromPtr(first_op)) / @sizeOf(Op);
}

pub fn runOps(
    start_op: [*]const Op,
    first_op_in: [*]const Op,
    raw_base_in: [*]const u8,
    r: *Regs,
    cpu: *Cpu,
    block_pc: u64,
    vpage_in: u64,
    ninsn_in: u16,
    ch: *Chain,
) Result {
    var o = start_op;
    var first_op = first_op_in;
    var raw_base = raw_base_in;
    var vpage = vpage_in;
    var ninsn = ninsn_in;
    var cap = ch.cap;
    const is_compat = r.is_compat != 0;
    const h = &cpu.priv.hart;
    const s: c.St = .{ .r = r, .h = h, .m = cpu };
    var block_key = block_pc | (@as(u64, @intFromBool(is_compat)) << 63);
    const arena = cpu.opArena(Op);

    // (the 32 inlined cases of aluSized, three times, are past the default quota)
    @setEvalBranchQuota(20000);
    // (the fast path: see above runOps)
    var dirty = true;
    var fast = false;
    while (true) {
        if (dirty) {
            c.beginInstruction(s);
            fast = !is_compat and (r.rflags & 0x40000) == 0;
        }
        dirty = true;
        if (kwemu.stats_on) cpu.priv.stats.op_hist[@intFromEnum(o[0].h)] += 1;
        // an instruction that continues on the next page: its bytes there as they were decoded, else tier.run decodes it again
        if (@as(u32, o[0].off) + o[0].len > 4096) {
            @branchHint(.unlikely);
            if (!crossBytesOk(cpu, vpage + o[0].off, raw_base + (o[0].off - first_op[0].off), o[0].len))
                return .{ .next = .cross, .op = o, .left = cap };
        }
        var pass: enum(u8) { on, done, side } = .on;
        sw: switch (o[0].h) {
            .nop => {
                dirty = false;
            },
            .mov_rr => {
                writeGprSized(r, o[0].d, o[0].sz, readGprCode(r, o[0].e));
                dirty = false;
            },
            .mov_ri => {
                writeGprSized(r, o[0].d, o[0].sz, o[0].imm);
                dirty = false;
            },
            .movzx_rr => {
                const raw = readGprCode(r, o[0].e);
                const val = if (o[0].aux == 8) (raw & 0xff) else (raw & 0xffff);
                writeGprSized(r, o[0].d, o[0].sz, val);
                dirty = false;
            },
            .movsx_rr => {
                const raw = readGprCode(r, o[0].e);
                const val = sextVal(raw, o[0].aux);
                writeGprSized(r, o[0].d, o[0].sz, val);
                dirty = false;
            },
            .alu_rr => {
                aluSized(r, o[0].d, @truncate(o[0].aux), o[0].sz, readGprCode(r, o[0].d), readGprCode(r, o[0].e));
                dirty = false;
            },
            .alu_ri => {
                aluSized(r, o[0].d, @truncate(o[0].aux), o[0].sz, readGprCode(r, o[0].d), o[0].imm);
                dirty = false;
            },
            .alu_m => am: {
                const op = o[0];
                if (fast and (op.e & 0x80) == 0) {
                    const fva = eaLm(r, op);
                    if (fva < lm_fast_top) {
                        const value: u64 = switch (sizeIndex(op.sz)) {
                            0 => cpu.load(u8, fva) catch |err| return accessError(s, err, o, cap),
                            1 => cpu.load(u16, fva) catch |err| return accessError(s, err, o, cap),
                            2 => cpu.load(u32, fva) catch |err| return accessError(s, err, o, cap),
                            3 => cpu.load(u64, fva) catch |err| return accessError(s, err, o, cap),
                        };
                        const dst = op.d & 31;
                        aluSized(r, dst, @truncate(op.d >> 5), op.sz, readGprCode(r, dst), value);
                        dirty = false;
                        break :am;
                    }
                }
                const va = calcEa(s, op);
                const value = readScalar(s, va, op.sz) catch |err| return accessError(s, err, o, cap);
                const dst = op.d & 31;
                const result = alu.aluOp(r, @truncate(op.d >> 5), readGprCode(r, dst), value, op.sz);
                if (result.write) writeGprSized(r, dst, op.sz, result.val);
            },
            .alu_mem => {
                const op = o[0];
                const next_pc = c.maskVa(r, vpage + op.off + op.len);
                const va = calcEa(s, ops.aluMemAddress(op, next_pc, is_compat));
                const lhs = readScalar(s, va, op.sz) catch |err| {
                    const writing = op.d >> 5 != 7 and op.aux & 0x40 == 0;
                    return accessError(s, if (writing) c.rmwReadError(s, err) else err, o, cap);
                };
                const rhs = if (op.aux & 0x80 != 0) ops.memoryImmediate(op) else readGprCode(r, op.d & 31);
                if (op.aux & 0x40 != 0) {
                    alu.setLogicFlags(r, lhs & rhs, op.sz);
                } else {
                    const old_flags = r.rflags;
                    const result = alu.aluOp(r, @truncate(op.d >> 5), lhs, rhs, op.sz);
                    if (result.write) writeScalar(s, va, op.sz, result.val) catch |err| {
                        r.rflags = old_flags;
                        return accessError(s, err, o, cap);
                    };
                    if (cpu.priv.smc != 0) {
                        r.rip = next_pc;
                        pass = .side;
                        break :sw;
                    }
                }
            },
            .imul_m => {
                const op = o[0];
                const value = readScalar(s, calcEa(s, op), op.sz) catch |err| return accessError(s, err, o, cap);
                execImul(r, op.d, r.gpr[op.d], value, op.sz);
            },
            .inc_dec_m => {
                const op = o[0];
                var mem_op = op;
                mem_op.aux &= 0x3f;
                const va = calcEa(s, mem_op);
                const lhs = readScalar(s, va, op.sz) catch |err| return accessError(s, c.rmwReadError(s, err), o, cap);
                const old_flags = r.rflags;
                const res = if (op.aux & 0x40 != 0)
                    alu.subWithBorrow(r, lhs, 1, 0, op.sz)
                else
                    alu.addWithCarry(r, lhs, 1, 0, op.sz);
                r.rflags = (r.rflags & ~c.CF) | (old_flags & c.CF);
                writeScalar(s, va, op.sz, res) catch |err| {
                    r.rflags = old_flags;
                    return accessError(s, err, o, cap);
                };
                if (cpu.priv.smc != 0) {
                    r.rip = c.maskVa(r, vpage + op.off + op.len);
                    pass = .side;
                    break :sw;
                }
            },
            .push_v => {
                const op = o[0];
                var value: u64 = op.imm;
                if (op.aux & 0x80 != 0) {
                    var mem_op = op;
                    mem_op.aux &= 0x3f;
                    value = readScalar(s, calcEa(s, mem_op), 32) catch |err| return accessError(s, err, o, cap);
                }
                const new_sp = c.maskVa(r, r.gpr[c.RSP] -% 4);
                c.writeMem(s, u32, c.segmentAddress(s, 3, new_sp), @truncate(value)) catch |err| return accessError(s, err, o, cap);
                r.gpr[c.RSP] = new_sp & 0xffff_ffff;
                if (cpu.priv.smc != 0) {
                    r.rip = c.maskVa(r, vpage + op.off + op.len);
                    pass = .side;
                    break :sw;
                }
            },
            .test_rr => {
                logicFlagsSized(r, readGprCode(r, o[0].d) & readGprCode(r, o[0].e), o[0].sz);
                dirty = false;
            },
            .test_ri => {
                logicFlagsSized(r, readGprCode(r, o[0].d) & o[0].imm, o[0].sz);
                dirty = false;
            },
            .shift_ri => {
                execShiftOp(r, o[0].d, o[0].aux, o[0].sz, o[0].imm);
                dirty = false;
            },
            .shift_rc => {
                execShiftOp(r, o[0].d, o[0].aux, o[0].sz, r.gpr[c.RCX] & 0xff);
                dirty = false;
            },
            .imul_rr => {
                execImul(r, o[0].d, r.gpr[o[0].d], r.gpr[o[0].e], o[0].sz);
                dirty = false;
            },
            .imul_ri => {
                execImul(r, o[0].d, r.gpr[o[0].e], o[0].imm, o[0].sz);
                dirty = false;
            },
            .neg_not_r => {
                if (o[0].aux == 0) {
                    writeGprSized(r, o[0].d, o[0].sz, (~r.gpr[o[0].d]) & widthMask(o[0].sz));
                } else {
                    const res = alu.subWithBorrow(r, 0, r.gpr[o[0].d], 0, o[0].sz);
                    writeGprSized(r, o[0].d, o[0].sz, res);
                }
                dirty = false;
            },
            .inc_dec_r => {
                const old_cf = r.rflags & c.CF;
                const res = if (o[0].aux != 0)
                    alu.subWithBorrow(r, r.gpr[o[0].d], 1, 0, o[0].sz)
                else
                    alu.addWithCarry(r, r.gpr[o[0].d], 1, 0, o[0].sz);
                r.rflags = (r.rflags & ~c.CF) | old_cf;
                writeGprSized(r, o[0].d, o[0].sz, res);
                dirty = false;
            },
            .cmov_rr => {
                if (c.evalCc(r.rflags, @truncate(o[0].aux))) {
                    writeGprSized(r, o[0].d, o[0].sz, r.gpr[o[0].e]);
                } else if (o[0].sz == 32) {
                    r.gpr[o[0].d] &= 0xffff_ffff;
                }
                dirty = false;
            },
            .setcc_r => {
                const v: u64 = @intFromBool(c.evalCc(r.rflags, @truncate(o[0].aux)));
                writeGpr8Code(r, o[0].d, v);
                dirty = false;
            },
            .bit_r => {
                execBit(r, o[0]);
            },
            .lea_m => {
                // (calcEa names segment 0 for an lea: nothing to reset after it)
                const ea = calcEa(s, o[0]);
                writeGprSized(r, o[0].d, o[0].sz, ea);
                dirty = false;
            },
            .load_u => lu: {
                if (fast and (o[0].e & 0x80) == 0) {
                    const fva = eaLm(r, o[0]);
                    if (fva < lm_fast_top) {
                        const val: u64 = switch (@as(u2, @truncate(o[0].aux >> 6))) {
                            0 => cpu.load(u8, fva) catch |err| return accessError(s, err, o, cap),
                            1 => cpu.load(u16, fva) catch |err| return accessError(s, err, o, cap),
                            2 => cpu.load(u32, fva) catch |err| return accessError(s, err, o, cap),
                            3 => cpu.load(u64, fva) catch |err| return accessError(s, err, o, cap),
                        };
                        writeGprSized(r, o[0].d, o[0].sz, val);
                        dirty = false;
                        break :lu;
                    }
                }
                const raw_va = calcEa(s, o[0]);
                const va = c.checkAccessVa(s, raw_va) catch |err| return accessError(s, err, o, cap);
                const wlog: u2 = @truncate(o[0].aux >> 6);
                const val: u64 = switch (wlog) {
                    0 => c.readMem(s, u8, va) catch |err| return accessError(s, err, o, cap),
                    1 => c.readMem(s, u16, va) catch |err| return accessError(s, err, o, cap),
                    2 => c.readMem(s, u32, va) catch |err| return accessError(s, err, o, cap),
                    3 => c.readMem(s, u64, va) catch |err| return accessError(s, err, o, cap),
                };
                writeGprSized(r, o[0].d, o[0].sz, val);
            },
            .load_s => ls: {
                if (fast and (o[0].e & 0x80) == 0) {
                    const fva = eaLm(r, o[0]);
                    if (fva < lm_fast_top) {
                        const val: u64 = switch (@as(u2, @truncate(o[0].aux >> 6))) {
                            0 => sextVal(cpu.load(u8, fva) catch |err| return accessError(s, err, o, cap), 8),
                            1 => sextVal(cpu.load(u16, fva) catch |err| return accessError(s, err, o, cap), 16),
                            2 => sextVal(cpu.load(u32, fva) catch |err| return accessError(s, err, o, cap), 32),
                            3 => cpu.load(u64, fva) catch |err| return accessError(s, err, o, cap),
                        };
                        writeGprSized(r, o[0].d, o[0].sz, val);
                        dirty = false;
                        break :ls;
                    }
                }
                const raw_va = calcEa(s, o[0]);
                const va = c.checkAccessVa(s, raw_va) catch |err| return accessError(s, err, o, cap);
                const wlog: u2 = @truncate(o[0].aux >> 6);
                const raw: u64 = switch (wlog) {
                    0 => c.readMem(s, u8, va) catch |err| return accessError(s, err, o, cap),
                    1 => c.readMem(s, u16, va) catch |err| return accessError(s, err, o, cap),
                    2 => c.readMem(s, u32, va) catch |err| return accessError(s, err, o, cap),
                    3 => c.readMem(s, u64, va) catch |err| return accessError(s, err, o, cap),
                };
                const bits: u8 = @as(u8, 8) << wlog;
                writeGprSized(r, o[0].d, o[0].sz, sextVal(raw, bits));
            },
            .store_r => sr: {
                if (fast and (o[0].e & 0x80) == 0) {
                    const fva = eaLm(r, o[0]);
                    if (fva < lm_fast_top) {
                        const fv = readGprCode(r, o[0].d);
                        switch (@as(u2, @truncate(o[0].aux >> 6))) {
                            0 => cpu.store(u8, fva, @truncate(fv)) catch |err| return accessError(s, err, o, cap),
                            1 => cpu.store(u16, fva, @truncate(fv)) catch |err| return accessError(s, err, o, cap),
                            2 => cpu.store(u32, fva, @truncate(fv)) catch |err| return accessError(s, err, o, cap),
                            3 => cpu.store(u64, fva, fv) catch |err| return accessError(s, err, o, cap),
                        }
                        if (cpu.priv.smc != 0) {
                            r.rip = vpage + o[0].off + o[0].len;
                            pass = .side;
                            break :sw;
                        }
                        dirty = false;
                        break :sr;
                    }
                }
                const raw_va = calcEa(s, o[0]);
                const va = c.checkAccessVa(s, raw_va) catch |err| return accessError(s, err, o, cap);
                const wlog: u2 = @truncate(o[0].aux >> 6);
                const v = readGprCode(r, o[0].d);
                switch (wlog) {
                    0 => c.writeMem(s, u8, va, @truncate(v)) catch |err| return accessError(s, err, o, cap),
                    1 => c.writeMem(s, u16, va, @truncate(v)) catch |err| return accessError(s, err, o, cap),
                    2 => c.writeMem(s, u32, va, @truncate(v)) catch |err| return accessError(s, err, o, cap),
                    3 => c.writeMem(s, u64, va, v) catch |err| return accessError(s, err, o, cap),
                }
                if (cpu.priv.smc != 0) {
                    r.rip = c.maskVa(r, vpage + o[0].off + o[0].len);
                    pass = .side;
                    break :sw;
                }
            },
            .store_i => {
                const op = o[0];
                const next_pc = c.maskVa(r, vpage + op.off + op.len);
                const va = calcEa(s, ops.immediateMemAddress(op, next_pc, is_compat));
                writeScalar(s, va, op.sz, ops.memoryImmediate(op)) catch |err| return accessError(s, err, o, cap);
                if (cpu.priv.smc != 0) {
                    r.rip = next_pc;
                    pass = .side;
                    break :sw;
                }
            },
            .push_r => pu: {
                if (fast and o[0].sz == 64) {
                    const fsp = r.gpr[c.RSP] -% 8;
                    if (fsp < lm_fast_top) {
                        cpu.store(u64, fsp, r.gpr[o[0].d]) catch |err| return accessError(s, err, o, cap);
                        r.gpr[c.RSP] = fsp;
                        if (cpu.priv.smc != 0) {
                            r.rip = vpage + o[0].off + o[0].len;
                            pass = .side;
                            break :sw;
                        }
                        dirty = false;
                        break :pu;
                    }
                }
                const step: u64 = o[0].sz >> 3;
                const new_sp = c.maskVa(r, r.gpr[c.RSP] -% step);
                if (o[0].sz == 32) {
                    c.writeMem(s, u32, c.segmentAddress(s, 3, new_sp), @truncate(r.gpr[o[0].d])) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = new_sp & 0xffff_ffff;
                } else {
                    c.writeMem(s, u64, c.segmentAddress(s, 3, new_sp), r.gpr[o[0].d]) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = new_sp;
                }
                if (cpu.priv.smc != 0) {
                    r.rip = c.maskVa(r, vpage + o[0].off + o[0].len);
                    pass = .side;
                    break :sw;
                }
            },
            .pop_r => po: {
                if (fast and o[0].sz == 64) {
                    const fsp = r.gpr[c.RSP];
                    if (fsp < lm_fast_top) {
                        const fv = cpu.load(u64, fsp) catch |err| return accessError(s, err, o, cap);
                        r.gpr[c.RSP] = fsp +% 8;
                        r.gpr[o[0].d] = fv;
                        dirty = false;
                        break :po;
                    }
                }
                const step: u64 = o[0].sz >> 3;
                const sp = c.maskVa(r, r.gpr[c.RSP]);
                if (o[0].sz == 32) {
                    const v = c.readMem(s, u32, c.segmentAddress(s, 3, sp)) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = (sp +% step) & 0xffff_ffff;
                    r.gpr[o[0].d] = v;
                } else {
                    const v = c.readMem(s, u64, c.segmentAddress(s, 3, sp)) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = sp +% step;
                    r.gpr[o[0].d] = v;
                }
            },
            .load_v => lv: {
                const raw_va = calcEa(s, o[0]);
                const va = c.checkAccessVa(s, raw_va) catch |err| return accessError(s, err, o, cap);
                const is_vex = (o[0].sz & 0x80) != 0;
                const is_256 = (o[0].sz & 0x3f) == 32;
                const aligned = (o[0].aux & 0x80) != 0;
                const nsc = o[0].sz & 0x0f;
                if (nsc == 4 or nsc == 8) {
                    const arith = (o[0].sz & 0x40) != 0;
                    if (arith) countFp(cpu, r, (o[0].aux >> 6) | @as(u8, if (nsc == 8) 4 else 0));
                    if (arith and (r.mxcsr & 0x1f80) != 0x1f80) {
                        if (genericOp(s, o, first_op, raw_base, vpage, cap)) |res| return res;
                        break :lv;
                    }
                    // movss / movsd load: bits 32 (64) to 127 become zero; VEX zeroes to 255.
                    const x: u64 = if (nsc == 4)
                        (c.readMem(s, u32, va) catch |err| return accessError(s, err, o, cap))
                    else
                        (c.readMem(s, u64, va) catch |err| return accessError(s, err, o, cap));
                    if (arith) {
                        // addss xmm, m32 and the like: lane 0 only
                        const dst: u4 = @truncate(o[0].d);
                        const k = o[0].aux >> 6;
                        if (nsc == 8) {
                            const a = r.ymm[dst][0];
                            r.ymm[dst][0] = switch (k) {
                                0 => so.f64Op(r, a, x, .add),
                                1 => so.f64Op(r, a, x, .sub),
                                2 => so.f64Op(r, a, x, .mul),
                                else => so.f64Op(r, a, x, .div),
                            };
                        } else {
                            const a = getL32(r.ymm[dst], 0);
                            const y: u32 = @truncate(x);
                            setL32(&r.ymm[dst], 0, switch (k) {
                                0 => so.f32Op(r, a, y, .add),
                                1 => so.f32Op(r, a, y, .sub),
                                2 => so.f32Op(r, a, y, .mul),
                                else => so.f32Op(r, a, y, .div),
                            });
                        }
                        break :lv;
                    }
                    writeVecOut(r, @truncate(o[0].d), is_vex, false, .{ x, 0, 0, 0 });
                    break :lv;
                }
                if (aligned and (va & (if (is_256) @as(u64, 31) else @as(u64, 15))) != 0) {
                    _ = c.gpf(s);
                    return .{ .next = .trap, .op = o, .left = cap };
                }
                const v = if (is_256)
                    (c.readMem256(s, va) catch |err| return accessError(s, err, o, cap))
                else blk: {
                    const x = c.readMem128(s, va) catch |err| return accessError(s, err, o, cap);
                    break :blk [4]u64{ x[0], x[1], 0, 0 };
                };
                writeVecOut(r, @truncate(o[0].d), is_vex, is_256, v);
            },
            .store_v => {
                const raw_va = calcEa(s, o[0]);
                const va = c.checkAccessVa(s, raw_va) catch |err| return accessError(s, err, o, cap);
                const is_256 = (o[0].sz & 0x3f) == 32;
                const aligned = (o[0].aux & 0x80) != 0;
                if (aligned and (va & (if (is_256) @as(u64, 31) else @as(u64, 15))) != 0) {
                    _ = c.gpf(s);
                    return .{ .next = .trap, .op = o, .left = cap };
                }
                const v = r.ymm[@truncate(o[0].d)];
                const nsc = o[0].sz & 0x3f;
                if (nsc == 4) {
                    c.writeMem(s, u32, va, @truncate(v[0])) catch |err| return accessError(s, err, o, cap);
                } else if (nsc == 8) {
                    c.writeMem(s, u64, va, v[0]) catch |err| return accessError(s, err, o, cap);
                } else if (is_256) {
                    c.writeMem256(s, va, v) catch |err| return accessError(s, err, o, cap);
                } else {
                    c.writeMem128(s, va, .{ v[0], v[1] }) catch |err| return accessError(s, err, o, cap);
                }
                if (cpu.priv.smc != 0) {
                    r.rip = c.maskVa(r, vpage + o[0].off + o[0].len);
                    pass = .side;
                    break :sw;
                }
            },
            .vec_op => {
                // (scalar float with an exception unmasked: the reference executor raises #XM exactly)
                if ((o[0].sz & 0x3f) == @intFromEnum(ops.VecKind.fp_s) and (o[0].aux & 8) == 0) {
                    countFp(cpu, r, o[0].aux & 7);
                    if ((r.mxcsr & 0x1f80) != 0x1f80) {
                        if (genericOp(s, o, first_op, raw_base, vpage, cap)) |res| return res;
                        o += 1;
                        continue;
                    }
                }
                execVecOp(r, o[0]);
            },
            .jcc_exit => {
                if (c.evalCc(r.rflags, @truncate(o[0].d))) {
                    const tgt = o[0].imm;
                    if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                    const tgt_key = tgt | (@as(u64, @intFromBool(is_compat)) << 63);
                    if (tgt_key == block_key and cap >= ninsn and tier.quiet(cpu)) {
                        cap -= ninsn;
                        o = first_op;
                        continue;
                    }
                    r.rip = tgt;
                    pass = .done;
                    break :sw;
                }
                r.rip = c.maskVa(r, vpage + o[0].off + o[0].len);
                pass = .done;
                break :sw;
            },
            .jcc_side => {
                if (c.evalCc(r.rflags, @truncate(o[0].d))) {
                    const tgt = o[0].imm;
                    if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                    // A target among this block's own instructions: go on
                    // there (see inBlock).
                    if (!is_compat and tgt >= block_key and tgt < ch.blk.end_pc) {
                        if (inBlock(o, first_op, ninsn, @truncate(tgt - vpage))) |q| {
                            const k = opNumber(o, first_op);
                            const j = opNumber(q, first_op);
                            if (j > k) {
                                ch.left += j - k - 1;
                                o = q;
                                dirty = false;
                                continue;
                            }
                            if (cap >= ninsn and tier.quiet(cpu)) {
                                ch.left += ninsn - k - 1 + j;
                                cap -= ninsn;
                                o = q;
                                dirty = false;
                                continue;
                            }
                        }
                    }
                    r.rip = tgt;
                    pass = .side;
                    break :sw;
                }
                dirty = false;
            },
            .jmp_f => {
                const tgt = o[0].imm;
                if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                const tgt_key = tgt | (@as(u64, @intFromBool(is_compat)) << 63);
                if (tgt_key == block_key and cap >= ninsn and tier.quiet(cpu)) {
                    cap -= ninsn;
                    o = first_op;
                    continue;
                }
                r.rip = tgt;
                pass = .done;
                break :sw;
            },
            .call_f => {
                if (!c.validBranchTarget(r, o[0].imm)) return accessError(s, error.GeneralProtection, o, cap);
                const step: u64 = o[0].sz >> 3;
                const ret_pc = c.maskVa(r, vpage + o[0].off + o[0].len);
                const new_sp = c.maskVa(r, r.gpr[c.RSP] -% step);
                if (fast and o[0].sz == 64 and new_sp < lm_fast_top) {
                    cpu.store(u64, new_sp, ret_pc) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = new_sp;
                } else if (o[0].sz == 32) {
                    c.writeMem(s, u32, c.segmentAddress(s, 3, new_sp), @truncate(ret_pc)) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = new_sp & 0xffff_ffff;
                } else {
                    c.writeMem(s, u64, c.segmentAddress(s, 3, new_sp), ret_pc) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = new_sp;
                }
                if (cpu.priv.smc != 0) {
                    if (!c.validBranchTarget(r, o[0].imm)) return accessError(s, error.GeneralProtection, o, cap);
                    r.rip = o[0].imm;
                    pass = .side;
                    break :sw;
                }
                const tgt = o[0].imm;
                if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                const tgt_key = tgt | (@as(u64, @intFromBool(is_compat)) << 63);
                if (tgt_key == block_key and cap >= ninsn and tier.quiet(cpu)) {
                    cap -= ninsn;
                    o = first_op;
                    continue;
                }
                r.rip = tgt;
                pass = .done;
                break :sw;
            },
            .ret_op => {
                const step: u64 = o[0].sz >> 3;
                const sp = c.maskVa(r, r.gpr[c.RSP]);
                if (fast and o[0].sz == 64 and sp < lm_fast_top) {
                    const tgt = cpu.load(u64, sp) catch |err| return accessError(s, err, o, cap);
                    if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                    r.gpr[c.RSP] = sp +% step;
                    r.rip = tgt;
                } else if (o[0].sz == 32) {
                    const tgt = c.readMem(s, u32, c.segmentAddress(s, 3, sp)) catch |err| return accessError(s, err, o, cap);
                    if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                    r.gpr[c.RSP] = (sp +% step) & 0xffff_ffff;
                    r.rip = tgt;
                } else {
                    const tgt = c.readMem(s, u64, c.segmentAddress(s, 3, sp)) catch |err| return accessError(s, err, o, cap);
                    if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                    r.gpr[c.RSP] = sp +% step;
                    r.rip = tgt;
                }
                pass = .done;
                break :sw;
            },
            .jmp_r, .jmp_m => {
                const tgt = branchTarget(s, o[0]) catch |err| return accessError(s, err, o, cap);
                if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                const tgt_key = tgt | (@as(u64, @intFromBool(is_compat)) << 63);
                if (tgt_key == block_key and cap >= ninsn and tier.quiet(cpu)) {
                    cap -= ninsn;
                    o = first_op;
                    continue;
                }
                r.rip = tgt;
                pass = .done;
                break :sw;
            },
            .call_r, .call_m => {
                const step: u64 = o[0].sz >> 3;
                const tgt = branchTarget(s, o[0]) catch |err| return accessError(s, err, o, cap);
                if (!c.validBranchTarget(r, tgt)) return accessError(s, error.GeneralProtection, o, cap);
                const ret_pc = c.maskVa(r, vpage + o[0].off + o[0].len);
                const new_sp = c.maskVa(r, r.gpr[c.RSP] -% step);
                if (o[0].sz == 32) {
                    c.writeMem(s, u32, c.segmentAddress(s, 3, new_sp), @truncate(ret_pc)) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = new_sp & 0xffff_ffff;
                } else {
                    c.writeMem(s, u64, c.segmentAddress(s, 3, new_sp), ret_pc) catch |err| return accessError(s, err, o, cap);
                    r.gpr[c.RSP] = new_sp;
                }
                if (cpu.priv.smc != 0) {
                    r.rip = tgt;
                    pass = .side;
                    break :sw;
                }
                const tgt_key = tgt | (@as(u64, @intFromBool(is_compat)) << 63);
                if (tgt_key == block_key and cap >= ninsn and tier.quiet(cpu)) {
                    cap -= ninsn;
                    o = first_op;
                    continue;
                }
                r.rip = tgt;
                pass = .done;
                break :sw;
            },
            .generic => if (genericOp(s, o, first_op, raw_base, vpage, cap)) |res| return res,
            .step_cross => {
                return .{ .next = .cross, .op = o, .left = cap };
            },
            .trap_ill => {
                if (o[0].aux != 0) {
                    _ = c.gpf(s);
                } else {
                    _ = c.ill(s, o[0].imm);
                }
                return .{ .next = .trap, .op = o, .left = cap };
            },
            .helper => {
                const op = o[0];
                const next_va = c.maskVa(r, vpage + op.off + op.len);
                const ex = execHelper(s, op, next_va) catch |err| return accessError(s, err, o, cap);
                if (ex != .next) return .{ .next = .trap, .op = o, .left = cap };
                if (cpu.priv.smc != 0) {
                    r.rip = next_va;
                    pass = .side;
                    break :sw;
                }
            },
            .goto => {
                const tgt = o[0].imm;
                const tgt_key = tgt | (@as(u64, @intFromBool(is_compat)) << 63);
                if (tgt_key == block_key and cap >= ninsn and tier.quiet(cpu)) {
                    cap -= ninsn;
                    o = first_op;
                    continue;
                }
                r.rip = tgt;
                pass = .done;
                break :sw;
            },
        }
        if (pass == .on) {
            o += 1;
            continue;
        }
        // A pass of the block is over and rip is where the guest goes on
        // (`pass`: at its end, or a side exit after op o). What tier.run does
        // between two blocks, here, when nothing but the next block's ops is
        // due: a block of the cache's fast path that fits the budget and is
        // neither compiled nor about to be. Anything else goes back to run.
        chain: {
            if (is_compat or cpu.priv.smc != 0 or cpu.priv.x64.debug_changed or r.interrupt_shadow != 0) break :chain;
            if (!tier.quiet(cpu)) break :chain;
            const pc = r.rip;
            if (!c.canonical(pc)) break :chain;
            const nb = cpu.lookupFast(tier.Blocks, pc) orelse break :chain;
            const passes = ch.cap - cap;
            var left = ch.left - passes;
            if (pass == .side) left += ninsn - ((@intFromPtr(o) - @intFromPtr(first_op)) / @sizeOf(Op) + 1);
            const nn: u64 = nb.ninsn;
            if (nn > left) break :chain;
            const nfirst = arena + cpu.opIndex(nb.op);
            if (nfirst[0].h == .step_cross) break :chain;
            left -= nn;
            var ncap = left;
            if (jc.enabled) {
                const st = nb.jx.st;
                if (st != jc.never) {
                    if (st >= jc.compiled or st <= nn) break :chain;
                    nb.jx.st = st - @as(u32, @intCast(nn));
                    ncap = @min(left, nb.jx.st);
                }
                if (passes != 0) jc.loopDone(ch.blk, passes);
            }
            kwemu.count(cpu, "blocks", 1);
            kwemu.count(cpu, "block_insns", nn);
            ch.blk = nb;
            ch.left = left;
            ch.cap = ncap;
            cap = ncap;
            first_op = nfirst;
            raw_base = @ptrCast(nfirst + nb.n);
            block_key = pc;
            vpage = pc & ~@as(u64, 0xfff);
            ninsn = nb.ninsn;
            o = nfirst;
            continue;
        }
        return .{ .next = if (pass == .side) .side else .done, .op = o, .left = cap };
    }
}

pub fn jitGeneric(regs_ptr: u64, cpu_ptr: u64, meta: u64, pc_va: u64) callconv(.c) u64 {
    const r: *Regs = @ptrFromInt(@as(usize, @intCast(regs_ptr)));
    const cpu: *Cpu = @ptrFromInt(@as(usize, @intCast(cpu_ptr)));
    const b_idx: usize = @intCast(meta & 0xf_ffff);
    const raw_off: usize = @intCast((meta >> 20) & 0xfff);
    const len: usize = @intCast((meta >> 32) & 0x1f);
    const b = &cpu.priv.blocks[b_idx];
    const first_op = cpu.opArena(Op) + cpu.opIndex(b.op);
    // (a helper op runs without decoding its instruction again)
    const op = first_op[@intCast((meta >> 40) & 0xffff)];
    if (op.h == .helper) {
        const s: c.St = .{ .r = r, .h = &cpu.priv.hart, .m = cpu };
        c.beginInstruction(s);
        const ex = execHelper(s, op, c.maskVa(r, pc_va +% len)) catch {
            cpu.finishSmc();
            return 1;
        };
        if (ex != .next) {
            cpu.finishSmc();
            return 1;
        }
        if (cpu.priv.smc != 0) {
            cpu.finishSmc();
            return 2;
        }
        return 0;
    }
    // (a block's last instruction crossing into the next page: its decoded
    // copy, checked against both pages through the current mappings; any
    // doubt, fault or trap goes back to the interpreter, which steps it)
    if (op.h == .step_cross) return jitCross(r, cpu, b, op, pc_va);
    const raw_base: [*]const u8 = @ptrCast(first_op + b.n);
    var rr: RawReader = .{ .ptr = raw_base + raw_off, .len = len };
    const insn = d.decode(&rr, r.is_compat != 0) catch return 1;
    countGeneric(cpu, insn, true);
    // CS changes select a different block key and register interpretation.
    // Execute far transfers at the dispatcher boundary, which reloads the
    // mode, rather than returning through the old module's PC writer.
    const far_transfer = insn.map == .one and (insn.op == 0x9a or insn.op == 0xea or
        insn.op == 0xca or insn.op == 0xcb or insn.op == 0xcf or
        (insn.op == 0xff and ((insn.modrm >> 3) & 7 == 3 or (insn.modrm >> 3) & 7 == 5)));
    if (far_transfer) return 1;
    const is_trap = switch (insn.map) {
        .one => insn.op == 0xcc or insn.op == 0xcd or insn.op == 0xce or insn.op == 0xf4,
        .of => insn.op == 0x05 or insn.op == 0x0b or insn.op == 0x34 or insn.op == 0xb9 or insn.op == 0xff,
        else => false,
    };
    if (is_trap) return 1;
    const h = &cpu.priv.hart;
    const s: c.St = .{ .r = r, .h = h, .m = cpu };
    const next_va = c.maskVa(r, pc_va +% len);
    const ex = d.execInsn(s, insn, next_va) catch {
        cpu.finishSmc();
        return 1;
    };
    switch (ex) {
        .next => {
            if (r.interrupt_shadow != 0) {
                r.rip = next_va;
                return 3;
            }
            if (cpu.priv.smc != 0 or cpu.priv.x64.debug_changed) {
                cpu.finishSmc();
                return 2;
            }
            return 0;
        },
        .jump => {
            cpu.finishSmc();
            return 3;
        },
        .trap => {
            cpu.finishSmc();
            return 1;
        },
    }
}

fn jitCross(r: *Regs, cpu: *Cpu, b: *const kwemu.Block, op: Op, pc_va: u64) u64 {
    const cached = tier.crossInsn(cpu, cpu.opIndex(b.op), op);
    if (cached.len == 0) return 1;
    const insn = cached.*;
    const far_or_trap = switch (insn.map) {
        .one => insn.op == 0x9a or insn.op == 0xea or insn.op == 0xca or insn.op == 0xcb or insn.op == 0xcf or
            insn.op == 0xcc or insn.op == 0xcd or insn.op == 0xce or insn.op == 0xf4 or
            (insn.op == 0xff and ((insn.modrm >> 3) & 7 == 3 or (insn.modrm >> 3) & 7 == 5)),
        .of => insn.op == 0x05 or insn.op == 0x0b or insn.op == 0x34 or insn.op == 0xb9 or insn.op == 0xff,
        else => false,
    };
    if (far_or_trap) return 1;
    const s: c.St = .{ .r = r, .h = &cpu.priv.hart, .m = cpu };
    const pc = c.maskVa(r, pc_va);
    r.rip = pc;
    c.beginInstruction(s);
    _ = c.checkAccessVa(s, pc) catch return 1;
    const same = tier.crossMatches(s, pc, cached) catch return 1;
    if (!same) return 1;
    if (kwemu.stats_on) {
        cpu.priv.stats.op_hist[@intFromEnum(ops.H.step_cross)] += 1;
        countCrossStep(cpu, pc, r.is_compat != 0);
    }
    const next = c.maskVa(r, pc +% insn.len);
    const ex = d.execInsn(s, insn, next) catch {
        cpu.finishSmc();
        return 1;
    };
    switch (ex) {
        .next => {
            r.rip = next;
            cpu.finishSmc();
            return 3;
        },
        .jump => {
            cpu.finishSmc();
            return 3;
        },
        .trap => {
            cpu.finishSmc();
            return 1;
        },
    }
}

/// Whether the `len` bytes of an instruction at `pc` that continues on the
/// next page are still `raw`'s, read through both pages' executable
/// mappings now (as stepCross checks its cached copy).
pub fn crossBytesOk(cpu: *Cpu, pc: u64, raw: [*]const u8, len: usize) bool {
    const avail: usize = 4096 - @as(usize, @intCast(pc & 0xfff));
    const h1 = cpu.execHostOf(pc) catch return false;
    const h2 = cpu.execHostOf((pc & ~@as(u64, 0xfff)) +% 4096) catch return false;
    for (0..len) |k| {
        const got = if (k < avail) Cpu.hostRead(u8, h1 + k) else Cpu.hostRead(u8, h2 + k - avail);
        if (got != raw[k]) return false;
    }
    return true;
}

/// crossBytesOk from compiled code: the instruction's bytes in lo (0-7) and
/// hi (8-14), hi's top byte the bytes on the first page << 4 | the length;
/// `next` the next page's address. 1 when they match.
pub fn jitCrossOk(cpu_ptr: u64, next: u64, lo: u64, hi: u64) callconv(.c) u64 {
    const cpu: *Cpu = @ptrFromInt(@as(usize, @intCast(cpu_ptr)));
    const avail: u64 = (hi >> 60) & 0xf;
    const len: usize = @intCast((hi >> 56) & 0xf);
    var raw: [15]u8 = undefined;
    for (0..len) |k| raw[k] = if (k < 8) @truncate(lo >> @intCast(8 * k)) else @truncate(hi >> @intCast(8 * (k - 8)));
    const ok = crossBytesOk(cpu, next -% avail, &raw, len);
    
    return @intFromBool(ok);
}
