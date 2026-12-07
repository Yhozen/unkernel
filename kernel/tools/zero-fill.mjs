// SPDX-License-Identifier: GPL-2.0-or-later
// Drop the zero fills from a kernel's start function (__wasm_init_memory).
//
// The kernel imports its memory, so wasm-ld zeroes .bss there with
// memory.fill (17 MiB: kwemu's CPU storage, the log buffers). The host always
// instantiates a kernel on a new WebAssembly.Memory, which is zero already,
// so the fill only touches every page of it: about 7 ms of each instantiation
// (Node 24 and Chrome 156, 2026-12-07), and on a restore those pages are then
// written again from the snapshot. Each `memory.fill(dst, i32.const 0, i32.const n)`
// in the start function gets n = 0, written in the same number of bytes, so
// nothing else in the file moves. Anything unexpected leaves the file as it is.
//   node zero-fill.mjs <kernel.wasm>
import { readFileSync, writeFileSync } from "node:fs";

const file = process.argv[2];
const b = readFileSync(file);
const leb = (i) => { let r = 0, s = 0, x; do { x = b[i++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return [r, i]; };
const sections = new Map();
for (let i = 8; i < b.length;) {
	const id = b[i];
	const [size, j] = leb(i + 1);
	if (id !== 0) sections.set(id, [j, j + size]);
	i = j + size;
}
const done = (msg) => { console.log(`zero-fill: ${file}: ${msg}`); process.exit(0); };
if (!sections.has(8) || !sections.has(10)) done("no start function, unchanged");
const [start] = leb(sections.get(8)[0]);
let imported = 0;
{
	let [n, i] = leb(sections.get(2)[0]);
	for (; n > 0; n--) {
		let l; [l, i] = leb(i); i += l; [l, i] = leb(i); i += l;
		const kind = b[i++];
		if (kind === 0) { imported++; [, i] = leb(i); }
		else if (kind === 1) { i++; const f = b[i++]; [, i] = leb(i); if (f & 1) [, i] = leb(i); }
		else if (kind === 2) { const f = b[i++]; [, i] = leb(i); if (f & 1) [, i] = leb(i); }
		else if (kind === 3) i += 2;
		else done(`import kind ${kind}, unchanged`);
	}
}
let [count, i] = leb(sections.get(10)[0]);
if (start < imported || start - imported >= count) done("start function is an import, unchanged");
for (let f = 0; f < start - imported; f++) { const [size, j] = leb(i); i = j + size; }
const [size, body] = leb(i);
const end = body + size;
let [locals, p] = leb(body);
if (locals !== 0) done("start function has locals, unchanged");
// i32.const DST; i32.const 0; i32.const N; memory.fill 0 ... end
const fills = [];
while (p < end - 1) {
	const at = [];
	for (let k = 0; k < 3; k++) {
		if (b[p] !== 0x41) done(`unexpected opcode 0x${b[p].toString(16)} in the start function, unchanged`);
		const [v, q] = leb(p + 1);
		at.push({ v, from: p + 1, to: q });
		p = q;
	}
	if (b[p] !== 0xfc || b[p + 1] !== 0x0b || b[p + 2] !== 0x00) done(`not a memory.fill in the start function, unchanged`);
	p += 3;
	if (at[1].v === 0 && at[2].v !== 0) fills.push(at[2]);
}
if (b[end - 1] !== 0x0b) done("start function does not end as expected, unchanged");
if (!fills.length) done("no zero fill, unchanged");
let bytes = 0;
for (const n of fills) {
	bytes += n.v;
	for (let k = n.from; k < n.to; k++) b[k] = k === n.to - 1 ? 0x00 : 0x80; // 0 as a padded LEB of the same length
}
writeFileSync(file, b);
done(`dropped ${fills.length} zero fill(s) of ${(bytes / 1048576).toFixed(1)} MiB from the start function`);
