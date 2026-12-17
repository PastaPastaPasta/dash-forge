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

1. **Web Analytics injects nothing on these hosts.** Web Analytics → site `dashhq.org` → Manage site → Advanced options → Add rule: host `testnet-forge.dashhq.org`, path `*`, Exclude. Add the same rule for `forge.dashhq.org`. Without it, Cloudflare inserts its beacon into every page, and `dg verify-app` fails (seen on a test hostname, 2026-11-30).
2. **No other HTML rewriting.** Rocket Loader, Email Address Obfuscation (on for the zone today) and Server Side Excludes stay off for these hosts. A Configuration Rule matching both hostnames can turn each one off.
3. **No zone cache or header rule for `/_next/static/` matches these hosts.** Such a rule would also keep `index.html` under a chunk's name for a year ([hosting.md §9](../hosting.md#9-cloudflare-workers-static-assets)).
4. **A deploy token.** Create a Cloudflare token with only **Account → Workers Scripts → Edit**. Store it as the `CLOUDFLARE_API_TOKEN` secret of the GitHub environment `cloudflare-workers`. Set the repository variable `CLOUDFLARE_ACCOUNT_ID` to the account id. Then run `pages-testnet.yml` and `pages.yml` from master (workflow_dispatch); for `pages.yml`, set `confirm_network` to `mainnet`.
   - In each run, the `workers` job's "Deploy to Cloudflare Workers" step must show `Deployed forge-web-…` and no "Not deployed to Workers" warning.
   - A warning means a kept build still uses the whole wasm. Wait for the next deploy. Testnet's kept builds were all split on 2026-12-04.
5. **Security headers (Response Header Transform Rule).** Add the rule defined in [`infra/workers-site/security-headers-rule.json`](../../infra/workers-site/security-headers-rule.json) to the `dashhq.org` zone's `http_response_headers_transform` phase (Rules → Transform Rules → Modify Response Header). It matches `forge.dashhq.org`, `testnet-forge.dashhq.org`, and the rehearsal hostname `testnet-forge-preview.dashhq.org`, sets the six headers from [hosting.md §7](../hosting.md#7-security-headers) (`Strict-Transport-Security`, `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy: strict-origin`, `Permissions-Policy`), and leaves `Cache-Control` untouched.
   - To add it through the Rulesets API, set `API`, `ZONE`, and `cf` from section 3 with `TOKEN` set to a token that has **Zone → Transform Rules → Edit** (not the DNS/Workers-only token). Fetch the phase entrypoint ruleset, check that no `forge_security_headers` / `Forge security headers` rule is already present, and `POST` the rule so existing `dashhq.org` rules stay intact:

     ```sh
     RESP=$(cf "$API/zones/$ZONE/rulesets/phases/http_response_headers_transform/entrypoint")
     if echo "$RESP" | jq -e '.success' >/dev/null; then
       RULESET_ID=$(echo "$RESP" | jq -r '.result.id')
       if echo "$RESP" | jq -e '.result.rules // [] | any(.ref == "forge_security_headers" or .description == "Forge security headers")' >/dev/null; then
         echo "Forge security headers rule already exists in ruleset $RULESET_ID"
       else
         cf -X POST "$API/zones/$ZONE/rulesets/$RULESET_ID/rules" --data @infra/workers-site/security-headers-rule.json | jq -e .success
       fi
     elif echo "$RESP" | jq -e 'any(.errors[]?; .code == 20217)' >/dev/null; then
       jq -n --slurpfile r infra/workers-site/security-headers-rule.json '{name:"default",kind:"zone",phase:"http_response_headers_transform",rules:$r}' \
         | cf -X POST "$API/zones/$ZONE/rulesets" -d @- | jq -e .success
     else
       echo "$RESP" >&2
       exit 1
     fi
     ```

   - Never use `PUT` on the phase entrypoint without merging existing rules first: `PUT` replaces the whole ruleset.

## 2. Rehearse on a preview hostname (owner OK needed: a zone change)

