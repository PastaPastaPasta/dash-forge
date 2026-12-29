#!/usr/bin/env bash
# Validate the Mirror Action's inputs (passed as INPUT_* environment variables, never
# interpolated into a script), and that the secrets the run needs are there: a source build takes
# minutes, too long to wait to hear that one is missing. Exits non-zero with ::error:: lines naming each bad input.
# Every accepted value is safe to pass as a single quoted argument, and none can start
# an option (no leading '-').
set -euo pipefail

errors=0
wf_escape() {
    local s=$1
    s=${s//'%'/%25}
    s=${s//$'\r'/%0D}
    s=${s//$'\n'/%0A}
    printf '%s' "$s"
}
fail() {
    printf '::error title=Invalid input %s::%s\n' "$(wf_escape "$1")" "$(wf_escape "$2")"
    errors=$((errors + 1))
}
# secret <NAME> <what it is>: the secret reached this step with something in it.
secret() {
    [[ ${!1:-} =~ [^[:space:]] ]] && return 0
    printf '::error title=Missing secret %s::%s\n' "$1" "$(wf_escape "$1 is empty. In this repository's Settings > Secrets and variables > Actions, add a secret named exactly $1 ($2), pass it to this step with 'env: $1: \${{ secrets.$1 }}', and re-run the job.")"
    errors=$((errors + 1))
    return 1
}
# match <input-name> <value> <ERE> <message>
match() {
    [[ $2 =~ $3 ]] || fail "$1" "$4"
}
bool() {
    case "$2" in true | false) ;; *) fail "$1" "must be 'true' or 'false'" ;; esac
}
# Reject private, loopback, link-local, metadata, CGNAT, multicast, reserved, or malformed hosts.
# When allow_private=1 (allow-private-endpoints: true), private IPs and single-label service-container
# hostnames are accepted, while cloud metadata, unspecified/multicast/reserved IPs, non-canonical
# numeric/hex IPs and malformed hostnames stay refused.
valid_url_host() {
    local host=$1 allow_loopback=${2:-0} allow_private=${3:-0}
    host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
    [ -n "$host" ] && [ "${#host}" -le 253 ] || return 1
    [[ "$host" != .* && "$host" != *. && "$host" != *..* ]] || return 1

    local IFS=. labels=() lbl all_num_or_hex=1
    read -r -a labels <<<"$host"
    [ "${#labels[@]}" -ge 1 ] || return 1
    for lbl in "${labels[@]}"; do
        [[ "$lbl" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
        [[ "$lbl" =~ ^([0-9]+|0x[0-9a-f]+)$ ]] || all_num_or_hex=0
    done

    case "$host" in
        metadata | metadata.google.internal) return 1 ;;
    esac

    if [ "$allow_loopback" -eq 1 ] && { [ "$host" = localhost ] || [ "$host" = 127.0.0.1 ]; }; then
        return 0
    fi

    if [ "$allow_private" -ne 1 ]; then
        case "$host" in
            localhost | *.localhost) return 1 ;;
        esac
    fi

    if [[ "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        local a=${labels[0]} b=${labels[1]} c=${labels[2]} d=${labels[3]} o
        for o in "$a" "$b" "$c" "$d"; do
            [[ "$o" =~ ^(0|[1-9][0-9]{0,2})$ ]] || return 1
            [ "$o" -le 255 ] || return 1
        done
        # Always refuse unspecified (0/8), link-local/cloud metadata (169.254/16), and multicast/reserved (224+).
        if [ "$a" -eq 0 ] || [ "$a" -ge 224 ]; then return 1; fi
        if [ "$a" -eq 169 ] && [ "$b" -eq 254 ]; then return 1; fi
        if [ "$allow_private" -ne 1 ]; then
            if [ "$a" -eq 10 ] || [ "$a" -eq 127 ]; then return 1; fi
            if [ "$a" -eq 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ]; then return 1; fi
            if [ "$a" -eq 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ]; then return 1; fi
            if [ "$a" -eq 192 ] && [ "$b" -eq 168 ]; then return 1; fi
            if [ "$a" -eq 192 ] && [ "$b" -eq 0 ] && { [ "$c" -eq 0 ] || [ "$c" -eq 2 ]; }; then return 1; fi
            if [ "$a" -eq 198 ] && { [ "$b" -eq 18 ] || [ "$b" -eq 19 ]; }; then return 1; fi
        fi
        return 0
    fi

    [ "$all_num_or_hex" -eq 0 ] || return 1
    if [ "$allow_private" -ne 1 ]; then
        [ "${#labels[@]}" -ge 2 ] || return 1
        local tld=${labels[${#labels[@]}-1]}
        [[ ! "$tld" =~ ^[0-9]+$ ]] || return 1
    fi
    return 0
}
# An https:// origin with an optional plain path. http:// only for loopback when $3 = loopback.
url() {
    local name=$1 val=$2 allow_loopback=0 allow_private=0
    [ "${3:-}" != loopback ] || allow_loopback=1
    [ "${INPUT_ALLOW_PRIVATE_ENDPOINTS:-false}" != true ] || allow_private=1
    local re='^(https?)://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?(/[A-Za-z0-9._~/-]*)?$'
    if [[ "$val" == *$'\n'* || "$val" == *$'\r'* || ! "$val" =~ $re ]]; then
        fail "$name" "must be an https:// URL (letters, digits and . _ ~ / - only), got an invalid value"
        return 0
    fi
    local scheme=${BASH_REMATCH[1]} host=${BASH_REMATCH[2]} port=${BASH_REMATCH[4]}
    local host_lc
    host_lc=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
    if [ -n "$port" ]; then
        if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$port" -gt 65535 ]; then
            fail "$name" "URL port must be between 1 and 65535"
            return 0
        fi
    fi
    if ! valid_url_host "$host" "$allow_loopback" "$allow_private"; then
        fail "$name" "URL host must be a valid public hostname (set allow-private-endpoints: 'true' for private/service-container hosts; metadata IPs and malformed hosts are always refused)"
        return 0
    fi
    if [ "$scheme" = http ]; then
        # Plain http:// is allowed only for ipfs-api on loopback (or a private/single-label host
        # when allow-private-endpoints is true), never for public hosts.
        if [ "$allow_loopback" -ne 1 ]; then
            fail "$name" "must be an https:// URL (http:// is allowed only for loopback), got an invalid value"
            return 0
        fi
        if [ "$host_lc" != 127.0.0.1 ] && [ "$host_lc" != localhost ]; then
            if [ "$allow_private" -ne 1 ] || valid_url_host "$host" 0 0; then
                fail "$name" "must be an https:// URL (http:// is allowed only for loopback or private/single-label ipfs-api with allow-private-endpoints: true)"
                return 0
            fi
        fi
    fi
}

name='[A-Za-z0-9][A-Za-z0-9._-]{0,99}'
match repo "${INPUT_REPO:-}" "^(dash://)?(${name}/)?${name}\$" \
    "must be dash://<owner>/<name>, <owner>/<name>, or a bare repository name"
match github-repo "${INPUT_GITHUB_REPO:-}" \
    '^((https://)?github\.com/)?[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$' \
    "must be owner/repo, github.com/owner/repo or https://github.com/owner/repo"

# devnet-name has a default (the hosted site's devnet), so it is used, and checked, only for
# network devnet; for the others it is ignored. The step's `devnet-name` output is the value in
# effect ('' unless devnet), for the cache keys and mirror.sh.
devnet_name=''
case "${INPUT_NETWORK:-}" in
    mainnet | testnet) ;;
    devnet)
        devnet_name=${INPUT_DEVNET_NAME:-}
        match devnet-name "$devnet_name" '^[a-z0-9][a-z0-9-]{0,62}$' \
            "is required for network 'devnet' (lowercase letters, digits, '-')"
        ;;
    *) fail network "must be mainnet, testnet or devnet" ;;
esac

item='(code|issues|prs|releases|labels)'
match sync "${INPUT_SYNC:-}" "^${item}(,${item})*\$" \
    "must be a comma list of code,issues,prs,releases,labels (no spaces)"

match cost-cap "${INPUT_COST_CAP:-}" '^[0-9]{1,6}(\.[0-9]{1,8})?$' "must be a DASH amount like 0.05"
if [[ ${INPUT_COST_CAP:-} =~ ^[0-9.]+$ ]] && ! awk -v c="$INPUT_COST_CAP" 'BEGIN { exit !(c > 0) }'; then
    fail cost-cap "must be greater than 0"
fi
match replicas "${INPUT_REPLICAS:-}" '^[1-9]$' "must be a whole number from 1 to 9"
bool dry-run "${INPUT_DRY_RUN:-}"
case "${INPUT_INSTALL:-}" in true | source | false) ;; *) fail install "must be 'true', 'source' or 'false'" ;; esac
case "${INPUT_ATTESTATION:-require}" in require | auto | skip) ;; *) fail attestation "must be 'require', 'auto' or 'skip'" ;; esac
bool allow-private-endpoints "${INPUT_ALLOW_PRIVATE_ENDPOINTS:-false}"
bool build-cache "${INPUT_BUILD_CACHE:-true}"
bool state-cache "${INPUT_STATE_CACHE:-}"
bool fail-on-partial "${INPUT_FAIL_ON_PARTIAL:-false}"
bool allow-unlimited-key "${INPUT_ALLOW_UNLIMITED_KEY:-false}"
# Empty means "decide from who owns the repository" (mirror.sh).
case "${INPUT_I_HAVE_THE_RIGHTS:-}" in '' | true | false) ;; *) fail i-have-the-rights "must be 'true', 'false' or empty" ;; esac
bool s3-virtual-hosted "${INPUT_S3_VIRTUAL_HOSTED:-false}"
if [ "${INPUT_S3_VIRTUAL_HOSTED:-false}" = true ] && [ "${INPUT_STORAGE_KIND:-}" != s3 ]; then
    fail s3-virtual-hosted "applies only to storage-kind s3"
