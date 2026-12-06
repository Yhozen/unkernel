// SPDX-License-Identifier: MIT
// The lease between devices on R2 (?cloud=r2, src/cloud/r2.ts): browser A boots a machine; browser
// B (another profile) boots the same machine while A still runs, and so takes it (B's first push is
// a compare-and-swap of the head A wrote). A then writes a file: its push gets 412, A stops pushing
// and says so (lease-lost), and nothing of A's reaches the cloud: a third browser boots the machine
// as B left it, with B's file and without A's. Uses the dev server on --port (default 8090), or BASE.
// node web/test/lease.mjs [--port 8090] [--shots DIR]
import { openPage, opt } from "./lib.mjs";
import { mkdirSync } from "node:fs";

const port = Number(opt("port", 8090));
const shots = opt("shots", null);
if (shots) mkdirSync(shots, { recursive: true });
const origin = process.env.BASE ?? `http://127.0.0.1:${port}`;
const machine = process.env.MACHINE ?? `lease${Date.now().toString(36)}`;
const base = `${origin}/?datastore=turso&worker=1&cpus=1&autohide=0&cloud=r2&machine=${machine}`;
const marker = `m${Date.now().toString(36)}`;
const t0 = performance.now(), at = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;

async function device(name) {
	const page = await openPage(name, { shots });
	page.run = async (cmd, ms = 120000) => {
		const tag = `KW${Math.random().toString(36).slice(2, 7)}`;
		await page.evaluate(`KW.vm.write(${JSON.stringify(`clear; echo ${tag}-BEGIN; ${cmd}; echo ${tag}-END-$?\r`)})`);
		const s = await page.waitScreen(new RegExp(`^${tag}-END-\\d+`, "m"), `${name}: ${cmd}`, ms);
		return s.slice(s.lastIndexOf(`${tag}-BEGIN`) + tag.length + 7, s.search(new RegExp(`^${tag}-END`, "m"))).trim();
	};
	page.boot = async () => {
		await page.send("Page.navigate", { url: base });
		await page.waitFor("globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText())", `${name}: a shell prompt`, 240000);
		await page.evaluate("(window.__ts = [], KW.turso.onStatus((s) => window.__ts.push(s)), 0)");
	};
	page.saw = (type, ms = 120000) => page.waitFor(`(window.__ts ?? []).some((s) => s.type === ${JSON.stringify(type)})`, `${name}: ${type}`, ms);
	return page;
}
const head = async () => { const r = await fetch(`${origin}/_r2/${machine}/head.json`, { cache: "no-store" }); return { etag: r.headers.get("etag"), ...(await r.json()) }; };
const ok = (c, m) => { if (!c) throw new Error(m); console.log(`  ok  ${m} (${at()})`); };
let a, b, c;
try {
	a = await device("A");
	await a.boot();
	await a.saw("pushed");
	const h1 = await head();
	console.log(`A booted and holds the machine ${machine} (head ${h1.etag}, writer ${h1.writer.slice(0, 8)}) (${at()})`);

	b = await device("B");
	await b.boot();
	await b.saw("pushed");
	const h2 = await head();
	ok(h2.writer !== h1.writer && h2.etag !== h1.etag, `B booted the same machine while A runs, and took it (writer ${h2.writer.slice(0, 8)})`);
	await b.run(`echo "${marker} from B" > ~/lease.txt; sync`);
	await b.waitFor(`window.__ts.filter((s) => s.type === 'pushed').length >= 2`, "B: its file pushed", 120000);

	await a.run(`echo "${marker} from A" > ~/lease-a.txt; sync`);
	await a.saw("lease-lost");
	ok(true, "A's next push was refused (412): A stopped pushing and says the machine is on another device");
	const line = await a.evaluate("document.body.innerText.includes('running on another device')");
	ok(line, "A's page shows it");
	await a.shot?.("lease-a.png");
	const h3 = await head();
	ok(h3.writer === h2.writer, "the head is still B's");
	await a.close(); a = null; await b.close(); b = null;

	c = await device("C");
	await c.boot();
	const out = await c.run("cat ~/lease.txt; ls ~/lease-a.txt 2>&1 | head -1");
	ok(out.includes(`${marker} from B`) && /No such file/.test(out), `a third browser boots the machine as B left it: "${out.replace(/\n/g, " | ")}"`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message}`);
	process.exitCode = 1;
} finally {
	await a?.close(); await b?.close(); await c?.close();
}
