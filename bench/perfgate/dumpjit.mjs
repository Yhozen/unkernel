// preload (node --import): save every wasm module V8 parses (the JIT's output) as $PG_DUMP/<url-hash>.wasm, through the Inspector
import { Session } from "node:inspector";
import { writeFileSync, mkdirSync } from "node:fs";
const dir = process.env.PG_DUMP; mkdirSync(dir, { recursive: true });
const s = new Session(); s.connect();
s.on("Debugger.scriptParsed", ({ params }) => {
	if (!params.url.startsWith("wasm://") || params.url.includes("vmlinux")) return;
	s.post("Debugger.getScriptSource", { scriptId: params.scriptId }, (err, r) => { if (!err && r.bytecode) writeFileSync(`${dir}/${params.url.split("/").pop()}.wasm`, Buffer.from(r.bytecode, "base64")); });
});
s.post("Debugger.enable");
