// SPDX-License-Identifier: MIT
// The data disk in Turso (?datastore=turso), across two browsers: browser A
// (one profile) writes a file in the user's home, its Turso worker commits it
// and pushes it to Turso Cloud; browser B (another profile: nothing of A's
// OPFS) boots, its Turso worker pulls, and B reads A's file. Then B writes,
// and A, loaded again, reads B's. Needs a Turso Cloud database on the server
// (server/turso-proxy.ts); uses the dev server already running on --port
// (default 8090), or starts one with --start.
// node web/test/turso.mjs [--port 8090] [--start] [--shots DIR] [--verbose]
import { openPage, opt, flag, sleep, startServer } from "./lib.mjs";
import { mkdirSync } from "node:fs";

const port = Number(opt("port", 8090));
const shots = opt("shots", null);
if (shots) mkdirSync(shots, { recursive: true });
const server = flag("start") ? await startServer({ port, dev: true }) : null;
// CLOUD=r2|turso|none picks the cloud (default: the page's), on R2 a machine of this run's own (MACHINE=)
const cloudQs = process.env.CLOUD ? `&cloud=${process.env.CLOUD}&machine=${process.env.MACHINE ?? `t${Date.now().toString(36)}`}` : "";
const base = `${process.env.BASE ?? `http://127.0.0.1:${port}`}/?datastore=turso&worker=1&cpus=1&autohide=0${cloudQs}`;
const marker = `m${Date.now().toString(36)}`;
const t0 = performance.now(), at = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;

async function device(name) {
	const page = await openPage(name, { shots });
	page.run = async (cmd, ms = 120000) => {
		const tag = `KW${Math.random().toString(36).slice(2, 7)}`;
		const t = performance.now();
		await page.evaluate(`KW.vm.write(${JSON.stringify(`clear; echo ${tag}-BEGIN; ${cmd}; echo ${tag}-END-$?\r`)})`);
		const s = await page.waitScreen(new RegExp(`^${tag}-END-\\d+`, "m"), `${name}: ${cmd}`, ms);
		const out = s.slice(s.lastIndexOf(`${tag}-BEGIN`) + tag.length + 7, s.search(new RegExp(`^${tag}-END`, "m"))).trim();
		return { out, rc: Number(s.match(new RegExp(`^${tag}-END-(\\d+)`, "m"))[1]), secs: +((performance.now() - t) / 1000).toFixed(1) };
	};
	page.boot = async () => {
		await page.send("Page.navigate", { url: base });
		await page.waitFor("globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText())", `${name}: a shell prompt`, 240000);
	};
	page.synced = (since) => page.waitFor(`globalThis.KW?.turso && (window.__tursoPush ??= (KW.turso.onStatus((s) => { if (s.type === 'pushed') window.__lastPush = s.t; }), 1), (window.__lastPush ?? 0) > ${since})`, `${name}: a push to the cloud`, 120000);
	return page;
}

const ok = (c, m) => { if (!c) throw new Error(m); console.log(`  ok  ${m} (${at()})`); };
let a, b;
try {
	a = await device("A");
	await a.boot();
	console.log(`A booted (${at()})`);
	// watch for the next push (installed before the write)
	await a.evaluate("KW.turso.onStatus((s) => { if (s.type === 'pushed') window.__lastPush = s.t; }); window.__tursoPush = 1; 0");
	const since = Date.now();
	let r = await a.run(`echo "${marker} written in A" > ~/from-a.txt; sync; cat ~/from-a.txt`);
	ok(r.out.includes(`${marker} written in A`), `A wrote ~/from-a.txt`);
	await a.synced(since);
	ok(true, "A's state worker pushed it to the cloud");
	await a.shot?.("turso-a.png");
	await a.close(); a = null;

	b = await device("B");
	await b.boot();
	console.log(`B booted from the cloud (${at()})`);
	r = await b.run("cat ~/from-a.txt");
	ok(r.out.includes(`${marker} written in A`), `B, another browser, reads A's file: "${r.out}"`);
	await b.evaluate("KW.turso.onStatus((s) => { if (s.type === 'pushed') window.__lastPush = s.t; }); window.__tursoPush = 1; 0");
	const since2 = Date.now();
	r = await b.run(`echo "${marker} answered in B" >> ~/from-a.txt; sync; cat ~/from-a.txt`);
	await b.synced(since2);
	ok(true, "B's change pushed");
	await b.shot?.("turso-b.png");
	await b.close(); b = null;

	a = await device("A2");
	await a.boot();
	r = await a.run("cat ~/from-a.txt");
	ok(r.out.includes(`${marker} answered in B`), `a third browser reads both lines: "${r.out.replace(/\n/g, " | ")}"`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message}`);
	process.exitCode = 1;
} finally {
	await a?.close(); await b?.close(); await server?.kill();
}
