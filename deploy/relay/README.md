# The second Wisp relay (`wss://wisp-unkernel.rccpr.tech/`)

The site's guest network goes through its own relay on the Worker (`/wisp/`, `deploy/wisp.ts`). A Worker
cannot open TCP connections to hosts Cloudflare serves, so those connections are opened again through this
relay (the SDK's `fallbackBackend()`, `js/core/net-fallback.ts`; the page's `KW_WISP_FALLBACK`, set in
`deploy/build.sh`). It is a Cloudflare Container, so it is not on Workers and its traffic leaves from
Cloudflare's addresses.

It replaced a public relay, `wss://wisp.mercurywork.shop/` (Oracle Cloud), whose address sites block: one app's
device check answered it "Access denied" (Cloudflare's block page, 403), and the app stopped at
its device authorization.

| File | What |
|---|---|
| `main.go` | The relay: Wisp v1, as `deploy/wisp.ts` (the same limits: no mail ports, no private addresses, checked on the address dialed; 64 streams and 4 GiB per WebSocket). `GET /sessions` counts open WebSockets. |
| `worker.ts` | In front of it: the page's origin (`WISP_ORIGINS`), 20 opens per minute per IP, then one of 2 instances. An instance sleeps after 15 minutes with no open WebSocket. |
| `build.sh` | The image without Docker: a static binary in one layer, pushed with `crane` to `registry.cloudflare.com/<account>/unkernel-wisp:<hash>`. |
| `deploy.sh` | `build.sh`, the image into a copy of `wrangler.jsonc` (`wrangler.deploy.jsonc`, not committed), `wrangler deploy`. |

Deploy: `cd deploy/relay && npm install && ./deploy.sh` (needs `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
Go, and `crane`: `go install github.com/google/go-containerregistry/cmd/crane@latest`).

Test it: `node -e` a Wisp client, or a machine on the page: `wget -O- https://example.com/`
answers with the page (Cloudflare serves example.com, so the Worker's own relay cannot reach it).
