// SPDX-License-Identifier: MIT
// Forks (src/sync/worker.ts fork()): a fork's head names its parent's objects as ../<parent>/<key>; the
// parent's checkpoint it was made from is pinned (its entry lists the fork), so retain() keeps it for good,
// a parent's push that raced the pin keeps it (mergeForks), and neither machine's collector deletes what
// the fork names.
//   node --test web/test/fork.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { collect, type GcStore } from "../server/r2-gc.ts";
import { foreignKey, mergeForks, retain, type HistoryEntry } from "../src/sync/history.ts";

const DAY = 24 * 3600_000;
const entry = (seq: number, time: number, extra: Partial<HistoryEntry> = {}): HistoryEntry =>
	({ seq, key: `m/${seq}-x.json`, time, reason: "auto", device: "d", dname: "D", session: false, bytes: 0, ...extra });

test("retain keeps a checkpoint a fork was made from, however old", () => {
	const now = 100 * DAY;
	const all = [entry(1, 1 * DAY, { forks: ["m-abcde"] }), ...Array.from({ length: 40 }, (_, i) => entry(i + 2, now - (40 - i) * 60_000))];
	const kept = retain(all, now);
	assert.ok(kept.some((e) => e.seq === 1), "the pinned one stays");
	assert.ok(!retain(all.map((e) => (e.seq === 1 ? { ...e, forks: [] } : e)), now).some((e) => e.seq === 1), "unpinned, it goes");
});

test("mergeForks: a head written over a pin keeps the pin", () => {
	const mine = [entry(1, 0), entry(2, 0)];
	const theirs = [entry(1, 0, { forks: ["a"] }), entry(2, 0)];
	assert.deepEqual(mergeForks(mine, theirs).map((e) => e.forks ?? []), [["a"], []]);
	assert.deepEqual(mergeForks([entry(1, 0, { forks: ["b"] })], theirs)[0]!.forks, ["b", "a"]);
});

test("foreignKey: relative to the fork's prefix; a fork of a fork keeps the first machine's key", () => {
	assert.equal(foreignKey("base", "packs/1-d-x"), "../base/packs/1-d-x");
	assert.equal(foreignKey("child", "../base/packs/1-d-x"), "../base/packs/1-d-x");
	// what fetch makes of it under the fork's base URL
	assert.equal(new URL(`http://h/_r2/v2/child/${foreignKey("base", "packs/1-d-x")}`).pathname, "/_r2/v2/base/packs/1-d-x");
});

test("neither collector deletes what a fork names", async () => {
	const o = new Map<string, string>();
	const put = (k: string, v: unknown) => o.set(k, typeof v === "string" ? v : JSON.stringify(v));
	const s: GcStore = {
		async get(k) { const t = o.get(k); return t === undefined ? null : { text: t, etag: `"${t.length}"` }; },
		async put(k, body) { o.set(k, body); },
		async list(prefix) { return [...o.keys()].filter((k) => k.startsWith(prefix)); },
		async delete(keys) { for (const k of keys) o.delete(k); },
	};
	// The parent: checkpoint 1 (old packs and a session) was forked; its head has moved on (compacted).
	const base = { disk: { packs: [{ key: "packs/1-d-a" }, { key: "packs/2-d-b" }] }, session: { head: "sess/1-d-h", bundles: ["sess/1-d-c"] } };
	put("v2/base/m/1-x.json", base);
	put("v2/base/head.json", { v: 2, disk: { packs: [{ key: "packs/9-d-z" }] }, session: null, history: [{ key: "m/1-x.json", forks: ["base-f1"] }] });
	for (const k of ["packs/1-d-a", "packs/2-d-b", "sess/1-d-h", "sess/1-d-c", "packs/9-d-z", "packs/3-d-orphan"]) put(`v2/base/${k}`, "x");
	// The fork: the parent's objects by reference, then one pack of its own.
	const ref = (k: string) => foreignKey("base", k);
	const fork = { disk: { packs: [...base.disk.packs.map((p) => ({ key: ref(p.key) })), { key: "packs/2-e-own" }] }, session: { head: ref("sess/1-d-h"), bundles: [ref("sess/1-d-c")] } };
	put("v2/base-f1/m/1-y.json", fork);
	put("v2/base-f1/head.json", { v: 2, ...fork, history: [{ key: "m/1-y.json" }] });
	put("v2/base-f1/packs/2-e-own", "x");
	for (const now of [0, 10, 20]) { await collect(s, "base", { now, grace: 5 }); await collect(s, "base-f1", { now, grace: 5 }); }
	assert.equal(o.has("v2/base/packs/3-d-orphan"), false, "the parent's real garbage still goes");
	const named = [...fork.disk.packs.map((p) => p.key), fork.session.head, ...fork.session.bundles];
	for (const k of named) assert.ok(o.has(path.posix.normalize(`v2/base-f1/${k}`)), `${k} is still there`);
});
