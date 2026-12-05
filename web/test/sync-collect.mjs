// SPDX-License-Identifier: MIT
// Cleanup is asked for by the page: a device that wrote a checkpoint asks the server to collect the
// machine's unnamed objects (src/sync/worker.ts collectSometimes()), at most every `gcms` (6 h; 1 ms here).
// A device's first checkpoint only starts the clock (a new machine's first head carries one), so a later
// one runs the collector, which deletes nothing a head or a checkpoint names.
// pnpm dev --port 8090; node web/test/sync-collect.mjs [--port 8090]
import { sleep } from "./lib.mjs";
import { at, device, head, machine, ok } from "./sync-lib.mjs";

let a;
try {
	console.log(`machine ${machine}`);
	a = await device("A", { extra: "&gcms=1" });
	await a.boot();
	await a.run("echo v1 > ~/f; sync");
	await a.evaluate("KW.cloud.checkpoint('one')");
	await sleep(50);
	await a.run("echo v2 > ~/f; sync");
	await a.evaluate("KW.cloud.checkpoint('two')");
	await a.waitFor("(window.__ts ?? []).some((s) => s.type === 'collected')", "A: the collector ran after the second checkpoint", 60000);
	const s = await a.statuses();
	const c = s.find((x) => x.type === "collected");
	const h = await head();
	ok(!c.failed && c.deleted === 0 && c.named >= 3 && h.history.length >= 2, `collected: ${c.objects} objects, ${c.named} named, ${c.unnamed} unnamed, ${c.deleted} deleted; the head lists ${h.history.length} checkpoints`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 1500)}`);
	process.exitCode = 1;
} finally {
	await a?.close();
}
