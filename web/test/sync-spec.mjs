// SPDX-License-Identifier: MIT
// A synced machine is what its spec says, whatever a later URL asks: A makes an Alpine machine
// (?distro=alpine); B, a fresh browser, opens the same machine with ?distro=debian and boots Alpine,
// and the head carries the spec.
// node web/test/sync-spec.mjs [--port 8090]
import { at, device, head, machine, ok } from "./sync-lib.mjs";

let a, b;
try {
	console.log(`machine ${machine}`);
	a = await device("A", { extra: "&distro=alpine" });
	await a.boot();
	ok(/Alpine/i.test(await a.run("cat /etc/os-release")), "A made an Alpine machine");
	const since = Date.now();
	await a.run("echo hi > ~/x; sync");
	await a.pushedAfter(since);
	const h = await head();
	ok(h.spec?.kind === "linux" && h.spec.settings.distro === "alpine", `the head has the spec: ${JSON.stringify(h.spec.settings)}`);
	await a.suspend();
	await a.close(); a = null;
	b = await device("B", { extra: "&distro=debian" });
	await b.boot();
	const os = await b.run("cat /etc/os-release | head -2");
	ok(/Alpine/i.test(os), `B asked for Debian and booted the machine's Alpine: "${os.replace(/\n/g, " | ")}"`);
	ok((await b.evaluate("KW.config.distro?.name")) === "alpine", "B's config took the spec's distro");
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 1500)}`);
	for (const p of [a, b]) if (p) { try { console.log("  statuses:", JSON.stringify((await p.statuses()).map((s) => [s.type, s.how ?? s.error ?? s.msg ?? ""]).slice(-15))); } catch {} }
	process.exitCode = 1;
} finally {
	await a?.close(); await b?.close();
}
