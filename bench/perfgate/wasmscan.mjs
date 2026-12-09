#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// Static pathology scan of x64 JIT modules (dumped with dumpjit.mjs):
//   node bench/perfgate/wasmscan.mjs DUMP_DIR [--wasm-dis PATH]
// Per module, from binaryen's wasm-dis text (the x64 emitter's layout: function 0 is the code,
// function 1 the lazy-flags helper, see src/x64/jit/flags.zig):
//   loop_head_flags  loops whose first statement calls the flags helper: a lazy-flags state
//                    materialised on every iteration (a DEC/INC or a flag reader at a loop head
//                    with dynamic flags; cf. the decloop kernel)
//   loop_helper      helper calls (call_indirect: interpreter ops, crossBytesOk, ...) inside loops
//   exits            module exits (code-setting stores of the next pc), a size measure
// Heuristic, but deterministic: it reads code, not timings.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
const i = process.argv.indexOf("--wasm-dis");
const dis = i > 0 ? process.argv[i + 1] : path.resolve(here, "../../vendor/toolchain/binaryen/bin/wasm-dis");
const rows = [];
for (const f of readdirSync(dir).filter((x) => x.endsWith(".wasm"))) {
	const bytes = readFileSync(path.join(dir, f));
	if (bytes.length > 1 << 20) continue; // the kernel itself
	let text;
	try { text = execFileSync(dis, ["-"], { input: bytes, encoding: "utf8", maxBuffer: 1 << 28 }); } catch { continue; }
	const lines = text.split("\n");
	let loopHeadFlags = 0, loopHelper = 0, loops = 0, exits = 0;
	const stack = []; // indentation of open loops
	for (let k = 0; k < lines.length; k++) {
		const l = lines[k], ind = l.search(/\S/);
		while (stack.length && ind <= stack[stack.length - 1]) stack.pop();
		if (/^\s*\(loop\b/.test(l)) {
			loops++; stack.push(ind);
			// first statement of the loop: `(if (i64.ne (local.get $K) (i64.const 0)) (then (local.set $F (call $1 ...`
			const head = lines.slice(k + 1, k + 12).join(" ");
			if (/^\s*\(if\s+\(i64\.ne\s+\(local\.get \$\d+\)\s+\(i64\.const 0\)\s*\)\s+\(then\s+\(local\.set \$\d+\s+\(call \$1\b/.test(head.replace(/\s+/g, " "))) loopHeadFlags++;
		}
		if (stack.length && /\(call_indirect\b/.test(l)) loopHelper++;
		if (/\(local\.set \$5\s*$/.test(l)) exits++;
	}
	rows.push({ module: f, bytes: bytes.length, loops, loop_head_flags: loopHeadFlags, loop_helper: loopHelper, exits });
}
rows.sort((a, b) => b.loop_head_flags - a.loop_head_flags || b.loop_helper - a.loop_helper);
console.log("| module | bytes | loops | loop-head flags helper | helper calls in loops |\n|---|---:|---:|---:|---:|");
for (const r of rows) console.log(`| ${r.module} | ${r.bytes} | ${r.loops} | ${r.loop_head_flags} | ${r.loop_helper} |`);
const bad = rows.filter((r) => r.loop_head_flags);
console.log(`\n${rows.length} modules; ${bad.length} with a flags helper call at a loop head`);
if (process.argv.includes("--json")) writeFileSync(path.join(dir, "scan.json"), JSON.stringify(rows, null, 1));
