// SPDX-License-Identifier: MIT
// Hand-off of a running synced machine (?datastore=sync, src/sync/worker.ts) between browsers:
//   1. Move: A runs a counter; B opens the machine and answers "Move it here"; A parks it, sends it and stops
//      once B took it; B goes on with the same running machine (the counter counts on), and A says where it went.
//   2. The asker dies while it downloads: C asks, and is closed as soon as B offers; B hears nothing for
//      30 s, writes the head back to itself and goes on (never stopped, never two copies).
//   3. The owner is gone: B's tab closes without a suspend; D asks, gets no answer, and takes the machine
//      as the cloud last had it ("Take it"): a file B had synced is there.
// node web/test/sync-handoff.mjs [--port 8090]
import { sleep } from "./lib.mjs";
import { at, device, head, machine, ok, url } from "./sync-lib.mjs";

const marker = `h${Date.now().toString(36)}`;
const pages = [];
const open = async (name) => { const p = await device(name); pages.push(p); return p; };
try {
	console.log(`machine ${machine}`);
	// 1. Move
	const a = await open("A");
	await a.boot();
	await a.run("(i=0; while :; do i=$((i+1)); echo $i > /tmp/count; sleep 1; done) >/dev/null 2>&1 & echo started");
	await sleep(3000);
	const before = Number(await a.run("cat /tmp/count"));
	const b = await open("B");
	const tB = performance.now();
	await b.boot("", { answers: ["Move it here"] });
	ok(true, `B: moved here and running ${((performance.now() - tB) / 1000).toFixed(1)} s after opening the page`);
	const c1 = Number(await b.run("cat /tmp/count")); await sleep(2500); const c2 = Number(await b.run("cat /tmp/count"));
	ok(c1 >= before && c2 > c1, `A's counter goes on in B: ${before} on A, then ${c1}, ${c2} on B`);
	const aLine = await a.evaluate("document.getElementById('data-status')?.textContent ?? '(no line)'");
	ok(/moved to/.test(aLine), `A's status line: "${aLine}"`);
	let h = await head();
	ok(h.owner?.device && h.history.some((e) => e.reason === "handoff") && !h.want && !h.offer, `the head names B, with a "handoff" checkpoint (${h.history.length} in history)`);
	const since = Date.now();
	await b.run(`echo "${marker}" > ~/handoff.txt; sync`);
	await b.pushedAfter(since);

	// 2. The asker dies mid-download: the owner takes it back after 30 s
	const c = await open("C");
	await c.send("Page.navigate", { url: url() });
	const until = Date.now() + 120000;
	for (;;) {
		await c.evaluate("(() => { if (globalThis.KW?.turso && !window.__w) { window.__w = 1; window.__ts = []; KW.turso.onStatus((s) => window.__ts.push(s)); } const btn = [...document.querySelectorAll('dialog[open] button')].find((x) => x.textContent.trim() === 'Move it here'); btn?.click(); })()").catch(() => {});
		if (await c.evaluate("(window.__ts ?? []).some((s) => s.type === 'handoff-offered')").catch(() => false)) break;
		if (Date.now() > until) throw new Error("C was never offered the machine");
		await sleep(200);
	}
	await c.close(); pages.splice(pages.indexOf(c), 1);
	ok(true, "C asked, was offered the machine, and died while downloading it");
	await b.waitFor("(window.__ts ?? []).some((s) => s.type === 'handoff-kept')", "B: took it back", 90000);
	const k1 = Number(await b.run("cat /tmp/count")); await sleep(2000); const k2 = Number(await b.run("cat /tmp/count"));
	h = await head();
	ok(k2 > k1 && h.owner?.device && !h.offer && !h.session, `B wrote the head back to itself and goes on (counter ${k1} then ${k2}); no stale session in the head`);

	// 3. The owner is gone: take it from the last save
	await b.close(); pages.splice(pages.indexOf(b), 1);
	const d = await open("D");
	const tD = performance.now();
	await d.boot("", { answers: ["Move it here", "Take it"] });
	ok(true, `D: B did not answer; D took the machine from its last save (${((performance.now() - tD) / 1000).toFixed(1)} s, the ask waits 20 s)`);
	const out = await d.run("cat ~/handoff.txt");
	ok(out.includes(marker), `the file B had synced is there: "${out}"`);
	h = await head();
	ok(h.owner && !h.want, `the head names D (${h.owner.name})`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 1500)}`);
	for (const p of pages) { try { console.log(`  statuses:`, JSON.stringify((await p.statuses()).map((s) => [s.type, s.how ?? s.error ?? s.msg ?? s.to ?? ""]).slice(-20))); } catch {} }
	process.exitCode = 1;
} finally {
	for (const p of pages) await p.close().catch(() => {});
}
