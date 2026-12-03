// SPDX-License-Identifier: MIT
// server/r2-gc.ts collect(): an object no head or kept checkpoint names is marked first and deleted only
// after the grace; a head written while it runs keeps what it names; checkpoints keep theirs.
//   node --test web/test/r2-gc.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { collect, type GcStore } from "../server/r2-gc.ts";

const P = "v2/m/";
function store(init: Record<string, unknown>) {
	const o = new Map<string, string>(Object.entries(init).map(([k, v]) => [P + k, typeof v === "string" ? v : JSON.stringify(v)]));
	let n = 0;
	const s: GcStore & { o: typeof o; onList?: () => void } = {
		o,
		async get(k) { const t = o.get(k); return t === undefined ? null : { text: t, etag: `"${k}:${t.length}:${n}"` }; },
		async put(k, body) { o.set(k, body); n++; },
		async list(prefix) { s.onList?.(); return [...o.keys()].filter((k) => k.startsWith(prefix)); },
		async delete(keys) { for (const k of keys) o.delete(k); },
	};
	return s;
}
const head = (packs: string[], history: string[] = [], session: { head: string; bundles: string[] } | null = null) => ({ v: 2, disk: { packs: packs.map((key) => ({ key })) }, session, history: history.map((key) => ({ key })) });

test("named objects stay; unnamed ones are marked, then deleted after the grace", async () => {
	const s = store({ "head.json": head(["packs/1-a-x"], ["m/1-c.json"], { head: "sess/1-a-h", bundles: ["sess/1-a-b"] }), "m/1-c.json": { disk: { packs: [{ key: "packs/0-a-old" }] }, session: null },
		"packs/1-a-x": "x", "packs/0-a-old": "o", "sess/1-a-h": "h", "sess/1-a-b": "b", "packs/9-a-orphan": "z" });
	let r = await collect(s, "m", { now: 1000, grace: 500 });
	assert.deepEqual([r.unnamed, r.deleted], [1, 0], "the orphan is marked, not deleted");
	r = await collect(s, "m", { now: 1400, grace: 500 });
	assert.equal(r.deleted, 0, "not yet past the grace");
	r = await collect(s, "m", { now: 1600, grace: 500 });
	assert.equal(r.deleted, 1);
	assert.equal(s.o.has(P + "packs/9-a-orphan"), false);
	for (const k of ["packs/1-a-x", "packs/0-a-old", "sess/1-a-h", "sess/1-a-b", "m/1-c.json"]) assert.ok(s.o.has(P + k), `${k} stays`);
});

test("a head written while the collector runs keeps what it names", async () => {
	const s = store({ "head.json": head(["packs/1-a-x"]), "packs/1-a-x": "x", "packs/2-a-y": "y" });
	await collect(s, "m", { now: 0, grace: 10 }); // y marked
	s.onList = () => { void s.put(P + "head.json", JSON.stringify(head(["packs/1-a-x", "packs/2-a-y"]))); s.onList = undefined; };
	const r = await collect(s, "m", { now: 100, grace: 10 });
	assert.equal(r.deleted, 0, "the new head names y");
	assert.ok(s.o.has(P + "packs/2-a-y"));
});

test("an object named again before the grace loses its mark", async () => {
	const s = store({ "head.json": head(["packs/1-a-x"]), "packs/1-a-x": "x", "packs/2-a-y": "y" });
	await collect(s, "m", { now: 0, grace: 10 });
	await s.put(P + "head.json", JSON.stringify(head(["packs/1-a-x", "packs/2-a-y"])));
	await collect(s, "m", { now: 5, grace: 10 });
	await s.put(P + "head.json", JSON.stringify(head(["packs/1-a-x"])));
	const r = await collect(s, "m", { now: 12, grace: 10 });
	assert.equal(r.deleted, 0, "unnamed again at 12: its grace starts again");
});
