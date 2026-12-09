#!/usr/bin/env bash
# The Mirror Action's main step: materialize the signing key, configure storage, run
# forge-import. Inputs arrive as INPUT_* environment variables already checked by
# validate.sh; paths as FORGE_* variables set by action.yml. Never `set -x` here.
set -euo pipefail

wf_escape() {
    local s=$1
    s=${s//'%'/%25}
    s=${s//$'\r'/%0D}
    s=${s//$'\n'/%0A}
    printf '%s' "$s"
}

die() {
    printf '::error title=Forge mirror::%s\n' "$(wf_escape "$1")"
    exit 1
}

[ -z "${FORGE_BIN_DIR:-}" ] || PATH="$FORGE_BIN_DIR:$PATH"
for bin in forge-import git-remote-dash; do
    command -v "$bin" >/dev/null || die "$bin is not on PATH. With install: 'false', build it and add it to PATH before this step, or let the Action install it (install: 'true' or 'source')."
done

# Start from a clean slate so a failure below cannot leave last run's summary behind.
rm -f "$FORGE_SUMMARY"
mkdir -p "$(dirname "$FORGE_STATE")"

# --- The signing key -------------------------------------------------------------
# DASH_FORGE_KEY is either an inline `dfk1:<network>:<identityId>:<keyId>:<wif>` value
# (passed through) or a bridge identity JSON document (written 0600 to a file, and
# DASH_FORGE_KEY then names that file).
key=${DASH_FORGE_KEY:-}
key=${key#"${key%%[![:space:]]*}"}
key=${key%"${key##*[![:space:]]}"}
[ -n "$key" ] || die "DASH_FORGE_KEY is empty. Add the runner key as a repository secret named DASH_FORGE_KEY and pass it with 'env: DASH_FORGE_KEY: \${{ secrets.DASH_FORGE_KEY }}'. No key yet? Sign in on your computer with 'dg auth login' (your DashPay wallet approves a limited key), then 'dg auth export --new-key --format dfk1 --reveal-secrets -o runner.dfk1' writes a key with a budget of its own for CI (it needs your recovery phrase once): 'gh secret set DASH_FORGE_KEY < runner.dfk1', then delete runner.dfk1. Exporting this computer's key instead ('dg auth export --format dfk1 --reveal-secrets -o - | gh secret set DASH_FORGE_KEY') shares its budget, and renewing it in your wallet disables CI's copy."
case "$key" in
    dfk1:*)
        IFS=: read -r _ _ _ _ wif <<<"$key"
        [ -n "${wif:-}" ] || die "DASH_FORGE_KEY looks like a dfk1: key but is incomplete (expected dfk1:<network>:<identityId>:<keyId>:<wif>)."
        echo "::add-mask::$wif"
        export DASH_FORGE_KEY="$key"
        ;;
    '{'*)
        # An identity file's keys have no budget: cost-cap is per run, so a run anyone can
        # trigger (an issue, a comment, a pull request) could spend the whole balance, run
        # after run. Only an explicit opt-in takes one.
        [ "${INPUT_ALLOW_UNLIMITED_KEY:-false}" = true ] ||
            die "DASH_FORGE_KEY is an identity file, whose keys have no spending budget: every run could spend up to cost-cap, and runs repeat, until the identity's balance is gone. Use a limited runner key instead (sign in on your computer first, e.g. dg auth login <identity file>, then dg auth export --new-key --budget 0.5 --format dfk1 --reveal-secrets -o runner.dfk1; Platform caps what it can ever spend), or set 'allow-unlimited-key: true' on this step to accept the risk."
        jq -e 'type == "object"' >/dev/null 2>&1 <<<"$key" ||
            die "DASH_FORGE_KEY starts with '{' but is not valid JSON. Paste the whole identity file into the secret."
        # Mask every secret-looking string in the file, wherever it is nested.
        while IFS= read -r s; do
            [ -z "$s" ] || echo "::add-mask::$s"
        done < <(jq -r '.. | objects | to_entries[]
            | select(.key | test("wif|privatekey|mnemonic|seed|secret"; "i"))
            | .value | strings' <<<"$key")
        (umask 077 && printf '%s' "$key" >"$FORGE_KEY_FILE")
        export DASH_FORGE_KEY="$FORGE_KEY_FILE"
        ;;
    *) die "DASH_FORGE_KEY must be a dfk1:... runner key or an identity JSON file's contents." ;;
esac
unset key wif

# --- Optional private-repo encryption key ----------------------------------------
# For a private Forge destination, DASH_FORGE_REPO_KEY carries a single-repository
# epoch key (`dfrk1:<repoId>:<epoch>:<64-hex>`). Scoped to that repository only,
# never written to disk, and masked in GitHub Actions logs.
repo_key=${DASH_FORGE_REPO_KEY:-}
repo_key=${repo_key#"${repo_key%%[![:space:]]*}"}
repo_key=${repo_key%"${repo_key##*[![:space:]]}"}
if [ -n "$repo_key" ]; then
    case "$repo_key" in
        dfrk1:*)
            if ! [[ "$repo_key" =~ ^dfrk1:[1-9A-HJ-NP-Za-km-z]{40,44}:[0-9]+:([0-9a-fA-F]{64})$ ]]; then
                die "DASH_FORGE_REPO_KEY is malformed (expected dfrk1:<repoId>:<epoch>:<64-hex>). Export one with 'dg repo keys export <owner>/<repo> --reveal-secrets -o repo.dfrk1'."
            fi
            rk_hex=${BASH_REMATCH[1]}
            echo "::add-mask::$rk_hex"
            export DASH_FORGE_REPO_KEY="$repo_key"
            ;;
        *)
            die "DASH_FORGE_REPO_KEY must start with dfrk1: (expected dfrk1:<repoId>:<epoch>:<64-hex>). Export one with 'dg repo keys export <owner>/<repo> --reveal-secrets -o repo.dfrk1'."
            ;;
    esac
fi
unset repo_key rk_hex

# --- Git configuration for this step only -------------------------------------------
# GIT_CONFIG_COUNT/KEY_n/VALUE_n is git's "command" scope: it reaches git-remote-dash
# through every git forge-import runs, outranks any config on the runner, and does not
# leak into the caller's later steps (unlike `git config --global`).
n=${GIT_CONFIG_COUNT:-0}
gitcfg() {
    export "GIT_CONFIG_KEY_$n=$1" "GIT_CONFIG_VALUE_$n=$2"
    n=$((n + 1))
}
# No cost settings here: forge-import enforces --max-spend on every write itself, and
# hands each push what the cap has left as the helper's hard cap (`dash.confirm=refuse`).

export DASH_FORGE_STORAGE_CONFIG="$FORGE_STORAGE_CONFIG"
rm -f "$DASH_FORGE_STORAGE_CONFIG"
case "$INPUT_STORAGE_KIND" in
    s3)
        if [ -z "${S3_ACCESS_KEY_ID:-}" ] || [ -z "${S3_SECRET_ACCESS_KEY:-}" ]; then
            die "storage-kind s3 needs the S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY secrets in 'env:'."
        fi
        args=(--kind s3 --endpoint "$INPUT_S3_ENDPOINT" --bucket "$INPUT_S3_BUCKET"
            --access-key-id env:S3_ACCESS_KEY_ID --secret-access-key env:S3_SECRET_ACCESS_KEY)
        [ -z "$INPUT_S3_REGION" ] || args+=(--region "$INPUT_S3_REGION")
        [ -z "$INPUT_S3_PUBLIC_URL" ] || args+=(--public-url "$INPUT_S3_PUBLIC_URL")
        [ -z "$INPUT_S3_PREFIX" ] || args+=(--prefix "$INPUT_S3_PREFIX")
        [ "${INPUT_S3_VIRTUAL_HOSTED:-false}" != true ] || args+=(--virtual-hosted)
        ;;
    ipfs-pinning)
        [ -n "${PINNING_TOKEN:-}" ] || die "storage-kind ipfs-pinning needs the PINNING_TOKEN secret in 'env:'."
        args=(--kind ipfs-pinning-service --api "${INPUT_IPFS_API:-http://127.0.0.1:5001}"
            --pinning-endpoint "$INPUT_PINNING_ENDPOINT" --pinning-token env:PINNING_TOKEN)
        ;;
    ipfs-pinata)
        [ -n "${PINATA_JWT:-}" ] || die "storage-kind ipfs-pinata needs the PINATA_JWT secret in 'env:'."
        args=(--kind pinata --pinning-token env:PINATA_JWT)
        ;;
    *) args=() ;;
