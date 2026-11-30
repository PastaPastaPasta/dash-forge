#!/usr/bin/env bash
# Deploys a static export to Cloudflare Workers static assets (docs/hosting.md, "Cloudflare Workers").
#
#   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… infra/workers-site/deploy.sh <site-dir> <mainnet|testnet>
#
# <site-dir> is what GitHub Pages served: the export plus the previous builds' chunks. Pages-only
# files (CNAME, .nojekyll, .deploys/) are left out, and so is any file over the 25 MiB a Workers
# asset may be (an older build's whole wasm, from before it was split).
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
while IFS= read -r -d '' f; do
  echo "::warning title=Not deployed to Workers::${f#"$here/site/"} is over 25 MiB"
  rm -f "$f"
done < <(find "$here/site" -type f -size +25M -print0)
cp "$here/_headers" "$here/site/_headers"
npx --yes wrangler@4.163.0 deploy --config "$here/wrangler.jsonc" --env "$env"
