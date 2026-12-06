// SPDX-License-Identifier: MIT
// src/sync/history.ts retain(): the last 20, hourly for a day, daily for 30 days, labelled ones always.
//   node --test web/test/history.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { retain, type HistoryEntry } from "../src/sync/history.ts";

const H = 3600_000, D = 24 * H, now = Date.UTC(2026, 11, 3, 12);
const e = (seq: number, ago: number, label?: string): HistoryEntry => ({ seq, key: `m/${seq}`, time: now - ago, reason: "auto", device: "d", dname: "d", session: false, bytes: 0, ...(label ? { label } : {}) });

test("the last 20 stay", () => {
	const list = Array.from({ length: 25 }, (_, i) => e(i + 1, (25 - i) * 60_000));
	assert.equal(retain(list, now).length, 20, "all within the last hour: the last 20 (the newest of the hour is among them)");
	const old = Array.from({ length: 25 }, (_, i) => e(i + 1, 40 * D + (25 - i) * 60_000));
	assert.deepEqual(retain(old, now).map((x) => x.seq), Array.from({ length: 20 }, (_, i) => i + 6), "older than 30 days: only the last 20");
});

test("hourly for a day, daily for 30 days, labelled always", () => {
	const list: HistoryEntry[] = [];
	let seq = 0;
	for (let ago = 60 * D; ago > 0; ago -= 20 * 60_000) list.push(e(++seq, ago));
	list.push(e(++seq, 59 * D, "before the upgrade"));
	list.sort((a, b) => a.seq - b.seq);
	const kept = retain(list, now);
	const within = (lo: number, hi: number) => kept.filter((x) => now - x.time >= lo && now - x.time < hi).length;
	assert.ok(within(0, D) <= 24 + 20 && within(0, D) >= 24, `about one per hour in the last day (${within(0, D)})`);
	assert.ok(within(D, 30 * D) <= 30 && within(D, 30 * D) >= 28, `about one per day after (${within(D, 30 * D)})`);
	assert.equal(within(30 * D, 61 * D), 1, "older: only the labelled one");
	assert.ok(kept.some((x) => x.label === "before the upgrade"));
});
