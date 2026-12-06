// SPDX-License-Identifier: MIT
// History and rollback on a synced machine (?datastore=sync): A writes v1 and saves a labelled checkpoint,
// then writes v2. The panel (<kw-history>) lists both. Restore "one": the page reloads and the file is v1;
// the head is a new one (seq+2) that says it was rolled back from "one", and the history has the state
// before it ("Before a restore"); restoring that brings v2 back.
// node web/test/sync-rollback.mjs [--port 8090]
import { at, device, head, machine, ok } from "./sync-lib.mjs";

let a;
const prompt = "globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText())";
try {
	console.log(`machine ${machine}`);
	a = await device("A");
	await a.boot();
	await a.run("echo v1 > ~/f; sync");
	const one = JSON.parse(await a.evaluate("KW.cloud.checkpoint('one').then((e) => JSON.stringify(e))"));
	ok(one.label === "one" && one.reason === "manual", `checkpoint #${one.seq} "one" saved`);
	const since = Date.now();
	await a.run("echo v2 > ~/f; sync");
	await a.pushedAfter(since);
	const rows = await a.evaluate("new Promise((r) => setTimeout(() => r(document.querySelectorAll('#cloud-history li').length), 1500))");
	ok(rows >= 1, `the History panel lists ${rows} checkpoint(s) (v2 is newer than any: autosaves come at most every 10 min)`);
	const label = await a.evaluate("[...document.querySelectorAll('#cloud-history li')].map((l) => l.textContent).join(' / ')");
	ok(/one/.test(label), `the panel shows the label: "${label.slice(0, 160)}"`);
	const before = await head();
	await a.evaluate(`window.__old = 1; KW.cloud.rollback(${one.seq}, { confirm: false }); 0`);
	await a.waitFor(`!window.__old && ${prompt}`, "A: booted again after the restore", 300000);
	await a.evaluate("window.__ts = []; KW.turso.onStatus((s) => window.__ts.push(s)); 0");
	let out = await a.run("cat ~/f");
	ok(out === "v1", `after Restore #${one.seq} the file is "${out}"`);
	const h = await head();
	const last = h.history.at(-1), prev = h.history.at(-2);
	ok(h.seq >= before.seq + 2 && last.reason === "rollback" && last.rolledBackFrom === one.seq && prev.reason === "before-rollback", `head ${h.seq}: rolled back from #${one.seq}, the state before kept as #${prev.seq}`);
	await a.evaluate(`window.__old = 1; KW.cloud.rollback(${prev.seq}, { confirm: false }); 0`);
	await a.waitFor(`!window.__old && ${prompt}`, "A: booted again after the second restore", 300000);
	out = await a.run("cat ~/f");
	ok(out === "v2", `restoring "Before a restore" (#${prev.seq}) brings back "${out}"`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 1500)}`);
	try { console.log("  statuses:", JSON.stringify((await a.statuses()).map((s) => [s.type, s.how ?? s.error ?? s.msg ?? ""]).slice(-20))); } catch {}
	process.exitCode = 1;
} finally {
	await a?.close();
}
