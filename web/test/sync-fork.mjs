// SPDX-License-Identifier: MIT
// Forks of a synced machine (?datastore=sync; src/sync/worker.ts fork(), copy on write): A writes a file, starts
// a counter and suspends. From that checkpoint, which has the running state, two forks are made. Each fork's
// head names the base's objects (../<base>/…), and the base's checkpoint is pinned. B opens fork 1 and C opens
// fork 2: each resumes the base's running machine (the counter goes on, the file is there), and each writes a
// file of its own. D opens the base: it resumes as it was, with neither fork's file. Every machine is separate.
// node web/test/sync-fork.mjs [--port 8090]
import { sleep } from "./lib.mjs";
import { at, device, head, machine, ok, url } from "./sync-lib.mjs";

const marker = `f${Date.now().toString(36)}`;
const pages = [];
const open = async (name) => { const p = await device(name); pages.push(p); return p; };
const urlOf = (m) => url().replace(`machine=${machine}`, `machine=${m}`);
const headOf = async (m) => (await fetch(urlOf(m).replace(/\/\?.*/, `/_r2/v2/${m}/head.json`), { cache: "no-store" })).json();
/** Open machine `m` in `p` and wait for its session to resume. */
async function resume(p, m) {
	const t = performance.now();
	await p.send("Page.navigate", { url: urlOf(m) });
	await p.waitFor("globalThis.KW?.vm && /Resumed/.test(document.body.innerText + (KW.screenText?.() ?? ''))", `${p.name}: ${m} resumed`, 300000);
	await p.watch();
	return ((performance.now() - t) / 1000).toFixed(1);
}
try {
	console.log(`base ${machine}`);
	const a = await open("A");
	await a.boot();
	await a.run(`echo "${marker} base" > ~/base.txt; echo "${marker} in memory" > /tmp/note; sync; (i=0; while :; do i=$((i+1)); echo $i > /tmp/count; sleep 1; done) >/dev/null 2>&1 & echo started`);
	await sleep(2500);
	const before = Number(await a.run("cat /tmp/count"));
	const r = await a.evaluate("KW.suspend().then((r) => JSON.stringify(r), (e) => 'ERR ' + e.message)");
	ok(!String(r).startsWith("ERR"), `A suspended (counter at ${before})`);
	await a.waitFor("(window.__ts ?? []).some((s) => s.type === 'released')", "A: released", 180000);
	const cp = [...(await head()).history].reverse().find((e) => e.session);
	ok(cp, `the base's checkpoint #${cp.seq} (${cp.reason}) has the running state`);

	const t0 = performance.now();
	const f1 = JSON.parse(await a.evaluate(`KW.cloud.fork(${cp.seq}).then((r) => JSON.stringify(r))`));
	const f2 = JSON.parse(await a.evaluate(`KW.cloud.fork(${cp.seq}).then((r) => JSON.stringify(r))`));
	ok(f1.session && f2.session && f1.machine !== f2.machine, `forked twice in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${f1.machine}, ${f2.machine}`);
	const hb = await head();
	const pin = hb.history.find((e) => e.seq === cp.seq);
	ok(pin.forks?.includes(f1.machine) && pin.forks?.includes(f2.machine), `the base's #${cp.seq} is pinned by both forks`);
	const h1 = await headOf(f1.machine);
	ok(h1.disk.packs.every((p) => p.key.startsWith(`../${machine}/`)) && h1.session.bundles.every((b) => b.startsWith(`../${machine}/`)) && h1.forkedFrom?.machine === machine,
		`fork 1's head names the base's ${h1.disk.packs.length} packs and ${h1.session.bundles.length} session bundles (nothing copied)`);
	await a.close(); pages.splice(pages.indexOf(a), 1);

	const b = await open("B");
	ok(true, `B: fork 1 resumed ${await resume(b, f1.machine)} s after opening`);
	const c1 = Number(await b.run("cat /tmp/count")); await sleep(2000); const c2 = Number(await b.run("cat /tmp/count"));
	ok(c1 >= before && c2 > c1, `B: the base's counter goes on in fork 1 (${before}, then ${c1}, ${c2})`);
	ok((await b.run("cat ~/base.txt /tmp/note")).includes(`${marker} base`), "B: the base's file and memory are there");
	let since = Date.now();
	await b.run(`echo one > ~/only-f1; sync`);
	await b.pushedAfter(since);

	const c = await open("C");
	ok(true, `C: fork 2 resumed ${await resume(c, f2.machine)} s after opening`);
	ok((await c.run("cat ~/base.txt; ls ~/only-f1 2>&1")).includes("No such file"), "C: fork 2 has the base's file, not fork 1's");
	since = Date.now();
	await c.run(`echo two > ~/only-f2; sync`);
	await c.pushedAfter(since);

	const d = await open("D");
	ok(true, `D: the base resumed ${await resume(d, machine)} s after opening`);
	const out = await d.run("cat ~/base.txt; ls ~/only-f1 ~/only-f2 2>&1 | grep -c 'No such'");
	ok(out.includes(`${marker} base`) && /\n2$/.test(out), "D: the base is as it was: its file, neither fork's");
	ok((await b.run("cat ~/only-f1; ls ~/only-f2 2>&1")).includes("No such file"), "B: fork 1 still has only its own file");
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 2000)}`);
	for (const p of pages) { try { console.log(`  ${p.name} statuses:`, JSON.stringify((await p.statuses()).map((s) => [s.type, s.how ?? s.error ?? s.msg ?? ""]).slice(-15))); } catch {} }
	process.exitCode = 1;
} finally {
	for (const p of pages) await p.close().catch(() => {});
}
