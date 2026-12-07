#!/usr/bin/env bash
# One-way mirror of this repository's master branch and tags to its Dash Forge copy.
# GitHub is the source of truth. Run from a full clone of GitHub (all of master's history and
# every tag), with dg and git-remote-dash on PATH. .github/workflows/forge-sync.yml runs it on
# every push to master and every tag.
#
#   1. Compare: list the Forge refs. A Forge ref GitHub does not have, a Forge master that is not
#      an ancestor of GitHub's master, or a Forge tag that names another object is a divergence.
#      Then nothing is pushed, the run fails, and `diverged=true` goes to $GITHUB_OUTPUT. GitHub
#      never overwrites Forge: pushes are never forced.
#   2. Preflight: the key's budget and the identity's balance must cover a push
#      ($FORGE_MIN_BUDGET), or nothing is pushed and `budget=spent` goes to $GITHUB_OUTPUT. With
#      $PIN_CMD set, the IPFS host must answer an empty CAR with `ready`, so a
#      push never lands while its packs have nowhere durable to go.
#   3. Push master (fast-forward only) and the tags Forge lacks, packs to $FORGE_STORAGE. Just
#      before, $STATE_DIR gets the job kubo's pins (`pins-before`) and a `pushed` marker naming
#      the refspecs, for replicate.sh, which copies the new packs to the IPFS host and must run
#      after this script whatever its outcome (the helper writes refs one by one, so even a
#      failed or cancelled push may have moved some).
#      When the push fails, `budget=spent` goes to $GITHUB_OUTPUT if the key's budget or the
#      identity's balance refused it (E402, E401), and $STATE_DIR gets an `unmoved` marker if Forge's refs are provably unchanged, so
#      the workflow does not report packs that Forge never named.
#   4. Verify: list the Forge refs again; they must equal GitHub's.
#
# Environment:
#   FORGE_REMOTE   dash://<owner>/<repo>                 (required)
#   FORGE_NETWORK  mainnet | testnet                     (required)
#   DASH_FORGE_KEY the dfk1: signing key                  (required to push)
#   FORGE_STORAGE  storage profile name for packs         (default: ci-kubo)
#   FORGE_COST_CAP DASH a single push may cost            (default: 0.05)
#   FORGE_MIN_BUDGET DASH the key's budget and the identity's balance must each still hold
#                  before a push (default: 0.01, above a push's ~0.007 estimate; 0: no check)
#   KUBO_API       the job's kubo RPC API                 (default: http://127.0.0.1:5001)
#   PIN_CMD        executable path or whitespace-separated argv that reads one CAR on stdin
#                  and pins it on the IPFS host (executed directly without a shell; empty: no
#                  preflight, and replicate.sh does nothing)
#   FORGE_KEY_NAME secret name shown in rotation hints (default: FORGE_MAINNET_KEY on mainnet,
#                  DASH_FORGE_KEY otherwise)
#   STATE_DIR      where steps 3 and replicate.sh share state (required with PIN_CMD)
#   DRY_RUN=1      compare only
set -euo pipefail

: "${FORGE_REMOTE:?FORGE_REMOTE is required}" "${FORGE_NETWORK:?FORGE_NETWORK is required}"
FORGE_STORAGE=${FORGE_STORAGE:-ci-kubo}
FORGE_COST_CAP=${FORGE_COST_CAP:-0.05}
FORGE_MIN_BUDGET=${FORGE_MIN_BUDGET:-0.01}
KUBO_API=${KUBO_API:-http://127.0.0.1:5001}
PIN_CMD=${PIN_CMD:-}
FORGE_KEY_NAME=${FORGE_KEY_NAME:-$([ "$FORGE_NETWORK" = mainnet ] && echo FORGE_MAINNET_KEY || echo DASH_FORGE_KEY)}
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

# GitHub masks the whole secret, not the WIF inside a dfk1: value, should anything print it.
if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "${DASH_FORGE_KEY:-}" ]; then
    printf '::add-mask::%s\n' "${DASH_FORGE_KEY##*:}"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git remote get-url forge >/dev/null 2>&1 || git remote add forge "$FORGE_REMOTE"
git config remote.forge.url "$FORGE_REMOTE"
git config remote.forge.dashNetwork "$FORGE_NETWORK"
git config dash.network "$FORGE_NETWORK"

