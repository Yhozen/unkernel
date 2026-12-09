// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (C) 2026 Gabriel Perez <gabriel@garox.org>
//! The riscv64 C ABI of include/kw_emu.h (kw_rv64_*): RV64GC user mode on
//! the shared MMU (src/emu/kwemu.zig), the same struct kw_cpu, page tables
//! and TLBs as the A64 and x86 front ends. Code runs as decoded blocks
//! (exec.zig ops) from the shared block cache, keyed apart from A64 and x86
//! blocks (kwemu.rv64_key). Hot blocks are compiled to wasm by jit.zig on
//! the shared JIT core (src/emu/jitcore.zig), as A64 and x86 blocks are.
//! Anything the ops do not cover runs through the reference interpreter
//! (core.zig), as does a block that does not fit the remaining budget
//! (single steps).

const std = @import("std");
const kcore = @import("../cpu/core.zig");
const kwemu = @import("../emu/kwemu.zig");
pub const core = @import("core.zig");
const kw_h = @import("kw_h");

pub const Regs = core.Regs;
const Cpu = kwemu.Cpu;
const Block = kwemu.Block;
const exec = @import("exec.zig");
const Op = exec.Op;
const jc = @import("../emu/jitcore.zig");
const jit = @import("jit.zig");

pub const Priv = extern struct {
    hart: core.Hart = .{},
};

comptime {
    const H = kw_h.struct_kw_rv64_regs;
    std.debug.assert(@sizeOf(Regs) == @sizeOf(H));
    for (.{ "x", "pc", "f", "fcsr" }) |f| std.debug.assert(@offsetOf(Regs, f) == @offsetOf(H, f));
}

inline fn hostLoad(comptime T: type, addr: u64) T {
    return std.mem.littleToNative(T, @as(*allowzero align(1) const T, @ptrFromInt(@as(usize, @intCast(addr)))).*);
}

/// The memory interface core.Interp wants, on kwemu's MMU.
pub const Mem = struct {
    cpu: *Cpu,

    pub inline fn load(self: *Mem, comptime T: type, va: u64) core.Error!T {
        return self.cpu.load(T, va);
    }
    pub inline fn store(self: *Mem, comptime T: type, va: u64, v: T) core.Error!void {
        return self.cpu.store(T, va, v);
    }
    pub inline fn rmwPtr(self: *Mem, comptime T: type, va: u64) core.Error!*align(1) T {
        return @ptrFromInt(@intFromPtr(try self.cpu.rmwPtr(T, va)));
    }
    /// A parcel at a 2-byte aligned pc; a 32-bit instruction may straddle
    /// two pages.
    pub inline fn fetch(self: *Mem, va: u64) core.Error!u32 {
        const lo: u32 = hostLoad(u16, try self.cpu.execHostOf(va));
        if (lo & 3 != 3) return lo;
        return lo | (@as(u32, hostLoad(u16, try self.cpu.execHostOf(va + 2))) << 16);
    }
};

const I = core.Interp(Mem);

fn event(cpu: *Cpu, kind: core.Kind, access: u32, addr: u64, insn: u64) u32 {
    cpu.ev = .{ .kind = @intFromEnum(kind), .access = access, .addr = addr, .insn = insn };
    return @intFromEnum(kind);
}

// ---- block hooks (kwemu.Cpu.lookupIn) ------------------------------------------

const max_block = 64;
const page_size: u64 = 4096;
const page_mask: u64 = page_size - 1;
const tag = kwemu.rv64_key;

inline fn insnLen(raw: u32) u64 {
    return if (raw & 3 == 3) 4 else 2;
}
inline fn nextPc(op: Op, pc: u64) u64 {
    return if (op.h == .jal_c) exec.jalTarget(op.raw, pc) else pc +% insnLen(op.raw);
}