esac
if [ "${#args[@]}" -ne 0 ]; then
    command -v dg >/dev/null || die "dg is not on PATH (needed to add the storage profile)."
    # Secrets are stored as env: references; the values never touch the disk.
    dg storage add mirror "${args[@]}" >/dev/null
    gitcfg dash.storage mirror
    gitcfg dash.replicas "$INPUT_REPLICAS"
    gitcfg dash.platformFallback false
fi
export GIT_CONFIG_COUNT=$n

# --- GitHub auth and network -------------------------------------------------------
export GH_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-${FORGE_FALLBACK_TOKEN:-}}}"
unset FORGE_FALLBACK_TOKEN
net=(--network "$INPUT_NETWORK")
export DASH_FORGE_NETWORK="$INPUT_NETWORK"
if [ "$INPUT_NETWORK" = devnet ]; then
    net+=(--devnet-name "$INPUT_DEVNET_NAME")
    export DASH_FORGE_DEVNET_NAME="$INPUT_DEVNET_NAME"
fi

cmd=(forge-import "$INPUT_GITHUB_REPO" --repo "$INPUT_REPO" --sync "$INPUT_SYNC"
    --state "$FORGE_STATE" --work-dir "$FORGE_WORK_DIR" --max-spend "$INPUT_COST_CAP"
    --yes --summary-json "$FORGE_SUMMARY" "${net[@]}")
