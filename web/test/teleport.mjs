// SPDX-License-Identifier: MIT
// A running machine from one browser to another through Turso (?datastore=turso):
// browser A starts a counter in the background and writes a file in /tmp (memory
// only), then suspends; the session goes into the Turso database with the data
// disk and is pushed to Turso Cloud. Browser B (another profile) loads the page,
// pulls, resumes that machine and finds the counter still counting and the file.
// node web/test/teleport.mjs [--port 8090] [--shots DIR]
import { openPage, opt, sleep } from "./lib.mjs";
import { mkdirSync } from "node:fs";

const port = Number(opt("port", 8090)), shots = opt("shots", null);
if (shots) mkdirSync(shots, { recursive: true });
// CLOUD=r2|turso|none picks the cloud (default: the page's), on R2 a machine of this run's own (MACHINE=)
const cloudQs = process.env.CLOUD ? `&cloud=${process.env.CLOUD}&machine=${process.env.MACHINE ?? `t${Date.now().toString(36)}`}` : "";
const base = `${process.env.BASE ?? `http://127.0.0.1:${port}`}/?datastore=turso&worker=1&cpus=1&autohide=0${cloudQs}`;
const marker = `t${Date.now().toString(36)}`;
const t0 = performance.now(), at = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;
const ok = (c, m) => { if (!c) throw new Error(m); console.log(`  ok  ${m} (${at()})`); };

async function device(name) {
	const page = await openPage(name, { shots });
	page.run = async (cmd, ms = 120000) => {
		const tag = `KW${Math.random().toString(36).slice(2, 7)}`;
		await page.evaluate(`KW.vm.write(${JSON.stringify(`clear; echo ${tag}-BEGIN; ${cmd}; echo ${tag}-END-$?\r`)})`);
		const s = await page.waitScreen(new RegExp(`^${tag}-END-\\d+`, "m"), `${name}: ${cmd}`, ms);
		return s.slice(s.lastIndexOf(`${tag}-BEGIN`) + tag.length + 7, s.search(new RegExp(`^${tag}-END`, "m"))).trim();
	};
	page.watch = () => page.evaluate("(window.__ts = [], KW.turso.onStatus((s) => window.__ts.push(s)), 0)");
	page.events = () => page.evaluate("JSON.stringify(window.__ts ?? [])").then(JSON.parse);
	return page;
}

let a, b;
try {
	a = await device("A");
	await a.send("Page.navigate", { url: base });
	await a.waitFor("globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText())", "A: a shell prompt", 240000);
	console.log(`A booted (${at()})`);
	await a.run(`echo "${marker} in A's memory" > /tmp/note; (i=0; while :; do i=$((i+1)); echo $i > /tmp/count; sleep 1; done) >/dev/null 2>&1 & echo started`);
	await sleep(4000);
	const before = await a.run("cat /tmp/count; uptime");
	console.log(`A: count and uptime before the suspend: ${before.replace(/\n/g, " | ")}`);
	await a.watch();
	const tS = performance.now();
	await a.evaluate("KW.suspend()");
	await a.waitFor("(window.__ts ?? []).some((s) => s.type === 'session-saved')", "A: the session saved in Turso", 120000);
	const saved = (await a.events()).find((s) => s.type === "session-saved");
	console.log(`A: suspended; session ${JSON.stringify(saved)} in ${((performance.now() - tS) / 1000).toFixed(1)} s`);
	// The push that carries the session: one that was already running when the session was saved ends first, without
	// it (on R2 a push says whether its head names a session; Turso's own sync does not, and any push after counts).
	await a.waitFor("(() => { const e = window.__ts ?? []; const i = e.findIndex((s) => s.type === 'session-saved'); return e.slice(i).some((s) => s.type === 'pushed' && s.push?.session !== false); })()", "A: pushed to the cloud", 120000);
	ok(true, `A's session pushed to the cloud (${((performance.now() - tS) / 1000).toFixed(1)} s after Suspend)`);
	await a.shot?.("teleport-a-suspended.png");
	await a.close(); a = null;

	b = await device("B");
	const tB = performance.now();
	await b.send("Page.navigate", { url: base });
	await b.waitFor("globalThis.KW?.vm && /Resumed/.test(document.body.innerText + (KW.screenText?.() ?? ''))", "B: the session resumed", 240000);
	console.log(`B: resumed A's machine ${((performance.now() - tB) / 1000).toFixed(1)} s after opening the page`);
	const note = await b.run("cat /tmp/note");
	ok(note.includes(`${marker} in A's memory`), `B sees A's /tmp (memory only): "${note}"`);
	const c1 = Number(await b.run("cat /tmp/count")); await sleep(3000); const c2 = Number(await b.run("cat /tmp/count"));
	ok(c2 > c1 && c1 >= Number(before.split("\n")[0]), `A's counter goes on in B: ${before.split("\n")[0]} at the suspend, ${c1} then ${c2}`);
	console.log(`B: uptime ${await b.run("uptime")}`);
	await b.shot?.("teleport-b-resumed.png");
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 2000)}`);
	process.exitCode = 1;
} finally {
	await a?.close(); await b?.close();
}