pub const Blocks = struct {
    pub const rv64 = true;
    /// Ops and a trailing goto (the raw bits are in the ops).
    pub const max_slots = max_block + 1;
    pub const LookupError = kcore.Error;

    pub inline fn check(_: u64) LookupError!void {}

    /// Same pc, same host address (checked by the caller), same raw bits.
    pub fn validate(cpu: *Cpu, b: *const Block) bool {
        const page = b.host & ~page_mask;
        var pc = b.pc & ~tag;
        for (cpu.opArena(Op)[cpu.opIndex(b.op)..][0..b.ninsn]) |op| {
            const h = page + (pc & page_mask);
            if (op.h == .straddle) return hostLoad(u16, h) == op.raw;
            if (op.raw & 3 == 3) {
                if (hostLoad(u32, h) != op.raw) return false;
            } else {
                if (hostLoad(u16, h) != op.raw) return false;
            }
            pc = nextPc(op, pc);
        }
        return true;
    }

    pub fn decode(cpu: *Cpu, b: *Block, key: u64, host: u64) void {
        const pc = key & ~tag;
        const start: u32 = @intCast(cpu.priv.ops_used);
        const ops = cpu.opArena(Op)[start..][0 .. max_block + 1];
        const page = host & ~page_mask;
        const vpage = pc & ~page_mask;
        var n: usize = 0;
        var cur = pc;
        var ends = false;
        var mask: u64 = 0;
        while (n < max_block) {
            const h = page + (cur & page_mask);
            const lo = hostLoad(u16, h);
            var inst: u32 = lo;
            if (lo & 3 == 3) {
                if (cur & page_mask == page_size - 2) { // straddles the page end
                    if (n == 0) { // a block of its own
                        ops[0] = .{ .h = .straddle, .raw = lo, .imm = pc };
                        mask = kwemu.chunkMask(page_size - 2, 2);
                        n = 1;
                        cur +%= 4;
                    }
                    break;
                }
                inst = hostLoad(u32, h);
            }
            const len = insnLen(inst);
            var d = exec.decode(inst, cur, cpu.priv.rv64.hart.isa);
            mask |= kwemu.chunkMask(cur & page_mask, len);
            const next = cur +% len;
            cur = next;
            ends = d.ends;
            // Superblock: past conditional branches (side exits) and direct
            // jumps inside the page, except back to the block's own start.
            if (ends and n + 1 < max_block) {
                if (exec.sideExit(d.op.h)) |hx| {
                    if (d.op.imm != pc) {
                        d.op.h = hx;
                        ends = false;
                    }
                } else if (d.op.h == .jal) {
                    const t = d.op.imm;
                    if (t & ~page_mask == vpage and t != pc) {
                        d.op = .{ .h = .jal_c, .rd = d.op.rd, .raw = inst, .imm = next };
                        cur = t;
                        ends = false;
                    }
                }
            }
            ops[n] = d.op;
            n += 1;
            if (ends or cur & page_mask == 0 or cur & ~page_mask != vpage) break;
        }
        const ninsn = n;
        if (!ends or ops[n - 1].h == .generic or ops[n - 1].h == .straddle) {
            ops[n] = .{ .h = .goto, .imm = cur };
            n += 1;
        }
        cpu.priv.ops_used += n;
        b.* = .{
            .pc = key,
            .tgen = 0,
            .host = host,
            .end_pc = cur,
            .op = start,
            .n = @intCast(n),
            .ninsn = @intCast(ninsn),
            .mask = mask,
        };
    }
};

/// pc of the op `k` instructions into block `b`.
fn pcAt(cpu: *Cpu, b: *const Block, k: usize) u64 {
    var pc = b.pc & ~tag;
    for (cpu.opArena(Op)[cpu.opIndex(b.op)..][0..k]) |op| pc = nextPc(op, pc);
    return pc;
}

noinline fn stepOne(cpu: *Cpu, regs: *Regs) core.Error!core.Exit {
    var m: Mem = .{ .cpu = cpu };
    return I.step(regs, &cpu.priv.rv64.hart, &m);
}

noinline fn trapEvent(cpu: *Cpu, regs: *Regs) u32 {
    const h = &cpu.priv.rv64.hart;
    cpu.finishSmc();
    return switch (h.trap) {
        .syscall => blk: {
            regs.pc +%= 4;
            break :blk event(cpu, .syscall, 0, 0, 0);
        },
        .breakpoint => event(cpu, .breakpoint, 0, regs.pc, h.trap_val),
        .misaligned => event(cpu, .misaligned, 0, h.trap_val, 0),
        else => event(cpu, .illegal, 0, regs.pc, h.trap_val),
    };
}

