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
	page.boot = async (more = "") => {
		await page.send("Page.navigate", { url: url(extra + more) });
		await page.waitFor("globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText())", `${name}: a shell prompt`, 300000);
		await page.evaluate("window.__ts = []; KW.turso.onStatus((s) => window.__ts.push(s)); 0");
		return page.evaluate("KW.turso.ready.then((r) => JSON.stringify(r))").then(JSON.parse);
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
