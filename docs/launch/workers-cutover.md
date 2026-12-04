# Moving the web app from GitHub Pages to Cloudflare Workers

This runbook moves testnet-forge.dashhq.org, then forge.dashhq.org, from GitHub Pages to Cloudflare Workers static assets ([hosting.md §9](../hosting.md#9-cloudflare-workers-static-assets)), then retires Pages. Each move is one DNS change. Until Pages is retired, it keeps receiving every deploy, so switching back is that one change reversed. Do testnet, verify it, and only then do mainnet.

Nothing here changes what the site is: both hosts serve the same attested files (`dg verify-app` passes on both), at the same origins, so browser storage is untouched.

## 0. What changes for visitors

Rehearsed on 2026-12-04 with `wrangler dev` (wrangler 4.163.0, `infra/workers-site/wrangler.jsonc`) against the live Pages sites, both at `79d2efb1`, using [`compare.mjs`](../../infra/workers-site/compare.mjs):

| Request | GitHub Pages | Workers |
|---|---|---|
| All 320 files in `forge-manifest.json` | 200, the manifest's hash | 200, the manifest's hash |
| `/`, `/explore/`, `/404/`, `/.well-known/security.txt`, `/og.png`, `/forge-manifest.json` | 200 | 200, same bytes |
| `/explore` | 301 → `/explore/` | 307 → `/explore/` |
| `/index.html`, `/404.html` | 200 | 307 → `/`, `/404` (same bytes after the redirect) |
| Short URL (`/owner/repo`, `/owner/repo/issues/1`, `/github.com/dashpay/dash`) | **404**, `404.html` (its shim opens the app) | **200**, `index.html` (its shim opens the app) |
| Unknown path (`/nope/x/y/z`) | 404, `404.html` | 200, `index.html`, whose shim sends the browser to `/404/` |
| Missing file (`/_next/static/chunks/missing.js`, `/robots.txt`) | 404, HTML | 200, `index.html` |
| `Cache-Control` | `max-age=600` on everything | `public, max-age=0, must-revalidate` (with an ETag) |
| Compression | gzip | brotli or gzip (checked on a deployed Worker, 2026-11-30) |

There is no `robots.txt` in the build. On both hosts, a crawler gets HTML for it, which it reads as allowing everything.

In the same run:

- `dg verify-app` against the Workers runtime found the attested manifest for each network (`pages.yml` and `pages-testnet.yml` on master) and 320 of 320 files matching.
- In headless Chromium on the testnet build, both wasm parts loaded, the SDK connected, a short repo URL opened the repo, and `/nope/x/y/z` showed "Nothing here".
- A profile that had used testnet-forge.dashhq.org on Pages then opened the same origin served by the local Worker ([`storage-survival.mjs`](../../forge-web/scripts/storage-survival.mjs) with `RESOLVE_TO`). Its 9 localStorage keys, 2 IndexedDB databases and both markers were all still there.

## 1. Before the first move (owner)

The agent's Cloudflare token can't make these changes. Each is needed once, for both hostnames:

1. **Web Analytics injects nothing on these hosts.** Web Analytics → site `dashhq.org` → Manage site → Advanced options → Add rule: host `testnet-forge.dashhq.org`, path `*`, Exclude. Add the same rule for `forge.dashhq.org`. Without it, Cloudflare inserts its beacon into every page, and `dg verify-app` fails (seen on a test hostname, 2026-11-30). The mainnet build carries its own beacon, so mainnet is still counted.
2. **No other HTML rewriting.** Rocket Loader, Email Address Obfuscation (on for the zone today) and Server Side Excludes stay off for these hosts. A Configuration Rule matching both hostnames can turn each one off.
3. **No zone cache or header rule for `/_next/static/` matches these hosts.** Such a rule would also keep `index.html` under a chunk's name for a year ([hosting.md §9](../hosting.md#9-cloudflare-workers-static-assets)).
4. **A deploy token.** Create a Cloudflare token with only **Account → Workers Scripts → Edit**. Store it as the `CLOUDFLARE_API_TOKEN` secret of the GitHub environment `cloudflare-workers`. Set the repository variable `CLOUDFLARE_ACCOUNT_ID` to the account id. Then run `pages-testnet.yml` and `pages.yml` from master (workflow_dispatch); for `pages.yml`, set `confirm_network` to `mainnet`.
   - In each run, the `workers` job's "Deploy to Cloudflare Workers" step must show `Deployed forge-web-…` and no "Not deployed to Workers" warning.
   - A warning means a kept build still uses the whole wasm. Wait for the next deploy. Testnet's kept builds were all split on 2026-12-04.

## 2. Move testnet

Keep these values at hand: account `23c3b2efbaecdd502503aaf5aa3e57a0`, zone `dashhq.org` (`4ebb3fd5d8da2ec6a8fb87cd1d56cda0`), and a token with DNS edit and Workers edit on them. The record today is `CNAME testnet-forge → pastapastapasta.github.io`, DNS only, TTL auto (id `07d66d84af15239cdaaa68f135f035a2`).

1. **Storage marker.** Before the change, write a marker from a browser profile that has used the site:

   ```sh
   cd forge-web && node scripts/storage-survival.mjs write https://testnet-forge.dashhq.org /work/tmp/cutover-testnet
   ```

2. **Switch.** A custom domain can't be added over an existing record, so delete the CNAME first, then attach the domain:

   ```sh
   API=https://api.cloudflare.com/client/v4
   curl -sX DELETE "$API/zones/$ZONE/dns_records/07d66d84af15239cdaaa68f135f035a2" -H "Authorization: Bearer $TOKEN"
   curl -sX PUT "$API/accounts/$ACCOUNT/workers/domains" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"hostname":"testnet-forge.dashhq.org","service":"forge-web-testnet","zone_id":"'$ZONE'","environment":"production"}'
   ```

   - Cloudflare adds a proxied record, which answers A and AAAA from Cloudflare's addresses (the zone has IPv6 on). The certificate is the zone's Universal SSL; there is nothing to issue.
   - Between the two calls the name doesn't resolve, so run them back to back.
   - Resolvers that cached the CNAME follow it for up to 5 minutes (TTL auto is 300 s).

3. **DNS is dual stack.** The local resolver here is synthetic, so ask over DNS-over-HTTPS:

   ```sh
   for t in A AAAA; do curl -s "https://cloudflare-dns.com/dns-query?name=testnet-forge.dashhq.org&type=$t" -H 'accept: application/dns-json' | jq -c '[.Answer[]?.data]'; done
   ```

   Expect Cloudflare addresses for both, and no `pastapastapasta.github.io`.

4. **Verify** (the done criteria):

   ```sh
   H=https://testnet-forge.dashhq.org
   curl -s -o /dev/null -w '%{http_code}\n' $H/4baSDfDa9Bn1uMVTMkqyKHTmKx8ChBiXSQhsWEjN8zNd/hello-forge   # 200
   curl -s -A 'Slackbot-LinkExpanding 1.0' $H/4baSDfDa9Bn1uMVTMkqyKHTmKx8ChBiXSQhsWEjN8zNd/hello-forge | grep -c 'og:image'   # 1: previews unfurl
   curl -s $H/forge-manifest.json | jq -r .commit   # master's head at its last deploy
   curl -s -H 'Accept: text/html' -A 'Mozilla/5.0' $H/ | grep -o -i '<script[^>]*static\.cloudflareinsights\.com' | wc -l   # 0 on testnet (1 on mainnet)
   dg verify-app $H --signer-workflow PastaPastaPasta/dash-forge/.github/workflows/pages-testnet.yml
   curl -4 -s -o /dev/null -w '%{http_code} %{remote_ip}\n' $H/   # 200 over IPv4
   cd forge-web && node scripts/storage-survival.mjs read $H /work/tmp/cutover-testnet   # "ok": true
   ```

   - **IPv6:** strixbox has none, so run `curl -6 -s -o /dev/null -w '%{http_code} %{remote_ip}\n' $H/` from a host that has IPv6, for example a boat.dev sandbox. Expect 200 from a Cloudflare IPv6 address.
   - **Browser:** open a short repo URL, a repo's files, and sign-in, and check that the SDK download view completes.
   - **Next deploy:** run or wait for the next `pages-testnet.yml`. Its `workers` job must end with "live: … serves <sha>".

5. **If any check fails, roll back** (section 4) and leave mainnet alone.

## 3. Move mainnet

Do this only after testnet passed every check in 2.4 and served at least one deploy through the `workers` job.

Repeat section 2 with these values:

| | Testnet | Mainnet |
|---|---|---|
| Record id | `07d66d84af15239cdaaa68f135f035a2` | `ad2ffae42f7527826d099f4d6374c9eb` (CNAME forge → pastapastapasta.github.io) |
| Worker | `forge-web-testnet` | `forge-web-mainnet` |
| Short URL to check | the testnet one in 2.4 | `/forge/dash-forge` |
| `dg verify-app` | `--signer-workflow …/pages-testnet.yml` | no `--signer-workflow` (the default is `pages.yml`) |
| Beacon count | 0 | 1, the build's own |

Before mainnet, its `workers` deploy must also have carried the previous builds' chunks: the build job's "Keep the previous builds' static chunks" step logs "kept build gen1's chunks". From 2026-11-20 until the `[slug]` fix in `pages.yml` (2026-12-04), every mainnet deploy dropped them ("not keeping build gen1's chunks: unexpected name"), on Pages too.

## 4. Roll back to GitHub Pages (minutes)

Pages kept receiving every deploy, so it serves the current build. For the hostname being rolled back:

```sh
API=https://api.cloudflare.com/client/v4
ID=$(curl -s "$API/accounts/$ACCOUNT/workers/domains?hostname=testnet-forge.dashhq.org" -H "Authorization: Bearer $TOKEN" | jq -r '.result[0].id')
curl -sX DELETE "$API/accounts/$ACCOUNT/workers/domains/$ID" -H "Authorization: Bearer $TOKEN"
curl -sX POST "$API/zones/$ZONE/dns_records" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"CNAME","name":"testnet-forge.dashhq.org","content":"pastapastapasta.github.io","proxied":false,"ttl":1}'
```

- Resolvers move back within the proxied record's TTL (300 s). Then `curl -sI https://testnet-forge.dashhq.org/` shows `server: GitHub.com`.
- GitHub keeps the custom domain and its certificate in the repository's Pages settings (`dash-forge` for mainnet, `dash-forge-testnet-site` for testnet). If its certificate lapsed while DNS pointed away, it reissues one, which can take a while. Until then, browsers show a certificate error.
- Visitors' storage is unaffected either way: the origin never changes.

## 5. Retire Pages

Retire Pages once mainnet has served from Workers for 7 days, including at least one deploy whose `workers` job passed, with no rollback.

1. **`pages.yml`:**
   - Drop `actions/configure-pages`, `actions/upload-pages-artifact` and the `deploy` job (`actions/deploy-pages`).
   - Upload the site (with the kept chunks) as a plain artifact for the `workers` job.
   - Move the live-site check and the beacon count into the `workers` job.
   - Keep the `attest` job and the workflow's file name: `dg verify-app` looks up attestations by workflow (`pages.yml`), so renaming it would break verification of every build.
2. **`pages-testnet.yml`:** keep pushing to `dash-forge-testnet-site`'s `gh-pages`, which holds the kept chunks. Delete its `CNAME` there, and remove the "Check the live site" wait for the Pages build.
3. **Settings:**
   - In both repositories' Pages settings, remove the custom domain and turn Pages off.
   - Delete the `github-pages` environment.
   - Update [hosting.md](../hosting.md) (the opening paragraph, "What GitHub Pages serves") and this file.
4. **After this, rolling back** means turning Pages back on and running `pages.yml`, which takes longer than minutes.

Clean up: delete the scratch Worker `forge-web-scratch` (workers.dev) used for the 2026-11-30 tests.