pub fn run(cpu: *Cpu, regs: *Regs) u32 {
    const start = cpu.budget;
    var left = start;
    defer {
        cpu.budget = left;
        cpu.icount +%= start - left;
    }
    const h = &cpu.priv.rv64.hart;
    // kw_clear_reservation clears the shared monitor: honour it here.
    if (cpu.priv.hart.resv == kcore.no_resv) h.resv = core.no_resv;
    defer cpu.priv.hart.resv = h.resv;
    const irq = cpu.irq_pending;
    if (irq) |p| if (p.* != 0) return event(cpu, .interrupt, 0, 0, 0);
    if (regs.pc & 1 != 0) return event(cpu, .misaligned, 0, regs.pc, 0);
    const x: [*]u64 = @ptrCast(&regs.x); // x[32] aliases regs.pc, f[] follows (exec.Op)
    // The pool entry of the compiled code that left last, for jit.C.noteExit.
    var xs: u32 = 0;
    var left_region = false;
    while (true) {
        if (left == 0) return event(cpu, .budget, 0, 0, 0);
        const b = cpu.lookupIn(Blocks, regs.pc | tag) catch
            return event(cpu, .fault, cpu.priv.fault_access, cpu.priv.fault_addr, 0);
        if (jc.enabled and left_region) {
            left_region = false;
            if (jit.C.noteExit(cpu, xs, b)) continue;
        }
        if (b.ninsn > left) {
            // The budget ends inside this block: single-step.
            kwemu.count(cpu, "single_steps", 1);
            const e = stepOne(cpu, regs) catch {
                cpu.finishSmc();
                return event(cpu, .fault, cpu.priv.fault_access, cpu.priv.fault_addr, 0);
            };
            cpu.finishSmc();
            switch (e) {
                .next => left -= 1,
                .jump => {
                    left -= 1;
                    if (irq) |p| if (p.* != 0) return event(cpu, .interrupt, 0, 0, 0);
                },
                .trap => {
                    if (h.trap == .counter) {
                        core.finishCounter(regs, h, cpu.icount +% (start - left));
                        left -= 1;
                        continue;
                    }
                    if (h.trap == .syscall) left -= 1; // ecall retires
                    return trapEvent(cpu, regs);
                },
            }
            continue;
        }
        var blk = b;
        kwemu.count(cpu, "blocks", 1);
        kwemu.count(cpu, "block_insns", blk.ninsn);
        left -= blk.ninsn;
        var start_k: usize = 0;
        if (jc.enabled) {
            const go = jit.C.ready(cpu, blk);
            if (go == .again) {
                left += blk.ninsn;
                continue;
            }
            if (go == .compiled) {
                const jl = @min(left, jc.max_jl);
                const ret = jc.enter(cpu, blk, x, jl);
                // The module that returned (with chaining, maybe not blk's):
                // noteExit compares it with the target's, as chainOut does.
                xs = jc.lastSlot(cpu);
                left = left - jl + (ret >> 8);
                blk = jc.lastBlock(cpu);
                const code: u32 = @intCast(ret & 0xff);
                if (code >= jc.code_done) {
                    if (code >= jc.code_side) left += blk.ninsn - (code - jc.code_side + 1);
                    left_region = true;
                    if (irq) |p| if (p.* != 0) return event(cpu, .interrupt, 0, 0, 0);
                    continue;
                }
                // Handed back before op `code`: the interpreter finishes the pass.
                jc.handedBack(cpu);
                start_k = code;
            }
        }
        const first: [*]const Op = cpu.opArena(Op)[cpu.opIndex(blk.op)..];
        const bpc = blk.pc & ~tag;
        var from = first + start_k;
        const r = while (true) {
            const r = exec.runOps(from, x, cpu, blk.end_pc);
            if (r.next == .side) {
                // Side exit after k+1 instructions: refund the rest.
                const k = (@intFromPtr(r.op) - @intFromPtr(first)) / @sizeOf(Op);
                left += blk.ninsn - (k + 1);
            } else if (r.next != .done) break r;
            if (irq) |p| if (p.* != 0) return event(cpu, .interrupt, 0, 0, 0);
            // A block that branches to itself is still valid: anything that
            // could have invalidated it (a store into decoded code, FENCE.I)
            // ends the block with .stop instead of .done/.side.
            if (regs.pc != bpc or left < blk.ninsn) break r;
            if (jc.enabled) {
                // Compiled (this was a handed-back pass), or hot now: let the
                // outer loop enter or compile it.
                const st = blk.jx.st;
                if (st >= jc.compiled) break r;
                if (st != jc.never) {
                    jc.loopDone(blk, blk.ninsn);
                    if (blk.jx.st <= blk.ninsn) break r;
                }
            }
            left -= blk.ninsn;
            from = first;
        };
        if (r.next == .done or r.next == .side) continue;
        // Left the block early: k instructions before r.op retired.
        const k: usize = (@intFromPtr(r.op) - @intFromPtr(first)) / @sizeOf(Op);
        left += blk.ninsn - k;
        switch (r.next) {
            .done, .cont, .side => unreachable,
            .fault => {
                regs.pc = pcAt(cpu, blk, k);
                cpu.finishSmc();
                return event(cpu, .fault, cpu.priv.fault_access, cpu.priv.fault_addr, 0);
            },
            .trap => {
                regs.pc = pcAt(cpu, blk, k);
                if (h.trap == .syscall) left -= 1; // ecall retires
                return trapEvent(cpu, regs);
            },
            .counter => {
                core.finishCounter(regs, h, cpu.icount +% (start - left));
                left -= 1;
                regs.pc = pcAt(cpu, blk, k + 1);
            },
            .stop => {
                left -= 1;
                regs.pc = pcAt(cpu, blk, k + 1);
                cpu.finishSmc();
            },
            .jumped => {
                left -= 1;
                cpu.finishSmc();
                if (irq) |p| if (p.* != 0) return event(cpu, .interrupt, 0, 0, 0);
            },
        }
    }
}

pub fn stateInit(cpu: *Cpu) void {
    cpu.priv.rv64 = .{};
}

pub fn exportAbi() void {
    @export(&kw_rv64_run, .{ .name = "kw_rv64_run" });
    @export(&kw_rv64_isa_supported, .{ .name = "kw_rv64_isa_supported" });
    @export(&kw_rv64_set_isa, .{ .name = "kw_rv64_set_isa" });
}

fn kw_rv64_run(cpu: *Cpu, regs: *Regs) callconv(.c) u32 {
    return run(cpu, regs);
}
fn kw_rv64_isa_supported() callconv(.c) u64 {
    return core.implemented;
}
fn kw_rv64_set_isa(cpu: *Cpu, isa: u64) callconv(.c) u64 {
    cpu.priv.rv64.hart.isa = isa & core.implemented;
    return cpu.priv.rv64.hart.isa;
}