gh_master=$(git rev-parse --verify 'refs/remotes/origin/master^{commit}' 2>/dev/null ||
    git rev-parse --verify 'refs/heads/master^{commit}')
git for-each-ref --format='%(objectname) %(refname)' refs/tags >"$work/github-tags"
gh_tag_count=$(wc -l <"$work/github-tags" | tr -d ' ')

# Forge's refs as `sha ref` lines into $1, without HEAD and peeled `^{}` entries.
forge_refs() {
    git ls-remote forge </dev/null >"$work/ls-remote" || fail "could not list the refs of $FORGE_REMOTE"
    awk '$2 != "HEAD" && $2 !~ /\^\{\}$/' "$work/ls-remote" >"$1"
}
# The object `ref` ($2) names in the `sha ref` file $1, or nothing.
lookup() { awk -v r="$2" '$2 == r { print $1; exit }' "$1"; }

say "### Forge sync: $FORGE_REMOTE ($FORGE_NETWORK)"
say ""
say "GitHub master: \`$gh_master\`, $gh_tag_count tags"

forge_refs "$work/forge"
forge_master=$(lookup "$work/forge" refs/heads/master)
problems=()
while read -r sha ref; do
    case "$ref" in
    refs/heads/master)
        if [ "$sha" != "$gh_master" ] &&
            ! { git cat-file -e "$sha^{commit}" 2>/dev/null && git merge-base --is-ancestor "$sha" "$gh_master"; }; then
            problems+=("master on Forge is \`$sha\`, which is not in GitHub's master history (Forge-only commits or a rewrite on GitHub)")
        fi
        ;;
    refs/tags/*)
        theirs=$(lookup "$work/github-tags" "$ref")
        if [ -z "$theirs" ]; then
            problems+=("tag \`${ref#refs/tags/}\` exists only on Forge (\`$sha\`)")
        elif [ "$theirs" != "$sha" ]; then
            problems+=("tag \`${ref#refs/tags/}\` is \`$sha\` on Forge but \`$theirs\` on GitHub")
        fi
        ;;
    *) problems+=("\`$ref\` exists only on Forge (\`$sha\`)") ;;
    esac
done <"$work/forge"

say "Forge master: \`${forge_master:-none}\`, $(awk '$2 ~ /^refs\/tags\//' "$work/forge" | wc -l | tr -d ' ') tags"

if [ ${#problems[@]} -gt 0 ]; then
    echo "diverged=true" >>"$OUTPUT"
    say ""
    say "**Forge has changes GitHub does not.** Nothing was pushed; GitHub never overwrites Forge."
    for p in "${problems[@]}"; do say "- $p"; done
    fail "Forge diverged from GitHub (${#problems[@]} ref(s)); see the job summary"
fi
echo "diverged=false" >>"$OUTPUT"

refspecs=()
[ "$forge_master" = "$gh_master" ] || refspecs+=("$gh_master:refs/heads/master")
while read -r _ ref; do
    [ -n "$(lookup "$work/forge" "$ref")" ] || refspecs+=("$ref:$ref")
done <"$work/github-tags"

if [ ${#refspecs[@]} -eq 0 ]; then
    say ""
    say "Forge already matches GitHub; nothing to push."
    echo "pushed=false" >>"$OUTPUT"
    exit 0
fi

say ""
say "To push: ${refspecs[*]}"
if [ "${DRY_RUN:-}" = 1 ]; then
    echo "pushed=false" >>"$OUTPUT"
    exit 0
fi
: "${DASH_FORGE_KEY:?DASH_FORGE_KEY is required to push}"

# The helper refuses a push the key cannot afford (E402) only once it is running; stop here first,
# loudly, so a spent key never reads as a failed push.
if [ "$FORGE_MIN_BUDGET" != 0 ]; then
    status=$(dg auth status --network "$FORGE_NETWORK" --json </dev/null) ||
        fail "could not read the signing key's budget, so nothing was pushed"
    floor=$(awk -v d="$FORGE_MIN_BUDGET" 'BEGIN { printf "%.0f", d * 1e11 }')
    dash() { awk -v c="$1" 'BEGIN { printf "%.4f", c / 1e11 }'; }
    left=$(jq -r '.budgetRemainingCredits // empty' <<<"$status")
    balance=$(jq -r '.balanceCredits // empty' <<<"$status")
    # A key with a budget whose remainder did not read is not an uncapped key.
    [ -n "$left" ] || [ -z "$(jq -r '.budgetCredits // empty' <<<"$status")" ] ||
        fail "could not read what is left of the signing key's budget, so nothing was pushed"
    short=()
    [ -z "$left" ] || [ "$left" -ge "$floor" ] ||
        short+=("the signing key has $(dash "$left") DASH of budget left: rotate $FORGE_KEY_NAME")
    [ -n "$balance" ] || fail "could not read the identity's balance, so nothing was pushed"
    [ "$balance" -ge "$floor" ] ||
        short+=("the identity has $(dash "$balance") DASH left: top it up")
    if [ ${#short[@]} -gt 0 ]; then
        echo "budget=spent" >>"$OUTPUT"
        say ""
        say "**Nothing was pushed: a push needs up to $FORGE_MIN_BUDGET DASH.**"
        for s in "${short[@]}"; do say "- $s (tools/forge-sync/README.md)"; done
        fail "the push cannot be paid for: ${short[*]}"
    fi
fi

if [ -n "$PIN_CMD" ]; then
    : "${STATE_DIR:?STATE_DIR is required with PIN_CMD}"
    [[ "$PIN_CMD" != *$'\n'* && "$PIN_CMD" != *$'\r'* ]] || fail "PIN_CMD must be a single line"
    pin_cmd=()
    if [ -f "$PIN_CMD" ] && [ -x "$PIN_CMD" ]; then
        pin_cmd=("$PIN_CMD")
    else
        IFS=$' \t' read -r -a pin_cmd <<<"$PIN_CMD"
    fi
    [ "${#pin_cmd[@]}" -gt 0 ] || fail "PIN_CMD is empty"
    [[ "${pin_cmd[0]}" != -* ]] || fail "PIN_CMD must not start with '-'"
    ready=$(env -u DASH_FORGE_KEY -- "${pin_cmd[@]}" </dev/null 2>&1) || true
    [ "$ready" = ready ] || fail "the IPFS host is not ready to take packs, so nothing was pushed: $ready"
    mkdir -p "$STATE_DIR"
    curl -fsS -m 60 -X POST "$KUBO_API/api/v0/pin/ls?type=recursive&quiet=true" |
        jq -r '.Keys // {} | keys[]' | sort >"$STATE_DIR/pins-before" ||
        fail "could not list the job's kubo pins"
    printf '%s\n' "${refspecs[@]}" >"$STATE_DIR/pushed"
fi
echo "pushed=true" >>"$OUTPUT"

# Never forced (no leading +): git and the helper refuse anything but a fast-forward of master
# and a tag that is new, should Forge have moved since the comparison above.
if ! git -c dash.storage="$FORGE_STORAGE" -c dash.confirm=refuse -c dash.costWarnThreshold="$FORGE_COST_CAP" \
    push forge "${refspecs[@]}" </dev/null 2>&1 | tee "$work/push.log"; then
    if grep -qE '\[E40[12]\]' "$work/push.log"; then
        echo "budget=spent" >>"$OUTPUT"
        say ""
        say "**The signing key's budget is spent.** Rotate $FORGE_KEY_NAME (tools/forge-sync/README.md)."
    fi
    # Only a push that moved no ref may say nothing landed; an unreadable Forge counts as moved.
    if [ -d "${STATE_DIR:-/nonexistent}" ] && git ls-remote forge </dev/null >"$work/ls-after" 2>/dev/null &&
        [ "$(awk '$2 != "HEAD" && $2 !~ /\^\{\}$/' "$work/ls-after" | sort)" = "$(sort "$work/forge")" ]; then
        touch "$STATE_DIR/unmoved"
        say "No ref on Forge moved."
    fi
    fail "git push to Forge failed (the log above has the helper's error); replication still runs"
fi

forge_refs "$work/after"
after_master=$(lookup "$work/after" refs/heads/master)
[ "$after_master" = "$gh_master" ] ||
    fail "after the push Forge master is ${after_master:-missing}, not $gh_master"
while read -r sha ref; do
    got=$(lookup "$work/after" "$ref")
    [ "$got" = "$sha" ] || fail "after the push Forge ${ref#refs/} is ${got:-missing}, not $sha"
done <"$work/github-tags"
say ""
say "Forge now matches GitHub: master \`$gh_master\`, $gh_tag_count tags."