fi
if [ "${INPUT_INSTALL:-}" = true ] && [ -n "${INPUT_VERSION:-}" ]; then
    match version "${INPUT_VERSION:-}" '^v?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$' \
        "must be a release version like 0.1.0, or empty to build from source"
fi

case "${INPUT_STORAGE_KIND:-}" in
    platform) ;;
    s3)
        url s3-endpoint "${INPUT_S3_ENDPOINT:-}"
        match s3-bucket "${INPUT_S3_BUCKET:-}" '^[a-z0-9][a-z0-9.-]{1,62}$' "is required for storage-kind s3 (a bucket name)"
        [ -z "${INPUT_S3_REGION:-}" ] || match s3-region "$INPUT_S3_REGION" '^[A-Za-z0-9][A-Za-z0-9-]{0,31}$' "must be a region name like auto or us-east-1"
        [ -z "${INPUT_S3_PUBLIC_URL:-}" ] || url s3-public-url "$INPUT_S3_PUBLIC_URL"
        [ -z "${INPUT_S3_PREFIX:-}" ] || match s3-prefix "$INPUT_S3_PREFIX" '^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$' "may contain letters, digits and . _ / - only"
        ;;
    ipfs-pinning)
        url pinning-endpoint "${INPUT_PINNING_ENDPOINT:-}"
        url ipfs-api "${INPUT_IPFS_API:-http://127.0.0.1:5001}" loopback
        ;;
    ipfs-pinata) ;;
    *) fail storage-kind "must be platform, s3, ipfs-pinning or ipfs-pinata" ;;
