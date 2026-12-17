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
set -euo pipefail

: "${FORGE_REMOTE:?FORGE_REMOTE is required}" "${FORGE_NETWORK:?FORGE_NETWORK is required}"
DURABLE_GATEWAY=${DURABLE_GATEWAY:-https://ipfs.dashhq.org}
SUMMARY=${GITHUB_STEP_SUMMARY:-/dev/null}
OUTPUT=${GITHUB_OUTPUT:-/dev/null}

wf_escape() {
    local s=$1
    s=${s//'%'/%25}
    s=${s//$'\r'/%0D}
    s=${s//$'\n'/%0A}
    printf '%s' "$s"
}
say() { printf '%s\n' "$*" | tee -a "$SUMMARY"; }
fail() {
    printf '::error title=Forge sync::%s\n' "$(wf_escape "$1")"
    printf '\n**Failed:** %s\n' "$1" >>"$SUMMARY"
    exit 1
}

CID_RE='^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})$'
valid_cid() { [[ "$1" =~ $CID_RE ]]; }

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

# One line per pack hash (a pack may have several uploaders' manifests): whether Platform or a
# recorded https copy (its own or a pack mirror) answered dg's probe, whether dg found one of its
# single-block CIDs on the IPFS host, then all its CIDs.
jq -r --arg gw "$DURABLE_GATEWAY/ipfs/" '
  def https_copy: type == "string" and startswith("https://") and (contains("/ipfs/") | not);
  .packs | group_by(.packHash)[] | [
    .[0].packHash,
    (any(.[]; any(.mirrors[]?; .ok == true and (.scheme == "platform" or (.uri | https_copy)))
        or (.packMirror.serving.uri? | https_copy))),
    (any(.[].mirrors[]?; .ok == true and (.uri | startswith($gw + "bafkr")) and ((.uri | ltrimstr($gw) | split("?")[0] | split("#")[0] | split("/")[0]) | test("^b[a-z2-7]{50,}$")))),
    ([.[].mirrors[]?.uri | capture("/ipfs/(?<c>[^/?#]+)").c] | unique | join(","))
  ] | @tsv' "$work/status" >"$work/packs"

# A raw CID (bafkr...) is one block, so the gateway answering at all proves the whole pack is on
# the host. A multi-block pack is read in full and must hash to its packHash: a failed import can
# leave some of its blocks behind, and with NoFetch a missing one cuts the read short.
held_on_host() {
    valid_cid "$2" || return 1
    case "$2" in
    bafkr*) curl -fsS -o /dev/null -m 60 -r 0-0 -- "$DURABLE_GATEWAY/ipfs/$2" 2>/dev/null ;;
    *) [ "$(curl -fsS -m 600 -- "$DURABLE_GATEWAY/ipfs/$2" 2>/dev/null | sha256sum | cut -c1-64)" = "$1" ] ;;
    esac
}

total=0
missing=()
while IFS=$'\t' read -r hash held raw_held cids; do
    total=$((total + 1))
    [ "$held" = true ] || [ "$raw_held" = true ] && continue
    valid_cids=()
    while IFS= read -r cid; do
        [ -n "$cid" ] || continue
        if ! valid_cid "$cid"; then
            printf '::warning title=Forge sync::ignoring invalid CID in pack manifest %s\n' "$(wf_escape "${hash:0:12}")"
            continue
        fi
        valid_cids+=("$cid")
        if held_on_host "$hash" "$cid"; then
            held=true
            break
        fi
    done < <(printf '%s\n' "$cids" | tr ',' '\n')
    if [ "$held" != true ]; then
        if [ ${#valid_cids[@]} -gt 0 ]; then
            missing+=("${hash:0:12} ($(IFS=,; printf '%s' "${valid_cids[*]}"))")
        else
            missing+=("${hash:0:12} (no valid CID)")
        fi
    fi
done <"$work/packs"

echo "missing=${#missing[@]}" >>"$OUTPUT"
say ""
say "Pack audit: $((total - ${#missing[@]})) of $total pack(s) named on Forge are held by a durable node ($DURABLE_GATEWAY or Platform)."
if [ ${#missing[@]} -gt 0 ]; then
    for m in "${missing[@]}"; do say "- missing: $m"; done
    fail "${#missing[@]} pack(s) Forge names are on no durable node: import their CARs on the IPFS host, or \`dg reseed --from-local\` (tools/forge-sync/README.md)"
fi
