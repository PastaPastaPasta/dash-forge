#!/usr/bin/env bash
# Run `dg ci report` with the arguments resolve.sh wrote (one per line), and publish its result.
# The key comes from DASH_FORGE_KEY (a `dfk1:` runner key from `dg ci runner new`), which dg
# reads itself: it is never put on a command line.
set -uo pipefail
shopt -u patsub_replacement 2>/dev/null || true

wf_escape() { local s="${1//%/%25}"; s="${s//$'\r'/%0D}"; printf '%s' "${s//$'\n'/%0A}"; }
warn_or_fail() {
  if [[ "${FORGE_FAIL_ON_ERROR:-false}" == true ]]; then
    echo "::error title=Dash Forge check not reported::$(wf_escape "$*")"
    exit 1
  fi
  echo "::warning title=Dash Forge check not reported::$(wf_escape "$*")"
  exit 0
}
# A Markdown table cell / summary value: pipes, newlines and raw HTML are escaped.
cell() {
  local s=$1
  s="${s//$'\r'/ }"
  s="${s//$'\n'/ }"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//|/\\|}"
  printf '%s' "$s"
}
# Value inside a Markdown backtick code span: GFM escapes HTML inside backticks, so only
# neutralize newlines, backticks and pipes.
code_cell() {
  local s=$1
  s="${s//$'\r'/ }"
  s="${s//$'\n'/ }"
  s="${s//\`/\'}"
  s="${s//|/\\|}"
  printf '%s' "$s"
}
write_output() {
  local name=$1 val=$2
  if [[ "$val" == *$'\n'* || "$val" == *$'\r'* ]]; then
    local delim
    delim="EOF_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
    while [[ "$val" == *"$delim"* ]]; do
      delim="EOF_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
    done
    printf '%s<<%s\n%s\n%s\n' "$name" "$delim" "$val" "$delim" >>"${GITHUB_OUTPUT:-/dev/null}"
  else
    printf '%s=%s\n' "$name" "$val" >>"${GITHUB_OUTPUT:-/dev/null}"
  fi
}

[[ -z "${FORGE_INSTALL_FAILED:-}" ]] || warn_or_fail "installing dg failed: $FORGE_INSTALL_FAILED"
[[ -n "${DASH_FORGE_KEY:-}" ]] || warn_or_fail "DASH_FORGE_KEY is not set (add the runner key from \`dg ci runner new\` as a secret)"
# GitHub masks the whole secret, not the WIF inside a dfk1: value, should anything print it.
key="${DASH_FORGE_KEY}"
key="${key#"${key%%[![:space:]]*}"}"
key="${key%"${key##*[![:space:]]}"}"
if [[ "$key" == dfk1:* ]]; then
  IFS=: read -r _ _ _ _ wif <<<"$key"
  [[ -z "${wif:-}" || "$wif" == *$'\n'* || "$wif" == *$'\r'* ]] || echo "::add-mask::$wif"
fi
unset key wif
[[ -f "${FORGE_ARGS_FILE:-}" ]] || warn_or_fail "internal: no argument file"
dg="${DG_BIN:-dg}"
command -v "$dg" >/dev/null || warn_or_fail "$dg is not on PATH (install: 'true', or build it before this step)"
command -v jq >/dev/null || warn_or_fail "jq is not on PATH (GitHub's hosted runners have it; install it on a self-hosted one)"

args=()
while IFS= read -r line; do args+=("$line"); done <"$FORGE_ARGS_FILE"
rm -f "$FORGE_ARGS_FILE"

out=$(mktemp)
err=$(mktemp)
trap 'rm -f "$out" "$err"' EXIT
"$dg" "${args[@]}" >"$out" 2>"$err"
rc=$?
# dg's stderr carries warnings (what a private repository's run leaves out, a spent budget):
# show them.
[[ -s "$err" ]] && sed 's/^/dg: /' "$err" >&2
if [[ $rc -ne 0 ]]; then
  msg=$(jq -r '.error | "\(.code): \(.message) — \(.cause // "")"' "$out" 2>/dev/null || true)
  [[ -n "$msg" && "$msg" != "null"* ]] || msg=$(tail -3 "$err" | tr '\n' ' ')
  warn_or_fail "$msg"
fi

doc=$(jq -r '.documentId // empty' "$out" 2>/dev/null) || doc=""
url=$(jq -r '.url // empty' "$out" 2>/dev/null) || url=""
action=$(jq -r '.status // empty' "$out" 2>/dev/null) || action=""
[[ -n "$doc" && -n "$action" && -n "$url" ]] || warn_or_fail "dg reported success but its output could not be read: $(head -c 300 "$out" | tr '\n' ' ')"
for v in "$doc" "$url" "$action"; do
  [[ "$v" != *$'\n'* && "$v" != *$'\r'* ]] || warn_or_fail "dg reported a multiline output field; refusing to publish"
done
write_output document-id "$doc"
write_output url "$url"
write_output action "$action"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### Forge check run $(cell "$action")"
    echo
    echo "| | |"
    echo "|---|---|"
    echo "| Check | $(cell "$(jq -r '.name' "$out")") |"
    echo "| Result | $(cell "$(jq -r '.conclusion // .checkStatus' "$out")") |"
    echo "| Commit | \`$(code_cell "$(jq -r '.headOid' "$out")")\` |"
    echo "| Cost | $(cell "$(jq -r '.cost.dash' "$out")") DASH |"
    echo "| On Forge | $(cell "$url") |"
  } >>"$GITHUB_STEP_SUMMARY"
fi
echo "Forge check run $action: $url"
