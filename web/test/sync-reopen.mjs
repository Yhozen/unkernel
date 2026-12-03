// SPDX-License-Identifier: MIT
// A synced machine's change survives the tab going away before its push: A writes a file and syncs, then
// the tab is gone at once (navigated away, its workers ended) before the sync worker's push (2 s later).
// The tracker's regions (written before the data) still say which blocks changed: A, loaded again in the
// same browser, sends them, and B (another browser) reads the file.
// node web/test/sync-reopen.mjs [--port 8090]
import { at, device, head, machine, ok } from "./sync-lib.mjs";

const marker = `r${Date.now().toString(36)}`;
let a, b;
try {
	console.log(`machine ${machine}`);
	a = await device("A");
	await a.boot();
	await a.pushedAfter(0);
	const before = (await head()).seq;
	await a.run(`echo "${marker}" > ~/late.txt; sync`);
	await a.send("Page.navigate", { url: "about:blank" });
	ok((await head()).seq === before, "the tab went away before its push: the cloud does not have the change");
	const r = await a.boot();
	ok(r.how === "current", `A, loaded again: the cloud's head is A's own (${r.how})`);
	await a.waitFor(`(window.__ts ?? []).some((s) => s.type === 'pushed')`, "A: the push of what the tab left", 120000).catch(async () => {
		// the push may have happened before boot() installed the listener
		if ((await head()).seq === before) throw new Error("A never pushed the change it had before the tab went away");
	});
	ok((await head()).seq > before, "A sent the change the tracker had recorded");
	await a.suspend();
	await a.close(); a = null;
	b = await device("B");
	await b.boot();
	const out = await b.run("cat ~/late.txt");
	ok(out.includes(marker), `B reads it: "${out}"`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message}`);
	process.exitCode = 1;
} finally {
	await a?.close(); await b?.close();
}
