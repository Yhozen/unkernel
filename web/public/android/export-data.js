// SPDX-License-Identifier: MIT
// Export an Undroid /data disk from this browser's OPFS as a .kwsparse.gz file, to start a cloud device from it
// (unkernel.rccpr.tech/android/?new&import=1, docs/android.md "Bring a local device to the cloud").
//
// OPFS is per origin: paste this into the DevTools console of a page on the origin that ran Undroid (for
// example http://127.0.0.1:9335/?idle=1, which does not boot), with no tab running Android there (it holds
// the disk). It needs nothing from the page: it reads the disk's files (kwdisk/<name>/meta and e<N>, the
// OpfsDisk layout), keeps the 4 KiB blocks that are not all zeros, and downloads them gzipped.
(async (pick = "") => {
	const MB = 1048576, BLOCK = 4096;
	const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("kwdisk");
	const names = [];
	for await (const [n, h] of root.entries()) if (h.kind === "directory") names.push(n);
	const name = names.find((n) => (pick ? n === pick : /waydroid/.test(n))) ?? (names.length === 1 ? names[0] : null);
	if (!name) throw new Error(`which disk? kwdisk/ has: ${names.join(", ")} (call this again with its name)`);
	const dir = await root.getDirectoryHandle(name);
	// The header: two 4 KiB slots of "KWOPFSH1", u32 length, u32 CRC, JSON; the newer valid one wins.
	const meta = new Uint8Array(await (await (await dir.getFileHandle("meta")).getFile()).arrayBuffer());
	let head = null;
	for (const at of [0, 4096]) {
		const s = meta.subarray(at, at + 4096);
		if (new TextDecoder().decode(s.subarray(0, 8)) !== "KWOPFSH1") continue;
		const len = new DataView(s.buffer, s.byteOffset).getUint32(8, true);
		try { const j = JSON.parse(new TextDecoder().decode(s.subarray(16, 16 + len))); if (!head || j.seq > head.seq) head = j; } catch {}
	}
	if (!head?.complete) throw new Error(`kwdisk/${name}: no complete header (${JSON.stringify(head)})`);
	const { size, extent } = head;
	console.log(`kwdisk/${name}: ${size / MB} MiB disk, ${extent / MB} MiB extents (${head.identity})`);
	// Pass 1: which blocks hold data. Pass 2 builds the file from slices of the extent files (nothing held in memory).
	const indices = [], parts = [];
	let run = null;
	for (let x = 0; x * extent < size; x++) {
		let f;
		try { f = await (await dir.getFileHandle(`e${x}`)).getFile(); } catch { continue; }
		const buf = new Uint8Array(await f.arrayBuffer());
		const w = new Uint32Array(buf.buffer, 0, buf.length >> 2);
		for (let b = 0; b * BLOCK < buf.length; b++) {
			let zero = true;
			for (let i = b * 1024, e = Math.min(i + 1024, w.length); i < e; i++) if (w[i]) { zero = false; break; }
			if (zero) { run = null; continue; }
			indices.push(x * (extent / BLOCK) + b);
			if (run && run.f === f && run.end === b * BLOCK) { run.end += BLOCK; } else { run = { f, start: b * BLOCK, end: (b + 1) * BLOCK }; parts.push(run); }
		}
		if (x % 16 === 0) console.log(`read ${((x + 1) * extent) / MB} of ${size / MB} MiB: ${(indices.length * BLOCK / MB).toFixed(0)} MiB of data`);
	}
	const hdr = new Uint8Array(24 + 8 * indices.length), dv = new DataView(hdr.buffer);
	for (let i = 0; i < 8; i++) hdr[i] = "KWSPARS1".charCodeAt(i);
	dv.setBigUint64(8, BigInt(size), true);
	dv.setUint32(16, BLOCK, true);
	dv.setUint32(20, indices.length, true);
	indices.forEach((b, i) => dv.setBigUint64(24 + 8 * i, BigInt(b), true));
	// A short last block of an extent file (a file shorter than its last block) is padded with zeros.
	const body = parts.map((p) => (p.end <= p.f.size ? p.f.slice(p.start, p.end) : new Blob([p.f.slice(p.start, p.f.size), new Uint8Array(p.end - Math.max(p.start, p.f.size))])));
	console.log(`${indices.length} blocks (${(indices.length * BLOCK / MB).toFixed(0)} MiB); compressing…`);
	const gz = await new Response(new Blob([hdr, ...body]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
	const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(gz), download: `${name}.kwsparse.gz` });
	document.body.append(a); a.click(); a.remove();
	console.log(`downloaded ${a.download}: ${(gz.size / MB).toFixed(0)} MiB`);
	return { name, size, blocks: indices.length, gzipBytes: gz.size };
})();
