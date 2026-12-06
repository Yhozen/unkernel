// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (C) 2026 Gabriel Perez <gabriel@garox.org>
//! The riscv64 C ABI of include/kw_emu.h (kw_rv64_*): RV64GC user mode on
//! the shared MMU (src/emu/kwemu.zig), the same struct kw_cpu, page tables
//! and TLBs as the A64 and x86 front ends. It runs the reference
//! interpreter (src/rv64/core.zig) one instruction at a time: no decoded
//! blocks and no JIT, so it never touches the block cache the other two
//! share, and a task switch between ISAs needs nothing.

const std = @import("std");
const kcore = @import("../cpu/core.zig");
const kwemu = @import("../emu/kwemu.zig");
pub const core = @import("core.zig");
const kw_h = @import("kw_h");

pub const Regs = core.Regs;
const Cpu = kwemu.Cpu;

pub const Priv = extern struct {
    hart: core.Hart = .{},
};

const poll_every: u32 = 64;

comptime {
    const H = kw_h.struct_kw_rv64_regs;
    std.debug.assert(@sizeOf(Regs) == @sizeOf(H));
    for (.{ "x", "pc", "f", "fcsr" }) |f| std.debug.assert(@offsetOf(Regs, f) == @offsetOf(H, f));
}

inline fn hostLoad(comptime T: type, addr: u64) T {
    return std.mem.littleToNative(T, @as(*allowzero align(1) const T, @ptrFromInt(@as(usize, @intCast(addr)))).*);
}

/// The memory interface core.Interp wants, on kwemu's MMU.
const Mem = struct {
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
    var m: Mem = .{ .cpu = cpu };
    var since_poll: u32 = 0;
    while (true) {
        if (left == 0) return event(cpu, .budget, 0, 0, 0);
        const e = I.step(regs, h, &m) catch {
            cpu.finishSmc();
            return event(cpu, .fault, cpu.priv.fault_access, cpu.priv.fault_addr, 0);
        };
        cpu.finishSmc();
        switch (e) {
            .next => {
                left -= 1;
                since_poll += 1;
                if (since_poll < poll_every) continue;
            },
            .jump => left -= 1,
            .trap => switch (h.trap) {
                .counter => {
                    core.finishCounter(regs, h, cpu.icount +% (start - left));
                    left -= 1;
                    continue;
                },
                .syscall => {
                    left -= 1; // ecall retires
                    regs.pc +%= 4;
                    return event(cpu, .syscall, 0, 0, 0);
                },
                .breakpoint => return event(cpu, .breakpoint, 0, regs.pc, h.trap_val),
                .misaligned => return event(cpu, .misaligned, 0, h.trap_val, 0),
                else => return event(cpu, .illegal, 0, regs.pc, h.trap_val),
            },
        }
        since_poll = 0;
        if (irq) |p| if (p.* != 0) return event(cpu, .interrupt, 0, 0, 0);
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