esac

# mirror.sh reads these; only their presence and the key's kind are checked here, never printed.
if secret DASH_FORGE_KEY "the runner key, from forge.dashhq.org/mirror/ or 'dg auth export --new-key --format dfk1'"; then
    key=${DASH_FORGE_KEY#"${DASH_FORGE_KEY%%[![:space:]]*}"}
    case "$key" in
        dfk1:*:*:*:?*) ;;
        '{'*)
            [ "${INPUT_ALLOW_UNLIMITED_KEY:-false}" = true ] ||
                fail DASH_FORGE_KEY "is an identity file, whose keys have no spending budget. Use a limited runner key (forge.dashhq.org/mirror/ makes one), or set 'allow-unlimited-key: true' to accept the risk"
            ;;
        *) fail DASH_FORGE_KEY "must be a whole dfk1:<network>:<identityId>:<keyId>:<wif> runner key or an identity JSON file's contents" ;;
    esac
    unset key
fi
case "${INPUT_STORAGE_KIND:-}" in
    s3)
        secret S3_ACCESS_KEY_ID "the bucket's access key id" || true
        secret S3_SECRET_ACCESS_KEY "the bucket's secret access key" || true
        ;;
    ipfs-pinning) secret PINNING_TOKEN "the pinning service's token" || true ;;
    ipfs-pinata) secret PINATA_JWT "the Pinata JWT" || true ;;
esac

if [ "$errors" -ne 0 ]; then
    echo "The Forge mirror action stopped before doing anything: $errors problem(s)." >&2
    exit 1
fi
[ -z "${GITHUB_OUTPUT:-}" ] || echo "devnet-name=$devnet_name" >>"$GITHUB_OUTPUT"
