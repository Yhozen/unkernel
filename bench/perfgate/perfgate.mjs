#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// perfgate: guest speed as a fraction of native, noise-aware, with a structural check.
//
//   node bench/perfgate/perfgate.mjs --kernel K.wasm --initrd I.cpio --coremark NATIVE_COREMARK \
//        [--stats-kernel KS.wasm] [--baseline B.json] [--rounds N] [--only a,b] [--out R.json] [--write-baseline B.json]
//
// Each round: every workload natively (the same static binary, on this x86-64 host), then every
// workload in one fresh guest VM, interleaved round by round so drift hits both sides alike.
// ratio = native time / guest time (1.0 = native speed). Per workload the gate takes the median over
// rounds and its spread (MAD / median, both sides combined) and fails when
//   * the guest's output differs from the native one (checksum, CoreMark CRC), or
//   * median ratio < floor (workloads.json), or
//   * median ratio < baseline ratio * (1 - tol), tol = clamp(mad_k * spread, min_tol, max_tol),
//     and the guest's median time > the baseline's * (1 + its own tol) (native noise alone does not fail),
// re-measuring `confirm_rounds` more rounds before calling a regression (a loaded machine fails once,
// not twice). The structural check (with --stats-kernel, a kwemu-stats build) is deterministic:
// per million guest instructions, entries from `run` into compiled code and chained exits that fell
// back to `run` (chain_left), and the compiled share of instructions. These catch the pathologies
// timing only hints at: an unchained hot exit costs a dispatcher round trip per iteration.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.PG_ROOT ?? path.resolve(here, "../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, v) => (x.startsWith("--") ? [...a, [x.slice(2), v[i + 1] && !v[i + 1].startsWith("--") ? v[i + 1] : "1"]] : a), []));
const cfg = JSON.parse(readFileSync(path.join(here, "workloads.json"), "utf8"));
const kernelsBin = path.join(here, "out/pg-kernels");
if (!existsSync(kernelsBin)) throw new Error("run bench/perfgate/build.sh first");
const only = args.only ? new Set(args.only.split(",")) : null;
const W = cfg.workloads.filter((w) => !only || only.has(w.name)).filter((w) => w.kernel || args.coremark);
const rounds = Number(args.rounds || cfg.noise.rounds);
const { createKernel, nodeFs, serveWasiPrograms } = await import(pathToFileURL(path.join(root, "js/node.ts")).href);

