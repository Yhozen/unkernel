// SPDX-License-Identifier: MIT
// virtio-gpu's fenced answers (core/virtio-gpu.ts): those the backend answers later go back in the order the
// commands came; one it answers at once (an upload, a readback from a shadow: gl-gpu.ts) goes back at once,
// ahead of a pending submit, but never ahead of a pending readback, whose data reaches the guest's memory only
// with its answer (the driver signals every fence up to the one answered).
//   node --test test/virtio-gpu-fences.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { GPU_CMD, GPU_RESP, VirtioGpu, type GpuBackend } from "../js/core/virtio-gpu.ts";

const resp = () => { const b = new Uint8Array(24); new DataView(b.buffer).setUint32(0, GPU_RESP.OK_NODATA, true); return b; };
/** A fenced command of `type` with fence id `fence`. */
const fenced = (type: number, fence: number) => {
	const b = new Uint8Array(72);
	const dv = new DataView(b.buffer);
	dv.setUint32(0, type, true);
	dv.setUint32(4, 1, true);
	dv.setBigUint64(8, BigInt(fence), true);
	return b;
};

/** A device with a backend whose SUBMIT_3D and TRANSFER_FROM_HOST_3D answers wait for release(), and a queue that records answers. */
function rig() {
	const waiting: Array<() => void> = [];
	const backend: GpuBackend = {
		features: 0n, capsetCount: 0, resource: () => null,
		command(cmd) {
			const type = new DataView(cmd.buffer, cmd.byteOffset).getUint32(0, true);
			if (type === GPU_CMD.TRANSFER_TO_HOST_3D) return resp();
			return new Promise((r) => waiting.push(() => r(resp())));
		},
	};
	const gpu = new VirtioGpu({ memory: () => new WebAssembly.Memory({ initial: 1 }), display: { wantedSize: () => ({ width: 64, height: 64 }), setScanout() {} }, backend });
	const queue: Uint8Array[] = [], answered: number[] = [];
	let id = 0;
	const chains = new Map<number, Uint8Array>();
	const q = {
		index: 0,
		pop: () => { const r = queue.shift(); if (!r) return null; chains.set(++id, r); return id; },
		read: (c: number) => chains.get(c)!,
		write: (c: number, out: Uint8Array) => { answered.push(Number(new DataView(chains.get(c)!.buffer).getBigUint64(8, true))); return out.length; },
		push: () => {},
	};
	const send = (...cmds: Uint8Array[]) => { queue.push(...cmds); gpu.notify(q as never); };
	const release = async () => { waiting.shift()!(); await new Promise((r) => setTimeout(r, 0)); };
	return { gpu, send, release, answered };
}

test("an upload answered at once goes back ahead of a pending submit", async () => {
	const { gpu, send, release, answered } = rig();
	send(fenced(GPU_CMD.SUBMIT_3D, 1), fenced(GPU_CMD.TRANSFER_TO_HOST_3D, 2));
	assert.deepEqual(answered, [2], "the upload's fence first (it signals 1 too: the renderer runs the submit first anyway)");
	assert.equal(gpu.stats.early, 1);
	await release();
	assert.deepEqual(answered, [2, 1]);
});

test("but not ahead of a pending readback: its data is not in the guest's memory yet", async () => {
	const { send, release, answered } = rig();
	send(fenced(GPU_CMD.TRANSFER_FROM_HOST_3D, 1), fenced(GPU_CMD.TRANSFER_TO_HOST_3D, 2));
	assert.deepEqual(answered, []);
	await release();
	assert.deepEqual(answered, [1, 2]);
	// once it went back, the next upload goes back at once again
	send(fenced(GPU_CMD.SUBMIT_3D, 3), fenced(GPU_CMD.TRANSFER_TO_HOST_3D, 4));
	assert.deepEqual(answered, [1, 2, 4]);
});
