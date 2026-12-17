#!/usr/bin/env bash
# Deploys a static export to Cloudflare Workers static assets (docs/hosting.md, "Cloudflare Workers").
#
#   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… infra/workers-site/deploy.sh <site-dir> <mainnet|testnet>
#
# <site-dir> is what GitHub Pages served: the export plus the previous builds' chunks. Pages-only
# files (CNAME, .nojekyll, .deploys/, _headers, _redirects) are left out. Files over the 25 MiB
# Workers asset limit fail the deploy if referenced by forge-manifest.json (so an attested build
# is never deployed incomplete); oversized non-manifest files (such as an older kept build's whole
# wasm) are pruned with a warning. wrangler comes from package-lock.json, installed without
# install scripts.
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
node - "$here/site" <<'EOF'
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 25 * 1024 * 1024;
const siteDir = fs.realpathSync(process.argv[2]);
const manifestPath = path.join(siteDir, 'forge-manifest.json');

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  console.error(`::error title=Invalid forge-manifest.json::could not parse forge-manifest.json: ${err.message}`);
  process.exit(1);
}
if (!manifest || typeof manifest !== 'object' || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
  console.error('::error title=Invalid forge-manifest.json::forge-manifest.json has no files object');
  process.exit(1);
}

const manifestKeys = Object.keys(manifest.files).sort();
if (manifestKeys.length === 0) {
  console.error('::error title=Invalid forge-manifest.json::forge-manifest.json lists no files');
  process.exit(1);
}

const errors = [];
const manifestFiles = new Set();

const manifestStat = fs.lstatSync(manifestPath);
if (!manifestStat.isFile()) {
  errors.push('forge-manifest.json is not a regular file');
} else if (manifestStat.size > MAX_BYTES) {
  errors.push(`forge-manifest.json (${manifestStat.size} bytes) exceeds the 25 MiB Workers asset limit`);
}

for (const rawRel of manifestKeys) {
  if (rawRel === '' || rawRel.includes('\0') || path.isAbsolute(rawRel)) {
    errors.push(`${JSON.stringify(rawRel)} is not a valid relative path in forge-manifest.json`);
    continue;
  }
  const full = path.resolve(siteDir, rawRel);
  if (!full.startsWith(`${siteDir}${path.sep}`)) {
    errors.push(`${rawRel} resolves outside the staging directory`);
    continue;
  }
  const normalized = path.relative(siteDir, full).split(path.sep).join('/');
  manifestFiles.add(normalized);

  let st;
  try {
    st = fs.lstatSync(full);
  } catch {
    errors.push(`${normalized} is listed in forge-manifest.json but missing from the staged site`);
    continue;
  }
  if (!st.isFile()) {
    errors.push(`${normalized} is listed in forge-manifest.json but is not a regular file`);
    continue;
  }
  if (st.size > MAX_BYTES) {
    errors.push(`${normalized} (${st.size} bytes) is listed in forge-manifest.json and exceeds the 25 MiB Workers asset limit`);
  }
}

if (errors.length > 0) {
  for (const msg of errors) {
    console.error(`::error title=Workers deploy blocked::${msg}`);
  }
  process.exit(1);
}

const oversizedExtra = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      const { size } = fs.statSync(full);
      if (size > MAX_BYTES) {
        const rel = path.relative(siteDir, full).split(path.sep).join('/');
        if (rel !== 'forge-manifest.json' && !manifestFiles.has(rel)) {
          oversizedExtra.push({ rel, full });
        }
      }
    }
  }
}
walk(siteDir);
oversizedExtra.sort((a, b) => a.rel.localeCompare(b.rel));
for (const { rel, full } of oversizedExtra) {
  console.log(`::warning title=Not deployed to Workers::${rel} is over 25 MiB`);
  fs.unlinkSync(full);
}
EOF
npm ci --prefix "$here" --ignore-scripts --no-audit --no-fund
WRANGLER_SEND_METRICS=false "$here/node_modules/.bin/wrangler" deploy --config "$here/wrangler.jsonc" --env "$env"
