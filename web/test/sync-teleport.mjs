// SPDX-License-Identifier: MIT
// A running synced machine (?datastore=sync) from one browser to another: A starts a counter in the
// background, writes a file in /tmp (memory only) and starts a dd that writes 48 MiB to the data disk, then
// suspends while dd runs (the tracker is paused, so no cut holds the disk at the snapshot point). The
// session and the disk as sealed go to R2; B (another profile) rebuilds the disk, resumes that machine,
// finds the counter still counting and the file, and the dd finishes there.
// node web/test/sync-teleport.mjs [--port 8090]
import { sleep } from "./lib.mjs";
import { at, device, head, machine, ok } from "./sync-lib.mjs";

const marker = `t${Date.now().toString(36)}`;
let a, b;
try {
	console.log(`machine ${machine}`);
	a = await device("A");
	await a.boot();
	await a.run(`echo "${marker} in A's memory" > /tmp/note; (i=0; while :; do i=$((i+1)); echo $i > /tmp/count; sleep 1; done) >/dev/null 2>&1 & (dd if=/dev/urandom of=$HOME/big bs=1M count=48 conv=fsync 2>/dev/null; echo done > $HOME/big.done) & echo started`);
	await sleep(3000);
	const before = Number(await a.run("cat /tmp/count"));
	const tS = performance.now();
	const r = await a.evaluate("KW.suspend().then((r) => JSON.stringify(r), (e) => 'ERR ' + e.message)");
	ok(!String(r).startsWith("ERR"), `A suspended while dd wrote: ${r}`);
	await a.waitFor("(() => { const e = window.__ts ?? []; const i = e.findIndex((s) => s.type === 'session-saved'); return i >= 0 && e.slice(i).some((s) => s.type === 'released'); })()", "A: the session in R2, the machine released", 180000);
	const saved = (await a.statuses()).find((s) => s.type === "session-saved");
	ok(true, `A's session in R2 ${((performance.now() - tS) / 1000).toFixed(1)} s after Suspend (${saved.chunks} chunks, ${saved.gzipMiB} MiB gzipped)`);
	const h = await head();
	ok(h.session && h.disk, `the head has the session and the disk at gen ${h.disk.gen} (${h.disk.packs.length} packs)`);
	await a.close(); a = null;

	b = await device("B");
	const tB = performance.now();
	await b.send("Page.navigate", { url: (await import("./sync-lib.mjs")).url() });
	await b.waitFor("globalThis.KW?.vm && /Resumed/.test(document.body.innerText + (KW.screenText?.() ?? ''))", "B: the session resumed", 300000);
	ok(true, `B resumed A's machine ${((performance.now() - tB) / 1000).toFixed(1)} s after opening the page`);
	const note = await b.run("cat /tmp/note");
	ok(note.includes(`${marker} in A's memory`), `B sees A's /tmp: "${note}"`);
	const c1 = Number(await b.run("cat /tmp/count")); await sleep(3000); const c2 = Number(await b.run("cat /tmp/count"));
	ok(c2 > c1 && c1 >= before, `A's counter goes on in B: ${before} before the suspend, ${c1} then ${c2}`);
	await b.waitFor("0", "", 1).catch(() => {});
	const done = await b.run("for i in $(seq 120); do [ -f ~/big.done ] && break; sleep 1; done; cat ~/big.done; stat -c %s ~/big");
	ok(/done\s+50331648/.test(done), `the dd A started finished in B: ${done.replace(/\n/g, " ")}`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 2000)}`);
	for (const p of [a, b]) if (p) { try { console.log("  statuses:", JSON.stringify((await p.statuses()).map((s) => [s.type, s.how ?? s.error ?? s.msg ?? s.ms ?? ""]).slice(-20))); } catch {} }
	process.exitCode = 1;
} finally {
	await a?.close(); await b?.close();
}
