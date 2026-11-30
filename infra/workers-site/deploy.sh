#!/usr/bin/env bash
# Deploys a static export to Cloudflare Workers static assets (docs/hosting.md, "Cloudflare Workers").
#
#   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… infra/workers-site/deploy.sh <site-dir> <mainnet|testnet>
#
# <site-dir> is what GitHub Pages served: the export plus the previous builds' chunks. Pages-only
# files (CNAME, .nojekyll, .deploys/) are left out, and so is any file over the 25 MiB a Workers
# asset may be (an older build's whole wasm, from before it was split). wrangler comes from
# package-lock.json, installed without install scripts.
set -euo pipefail
src="${1:?site dir}"
env="${2:?mainnet or testnet}"
case "$env" in mainnet | testnet) ;; *) echo "unknown environment $env" >&2; exit 2 ;; esac
here="$(cd "$(dirname "$0")" && pwd)"
test -s "$src/forge-manifest.json" || { echo "$src has no forge-manifest.json" >&2; exit 1; }
rm -rf "$here/site"
mkdir "$here/site"
cp -R "$src/." "$here/site/"
rm -rf "$here/site/.git" "$here/site/.deploys" "$here/site/CNAME" "$here/site/.nojekyll" "$here/site/_headers" "$here/site/_redirects"
big="$(find "$here/site" -type f -size +25M)"
if [ -n "$big" ]; then
  while IFS= read -r f; do
    echo "::warning title=Not deployed to Workers::${f#"$here/site/"} is over 25 MiB"
    rm -f "$f"
  done <<< "$big"
fi
npm ci --prefix "$here" --ignore-scripts --no-audit --no-fund
WRANGLER_SEND_METRICS=false "$here/node_modules/.bin/wrangler" deploy --config "$here/wrangler.jsonc" --env "$env"
