// The deployment of this fork's page on Cloudflare (alchemy deploy): the page as static assets
// (build.sh), worker.ts in front of /_r2/*, /_cloud/.config, /_turso/* and /vm/*, an R2 bucket for
// the machines' state (the page's default cloud), at https://unkernel.rccpr.tech. The Turso database and its token come
// from TURSO_URL and TURSO_TOKEN, or from ~/.config/unkernel-turso/turso.env; the token is bound as
// a secret. Open to anyone for now: no auth in front of the page, /_r2 or /_turso.
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const file: Record<string, string> = {};
try {
	for (const l of readFileSync(`${homedir()}/.config/unkernel-turso/turso.env`, "utf8").split("\n")) {
		const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m) file[m[1]!] = m[2]!;
	}
} catch {}
const TURSO_URL = process.env.TURSO_URL ?? file.TURSO_URL ?? "";
const TURSO_TOKEN = process.env.TURSO_TOKEN ?? file.TURSO_TOKEN ?? "";

export default Alchemy.Stack(
	"UnkernelTurso",
	{ providers: Cloudflare.providers(), state: Cloudflare.state() },
	Effect.gen(function* () {
		const state = yield* Cloudflare.R2.Bucket("State");
		const site = yield* Cloudflare.Website.StaticSite("Page", {
			command: "./build.sh",
			outdir: "dist",
			memo: false,
			main: "./worker.ts",
			domain: "unkernel.rccpr.tech",
			assets: { notFoundHandling: "single-page-application", runWorkerFirst: ["/_r2/*", "/_cloud/*", "/_turso", "/_turso/*", "/vm/*", "/wisp", "/wisp/", "/android/kernel.wasm", "/android/base.cpio", "/android/data-preboot-*", "/android/img/*"] },
			env: { TURSO_URL, TURSO_TOKEN: Redacted.make(TURSO_TOKEN), STATE: state },
		});
		return { url: site.url, bucket: state.bucketName };
	}),
);
