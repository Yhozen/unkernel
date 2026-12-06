// SPDX-License-Identifier: MIT
// The collector of a synced machine's objects (POST /_r2/v2/<machine>/gc, server/r2-gc.ts), on a dev
// server started with a short grace (KW_GC_GRACE_MS=3000): an object no head or checkpoint names (an upload
// whose head never came) is marked by the first run and deleted by one after the grace; every object the
// head and its checkpoints name is still there, and the oldest checkpoint still restores.
// KW_GC_GRACE_MS=3000 pnpm dev --port 8090; node web/test/sync-gc.mjs [--port 8090]
import { sleep } from "./lib.mjs";
import { at, device, head, machine, ok, port } from "./sync-lib.mjs";

const base = `${process.env.BASE ?? `http://127.0.0.1:${port}`}/_r2/v2/${machine}`;
const gc = () => fetch(`${base}/gc`, { method: "POST" }).then((r) => r.json());
const exists = (k) => fetch(`${base}/${k}`, { method: "HEAD", cache: "no-store" }).then((r) => r.ok);
const prompt = "globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText())";
let a;
try {
	console.log(`machine ${machine}`);
	a = await device("A");
	await a.boot();
	await a.run("echo v1 > ~/f; sync");
	const first = JSON.parse(await a.evaluate("KW.cloud.checkpoint('first').then((e) => JSON.stringify(e))"));
	await a.run("echo v2 > ~/f; sync");
	await a.evaluate("KW.cloud.checkpoint('second')");
	const orphan = `packs/999-zz-${"ab".repeat(32)}`;
	ok((await fetch(`${base}/${orphan}`, { method: "PUT", body: "never named" })).ok, "an upload no head names (as if its device died before the head)");
	let r = await gc();
	ok(r.deleted === 0 && r.unnamed >= 1 && (await exists(orphan)), `first run: ${JSON.stringify(r)}: marked, kept`);
	await sleep(3500);
	r = await gc();
	ok(r.deleted >= 1 && !(await exists(orphan)), `after the grace: ${JSON.stringify(r)}: deleted`);
	const h = await head();
	const named = [...h.disk.packs.map((p) => p.key), ...(h.history ?? []).map((e) => e.key)];
	for (const e of h.history ?? []) {
		const cp = await (await fetch(`${base}/${e.key}`, { cache: "no-store" })).json();
		named.push(...cp.disk.packs.map((p) => p.key), ...(cp.session ? [cp.session.head, ...cp.session.bundles] : []));
	}
	const missing = [];
	for (const k of new Set(named)) if (!(await exists(k))) missing.push(k);
	ok(!missing.length, `all ${new Set(named).size} objects the head and its ${h.history.length} checkpoints name are there`);
	await a.evaluate(`window.__old = 1; KW.cloud.rollback(${first.seq}, { confirm: false }); 0`);
	await a.waitFor(`!window.__old && ${prompt}`, "A: booted again after the restore", 300000);
	const out = await a.run("cat ~/f");
	ok(out === "v1", `the oldest checkpoint still restores: "${out}"`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 1500)}`);
	process.exitCode = 1;
} finally {
	await a?.close();
}
