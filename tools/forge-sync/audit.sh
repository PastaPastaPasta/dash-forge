#!/usr/bin/env bash
# Read-only check that every pack the Forge copy names is held by a durable node. Reads the pack
# manifests with `dg storage status` (no key), then counts a pack as held when it is on Platform,
# when a recorded https copy answers, or when the IPFS host's gateway serves one of its CIDs. That
# gateway runs with NoFetch, so it answers only for blocks the host itself holds; a public
# gateway could answer from a cache, so the others dg probes do not count.
#
# Environment:
#   FORGE_REMOTE     dash://<owner>/<repo>                       (required)
#   FORGE_NETWORK    mainnet | testnet                           (required)
#   DURABLE_GATEWAY  the IPFS host's gateway (default: https://ipfs.dashhq.org)
#   STATUS_JSON      read `dg storage status --json` from this file instead (tests)
#
# Writes `missing=<n>` to $GITHUB_OUTPUT once it has checked; a run that could not check (no
# manifests read) fails without it, so it is never taken for a pack loss, nor for a pass.
# A gateway answer shows the pack's first block is on the host; the rest is there because the host
# takes packs only by `ipfs dag import --pin-roots`, which pins the whole DAG or fails.
set -euo pipefail

: "${FORGE_REMOTE:?FORGE_REMOTE is required}" "${FORGE_NETWORK:?FORGE_NETWORK is required}"
DURABLE_GATEWAY=${DURABLE_GATEWAY:-https://ipfs.dashhq.org}
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}
OUTPUT=${GITHUB_OUTPUT:-/dev/null}

say() { printf '%s\n' "$*" | tee -a "$SUMMARY"; }
fail() {
    printf '::error title=Forge sync::%s\n' "$1"
    printf '\n**Failed:** %s\n' "$1" >>"$SUMMARY"
    exit 1
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo=${FORGE_REMOTE#dash://}

if [ -n "${STATUS_JSON:-}" ]; then
    cp "$STATUS_JSON" "$work/status"
else
    dg storage status "$repo" --network "$FORGE_NETWORK" --json </dev/null >"$work/status" ||
        fail "could not read the pack manifests of $FORGE_REMOTE"
fi
# dg reads an unreadable manifest list as empty, and Forge has refs, so it has packs.
jq -e '.packs | type == "array" and length > 0' "$work/status" >/dev/null ||
    fail "could not audit: dg storage status listed no packs for $FORGE_REMOTE"

# One line per pack: hash, whether Platform, the IPFS host or a recorded https copy answered dg's
# probe, then its CIDs (checked again here when none did).
# dg's own probe of the IPFS host's gateway counts; any other gateway does not.
jq -r --arg gw "$DURABLE_GATEWAY/ipfs/" '.packs[] | [
    .packHash,
    (any(.mirrors[]?; .ok == true and (.scheme == "platform" or (.uri | startswith($gw)) or
        (.scheme == "https" and (.uri | contains("/ipfs/") | not))))),
    ([.mirrors[]?.uri | capture("/ipfs/(?<c>[^/?#]+)").c] | unique | join(","))
  ] | @tsv' "$work/status" >"$work/packs"

total=0
missing=()
while IFS=$'\t' read -r hash held cids; do
    total=$((total + 1))
    [ "$held" = true ] && continue
    for cid in ${cids//,/ }; do
        if curl -fsS -o /dev/null -m 60 -r 0-0 "$DURABLE_GATEWAY/ipfs/$cid" 2>/dev/null; then
            held=true
            break
        fi
    done
    [ "$held" = true ] || missing+=("${hash:0:12} (${cids:-no CID})")
done <"$work/packs"

echo "missing=${#missing[@]}" >>"$OUTPUT"
say ""
say "Pack audit: $((total - ${#missing[@]})) of $total pack(s) named on Forge are held by a durable node ($DURABLE_GATEWAY or Platform)."
if [ ${#missing[@]} -gt 0 ]; then
    for m in "${missing[@]}"; do say "- missing: $m"; done
    fail "${#missing[@]} pack(s) Forge names are on no durable node: import their CARs on the IPFS host, or \`dg reseed --from-local\` (tools/forge-sync/README.md)"
fi