const guestCmd = (w) => (w.kernel ? `/wad/pg-kernels-x86_64-jit ${w.name}` : w.guest);
const nativeCmd = (w) => (w.kernel ? [kernelsBin, w.name] : w.native.replace("@COREMARK", args.coremark).split(" "));
function parse(w, out) {
	if (w.kernel) {
		const m = out.match(new RegExp(`BENCH ${w.name} ([\\d.]+) ([0-9a-f]+)`));
		return m ? { ns: Number(m[1]), sum: m[2] } : null;
	}
	const m = out.match(/Iterations\/Sec\s*:\s*([\d.]+)/);
	return m ? { ns: 1e9 / Number(m[1]), sum: out.includes(w.check) ? "ok" : "bad" } : null;
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const mad = (a) => { const m = med(a); return med(a.map((x) => Math.abs(x - m))); };

function runNative(w) { return parse(w, execFileSync(nativeCmd(w)[0], nativeCmd(w).slice(1), { encoding: "utf8" })); }

async function guestVM(kernelPath, cmds, perCmd) {
	const kernel = new WebAssembly.Module(readFileSync(kernelPath));
	const vm = await createKernel({ kernel, initrd: readFileSync(args.initrd), cmdline: "console=hvc0 rdinit=/init", memoryMiB: 256, vsock: true, display: { width: 1600, height: 208 } });
	let buf = "";
	// The shell asks for the cursor position (ESC[6n); answer as a terminal would (as test/gtest does).
	let line = "";
	vm.onOutput((b) => {
		const t = new TextDecoder().decode(b); buf += t;
		for (const part of t.split(/(\x1b\[[0-9;?]*[A-Za-z])/)) {
			if (part === "\x1b[6n") vm.write(`\x1b[1;${[...line].length + 1}R`);
			else if (/^\x1b\[[0-9;]*[HJ]$/.test(part)) line = "";
			else if (!part.startsWith("\x1b")) { const k = Math.max(part.lastIndexOf("\n"), part.lastIndexOf("\r")); line = k >= 0 ? part.slice(k + 1) : line + part; }
		}
	});
	const until = async (re, from = 0, ms = 900000) => { const t = performance.now(); while (!re.test(buf.slice(from))) { if (performance.now() - t > ms) throw new Error("guest timeout: " + JSON.stringify(buf.slice(-300))); await new Promise((r) => setTimeout(r, 5)); } };
	await until(/~ # (\x1b\[6n)?$/, 0, 120000);
	serveWasiPrograms(vm.vsock, { log: () => {} });
	await vm.mount("/wad", nodeFs(path.join(here, "out")), { readOnly: true });
	const outs = [];
	for (let i = 0; i < cmds.length; i++) {
		const before = perCmd?.(vm);
		const start = buf.length;
		vm.write(`${cmds[i]}; echo PGEND${i}-$?\n`);
		await until(new RegExp(`\\nPGEND${i}-\\d+`), start);
		outs.push({ out: buf.slice(start), delta: perCmd ? [before, perCmd(vm)] : null });
	}
	vm.write("poweroff -f\n"); await vm.exited;
	return outs;
}

// kwemu-stats words (see js/cli.ts printKwemuStats and src/emu/kwemu.zig JitStats).
const nk = 192, jxBase = 11 + 2 * nk + 2 + 40, hbBase = 13 + nk;
// structural(k0, k1): counter deltas of one run; with k2, k3 (the same kernel at 4x its iterations) the
// marginal rate (x4 minus x1), so warm-up and region formation (a fixed cost) drop out.
function structural(k0, k1, k2, k3) {
	const one = (a, b, i) => Number(b.words[i] ?? 0) - Number(a.words[i] ?? 0);
	const d = (i) => (k2 ? one(k2, k3, i) - one(k0, k1, i) : one(k0, k1, i));
	const ins = Math.max(1, k2 ? Number(k3.icount) - Number(k2.icount) - (Number(k1.icount) - Number(k0.icount)) : Number(k1.icount) - Number(k0.icount)), m = ins / 1e6;
	return { minsn: +m.toFixed(1), entries_per_minsn: +(d(jxBase) / m).toFixed(1), chain_left_per_minsn: +(d(hbBase + 161) / m).toFixed(1), v2_xfer_per_minsn: +(d(hbBase + 162) / m).toFixed(1),
		compiled_pct: +(100 * d(11 + nk) / ins).toFixed(2), handbacks: d(12 + nk) };
}

async function measure(n, samples) {
	for (let r = 0; r < n; r++) {
		for (const w of W) { const x = runNative(w); (samples[w.name] ??= { native: [], guest: [], bad: [] }).native.push(x.ns); samples[w.name].nativeSum = x.sum; }
		const outs = await guestVM(args.kernel, W.map(guestCmd));
		outs.forEach(({ out }, i) => {
			const w = W[i], s = samples[w.name], x = parse(w, out);
			if (!x) { s.bad.push(`round ${r}: no result`); return; }
			s.guest.push(x.ns);
			if (x.sum !== s.nativeSum && !(x.sum === "ok" && !w.kernel)) s.bad.push(`round ${r}: output ${x.sum} != native ${s.nativeSum}`);
		});
		process.stderr.write(`[perfgate] round ${r + 1}/${n}\n`);
	}
}

function evaluate(samples, baseline) {
	const rows = [];
	for (const w of W) {
		const s = samples[w.name];
		const ratios = s.guest.map((g, i) => s.native[Math.min(i, s.native.length - 1)] / g);
		// "worst": a bimodal pathology (a stuck state in some VMs only) does not move the median.
		const ratio = w.worst ? Math.min(...ratios) : med(ratios);
		const spread = Math.hypot(mad(s.native) / med(s.native), mad(s.guest) / med(s.guest));
		const tol = Math.min(cfg.noise.max_tol ?? 1, Math.max(cfg.noise.min_tol, cfg.noise.mad_k * spread));
		const base = baseline?.workloads?.[w.name]?.ratio;
		const why = [...s.bad];
		if (w.floor != null && ratio < w.floor) why.push(`ratio ${ratio.toFixed(3)} < floor ${w.floor}`);
		// The native side can be the noisy one (a bimodal 0.85/1.28 ns loop with the guest steady to 1%):
		// a ratio below the baseline counts only if the guest's own time is also worse than the
		// baseline's by more than its noise. A machine that is slower as a whole moves both sides and
		// fails neither check alone.
		const guest = w.worst ? Math.max(...s.guest) : med(s.guest), gspread = mad(s.guest) / med(s.guest);
		const bg = baseline?.workloads?.[w.name]?.guest_ns, bgs = baseline?.workloads?.[w.name]?.guest_spread ?? 0;
		const gtol = Math.min(cfg.noise.max_tol ?? 1, Math.max(cfg.noise.min_tol, cfg.noise.mad_k * Math.max(gspread, bgs)));
		const guestWorse = bg == null || guest > bg * (1 + gtol);
		if (base != null && ratio < base * (1 - tol) && guestWorse)
			why.push(`ratio ${ratio.toFixed(3)} < baseline ${base.toFixed(3)} - ${(100 * tol).toFixed(1)}%` + (bg != null ? ` and guest ${guest.toFixed(3)} ns > ${bg.toFixed(3)} + ${(100 * gtol).toFixed(1)}%` : ""));
		const nativeNoise = base != null && ratio < base * (1 - tol) && !guestWorse;
		rows.push({ name: w.name, native_ns: med(s.native), guest_ns: guest, guest_spread: gspread, ratio, spread, tol, base, base_guest_ns: bg, target: w.target, n: ratios.length, fail: why, nativeNoise });
	}
	return rows;
}

const samples = {};
await measure(rounds, samples);
const baseline = args.baseline && existsSync(args.baseline) ? JSON.parse(readFileSync(args.baseline, "utf8")) : null;
let rows = evaluate(samples, baseline);
const suspects = rows.filter((r) => r.fail.some((f) => f.includes("baseline") || f.includes("floor")) && !r.fail.some((f) => f.startsWith("round")));
if (suspects.length && cfg.noise.confirm_rounds) {
	process.stderr.write(`[perfgate] confirming ${suspects.map((r) => r.name).join(", ")} with ${cfg.noise.confirm_rounds} more rounds\n`);
	await measure(cfg.noise.confirm_rounds, samples);
	rows = evaluate(samples, baseline);
}

let structuralRows = null;
if (args["stats-kernel"]) {
	// A kernel runs three times: x1 (forms its regions; not counted), then x1 and x4, both warm.
	const sc = W.flatMap((w) => (w.kernel ? [`${guestCmd(w)} x1`, `${guestCmd(w)} x1`, `${guestCmd(w)} x4`] : [guestCmd(w)]));
	const raw = await guestVM(args["stats-kernel"], sc, (vm) => JSON.parse(JSON.stringify(vm.stats().kwemu, (k, v) => (typeof v === "bigint" ? Number(v) : v))));
	let j = 0;
	const outs = W.map((w) => (w.kernel ? (j++, { delta: [...raw[j++].delta, ...raw[j++].delta] }) : raw[j++]));
	structuralRows = outs.map(({ delta }, i) => {
		const s = structural(...delta), why = [];
		if (W[i].structural === false) return s;
		const lim = { ...cfg.structural, ...(W[i].structural || {}) };
		if (s.minsn >= 1) {
			if (s.entries_per_minsn > lim.max_entries_per_minsn) why.push(`${s.entries_per_minsn} entries from run per Minsn > ${lim.max_entries_per_minsn}`);
			if (s.chain_left_per_minsn > lim.max_chain_left_per_minsn) why.push(`${s.chain_left_per_minsn} unchained exits per Minsn > ${lim.max_chain_left_per_minsn}`);
			if (s.compiled_pct < lim.min_compiled_pct) why.push(`compiled ${s.compiled_pct}% < ${lim.min_compiled_pct}%`);
		}
		const row = rows.find((r) => r.name === W[i].name);
		row.structural = s; row.fail.push(...why.map((x) => `structural: ${x}`));
		return s;
	});
}

// Only the structural limits are excused: a known workload still fails on a wrong result, its floor
// or a timed regression against its baseline (a fix must not silently come undone).
for (const r of rows) { const w = W.find((x) => x.name === r.name); if (w.known) { r.known = w.known; r.knownFail = r.fail.filter((f) => f.startsWith("structural")); r.fail = r.fail.filter((f) => !f.startsWith("structural")); } }
const pct = (x) => (100 * x).toFixed(1) + "%";
const lines = ["| workload | native ns | guest ns | % of native | target | spread | baseline | verdict |", "|---|---:|---:|---:|---:|---:|---:|---|"];
for (const r of rows) lines.push(`| ${r.name} | ${r.native_ns.toFixed(3)} | ${r.guest_ns.toFixed(3)} | ${pct(r.ratio)} | ${r.target ? pct(r.target) : ""} | ±${pct(r.spread)} | ${r.base != null ? pct(r.base) : "—"} | ${r.fail.length ? "FAIL: " + r.fail.join("; ") : r.nativeNoise ? "ok (ratio low, guest time unchanged: native noise)" : r.known ? "KNOWN" : r.target && r.ratio < r.target ? "ok (below target)" : "ok"}${r.structural ? ` · entries/Minsn ${r.structural.entries_per_minsn}, left/Minsn ${r.structural.chain_left_per_minsn}, v2 xfer/Minsn ${r.structural.v2_xfer_per_minsn}, compiled ${r.structural.compiled_pct}%` : ""} |`);
console.log(lines.join("\n"));
const report = { schema: 1, when: new Date().toISOString(), kernel: path.basename(args.kernel), rounds: rows[0]?.n, load: execFileSync("cat", ["/proc/loadavg"], { encoding: "utf8" }).trim(), workloads: Object.fromEntries(rows.map((r) => [r.name, r])) };
if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 1) + "\n");
if (args["write-baseline"]) writeFileSync(args["write-baseline"], JSON.stringify({ schema: 1, when: report.when, kernel: report.kernel, workloads: Object.fromEntries(rows.map((r) => [r.name, { ratio: +r.ratio.toFixed(4), spread: +r.spread.toFixed(4), guest_ns: +r.guest_ns.toFixed(4), guest_spread: +r.guest_spread.toFixed(4) }])) }, null, 1) + "\n");
// Known pathologies (workloads.json "known") are reported, not failed, until fixed: as Horizon's gate
// takes --known-failures for harnesses that already fail on the integration branch.
const failed = rows.filter((r) => r.fail.length);
const known = rows.filter((r) => r.known && r.knownFail.length);
if (known.length) console.log("\nknown (not failing): " + known.map((r) => `${r.name}: ${r.knownFail.join("; ")} [${r.known}]`).join("\n  "));
console.log(failed.length ? `\nperfgate: FAIL (${failed.map((r) => r.name).join(", ")})` : "\nperfgate: pass");
process.exit(failed.length ? 1 : 0);
