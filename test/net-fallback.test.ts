// SPDX-License-Identifier: MIT
// fallbackBackend() (js/core/net-fallback.ts): a connection the first backend cannot reach is opened again
// through the second, with what the guest wrote, as one connection; one the first answered stays there; a
// host that needed the second goes there directly next time; both get the name, not a stand-in address.
//   node --test test/net-fallback.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { fallbackBackend } from "../js/core/net-fallback.ts";
import type { NetBackend, NetConnectionEvents } from "../js/core/net.ts";

/** A backend that answers `reachable` hosts (echoing what is written) and closes the others with `why`. */
function fake(reachable: (host: string) => boolean, why = "wisp: host unreachable") {
	const seen: string[] = [];
	const b: NetBackend & { seen: string[] } = {
		seen,
		lookup: async (n) => [n],
		connect({ host, port }, ev: NetConnectionEvents) {
			seen.push(`${host}:${port}`);
			queueMicrotask(() => ev.onConnect());
			return {
				write(d) { const ok = reachable(host); queueMicrotask(() => (ok ? ev.onData(d) : ev.onClose(new Error(why)))); },
				end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0,
			};
		},
	};
	return b;
}
const tick = () => new Promise((r) => setTimeout(r, 5));
function client() {
	const got = { connects: 0, data: [] as string[], closed: undefined as Error | null | undefined };
	const ev: NetConnectionEvents = { onConnect: () => got.connects++, onData: (d) => got.data.push(new TextDecoder().decode(d)), onEnd() {}, onDrain() {}, onClose: (e) => { got.closed = e; } };
	return { got, ev };
}

test("unreachable through the first: the same connection through the second, with the bytes written", async () => {
	const a = fake((h) => h !== "cf.example"), b = fake(() => true);
	const n = fallbackBackend(a, b);
	const [ip] = await n.lookup("cf.example");
	assert.match(ip!, /^198\.19\./);
	const { got, ev } = client();
	const c = n.connect({ host: ip!, port: 443 }, ev);
	c.write(new TextEncoder().encode("hello"));
	await tick();
	assert.deepEqual([a.seen, b.seen], [["cf.example:443"], ["cf.example:443"]], "both got the name");
	assert.deepEqual(got.data, ["hello"], "the second answered what the guest wrote first");
	assert.equal(got.connects, 1, "one connection for the guest");
	assert.equal(got.closed, undefined);
	// next time: straight to the second
	const again = client();
	n.connect({ host: ip!, port: 443 }, again.ev).write(new TextEncoder().encode("x"));
	await tick();
	assert.deepEqual([a.seen.length, b.seen.length], [1, 2]);
});

test("a reachable host stays on the first; a close after an answer is the guest's", async () => {
	let ok = true;
	const a = fake(() => ok), b = fake(() => true);
	const n = fallbackBackend(a, b);
	const [ip] = await n.lookup("site.example");
	const { got, ev } = client();
	const c = n.connect({ host: ip!, port: 80 }, ev);
	c.write(new TextEncoder().encode("one"));
	await tick();
	ok = false;
	c.write(new TextEncoder().encode("two"));
	await tick();
	assert.deepEqual(got.data, ["one"]);
	assert.match(String(got.closed?.message), /unreachable/, "not moved once answered");
	assert.equal(b.seen.length, 0);
});

test("other errors are not moved", async () => {
	const a = fake(() => false, "wisp: network error"), b = fake(() => true);
	const n = fallbackBackend(a, b);
	const { got, ev } = client();
	n.connect({ host: "1.2.3.4", port: 80 }, ev).write(new Uint8Array(1));
	await tick();
	assert.match(String(got.closed?.message), /network error/);
	assert.equal(b.seen.length, 0);
});
