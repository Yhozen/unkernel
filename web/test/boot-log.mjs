// node web/test/boot-log.mjs <url> [seconds]: boot the page in a fresh headless browser and print its console text and the Turso worker's state
import { openPage, sleep } from "./lib.mjs";
const [url, secs = 60] = process.argv.slice(2);
const p = await openPage("dbg");
await p.send("Page.navigate", { url });
const t0 = Date.now();
while (Date.now() - t0 < secs * 1000) { await sleep(2000); const s = await p.evaluate("globalThis.KW?.screenText?.() ?? ''").catch(() => ""); if (/⇒ $/m.test(s)) break; }
console.log((await p.evaluate("globalThis.KW?.screenText?.() ?? ''")).split("\n").filter((l) => /OK|WARN|FAIL|turso|Turso|disk/i.test(l)).join("\n"));
console.log("turso:", await p.evaluate("JSON.stringify(globalThis.KW?.turso ? 'started' : 'none')"));
console.log(p.consoleLines.filter((l) => /turso|Turso|data disk/i.test(l)).join("\n"));
await p.close();
