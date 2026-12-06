// SPDX-License-Identifier: MIT
// server/objects.ts: the object route's contract, the same assertions over each backend that runs here (a
// Map, a folder). A new backend passes when it is added to `backends`.
//   node --test web/test/objects.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { memObjects, serveObjects, type ObjectBackend, type ObjectResponse } from "../server/objects.ts";
import { dirObjects } from "../server/r2-dev.ts";

const tmp = mkdtempSync(path.join(tmpdir(), "kw-objects-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const backends: Array<[string, () => ObjectBackend]> = [["memory", memObjects], ["folder", () => dirObjects(mkdtempSync(path.join(tmp, "d")))]];

const enc = new TextEncoder();
const call = (b: ObjectBackend, method: string, key: string, body?: string, headers: Record<string, string> = {}, grace?: number): Promise<ObjectResponse> =>
	serveObjects(b, { method, key, header: (n) => headers[n] ?? null, body: async () => enc.encode(body ?? "") }, { grace });
const text = (r: ObjectResponse) => new Response(r.body as BodyInit).text();
const SHA = "ab".repeat(32);
const HEAD = "v2/m/head.json", PACK = `v2/m/packs/1-dev-${SHA}`;

for (const [name, make] of backends) {
	test(`${name}: an object is written whole and read back with its ETag`, async () => {
		const b = make();
		assert.equal((await call(b, "GET", PACK)).status, 404);
		assert.equal((await call(b, "HEAD", PACK)).status, 404);
		const w = await call(b, "PUT", PACK, "blocks");
		assert.equal(w.status, 200);
		assert.ok(w.headers.etag, "a PUT answers the new ETag");
		const g = await call(b, "GET", PACK);
		assert.equal(g.status, 200);
		assert.equal(await text(g), "blocks");
		assert.equal(g.headers.etag, w.headers.etag);
		assert.equal((await call(b, "HEAD", PACK)).headers.etag, w.headers.etag);
	});

	test(`${name}: the head's compare-and-swap: one of two writers on the same ETag wins`, async () => {
		const b = make();
		const first = await call(b, "PUT", HEAD, '{"seq":1}', { "if-none-match": "*" });
		assert.equal(first.status, 200);
		assert.equal((await call(b, "PUT", HEAD, '{"seq":1,"other":true}', { "if-none-match": "*" })).status, 412, "a second new head loses");
		const a = await call(b, "PUT", HEAD, '{"seq":2,"by":"a"}', { "if-match": first.headers.etag! });
		assert.equal(a.status, 200);
		assert.equal((await call(b, "PUT", HEAD, '{"seq":2,"by":"b"}', { "if-match": first.headers.etag! })).status, 412, "the device that read the older head loses");
		assert.equal(await text(await call(b, "GET", HEAD)), '{"seq":2,"by":"a"}');
		assert.notEqual(a.headers.etag, first.headers.etag);
		assert.equal((await call(b, "PUT", HEAD, "{}", { "if-match": '"none"' })).status, 412);
	});

	test(`${name}: only a machine's own keys, and only the route's methods`, async () => {
		const b = make();
		for (const key of ["v2/m/gc.json", "v2/m/packs/x", "../etc/passwd", "v2/m/m/1-zz.json", "head.json", `v2/m/packs/1-dev-${SHA}/x`]) {
			assert.equal((await call(b, "PUT", key, "x")).status, 400, `${key} is refused`);
			assert.equal((await call(b, "GET", key)).status, 400);
		}
		assert.equal((await call(b, "DELETE", PACK)).status, 405, "pages cannot delete");
		assert.equal((await call(b, "POST", PACK, "x")).status, 405);
		assert.equal((await call(b, "GET", "v2/m/gc")).status, 405, "the collector is POST only");
	});

	test(`${name}: the collector marks an unnamed object, then deletes it after the grace; named ones stay`, async () => {
		const b = make();
		const orphan = `v2/m/packs/9-dev-${"cd".repeat(32)}`;
		await call(b, "PUT", PACK, "named");
		await call(b, "PUT", orphan, "never named");
		await call(b, "PUT", HEAD, JSON.stringify({ v: 2, disk: { packs: [{ key: `packs/1-dev-${SHA}` }] }, session: null, history: [] }));
		let r = JSON.parse(await text(await call(b, "POST", "v2/m/gc", undefined, {}, 40)));
		assert.deepEqual([r.unnamed, r.deleted], [1, 0]);
		assert.equal((await call(b, "HEAD", orphan)).status, 200);
		await new Promise((res) => setTimeout(res, 60));
		r = JSON.parse(await text(await call(b, "POST", "v2/m/gc", undefined, {}, 40)));
		assert.equal(r.deleted, 1);
		assert.equal((await call(b, "HEAD", orphan)).status, 404);
		assert.equal((await call(b, "GET", PACK)).status, 200);
		assert.equal((await call(b, "GET", HEAD)).status, 200);
		assert.deepEqual((await b.list("v2/m/")).sort(), ["v2/m/gc.json", "v2/m/head.json", PACK].sort());
	});
}
