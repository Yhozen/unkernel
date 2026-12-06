// SPDX-License-Identifier: MIT
// A local Android's /data to the cloud (docs/android.md "Bring a local device to the cloud"): P boots a device,
// writes a file into /data, then stops it (a page that does not boot) and runs public/android/export-data.js,
// which downloads its disk as a .kwsparse.gz. Q (another profile) opens /android/?new&import=1, picks that file,
// boots from it: the file is there, and the device's first sync sends the disk to R2.
// node web/test/android-import.mjs [--port 8090]   (BASE=https://… for a deployed site)
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { openPage, opt, sleep } from "./lib.mjs";

const port = Number(opt("port", 8090));
const base = process.env.BASE ?? `http://127.0.0.1:${port}`;
const dl = `/tmp/android-import-${Date.now().toString(36)}`;
mkdirSync(dl, { recursive: true });
const t0 = performance.now();
const at = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;
const ok = (c, m) => { if (!c) throw new Error(m); console.log(`  ok  ${m} (${at()})`); };
const GL = ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"];
const marker = `i${Date.now().toString(36)}`;
const src = `android-s${Date.now().toString(36)}`;
const pages = [];
async function computer(name) {
	const p = await openPage(name, { args: GL }); pages.push(p);
	p.logHas = (re, ms = 900000) => p.waitFor(`${re}.test(document.getElementById('log')?.textContent ?? '')`, `${name}: ${re}`, ms);
	p.exec = async (cmd) => JSON.parse(await p.evaluate(`KW.exec(${JSON.stringify(cmd)}).then((r) => JSON.stringify(r))`));
	return p;
}
try {
	const p = await computer("P");
	await p.send("Page.navigate", { url: `${base}/android/?machine=${src}` });
	await p.logHas(/Android is ready/);
	await p.exec(`echo ${marker} > /android/data/local/tmp/imported && sync`);
	await p.evaluate("KW.sync()");
	ok(true, "P: booted, wrote a file into /data");
	// Stop it: a page of the same origin that does not boot.
	await p.send("Page.navigate", { url: `${base}/android/?idle=1` });
	await sleep(3000);
	await p.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dl });
	const snippet = readFileSync(path.join(import.meta.dirname, "../public/android/export-data.js"), "utf8").replace(/\}\)\(\);\s*$/, `})(${JSON.stringify(`kwm-${src}-v1`)});`);
	const r = JSON.parse(await p.evaluate(`eval(${JSON.stringify(snippet)}).then((r) => JSON.stringify(r))`));
	for (let i = 0; i < 100 && !readdirSync(dl).some((f) => f.endsWith(".kwsparse.gz")); i++) await sleep(300);
	const file = path.join(dl, readdirSync(dl).find((f) => f.endsWith(".kwsparse.gz")));
	ok(r.blocks > 0, `P: export-data.js downloaded ${path.basename(file)} (${r.blocks} blocks, ${(r.gzipBytes / 1048576).toFixed(0)} MiB gzipped)`);

	const q = await computer("Q");
	await q.send("Page.setInterceptFileChooserDialog", { enabled: true });
	await q.send("DOM.enable");
	q.on((m) => { if (m.method === "Page.fileChooserOpened") void q.send("DOM.setFileInputFiles", { files: [file], backendNodeId: m.params.backendNodeId }); });
	await q.send("Page.navigate", { url: `${base}/android/?new&import=1` });
	await q.waitFor("!document.getElementById('ask').hidden", "Q: the import question", 120000);
	const [x, y] = await q.center("#ask-actions button");
	for (const type of ["mousePressed", "mouseReleased"]) await q.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
	await q.logHas(/import: .*kwsparse/, 60000);
	const machine = new URL(await q.evaluate("location.href")).searchParams.get("machine");
	await q.logHas(/Android is ready/);
	const out = (await q.exec("cat /android/data/local/tmp/imported")).stdout.trim();
	ok(out === marker, `Q: ${machine} booted from the imported /data: "${out}"`);
	await q.waitFor(`fetch('/_r2/v2/${machine}/head.json', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).then((h) => !!h?.disk)`, "Q: the disk in R2", 1800000);
	const h = await (await fetch(`${base}/_r2/v2/${machine}/head.json`, { cache: "no-store" })).json();
	ok(true, `Q: the imported disk is in the cloud (${h.disk.packs.length} packs, ${(h.disk.packs.reduce((n, p) => n + p.bytes, 0) / 1048576).toFixed(0)} MiB)`);
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 1500)}`);
	for (const p of pages) { try { console.log(`  ${p.name} log:\n${(await p.evaluate("document.getElementById('log')?.textContent ?? ''")).split("\n").slice(-25).join("\n")}`); } catch {} }
	process.exitCode = 1;
} finally {
	for (const p of pages) await p.close().catch(() => {});
}
