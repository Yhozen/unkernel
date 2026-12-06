// SPDX-License-Identifier: MIT
// The Linux kind (spec.ts): the page's own kernel and its distro images.
// A machine is its distro, CPUs, data disk size, kernel command line and
// the devices a snapshot records (display, sound, microphone, camera, guest
// GL and Vulkan); memory, the network's servers and Tailscale stay per
// device. A session resumes only on the same kernel build (the snapshot
// checks its fingerprint) with that many CPUs.
import type { Config } from "../config.ts";
import { registerKind, type MachineKind } from "./spec.ts";

const SETTINGS = ["distro", "cpus", "datasize", "append", "root", "display", "sound", "mic", "cam", "gl", "vk"] as const;
const b = (x: boolean) => (x ? "1" : "0");

export const linux: MachineKind = {
	kind: "linux",
	settings: SETTINGS,
	specFrom(cfg: Config) {
		const settings: Record<string, string> = {
			distro: cfg.distro?.name ?? "none", cpus: String(cfg.cpus), datasize: String(cfg.dataSizeGiB),
			display: b(cfg.display), sound: b(cfg.sound), mic: b(cfg.mic), cam: b(cfg.cam), gl: b(cfg.gl), vk: b(cfg.vk),
		};
		if (cfg.append) settings.append = cfg.append;
		if (cfg.root) settings.root = cfg.root;
		return {
			v: 1, kind: "linux", created: Date.now(),
			build: { kernel: __KW_BUILD__.kernel, linux: __KW_BUILD__.linux },
			settings,
			needs: { cpus: cfg.cpus, kernel: __KW_BUILD__.kernel, ...(cfg.gl ? { gl: true } : {}), ...(cfg.vk ? { vk: true } : {}) },
			caps: { suspend: true },
		};
	},
	canResume(spec, host) {
		if (spec.needs.kernel !== host.kernel) return { resume: false, why: `it was suspended on kernel ${spec.needs.kernel}, this page has ${host.kernel}` };
		if (spec.needs.cpus > host.cpuMax) return { resume: false, why: `it runs on ${spec.needs.cpus} CPUs, this device has ${host.cpuMax}` };
		if (spec.needs.gl && !host.gl) return { resume: false, why: "it uses guest GL, which this browser cannot run" };
		if (spec.needs.vk && !host.vk) return { resume: false, why: "it uses guest Vulkan, which this browser cannot run" };
		return { resume: true };
	},
};

registerKind(linux);
