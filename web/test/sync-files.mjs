// SPDX-License-Identifier: MIT
// A synced machine (?datastore=sync) across browsers: A makes a new machine and writes a file; its sync
// worker sends the whole disk once (a sweep) and the change; A suspends (which releases the machine). B
// (another profile) rebuilds the disk from the cloud, resumes it and reads the file, then appends and
// suspends; A, loaded again in the same browser, takes only B's packs (fast-forward) and reads both lines; C,
// a fresh browser, rebuilds it and reads both too.
// node web/test/sync-files.mjs [--port 8090]   (BASE=https://... for a deployed page)
import { at, device, head, machine, ok } from "./sync-lib.mjs";

const marker = `m${Date.now().toString(36)}`;
let a, b, c;
try {
	console.log(`machine ${machine}`);
	a = await device("A");
	let r = await a.boot();
	ok(r.how === "new", `A: a new machine (${r.how})`);
	let since = Date.now();
	await a.run(`echo "${marker} written in A" > ~/from-a.txt; sync`);
	await a.pushedAfter(since);
	let h = await head();
	ok(h?.disk?.packs.length >= 1 && h.owner?.device, `A's head: ${h.disk.packs.length} packs (${(h.disk.packs.reduce((n, p) => n + p.bytes, 0) / 1048576).toFixed(1)} MiB), owner ${h.owner.name}`);
	await a.suspend();
	ok((await head()).owner === null, "A suspended: the machine is released");

	b = await device("B");
	r = await b.boot();
	ok(r.how === "rebuilt", `B rebuilt the disk from the cloud (${JSON.stringify(r)})`);
	let out = await b.run("cat ~/from-a.txt");
	ok(out.includes(`${marker} written in A`), `B reads A's file: "${out}"`);
	since = Date.now();
	await b.run(`echo "${marker} answered in B" >> ~/from-a.txt; sync`);
	await b.pushedAfter(since);
	ok((await head()).owner.device !== h.owner.device, "the head named B as the owner");
	await b.suspend();
	await b.close(); b = null;

	r = await a.boot();
	ok(r.how === "fast-forward", `A, loaded again, applied only B's packs (${r.how})`);
	out = await a.run("cat ~/from-a.txt");
	ok(out.includes(`${marker} answered in B`), `A reads both lines: "${out.replace(/\n/g, " | ")}"`);
	await a.suspend();
	await a.close(); a = null;

	c = await device("C");
	r = await c.boot();
	out = await c.run("cat ~/from-a.txt");
	ok(r.how === "rebuilt" && out.includes(`${marker} answered in B`), `a fresh browser rebuilds it and reads both lines`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message}`);
	for (const p of [a, b, c]) if (p) { try { console.log(`  ${p.name ?? ""} statuses:`, JSON.stringify((await p.statuses()).map((s) => [s.type, s.how ?? s.error ?? s.msg ?? s.ms ?? ""]).slice(-15))); } catch {} }
	process.exitCode = 1;
} finally {
	await a?.close(); await b?.close(); await c?.close();
}
