# Keeping the guest within reach of native: formal guarantees vs continuous benchmarking

Dec 9, 2026. The question: can performance be held at, say, ≥ 80% of native, either (a) by a proof or static
guarantee, or (b) by continuous benchmarking? Implementation: `bench/perfgate/` on `gabriel/perfgate-1209`.

## Where we started (8a97d27 kernel; % of native speed, same binary)

| | % of native | | % of native |
|---|---:|---|---:|
| CoreMark, AOT path (translated ahead of time, run on the host) | **96.6%** | CoreMark, kwemu x64 JIT | 6.7% |
| branch (cmp/jcc + mul) | 99% | addloop (`add $-1; jne`) | 60% |
| byte loads | 41% | alu (imul/xor/shift chain) | 37% |
| load / store (L1) | 16% / 15% | shift by CL | 14% |
| div | 11% | call/ret, call | 11% / 8% |
| 128-bit multiply | 8% | decloop (`dec; jne`) | 7.5% |
| icall (function pointer) | 5.3% | ifjoin (if-then in a loop) | 2.8% |

So "80% of native" already holds for the AOT path on CoreMark and is out of reach for the in-guest JIT by an
order of magnitude. A gate therefore needs two things: a **floor** that stops regressions from where we are,
and a **target** that is tracked, not enforced.

## (a) Formal or static guarantees

1. **A proven bound on wall-clock time vs native: not feasible.** Time is decided by V8's tiers (Liftoff →
   TurboFan, OSR), the host CPU's caches and predictors, GC and whatever else runs on the machine. None of that
   has a formal model to prove against, and a bound proven on a model says nothing about the next V8. A
   "proved ≥ 80% of native" claim is a claim about a cost model, not about time.
2. **Proven or checked properties of the generated code: feasible, and the useful kind.** These are statements
   about what the translator emits, which is deterministic:
   - *Per-op cost tables*: count the wasm instructions, helper calls and memory accesses each op kind becomes,
     store the table, diff it per commit. Not time, but it moves when codegen gets worse.
   - *No slow paths on hot paths*: "a loop body contains no helper call", "no lazy-flags materialisation at a
     loop head", "every hot exit from a region chains". Checked structurally on the emitted modules
     (`wasmscan.mjs`) or counted at run time (the kwemu stats counters). The counters are exact and noise-free;
     they found the two worst pathologies (ifjoin: one dispatcher round trip per iteration, 245 000 run entries
     per Minsn against 6–10 for a healthy loop; icall: 1 300 per Minsn in the first measurement, later shown to be warm-up).
   - *The runtime protocol, model-checked*: the ifjoin bug is a protocol bug, not a codegen bug. chainOut counts
     exits towards a block in `hits` and leaves to `run` once they reach the grow threshold; `run`'s noteExit
     could return before noteHot reset `hits`, after which every exit left. A small model of
     chainOut/noteExit/noteHot/install with the property "an exit that keeps being taken eventually stays in
     compiled code" produces exactly that trace. Built as `bench/perfgate/model/grow.py` (an explicit-state
     model; TLA+/TLC would say the same).
3. **A whole-pipeline theorem (x86 → wasm is fast): not recommended.** Person-years, and the parts that decide
   speed (the wasm engine) are not ours.

Verdict: use structural checks as the deterministic half of the gate (cheap, exact, and they explain *why*),
plus the protocol model as the one genuinely formal piece. Do not claim a proven speed bound.

## (b) Continuous benchmarking

