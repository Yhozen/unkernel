// SPDX-License-Identifier: MIT
// src/machine/: a Linux machine's spec from a config, the settings it fixes, and whether a host can resume it.
//   node --test web/test/spec.test.ts
import test from "node:test";
import assert from "node:assert/strict";

(globalThis as { __KW_BUILD__?: unknown }).__KW_BUILD__ = { kernel: "v0.3.0-261202-b033dc7", linux: "7.0.0", commit: "", date: "" };
const { linux } = await import("../src/machine/linux.ts");
const { canResume, specSettings, isSpec } = await import("../src/machine/spec.ts");

const cfg = { distro: { name: "alpine" }, cpus: 2, dataSizeGiB: 4, display: true, sound: true, mic: false, cam: false, gl: true, vk: false, append: null, root: null } as never;
const host = { kernel: "v0.3.0-261202-b033dc7", cpuMax: 8, gl: true, vk: true };

test("a spec from a config fixes the machine's settings and needs", () => {
	const s = linux.specFrom(cfg);
	assert.ok(isSpec(s));
	assert.deepEqual(specSettings(s), { distro: "alpine", cpus: "2", datasize: "4", display: "1", sound: "1", mic: "0", cam: "0", gl: "1", vk: "0" });
	assert.deepEqual(s.needs, { cpus: 2, kernel: "v0.3.0-261202-b033dc7", gl: true });
});

test("canResume: the same build and enough of the host, else why it boots cold", () => {
	const s = linux.specFrom(cfg);
	assert.deepEqual(canResume(s, host), { resume: true });
	assert.match((canResume(s, { ...host, kernel: "v0.3.0-261129-61519ce" }) as { why: string }).why, /suspended on kernel v0\.3\.0-261202/);
	assert.match((canResume(s, { ...host, cpuMax: 1 }) as { why: string }).why, /2 CPUs, this device has 1/);
	assert.match((canResume(s, { ...host, gl: false }) as { why: string }).why, /guest GL/);
	assert.match((canResume({ ...s, kind: "android" }, host) as { why: string }).why, /no adapter for android/);
	assert.match((canResume({ ...s, caps: { suspend: false } }, host) as { why: string }).why, /cannot be suspended/);
});
