// SPDX-License-Identifier: MIT
// An Android device in the cloud (android/index.html, src/android/android.js), resumed on another computer:
//   A (a browser profile of its own: one computer) boots a new device, writes a file into Android's /data,
//   starts a counter in the host userland, and suspends: the session and the disk go to R2.
//   B (another profile: another computer) opens the same link and resumes it: the counter goes on, the
//   file is there, and Android's display comes back (its GPU state is not saved: it starts again).
//   FORK=1: B opens a fork of the device instead (copy on write, src/sync/worker.ts fork()), made from A's
//   suspend checkpoint after A suspended: it resumes the same way, and the device itself is left as it was.
// node web/test/android-cloud.mjs [--port 8090] [--shots dir]   (BASE=https://… for a deployed site; FORK=1)
import { mkdirSync } from "node:fs";
import { openPage, opt, sleep } from "./lib.mjs";

const port = Number(opt("port", 8090));
const base = process.env.BASE ?? `http://127.0.0.1:${port}`;
const machine = process.env.MACHINE ?? `android-t${Date.now().toString(36)}`;
const shots = opt("shots", "/tmp/android-cloud");
mkdirSync(shots, { recursive: true });
const t0 = performance.now();
const at = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;
const ok = (c, m) => { if (!c) throw new Error(m); console.log(`  ok  ${m} (${at()})`); };
const GL = ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--disable-background-timer-throttling",
	"--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--autoplay-policy=no-user-gesture-required"];
const marker = `m${Date.now().toString(36)}`;

async function computer(name) {
	const p = await openPage(name, { shots, args: GL });
	await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
	p.log = () => p.evaluate("document.getElementById('log')?.textContent ?? ''");
	p.logHas = (re) => p.waitFor(`${re}.test(document.getElementById('log')?.textContent ?? '')`, `${name}: ${re}`, 900000);
	p.exec = async (cmd) => JSON.parse(await p.evaluate(`KW.exec(${JSON.stringify(cmd)}).then((r) => JSON.stringify(r))`));
	return p;
}

const pages = [];
try {
	console.log(`device ${machine} on ${base}`);
	const a = await computer("A"); pages.push(a);
	await a.send("Page.navigate", { url: `${base}/android/?machine=${machine}` });
	await a.logHas(/Android is ready/);
	ok(true, "A: a new device booted Android");
	await a.shot("1-a-booted.png");
	let r = await a.exec(`echo ${marker} > /android/data/local/tmp/marker && setsid sh -c 'i=0; while :; do i=$((i+1)); echo $i > /tmp/count; sleep 1; done' </dev/null >/dev/null 2>&1 & sleep 3; cat /tmp/count`);
	const before = Number(r.stdout.trim());
	ok(before > 0, `A: marker written, counter at ${before}`);
	const tS = performance.now();
	const s = await a.evaluate("KW.suspend().then((m) => JSON.stringify(m), (e) => 'ERR ' + e.message)");
	if (String(s).startsWith("ERR")) throw new Error(`A: suspend: ${s}`);
	await a.logHas(/suspend: in the cloud/);
	ok(true, `A: suspended (${Math.round(JSON.parse(s).bytes / 1048576)} MiB) and in the cloud ${((performance.now() - tS) / 1000).toFixed(1)} s after Suspend`);
	await a.shot("2-a-suspended.png");
	const h = await (await fetch(`${base}/_r2/v2/${machine}/head.json`, { cache: "no-store" })).json();
	ok(h.session && !h.owner && h.spec?.kind === "android", `the head: a session, no owner, spec kind ${h.spec?.kind} (${h.disk?.packs?.length} packs)`);
	let open = machine;
	if (process.env.FORK) {
		const cp = h.history.filter((e) => e.session).at(-1);
		const f = JSON.parse(await a.evaluate(`KW.fork(${cp.seq}).then((r) => JSON.stringify(r))`));
		const fh = await (await fetch(`${base}/_r2/v2/${f.machine}/head.json`, { cache: "no-store" })).json();
		ok(f.session && fh.spec?.kind === "android" && fh.disk.packs.every((p) => p.key.startsWith(`../${machine}/`)), `forked #${cp.seq} into ${f.machine}: its head names the device's ${fh.disk.packs.length} packs, nothing copied`);
		open = f.machine;
	}
	await a.close(); pages.splice(pages.indexOf(a), 1);

	const b = await computer("B"); pages.push(b);
	const tB = performance.now();
	await b.send("Page.navigate", { url: `${base}/android/?machine=${open}` });
	await b.logHas(/session: resumed in/);
	ok(true, `B: resumed ${((performance.now() - tB) / 1000).toFixed(1)} s after opening the link`);
	await sleep(2000);
	r = await b.exec("cat /tmp/count; sleep 2; cat /tmp/count; cat /android/data/local/tmp/marker");
	const [c1, c2, m] = r.stdout.trim().split("\n");
	ok(Number(c1) >= before && Number(c2) > Number(c1), `B: A's counter goes on: ${before} on A, then ${c1}, ${c2} on B`);
	ok(m === marker, `B: the file A wrote is there: "${m}"`);
	await b.logHas(/Android is ready/);
	ok(true, `B: Android's display is back ${((performance.now() - tB) / 1000).toFixed(1)} s after opening`);
	// the launcher, once Android's "Phone is starting" is gone (the framework started again)
	await sleep(Number(process.env.SETTLE_MS ?? 45000));
	await b.shot("3-b-resumed.png");
	if (process.env.FORK) {
		const after = await (await fetch(`${base}/_r2/v2/${machine}/head.json`, { cache: "no-store" })).json();
		ok(after.session && !after.owner && after.seq === h.seq, `the device itself is as A left it (head ${after.seq}, its session, no owner)`);
	}
	console.log(`PASS (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 2000)}`);
	for (const p of pages) { try { console.log(`  ${p.name} log:\n${(await p.log()).split("\n").slice(-40).join("\n")}`); await p.shot(`fail-${p.name}.png`); } catch {} }
	process.exitCode = 1;
} finally {
	for (const p of pages) await p.close().catch(() => {});
}
