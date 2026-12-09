# perfgate: guest speed as a fraction of native

Same static x86-64 binaries natively on this host and in the guest; `ratio = native time / guest time`
(1.0 = native speed). Three layers, cheapest and most deterministic first:

1. **Structural counters** (with a `kernel/build.sh stats` kernel, `--stats-kernel`): per million guest
   instructions, entries from `run` into compiled code and chained exits that fell back to `run`, and the
   compiled share. Not timing, so no noise: a hot exit that is not chained shows as ~1 entry per iteration
   (ifjoin: 245 000 per Minsn against 6–10 for a healthy loop). Each kernel runs three times in the stats
   VM — x1 (forms its regions, not counted), x1, x4 — and the rates are the marginal ones (x4 minus x1), so
   warm-up drops out: a healthy loop shows ~5 run entries per Minsn (the timer), a per-iteration leave
   still scales with the iterations. (Before this, icall and ifjoin counted 150–820 per Minsn, all warm-up:
   a fixed ~33 k side exits while ifjoin's region forms.)
2. **Static scan** of the JIT's modules (`dumpjit.mjs` + `wasmscan.mjs`): loops whose first statement calls
   the lazy-flags helper, helper calls inside loops. Advisory (pattern-based).
3. **Timed ratio to native**, interleaved round by round, median over rounds, spread = MAD/median of both
   sides. A workload fails on a wrong result (checksum / CoreMark CRC against the native run), under its
   floor, or under `baseline × (1 − tol)` with `tol = clamp(3 × spread, 5 %, 15 %)` and the guest's own time also worse than the baseline's by more than its noise (native-side noise alone does not fail), confirmed by
   `confirm_rounds` more rounds before it counts.

```sh
bench/perfgate/build.sh                      # out/pg-kernels (zig cc, x86_64-linux-musl, static)
node bench/perfgate/perfgate.mjs --kernel vmlinux32.wasm --initrd base+demo.cpio \
     --coremark <native x86-64 coremark> [--stats-kernel stats/vmlinux32.wasm] \
     [--baseline bench/perfgate/baseline.json] [--rounds 5] [--only a,b] [--out report.json] [--write-baseline B]
# static scan of one kernel's JIT output:
PG_DUMP=/tmp/d node --import ./bench/perfgate/dumpjit.mjs <gtest-like runner> ...; node bench/perfgate/wasmscan.mjs /tmp/d
```

`workloads.json`: workloads, `target` (the goal, reported: 0.8), `floor` (fails below), per-workload
structural limits, and `known` pathologies that are reported but do not fail until fixed (as a gate with
known failures). `baseline.json`: ratios and spreads of the last accepted run, per machine; refresh it with
`--write-baseline` on a quiet machine (load average is stored in the report).

Known workloads (`known` in workloads.json) excuse only their structural limits: a wrong result, the floor or
a timed regression against the baseline still fails. Checked on Dec 9: the 8a97d27 kernel (before the lastslot
fix) against the 2e4156b baseline fails on ifjoin (30.6 ns against 6.8), after confirmation. That stuck state
needs CoreMark JIT to run first in the same VM (the suite's order); without `--coremark` it does not appear.

## State-dependent pathologies: `callmain`, `worst`, and a model

Some stuck states appear only in some VMs (which blocks timer interrupts left warm when a function got hot).
`callmain` (mb.c's shape: one function of loops, then a call loop) is judged by its worst round (`"worst": true`
in workloads.json), so a stuck state of probability p is caught with probability 1 − (1 − p)^rounds; before
53a3280 it was stuck in ~10% of fresh VMs here (115 ns against 62–67), so confirm a fix with long A/B runs too.

`model/grow.py` is the deterministic complement: an explicit-state model of chainOut / noteExit / noteHot /
install with the property "from every reachable state the callee can still join the loop's region" (what a
TLA+ spec checked by TLC would state; Python because there is no Java here). The fixed protocol holds;
`python3 model/grow.py entered` (x64/rv64 before 100a24b) and `python3 model/grow.py cutclose` (before
53a3280) print the lasso they get stuck in, the first one exactly the measured ifjoin state (a leave to `run`
at every iteration, noteExit returning early).