The Workers are deployed with `workers_dev` and preview URLs off, so nothing shows the real Worker before a hostname points at it. A spare hostname does, and it rehearses the record swap too. Use `testnet-forge-preview.dashhq.org`:

1. Add the Web Analytics exclusion of section 1 for this hostname too.
2. Create `CNAME testnet-forge-preview → pastapastapasta.github.io`, DNS only. This mirrors the real record, so step 3 is the same call the move uses.
3. Swap it to the Worker as in 3.2 (with `HOST=testnet-forge-preview.dashhq.org`, `WORKER=forge-web-testnet`). Then run every check in 3.4 against it except the storage check (which belongs to the real origin), including `node infra/workers-site/check-headers.mjs https://testnet-forge-preview.dashhq.org`.
4. Remove it: run section 5 with this `HOST`, then delete the CNAME and the Analytics rule.

If anything fails here, fix it before the real move: a failure here costs nothing.

## 3. Move testnet

Set these once. The token needs DNS edit on `dashhq.org` and Workers edit on the account. `set -u` makes a missing value stop the commands instead of calling the API with a blank:

```sh
set -u
API=https://api.cloudflare.com/client/v4
ACCOUNT=23c3b2efbaecdd502503aaf5aa3e57a0
ZONE=4ebb3fd5d8da2ec6a8fb87cd1d56cda0   # dashhq.org
TOKEN=...                               # DNS edit + Workers edit
HOST=testnet-forge.dashhq.org
WORKER=forge-web-testnet
cf() { curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$@"; }
```

Run `set +u` when done, or it stays on in that shell.

1. **Before.** The record must still be the Pages CNAME, and the token must work:

   ```sh
   cf "$API/zones/$ZONE/dns_records?name=$HOST" | jq -e '.success and (.result|length==1) and .result[0].type=="CNAME" and .result[0].content=="pastapastapasta.github.io"'
   ```

   Write a storage marker. The script opens the app and lets it store its state, then adds its markers. It prints `servedBy GitHub.com`:

   ```sh
   (cd forge-web && node scripts/storage-survival.mjs write https://$HOST /work/tmp/cutover-$WORKER)
   ```

2. **Swap the record in one call.** This is the call `wrangler deploy` makes for a custom domain, run non-interactively (wrangler 4.163.0, `publishCustomDomains`). It replaces the CNAME with the Worker's proxied record, so the name never stops resolving:

   ```sh
   cf -X PUT "$API/accounts/$ACCOUNT/workers/scripts/$WORKER/domains/records" -d '{
     "override_scope": true, "override_existing_origin": false, "override_existing_dns_record": true,
     "origins": [{"hostname": "'$HOST'", "zone_id": "'$ZONE'"}]}' | jq -e .success
   ```

   - The endpoint isn't in Cloudflare's API reference, which is why section 2 rehearses it.
   - `override_scope: true` makes `origins` the Worker's whole list of custom domains, so never use this call to add a second hostname to a Worker. With one hostname per Worker that is what we want; a leftover preview hostname (section 2) is detached by it.
   - If it fails, it most likely changed nothing: run 3.1's record check again before anything else. The documented route works too. First delete the CNAME (`DELETE $API/zones/$ZONE/dns_records/<id>`), then `PUT $API/accounts/$ACCOUNT/workers/domains` with `{"hostname","service":"'$WORKER'","zone_id","environment":"production"}`. Check `.success` on each, and run them back to back.
   - On that route the name doesn't exist between the two calls. Any resolver that asks in that moment caches the miss for up to **30 minutes**: the zone's SOA negative TTL is 1800 s. If the second call fails, go straight to section 5.
   - Either way, Cloudflare's proxied record answers A and AAAA (the zone has IPv6 on), with the zone's Universal SSL certificate. Resolvers that cached the CNAME keep using Pages for up to 5 minutes (TTL auto, 300 s). Pages still serves the same build meanwhile.

