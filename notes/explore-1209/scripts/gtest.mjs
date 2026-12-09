// gtest.mjs <unkernel> <kernel.wasm> <initrd> <wadDir> <mode> [n]
// mode boot: n cold boots → prompt; restore: snapshot then n restores (first command); run: commands (stdin lines) in one VM
import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [uk, kernelPath, initrdPath, wadDir, mode, nArg, cpusArg, swapArg] = process.argv.slice(2);
const n = Number(nArg || 5);
const { createKernel, encodeSnapshot, decodeSnapshot, nodeFs, serveWasiPrograms } = await import(pathToFileURL(path.join(uk, "js/node.ts")).href);
const kernel = new WebAssembly.Module(readFileSync(kernelPath));
let cmdline = "console=hvc0 rdinit=/init" + (swapArg ? " " + swapArg : "");
const opts = { kernel, cmdline, ...(process.env.GT_NOJIT ? { jit: false } : {}), memoryMiB: 256, vsock: true, display: { width: 1600, height: 208 }, ...(cpusArg ? { cpus: Number(cpusArg) } : {}) };
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
function collector(vm) { const o = { buf: "" }; vm.onOutput((b) => { o.buf += new TextDecoder().decode(b); }); return o; }
function answer(vm) { let line = ""; vm.onOutput((b) => { const t = new TextDecoder().decode(b); for (const part of t.split(/(\x1b\[[0-9;?]*[A-Za-z])/)) { if (part === "\x1b[6n") vm.write(`\x1b[1;${[...line].length + 1}R`); else if (/^\x1b\[[0-9;]*[HJ]$/.test(part)) line = ""; else if (!part.startsWith("\x1b")) { const k = Math.max(part.lastIndexOf("\n"), part.lastIndexOf("\r")); line = k >= 0 ? part.slice(k + 1) : line + part; } } }); }
async function until(o, re, ms = 600000) { const t = performance.now(); while (!re.test(o.buf)) { if (performance.now() - t > ms) throw new Error("timeout waiting " + re + " tail: " + o.buf.slice(-400)); await new Promise((r) => setTimeout(r, 5)); } return performance.now(); }
const initrd = readFileSync(initrdPath);
if (mode === "boot") {
	const ts = [];
	for (let i = 0; i < n; i++) { const t0 = performance.now(); const vm = await createKernel({ ...opts, initrd }); answer(vm); const o = collector(vm); const t = await until(o, /~ # (\x1b\[6n)?$/); ts.push(t - t0); vm.write("poweroff -f\n"); await vm.exited; }
	console.log(`BOOT cold boot→prompt ms: ${ts.map((x) => x.toFixed(1)).join(" ")} median ${med(ts).toFixed(1)}`);
} else if (mode === "restore") {
	const vm = await createKernel({ ...opts, initrd }); answer(vm); const o = collector(vm); await until(o, /~ # (\x1b\[6n)?$/);
	vm.write("clear\n"); await new Promise((r) => setTimeout(r, 300));
	let bytes; await vm.snapshot({ commit: (s) => { bytes = encodeSnapshot(s); } });
	vm.write("poweroff -f\n"); await vm.exited;
	const ts = [], ds = [];
	for (let i = 0; i < n; i++) {
		const t0 = performance.now(); const snap = decodeSnapshot(new Uint8Array(bytes), { forRestore: true }); const t1 = performance.now();
		const vm2 = await createKernel({ ...opts, restore: snap }); answer(vm2); const o2 = collector(vm2);
		vm2.write("echo restored-$((6*7))-ok\n"); const t3 = await until(o2, /restored-42-ok/); ts.push(t3 - t0); ds.push(t1 - t0);
		vm2.write("poweroff -f\n"); await vm2.exited;
	}
	console.log(`RESTORE snapshot ${(bytes.byteLength / 1048576).toFixed(2)} MiB; restore→first command ms: ${ts.map((x) => x.toFixed(1)).join(" ")} median ${med(ts).toFixed(1)} (decode median ${med(ds).toFixed(1)})`);
} else {
	const vm = await createKernel({ ...opts, initrd }); answer(vm); const o = collector(vm); await until(o, /~ # (\x1b\[6n)?$/);
	serveWasiPrograms(vm.vsock, { log: (m) => console.error("[wasi] " + m) });
	if (wadDir && wadDir !== "-") await vm.mount("/wad", nodeFs(wadDir), { readOnly: true });
	const cmds = readFileSync(0, "utf8").split("\n").filter((l) => l.trim());
	let k = 0;
	for (const c of cmds) {
		const start = o.buf.length; const tag = `END${k++}`;
		const t0 = performance.now();
		vm.write(`${c}; echo ${tag}-$?\n`);
		await until({ get buf() { return o.buf.slice(start); } }, new RegExp(`\\n${tag}-\\d+`));
		const out = o.buf.slice(start);
		const js = vm.stats().jit; const jf = js ? `  [jit compiled ${js.compiled} failed ${js.failed}]` : "";
		console.log(`=== ${c}${jf}  (${((performance.now() - t0) / 1000).toFixed(2)} s)\n${out.split("\n").filter((l) => /crcfinal|crclist|Iterations\/Sec|fnv|timed|BENCH|END|error|rror|ail|cpu|Linux|uname|swap|zram|Mem|nproc|^\d/.test(l)).join("\n")}`);
	}
	if (process.env.GT_KWSTATS) writeFileSync(process.env.GT_KWSTATS, JSON.stringify(vm.stats().kwemu, (k, v) => typeof v === "bigint" ? Number(v) : v));
	vm.write("poweroff -f\n"); await vm.exited;
}
process.exit(0);
