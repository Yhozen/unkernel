// SPDX-License-Identifier: MIT
// turso-probe.html: the Turso worker alone, measured (writes into the local replica, push to the cloud).
import { startTursoWorker } from "./client.ts";
const q = new URLSearchParams(location.search);
const out = document.getElementById("out")!;
const log = (s: string) => { console.log(s); out.textContent += s + "\n"; };
const t = startTursoWorker({ remote: q.get("remote") === "0" ? null : undefined, path: q.get("path") ?? "kwturso-probe.db" });
t.onStatus((s) => log(`status ${JSON.stringify(s)}`));
try {
	const r = await t.ready;
	log(`ready in ${r.ms} ms`);
	for (const [n, per] of (q.get("bench") ?? "1024:1024,4096:4096,4096:64").split(",").map((x) => x.split(":").map(Number))) {
		log(`bench ${JSON.stringify(await t.call("bench", n, per))}`);
	}
	for (const spec of (q.get("bench2") ?? "").split(",").filter(Boolean)) { const [mb, kib, per, pragma] = spec.split(":"); log(`bench2 ${JSON.stringify(await t.call("bench2", Number(mb), Number(kib), Number(per), pragma ?? ""))}`); }
	log("probe done");
} catch (e) { log(`probe failed: ${(e as Error).message}`); }