[ "$INPUT_DRY_RUN" = false ] || cmd+=(--dry-run)

# --- The rights acknowledgement ----------------------------------------------------------
# A mirror is permanent on Dash Platform and carries other people's commits, comments and
# logins. i-have-the-rights 'true' acknowledges it. Left empty, the owner of the workflow's
# repository mirroring a repository of their own (the default github-repo) is the
# acknowledgement; a repository of another owner needs the input. forge-import shows the
# licence and warns (the job summary repeats it); a dry run needs no acknowledgement.
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
source_owner=${INPUT_GITHUB_REPO#https://}
source_owner=${source_owner#github.com/}
source_owner=${source_owner%%/*}
rights=false
case "${INPUT_I_HAVE_THE_RIGHTS:-}" in
    true) rights=true ;;
    false) ;;
    *)
        if [ -n "${GITHUB_REPOSITORY_OWNER:-}" ] &&
            [ "$(lower "$source_owner")" = "$(lower "$GITHUB_REPOSITORY_OWNER")" ]; then
            rights=true
            echo "Mirroring $INPUT_GITHUB_REPO, which belongs to $GITHUB_REPOSITORY_OWNER, the owner of this workflow's repository: running this Action is the acknowledgement that you may publish it (input i-have-the-rights)."
        fi
        ;;
esac
if [ "$rights" = true ]; then
    cmd+=(--i-have-the-rights)
elif [ "$INPUT_DRY_RUN" = false ]; then
    if [ "${INPUT_I_HAVE_THE_RIGHTS:-}" = false ]; then
        why="i-have-the-rights is 'false'"
    else
        why="$INPUT_GITHUB_REPO does not belong to ${GITHUB_REPOSITORY_OWNER:-the workflow owner}"
    fi
    die "$why, so this run will not publish it. A mirror publishes its content on Dash Platform permanently: commits (authors' names and emails), and any issues, PRs and comments with their authors' logins. If you may publish $INPUT_GITHUB_REPO, set 'i-have-the-rights: true' on this step."
fi
# The account the licence notice compares the source's owner with.
[ -z "${GITHUB_REPOSITORY_OWNER:-}" ] || export FORGE_IMPORT_ACCOUNT="$GITHUB_REPOSITORY_OWNER"

# Exit codes: 0 ok / dry run, 1 error, 3 cost cap reached, 4 partial (some items skipped;
# the sync state did not advance, so the next run retries them). The Summary step runs
# whatever happens here and explains the outcome.
rc=0
"${cmd[@]}" || rc=$?
case "$rc" in
    0) ;;
    4)
        if [ "${INPUT_FAIL_ON_PARTIAL:-false}" = true ]; then
            echo "forge-import skipped some items (exit 4) and fail-on-partial is true."
            exit 4
        fi
        echo "forge-import skipped some items (exit 4); the next run retries them."
        ;;
    *) exit "$rc" ;;
esac
