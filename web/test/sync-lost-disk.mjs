// SPDX-License-Identifier: MIT
// This browser loses the machine's disk (OPFS kwdisk/kwm-<id>-v1 gone: a crash, cleared site files) while its
// sync state in IndexedDB still names the cloud's head: loaded again, the disk is made again from the cloud's
// packs. Before, the page took the head as current and booted a new disk from the template, whose first push
// replaced the machine's disk in the cloud.
// node web/test/sync-lost-disk.mjs [--port 8090]
import { at, device, head, machine, ok } from "./sync-lib.mjs";

const marker = `l${Date.now().toString(36)}`;
let a;
try {
	console.log(`machine ${machine}`);
	a = await device("A");
	await a.boot();
	const t = Date.now();
	await a.run(`echo "${marker}" > ~/kept.txt; sync`);
	await a.pushedAfter(t);
	const seq = (await head()).seq;
	// The page away (its workers end, the disk is free), then the disk's directory removed, the sync state kept.
	await a.send("Page.navigate", { url: new URL("/robots.txt", (await a.evaluate("location.href"))).href });
	const removed = await a.evaluate(`(async () => {
		const root = await navigator.storage.getDirectory();
		const kw = await root.getDirectoryHandle("kwdisk");
		for (let i = 0; i < 50; i++) {
			try { await kw.removeEntry("kwm-${machine}-v1", { recursive: true }); return "removed"; }
			catch (e) { if (e.name !== "NoModificationAllowedError" && e.name !== "InvalidStateError") return e.name + ": " + e.message; await new Promise((r) => setTimeout(r, 200)); }
		}
		return "still in use";
	})()`);
	ok(removed === "removed", `A's disk removed from OPFS (${removed}); its sync state kept`);
	const r = await a.boot();
	ok(r.how === "rebuilt", `A, loaded again: the disk made again from the cloud (${r.how})`);
	const out = await a.run("cat ~/kept.txt");
	ok(out.includes(marker), `the file is there: "${out}"`);
	await new Promise((res) => setTimeout(res, 5000));
	const h = await head();
	ok(h.seq >= seq && h.disk.packs.length > 0, `the cloud's disk was not replaced by a new one (seq ${seq} -> ${h.seq})`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message}`);
	process.exitCode = 1;
} finally {
	await a?.close();
}
