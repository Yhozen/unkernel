// SPDX-License-Identifier: MIT
// Does saving and syncing pause the machine or the page? A guest loop stamps the time every 50 ms
// and the page records its long tasks (> 50 ms on its main thread), in three periods: idle; while
// the guest writes 64 MiB to its data disk (cp from /tmp, then sync); and after that, while the
// Turso worker commits and pushes it (the guest idle). Compared for ?datastore=turso and opfs.
// node web/test/jank.mjs [--port 8090] [--store turso|opfs|sync]   (sync: the tracked OPFS disk and the sync worker, src/sync/)
import { openPage, opt, sleep } from "./lib.mjs";
// CLOUD=r2|turso|none picks the cloud (default: the page's), on R2 a machine of this run's own (MACHINE=)
const syncQs = `&machine=${process.env.MACHINE ?? `j${Date.now().toString(36)}`}`;
const cloudQs = process.env.CLOUD ? `&cloud=${process.env.CLOUD}&machine=${process.env.MACHINE ?? `t${Date.now().toString(36)}`}` : "";
const port = Number(opt("port", 8090)), store = opt("store", "turso");
const page = await openPage(`jank-${store}`);
const run = async (cmd, ms = 300000) => {
	const tag = `KW${Math.random().toString(36).slice(2, 7)}`;
	await page.evaluate(`KW.vm.write(${JSON.stringify(`clear; echo ${tag}-BEGIN; ${cmd}; echo ${tag}-END-$?\r`)})`);
	const s = await page.waitScreen(new RegExp(`^${tag}-END-\\d+`, "m"), cmd, ms);
	return s.slice(s.lastIndexOf(`${tag}-BEGIN`) + tag.length + 7, s.search(new RegExp(`^${tag}-END`, "m"))).trim();
};
const stats = (gaps) => { const g = [...gaps].sort((x, y) => x - y), q = (p) => g[Math.min(g.length - 1, Math.floor(p * g.length))] ?? 0; return `n=${g.length} p50=${q(0.5)} p99=${q(0.99)} max=${g.at(-1) ?? 0} ms`; };
try {
	await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/?datastore=${store}&worker=1&cpus=1&autohide=0${store === "sync" ? syncQs : cloudQs}` });
	await page.waitFor("globalThis.KW?.vm && KW.screenText && /(⇒|[$#]) ?$/m.test(KW.screenText())", "a shell prompt", 240000);
	await page.evaluate(`window.__long = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push([performance.now(), e.duration]); }).observe({ type: "longtask", buffered: false });
		window.__ts = []; if (globalThis.KW.turso) KW.turso.onStatus((s) => window.__ts.push([performance.now(), s.type, s.ms ?? 0, s.mb ?? 0, s.bytes ?? 0])); 0`);
	await run("head -c 67108864 /dev/urandom > /tmp/big; sync; echo ready");
	await sleep(3000);
	await run("rm -f /tmp/ticks; (while :; do date +%s%3N; sleep 0.05; done) > /tmp/ticks 2>/dev/null & echo $! > /tmp/tickpid");
	const mark = async () => [await page.evaluate("performance.now()"), Number(await run("tail -1 /tmp/ticks"))];
	await sleep(8000);
	const [p1, g1] = await mark();
	await run("cp /tmp/big ~/big; sync");
	const [p2, g2] = await mark();
	// after the write: wait for the queue to empty and a push (Turso), or 20 s (OPFS)
	// (Turso: until the queue is committed, 60 MiB or more since the write, and a push after the last commit)
	if (store === "turso") await page.waitFor(`(() => { const e = window.__ts.filter((s) => s[0] > ${p1}); const c = e.filter((s) => s[1] === 'committed'); const mb = c.reduce((n, s) => n + s[3], 0); const i = e.findLastIndex((s) => s[1] === 'committed'); return mb >= 60 && e.slice(i).some((s) => s[1] === 'pushed'); })()`, "the commit and push", 300000);
	// (sync: until the pushes since the write carried 60 MiB or more)
	else if (store === "sync") await page.waitFor(`window.__ts.filter((s) => s[0] > ${p1} && s[1] === 'pushed').reduce((n, s) => n + s[4], 0) >= 60 * 1048576`, "the push of the write", 300000);
	else await sleep(20000);
	await sleep(1000);
	const [p3, g3] = await mark();
	await run("kill $(cat /tmp/tickpid)");
	const ticks = (await run("cat /tmp/ticks")).split("\n").map(Number).filter(Boolean);
	const gaps = (from, to) => { const out = []; for (let i = 1; i < ticks.length; i++) if (ticks[i] > from && ticks[i] <= to) out.push(ticks[i] - ticks[i - 1]); return out; };
	const long = await page.evaluate("JSON.stringify(window.__long)").then(JSON.parse);
	const lt = (a, b) => { const l = long.filter(([t]) => t >= a && t < b).map(([, d]) => Math.round(d)); return `${l.length} long tasks${l.length ? `, max ${Math.max(...l)} ms` : ""}`; };
	const ts = await page.evaluate("JSON.stringify(window.__ts)").then(JSON.parse);
	console.log(`store ${store}`);
	console.log(`  idle            guest ticks ${stats(gaps(g1 - 8000, g1))}; page ${lt(p1 - 8000, p1)}`);
	console.log(`  writing 64 MiB  ${((p2 - p1) / 1000).toFixed(1)} s; guest ticks ${stats(gaps(g1, g2))}; page ${lt(p1, p2)}`);
	console.log(`  after (sync)    ${((p3 - p2) / 1000).toFixed(1)} s; guest ticks ${stats(gaps(g2, g3))}; page ${lt(p2, p3)}`);
	if (ts.length && store === "turso") console.log(`  turso: ${ts.filter((s) => s[1] === "committed").length} commits (${ts.filter((s) => s[1] === "committed").reduce((n, s) => n + s[3], 0).toFixed(1)} MiB), pushes ${ts.filter((s) => s[1] === "pushed").map((s) => `${s[2]} ms`).join(", ")}`);
	if (store === "sync") { const ps = ts.filter((s) => s[1] === "pushed" && s[0] > p2 - 60000); console.log(`  sync: ${ps.length} pushes after the write (${(ps.reduce((n, s) => n + s[4], 0) / 1048576).toFixed(1)} MiB sent), the last ${((ps.at(-1)?.[0] ?? p2) - p2) / 1000 | 0} s after the write ended; push times ${ps.map((s) => `${s[2]} ms`).join(", ")}`); }
} catch (e) { console.log(`FAIL: ${e.message.slice(0, 1500)}`); process.exitCode = 1; }
finally { await page.close(); }
