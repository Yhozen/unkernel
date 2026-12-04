#!/bin/bash
# The page's static files for Cloudflare: the page built against the release mirror (the kernel and the
# distro images load from mirror.unkernel.dev, which answers any origin), into deploy/dist, without the
# precompressed copies (Cloudflare compresses), with _headers for cross-origin isolation.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# KW_WISP: the guest network goes through this site's own relay (/wisp/, worker.ts and wisp.ts); the
# project's relay answers only unkernel.dev's pages.
# KW_WISP_FALLBACK: a relay that is not on Workers, for the hosts Cloudflare serves (Workers' connect() cannot reach
# them): the guest's TLS is end to end, so it sees host names and ports, not content.
(cd "$here/../web" && KW_LOCAL=0 KW_WISP=/wisp/ KW_WISP_FALLBACK=${KW_WISP_FALLBACK:-wss://wisp-unkernel.rccpr.tech/} pnpm build)
rm -rf "$here/dist"; cp -r "$here/../web/.output/public" "$here/dist"
# the page itself: Nitro keeps the built index.html in its server (a static renderer template), not in public/
node -e '
const s = require("fs").readFileSync(process.argv[1], "utf8");
const m = s.match(/new HTTPResponse\(("(?:[^"\\]|\\.)*")/);
if (!m) { console.error("build.sh: no index.html in the renderer template"); process.exit(1); }
require("fs").writeFileSync(process.argv[2], new Function("return " + m[1])());
' "$here/../web/.output/server/_chunks/renderer-template.mjs" "$here/dist/index.html"
# Only the precompressed copies (x.gz next to x): the guest's own .gz files (android/scripts/) are the files.
find "$here/dist" -type f \( -name '*.gz' -o -name '*.br' -o -name '*.zst' \) | while read -r f; do if [ -f "${f%.*}" ]; then rm "$f"; fi; done
missing=0
for f in "$here/../web/public/android/scripts/"*; do [ -f "$here/dist/android/scripts/${f##*/}" ] || { echo "build.sh: dist lacks android/scripts/${f##*/}" >&2; missing=1; }; done
[ "$missing" = 0 ]
cat > "$here/dist/_headers" <<'H'
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
H
echo "dist: $(find "$here/dist" -type f | wc -l) files, $(du -sh "$here/dist" | cut -f1)"
