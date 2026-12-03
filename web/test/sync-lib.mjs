// SPDX-License-Identifier: MIT
// Helpers for the tests of the synced machine (?datastore=sync, src/sync/): a "device" is a headless
// Chromium with a profile of its own; run() types a command and reads its output; boot() loads the page on
// this run's machine and waits for a shell; pushedAfter(t) waits for the sync worker's next head.
import { openPage, opt } from "./lib.mjs";

export const port = Number(opt("port", 8090));
export const machine = process.env.MACHINE ?? `s${Date.now().toString(36)}`;
export const url = (extra = "") => `${process.env.BASE ?? `http://127.0.0.1:${port}`}/?datastore=sync&worker=1&cpus=1&autohide=0&machine=${machine}${extra}`;
const t0 = performance.now();
export const at = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;
export const ok = (c, m) => { if (!c) throw new Error(m); console.log(`  ok  ${m} (${at()})`); };

export async function device(name, { shots, extra = "" } = {}) {
	const page = await openPage(name, { shots });
	page.run = async (cmd, ms = 180000) => {
		const tag = `KW${Math.random().toString(36).slice(2, 7)}`;
		await page.evaluate(`KW.vm.write(${JSON.stringify(`clear; echo ${tag}-BEGIN; ${cmd}; echo ${tag}-END-$?\r`)})`);
		const s = await page.waitScreen(new RegExp(`^${tag}-END-\\d+`, "m"), `${name}: ${cmd}`, ms);
		return s.slice(s.lastIndexOf(`${tag}-BEGIN`) + tag.length + 7, s.search(new RegExp(`^${tag}-END`, "m"))).trim();
	};
	/** Load the machine; `answers`: the buttons to click in the page's questions as they come (e.g. ["Move it here"]). */
	page.boot = async (more = "", { answers = [] } = {}) => {
		await page.send("Page.navigate", { url: url(extra + more) });
		const left = [...answers];
		const until = Date.now() + 300000;
		for (;;) {
			if (await page.evaluate("!!(globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText()))").catch(() => false)) break;
			if (left.length && await page.evaluate(`(() => { const b = [...document.querySelectorAll('dialog[open] button')].find((x) => x.textContent.trim() === ${JSON.stringify(left[0])}); if (!b) return false; b.click(); return true; })()`).catch(() => false)) {
				console.log(`  ${name}: answered "${left.shift()}"`);
			}
			if (Date.now() > until) throw new Error(`${name}: no shell prompt`);
			await new Promise((r) => setTimeout(r, 300));
		}
		await page.evaluate("window.__ts = window.__ts ?? []; KW.turso.onStatus((s) => window.__ts.push(s)); 0");
		return page.evaluate("KW.turso.ready.then((r) => JSON.stringify(r))").then(JSON.parse);
	};
	/** Watch the sync worker's statuses from now (before boot: from the page's start). */
	page.watch = () => page.evaluate("window.__ts = []; KW.turso?.onStatus((s) => window.__ts.push(s)); 0");
	/** Suspend (the machine's state to the cloud) and wait until it is released (the next device takes it at once). */
	page.suspend = async () => {
		await page.evaluate("window.__ts = window.__ts ?? []; 0");
		const r = await page.evaluate("KW.suspend().then((r) => JSON.stringify(r), (e) => 'ERR ' + e.message)");
		if (String(r).startsWith("ERR")) throw new Error(`${name}: suspend: ${r}`);
		await page.waitFor("(window.__ts ?? []).some((s) => s.type === 'released')", `${name}: released`, 180000);
		return JSON.parse(r);
	};
	/** The sync worker's head after `since` (Date.now() on this machine). */
	page.pushedAfter = (since, ms = 180000) => page.waitFor(`(window.__ts ?? []).some((s) => s.type === 'pushed' && s.t > ${since})`, `${name}: a push after ${since}`, ms);
	page.statuses = () => page.evaluate("JSON.stringify(window.__ts ?? [])").then(JSON.parse);
	return page;
}

/** The machine's head on the server. */
export async function head() {
	const r = await fetch(`${process.env.BASE ?? `http://127.0.0.1:${port}`}/_r2/v2/${machine}/head.json`, { cache: "no-store" });
	return r.ok ? { etag: r.headers.get("etag"), ...(await r.json()) } : null;
}