3. **DNS is dual stack.** Ask over DNS-over-HTTPS; the local resolver here is synthetic:

   ```sh
   for t in A AAAA; do curl -s "https://cloudflare-dns.com/dns-query?name=$HOST&type=$t" -H 'accept: application/dns-json' | jq -c '[.Answer[]?.data]'; done
   ```

   Expect Cloudflare addresses for both, and no `pastapastapasta.github.io`. A DoH resolver can also hold the CNAME for up to 5 minutes, so repeat until it's gone.

4. **Verify** (the done criteria). First make sure the checks reach the Worker, not a cached Pages answer: run `resolvectl flush-caches` where available, or wait 5 minutes after step 2. Then:

   ```sh
   H=https://$HOST
   curl -sI $H/ | grep -i '^server:'   # cloudflare, not GitHub.com: anything else means these checks test Pages
   curl -s -o /dev/null -w '%{http_code}\n' $H/4baSDfDa9Bn1uMVTMkqyKHTmKx8ChBiXSQhsWEjN8zNd/hello-forge   # 200
   curl -s -A 'Slackbot-LinkExpanding 1.0' $H/4baSDfDa9Bn1uMVTMkqyKHTmKx8ChBiXSQhsWEjN8zNd/hello-forge | grep -c 'og:image'   # 1: previews unfurl
   curl -s $H/forge-manifest.json | jq -r .commit   # master's head at the last deploy
   curl -s -H 'Accept: text/html' -A 'Mozilla/5.0' $H/ | grep -o -i '<script[^>]*static\.cloudflareinsights\.com' | wc -l   # 0
   dg verify-app $H --signer-workflow PastaPastaPasta/dash-forge/.github/workflows/pages-testnet.yml
   node infra/workers-site/check-headers.mjs $H   # all 6 security headers and non-immutable fallback Cache-Control
   curl -4 -s -o /dev/null -w '%{http_code} %{remote_ip}\n' $H/   # 200 over IPv4
   (cd forge-web && node scripts/storage-survival.mjs read $H /work/tmp/cutover-$WORKER)   # "ok": true, servedBy cloudflare
   ```

   - **Security headers:** [`check-headers.mjs`](../../infra/workers-site/check-headers.mjs) checks `/`, `/nope/x/y/z`, and `/_next/static/chunks/missing-0000.js` against [`security-headers-rule.json`](../../infra/workers-site/security-headers-rule.json) and fails when any required header is missing or mismatched or when an HTML fallback route returns `Cache-Control: immutable` or a `max-age` over 600 s.
   - **IPv6:** if the machine running these checks has no IPv6, run `curl -6 -s -o /dev/null -w '%{http_code} %{remote_ip}\n' $H/` from a host that has IPv6 (a boat.dev sandbox). Expect 200 from a Cloudflare IPv6 address.
   - **Browser:** open a short repo URL, a repo's files, and sign-in, and check that the SDK download view completes.
   - **Next deploy:** run or wait for the next `pages-testnet.yml`. Its `workers` job's "Check the live site serves this build" step must log `live: … serves <sha>`.
   - If a check fails while `server:` says cloudflare, roll back (section 5) and leave mainnet alone. If `server:` says GitHub.com, the check reached Pages: wait and run it again.

## 4. Move mainnet

Do this only after testnet passed every check in 3.4 and served at least one deploy through its `workers` job.

Repeat section 3 with these values:

| | Testnet | Mainnet |
|---|---|---|
| `HOST` | `testnet-forge.dashhq.org` | `forge.dashhq.org` |
| `WORKER` | `forge-web-testnet` | `forge-web-mainnet` |
| Short URL to check | the one in 3.4 | `/forge/dash-forge` |
| `dg verify-app` | `--signer-workflow …/pages-testnet.yml` | no `--signer-workflow` (the default is `pages.yml`) |
| Beacon count | 0 | 0 |
| Where a deploy's live check runs | the `workers` job | the Pages `deploy` job ("Check the live site serves this build"); it polls forge.dashhq.org, so after the move it reads the Worker |