The model I follow (from my Horizon project's CI):
- one gate a branch passes before integration, steps in order, stop at the first failure, a JSON report;
  known failures can stay failing, but no new ones; changed harnesses must pass several runs in a row;
- nightly runs from scratch on main on a dedicated machine; a regression opens an issue, closed when it passes;
- stored reports carry the full environment (OS, toolchain versions, hashes of sources and scripts), and two
  reports are only compared when workload and machine fields match;
- same machine, one run at a time, load average stored before and after, busy-machine runs marked and not
  published; figures are mean ± stdev with a 95% CI, and differences inside the intervals are noise.

Tradeoffs: timing gates on shared runners (no hardware counters, ±3–5%, sometimes 15%) catch 10%+ regressions
reliably and anything smaller only with many rounds. Interleaved A/B, medians, MAD and a confirmation re-run
keep false alarms rare; a dedicated quiet machine tightens the floor. Ratios to native on the same machine
cancel most drift (both sides slow down together).

## What was built (bench/perfgate)

- `kernels.c`: 15 kernels in one static x86-64 musl binary, run natively and in the guest, checksums compared;
  plus CoreMark AOT and JIT against the native CoreMark.
- `perfgate.mjs`: interleaved rounds (all native, then all in one fresh guest), median ratio, spread = MAD of
  both sides, `tol = clamp(3 × spread, 5%, 15%)`, a failure counts only after `confirm_rounds` more rounds;
  floors, targets (80%), a stored `baseline.json`, and `known` pathologies reported but not failing. With
  `--stats-kernel`: run entries and unchained exits per Minsn and the compiled share, with limits.
- `wasmscan.mjs` + `dumpjit.mjs`: static scan of the JIT's modules for a lazy-flags helper call at a loop head
  and helper calls in loops.
- `model/grow.py`: the region-growth model (see its README).
- Validation: a synthetic 12% drop on addloop fails after one confirmation round; a 3% one passes (inside
  noise), as intended.

## Recommendation

1. Per commit, fast and deterministic: the structural counters on the kernel suite (one stats-kernel guest) as
   a hard gate; wasmscan advisory; plus the existing correctness steps.
2. Per commit, timed and coarse: perfgate with 3–5 rounds against the baseline; fail on > 5–15% (spread-based)
   after confirmation; floors at today's numbers.
3. Nightly on one quiet dedicated machine: 15+ rounds, Doom included, % of native per workload over time with
   CIs; open an issue on a confirmed regression. Refresh baselines only from these runs.
4. Pair every fast path the gate rewards with a semantic test (cfchk/mdchk style) that has been checked
   against a deliberately broken build, so a speed win cannot hide a flags or fault bug.
5. Targets: 80% of native is the AOT contract (make it a floor); for the JIT, track per-kernel ratios and fix
   the structural pathologies first, they are the cheapest multiples.

## What the gate did in practice

- **It found and verified real fixes.** The counters pointed at ifjoin; the cause was the lastslot bug (x64 and
  rv64 passed the entered module's slot to noteExit; a64 was fixed in #135). After the fix ifjoin went
  31.5 → 6.8 ns; the old kernel fails the gate against the new baseline on ifjoin (30.6 vs 6.8 ns, confirmed).
- **Native noise is real and one-sided.** Some kernels' native times are bimodal on the test machine (pushpop
  0.33, 0.85 or 1.28 ns while the guest stays at 6.09–6.20). A ratio-only gate failed on that. Now a
  regression needs the ratio to drop AND the guest's own time to rise beyond its noise.
- **State-dependent pathologies need their own design.** ifjoin's stuck state showed only when CoreMark JIT ran
  first in the guest; the `call` stuck state (a cut region closed for good) appeared in ~10–30% of fresh
  guests, depending on which blocks timer interrupts left warm. A median over rounds hides a 30% stuck state.
  The gate runs workloads in a fixed order in one guest per round, judges `callmain` by its **worst** round
  (a p-probability stuck state is caught with probability 1 − (1 − p)^rounds: 5 rounds at p = 0.3 is 83%, at
  p = 0.1 41%), and relies on long A/B runs (20–30 interleaved fresh guests) to confirm a fix. The model
  covers this case exactly: "a cut region never grows" is a reachable state with no way out.
- **decloop** (7% of native): flagged by the static scan from the start. Fix b86b257: 3.5 → 0.8 ns. CRC/fnv do
  not exercise CF across loop heads, so it got its own test (tests/cfchk.c), checked against a mutant.
- **mulwide / div**: F7 /4../7 was a `helper` op through jitGeneric. Inline now (e3105d2, 1094718): mulwide
  15.8 → 4.4 ns, div 13.5 → 3.9; tests/mdchk.c and mdchk2.c = native, mutant caught.
- **The structural counters had a measurement bug of their own**: deltas over a whole run counted warm-up as
  steady state (icall 150–195 per Minsn, ifjoin ~820). Each kernel now runs x1 (forms regions, ignored), x1
  and x4, and the rate is the marginal one (x4 − x1). Lesson: a deterministic counter is only as good as what
  it is normalised by.
- **Warm-up shows in CoreMark JIT itself**: 3000 iterations ~2050 it/s, 9000 ~2310 (+13%). Suites that compare
  short runs measure warm-up as much as code quality.
- **Environment shift**: midway through the night the test machine changed behaviour (icall 26.5 → 14.5 ns with
  every kernel, native CoreMark ~7% slower). A baseline from before the shift would have passed or failed
  things for the wrong reason. Everything kept was judged by interleaved A/B in one window, and the baseline
  was refreshed. For real CI: one quiet dedicated machine, baselines only from it, interleaved A/B for any
  claimed improvement under ~5%.

Before/after (same window, 3 rounds, % of native): mulwide 8.5 → 29.3, div 10.6 → 38.7, decloop 7.1 → 33.4,
ifjoin 1.7 → 10.8, callret 10.4 → 12.9, CoreMark AOT 94.2 → 96.9, CoreMark JIT 7.0 → 7.0. Full table: REPORT.md.

Next for the gate: run the timed part on a dedicated quiet machine; give the CoreMark JIT row a run long enough
to exclude warm-up; add semantic tests with a mutant next to each rewarded fast path; extend the kernels to
rv64/a64 (tests/rvk.c and tests/mhchk.c are a start).
