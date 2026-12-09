#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""An explicit-state model of kwemu's region growth along exits (jitcore.zig: chainOut, run's noteExit,
noteHot, install), small enough to check exhaustively. It is what a TLA+ spec checked by TLC would say, in
Python because this box has no Java; the state space has a few dozen states.

A hot loop runs region R (pool slot "R") and calls block B, compiled in its own module (slot "B"); B
returns into R. Progress = B becomes a member of R (the loop stays in one module), or R is closed because it
is genuinely full (by member count: then chaining is the intended steady state). The property, as TLC's
"from every reachable state the goal stays reachable" (AG EF goal): no reachable state from which the
loop can only go on leaving R, forever, without growing.

  python3 grow.py              the fixed protocol (100a24b + e2799e7): holds
  python3 grow.py entered      run reports the slot it ENTERED, not lastSlot (x64/rv64 before 100a24b)
  python3 grow.py cutclose     a region cut to fit at its first compile is closed (before e2799e7)
Each bug prints the shortest trace into a stuck state.
"""
import sys
from collections import deque

T = 4  # grow threshold (exits); hits saturates at T (only ">= T" matters)
J = 2  # budget: hops a chain may take after run entered compiled code (chainOut's jl check)
bugs = set(sys.argv[1:])

# state: (status of R: open/cut/closed, hits of B, the slot run entered last, B member of R, where we are)
# where: "R" running R's code, "B" running B's code, "run" in the dispatcher with a pending target.
def init():
    yield ("open", 0, "R", False, "R", J)
    yield ("cut", 0, "R", False, "R", J)  # the first compile may also have been cut (timer-dependent)

def status_after_cut(st):
    return "closed" if ("cutclose" in bugs and st == "cut") else st

def step(s):
    st, hits, entered, member, where, jl = s
    st = status_after_cut(st)
    if member:
        return [("done", s)]
    out = []
    if where == "R":  # R's call to B: B is not a member, chainOut
        if jl == 0:  # the budget ran out at this exit: run looks B up and enters B itself
            out.append(("budget: leave to run, run enters B", (st, hits, "B", member, "B", J)))
        elif st != "closed":  # chainOut counts exits of open (and cut) regions
            if hits + 1 >= T:
                out.append(("leave to run (grow threshold)", (st, T, entered, member, "run:B:R", jl)))
            else:
                out.append(("chain R->B, count", (st, hits + 1, entered, member, "B", jl - 1)))
        else:
            out.append(("chain R->B (closed: not counted)", (st, hits, entered, member, "B", jl - 1)))
    elif where == "B":  # B returns into R (R's own block: nothing to grow there)
        if jl == 0:
            out.append(("budget: leave to run, run enters R", (st, hits, "R", member, "R", J)))
        else:
            out.append(("chain B->R", (st, hits, entered, member, "R", jl - 1)))
    elif where.startswith("run:"):
        _, target, left = where.split(":")
        s_rep = entered if "entered" in bugs else left  # noteExit's s
        if s_rep == "B":  # noteExit: "target in the region it left": return, hits untouched
            out.append((f"noteExit(s={s_rep}) returns early; run enters B", (st, hits, "B", member, "B", J)))
        elif st == "closed":
            out.append(("noteExit: closed; run enters B", (st, hits, "B", member, "B", J)))
        else:  # noteHot: reset, grow (a cut region is pruned first)
            out.append(("noteHot: grow R with B", ("open", 0, entered, True, "R", jl)))
    return out

def check():
    goal = lambda s: s[3]
    seen, parent, q = {}, {}, deque()
    for s in init():
        seen[s] = None; q.append(s)
    edges = {}
    while q:
        s = q.popleft()
        edges[s] = []
        for label, t in step(s):
            if label == "done": continue
            edges[s].append(t)
            if t not in seen:
                seen[t] = (s, label); q.append(t)
    # states from which the goal is reachable (backwards closure)
    good = {s for s in seen if goal(s)}
    changed = True
    while changed:
        changed = False
        for s, ts in edges.items():
            if s not in good and any(t in good for t in ts):
                good.add(s); changed = True
    bad = [s for s in seen if s not in good]
    print(f"{len(seen)} states; bugs={sorted(bugs) or 'none'}")
    if not bad:
        print("holds: from every reachable state B can still join R"); return 0
    s = min(bad, key=lambda x: len(trace(seen, x)))
    print("VIOLATED: a reachable state from which R never grows:", s)
    for line in trace(seen, s): print("  ", line)
    # and the lasso it then runs in (first successor each step, until a state repeats)
    path, at = [], s
    while at not in [p for p, _ in path]:
        nxt = step(at)
        if not nxt: break
        label, t = nxt[0]
        path.append((at, label)); at = t
    print("   then, forever:")
    for p, label in path: print(f"     {label:45s} from {p}")
    return 1

def trace(seen, s):
    out = []
    while seen[s] is not None:
        p, label = seen[s]; out.append(f"{label:45s} -> {s}"); s = p
    return [f"start {s}"] + out[::-1]

sys.exit(check())