Before mainnet, its `workers` deploy must also carry the previous builds' chunks: the build job's "Keep the previous builds' static chunks" step logs "kept the live build <sha>'s chunks". From 2026-11-20 until the `[slug]` fix in `pages.yml` (2026-12-04), every mainnet deploy dropped them ("not keeping build gen1's chunks: unexpected name"), on Pages too. Until the live-site fetch (2026-12-04), they were also dropped whenever GitHub had evicted the Actions cache since the last deploy.

## 5. Roll back to GitHub Pages (minutes)

Pages kept receiving every deploy, so it serves the current build. Use the same variables as section 3, set for the hostname being rolled back.

1. **Pages can still serve the hostname.** GitHub's certificates expire on **2027-02-18 (mainnet)** and **2027-02-22 (testnet)**. GitHub renews them through DNS, which points away from it after the move, so from mid-January a rollback can show certificate errors until GitHub reissues. Check before rolling back:

   ```sh
   gh api repos/PastaPastaPasta/dash-forge/pages --jq '.cname, .https_certificate.state, .https_certificate.expires_at'               # mainnet
   gh api repos/PastaPastaPasta/dash-forge-testnet-site/pages --jq '.cname, .https_certificate.state, .https_certificate.expires_at'   # testnet
   ```

   Pages should therefore be retired (section 6) before January, or this rollback goes with it.

2. **Remove the custom domain** (exactly one, for this hostname), then **put the CNAME back**, back to back:

   ```sh
   ( set -e
     IDS=$(cf "$API/accounts/$ACCOUNT/workers/domains?hostname=$HOST" | jq -r --arg h "$HOST" '.result[] | select(.hostname == $h) | .id')
     [ "$(printf '%s\n' "$IDS" | grep -c .)" = 1 ] || { echo "expected one custom domain for $HOST, got: $IDS"; exit 1; }
     cf -X DELETE "$API/accounts/$ACCOUNT/workers/domains/$IDS" | jq -e .success
     cf -X POST "$API/zones/$ZONE/dns_records" -d '{"type":"CNAME","name":"'$HOST'","content":"pastapastapasta.github.io","proxied":false,"ttl":1}' | jq -e .success )
   ```

   - Between the two calls the name doesn't exist. As in 3.2, a resolver that asks in that moment can cache the miss for up to 30 minutes. Everyone else is back on Pages within the proxied record's 300 s TTL.
   - Then `curl -sI https://$HOST/ | grep -i '^server:'` shows GitHub.com.

3. Visitors' storage is unaffected either way: the origin never changes.

## 6. Retire Pages

Retire Pages once mainnet has served from Workers for 7 days, including at least one deploy whose `workers` job passed, with no rollback. Do it before January (5.1).

1. **`pages.yml`:**
   - Drop `actions/configure-pages`, `actions/upload-pages-artifact` and the `deploy` job (`actions/deploy-pages`).
   - Upload the site (with the kept chunks) as a plain artifact for the `workers` job.
   - Move the live-site check and the beacon count into the `workers` job.
   - Keep the `attest` job and the workflow's file name: `dg verify-app` looks up attestations by workflow (`pages.yml`), so renaming it would break verification of every build.
2. **`pages-testnet.yml`:** keep pushing to `dash-forge-testnet-site`'s `gh-pages`, which holds the kept chunks. Remove the lines in the push step that write `dest/CNAME` and `dest/.nojekyll`: a `CNAME` deleted only on the branch comes back with the next deploy.
3. **Settings:**
   - In both repositories' Pages settings, remove the custom domain and turn Pages off.
   - Delete the `github-pages` environment.
   - Update [hosting.md](../hosting.md) (the opening paragraph, "What GitHub Pages serves") and this file.
4. **After this, rolling back** means turning Pages back on and running `pages.yml`: longer than minutes.

Clean up: delete the scratch Worker `forge-web-scratch` (workers.dev) used for the 2026-11-30 tests.
