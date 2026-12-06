// SPDX-License-Identifier: MIT
// Android video path microbenchmarks on a device of /android/ (Undroid's docs/video-perf tools): the YV12
// gralloc lock round trip (GbBench, what a software decoder and SoftwareRenderer do per frame) and
// decode-to-ByteBuffer fps (Bench), with Codec2 on, then the GPU device's counters (early fenced answers,
// readbacks answered from shadows: js/core/virtio-gpu.ts, gl-gpu.ts).
// node web/test/android-video-bench.mjs [--port 8090]   VP=dir with gbbench.dex, bench.dex, gb.sh, bench.sh, env.sh,
// clips/*.mp4 (default /tmp/uh/tools); CLIPS="a120 a720"; LABEL=name for the output.
import { readFileSync } from "node:fs";
import path from "node:path";
import { openPage, opt } from "./lib.mjs";

const port = Number(opt("port", 8090));
const base = process.env.BASE ?? `http://127.0.0.1:${port}`;
const VP = process.env.VP ?? "/tmp/uh/tools";
const clips = (process.env.CLIPS ?? "a120 a720").split(" ");
const GL = ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"];
const t0 = performance.now();
const at = () => `${((performance.now() - t0) / 1000).toFixed(0)} s`;
const p = await openPage("V", { args: GL });
try {
	const machine = `android-bench${Date.now().toString(36)}`;
	await p.send("Page.navigate", { url: `${base}/android/?machine=${machine}&codec2=1&cpus=4&mem=2048` });
	await p.waitFor("/Android is ready/.test(document.getElementById('log')?.textContent ?? '')", "Android ready", 900000);
	console.log(`ready (${at()})`);
	const exec = async (cmd, input) => JSON.parse(await p.evaluate(`KW.exec(${JSON.stringify(cmd)}, { timeout: 600000${input ? `, input: Uint8Array.from(atob(${JSON.stringify(input.toString("base64"))}), (c) => c.charCodeAt(0))` : ""} }).then((r) => JSON.stringify(r))`));
	const files = [["vp/out/gbbench.dex", "gbbench.dex"], ["vp/out/bench-dex/classes.dex", "bench/dex/classes.dex"], ["vp/gb.sh", "gb.sh"], ["vp/bench.sh", "bench.sh"], ["env.sh", "env.sh"],
		...clips.map((c) => [`clips/${c}.mp4`, `bench/${c}.mp4`])];
	for (const [src, dst] of files) {
		const r = await exec(`mkdir -p $(dirname /android/data/local/tmp/${dst}) && cat > /android/data/local/tmp/${dst} && chmod 755 /android/data/local/tmp/${dst}`, readFileSync(path.join(VP, src)));
		if (r.exitCode) throw new Error(`push ${dst}: ${r.stderr}`);
	}
	const android = (cmd) => exec(`IPID=$(ps -o pid,args | awk '$2 == "/system/bin/init" && $3 == "second_stage" {print $1; exit}'); nsenter -t $IPID -m -p -u -r -w /system/bin/sh -c ${JSON.stringify(`cd /data/local/tmp && ${cmd}`)}`);
	// Android keeps working for a while after it says it booted (dexopt, package scans): let it settle.
	await new Promise((r) => setTimeout(r, Number(process.env.SETTLE_S ?? 90) * 1000));
	const gpu0 = await p.evaluate("JSON.stringify(KW.stats().gpu ?? null)");
	for (let i = 1; i <= Number(process.env.ROUNDS ?? 3); i++) {
		const gb = await android("sh env.sh sh gb.sh 0x3");
		console.log(`gb.sh 0x3 #${i} (${at()}):\n${gb.stdout.trim()}`);
		const bench = await android(`sh env.sh sh bench.sh ${clips.join(" ")}`);
		console.log(`bench.sh #${i} (${at()}):\n${bench.stdout.trim()}`);
	}
	console.log(`gpu before: ${gpu0}\ngpu after:  ${await p.evaluate("JSON.stringify(KW.stats().gpu ?? null)")}`);
	console.log(`LABEL ${process.env.LABEL ?? ""} done (${at()})`);
} catch (e) {
	console.log(`FAIL: ${e.message.slice(0, 1500)}`);
	try { console.log((await p.evaluate("document.getElementById('log')?.textContent ?? ''")).split("\n").slice(-20).join("\n")); } catch {}
	process.exitCode = 1;
} finally {
	await p.close();
}
