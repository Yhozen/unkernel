#!/bin/sh
# SPDX-License-Identifier: MIT
# Build the relay's image and push it to Cloudflare's registry, without Docker: a static Go binary in one
# layer (crane: go install github.com/google/go-containerregistry/cmd/crane@latest). Prints the image
# reference, which wrangler.jsonc's containers[0].image names. Needs CLOUDFLARE_API_TOKEN and
# CLOUDFLARE_ACCOUNT_ID.
set -eu
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
CRANE=${CRANE:-$(command -v crane || echo "$(go env GOPATH)/bin/crane")}
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
mkdir -p "$out/root"
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$out/root/relay" .
tar -C "$out/root" --owner=0 --group=0 --mtime=@0 -cf "$out/layer.tar" relay
tag=$(sha256sum "$out/layer.tar" | cut -c1-16)
ref="registry.cloudflare.com/$CLOUDFLARE_ACCOUNT_ID/unkernel-wisp:$tag"
pass=$(curl -sf -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
	-d '{"expiration_minutes":15,"permissions":["push","pull"]}' \
	"https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/containers/registries/registry.cloudflare.com/credentials" |
	node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).result;process.stdout.write(r.username+"\n"+r.password)})')
printf '%s' "$(echo "$pass" | tail -n1)" | "$CRANE" auth login registry.cloudflare.com -u "$(echo "$pass" | head -n1)" --password-stdin >/dev/null
"$CRANE" append --platform linux/amd64 -f "$out/layer.tar" -t "$ref.tmp" >/dev/null
"$CRANE" mutate "$ref.tmp" --set-platform linux/amd64 --entrypoint /relay --exposed-ports 8080 -t "$ref" >/dev/null 2>&1 || \
	"$CRANE" mutate "$ref.tmp" --set-platform linux/amd64 --entrypoint /relay --exposed-ports 8080 -t "$ref"
echo "$ref"
