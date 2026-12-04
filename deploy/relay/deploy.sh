#!/bin/sh
# SPDX-License-Identifier: MIT
# Build and push the relay's image (build.sh), name it in wrangler.jsonc, deploy the Worker and its
# container. Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID; no Docker.
set -eu
cd "$(dirname "$0")"
ref=$(./build.sh | tail -n1)
node -e 'const fs=require("fs");const f="wrangler.jsonc";fs.writeFileSync(f,fs.readFileSync(f,"utf8").replace(/"image": "[^"]*"/,`"image": "${process.argv[1]}"`))' "$ref"
npx wrangler deploy
