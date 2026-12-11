#!/usr/bin/env bash
# run.sh — Dash Forge CLI end-to-end suite driver.
#
# Runs every scenario against a LIVE network on the suite's reserved OWNER-owned repo (config.sh;
# created on the first run): devnet sakura by default (RC2 contracts; DASH_FORGE_DEVNET_NAME picks
# another devnet), or Dash testnet with DASH_FORGE_NETWORK=testnet. Testnet is production: it runs with fresh
# per-network identities only (config.sh refuses the July-era pool and the DEPLOYER role) and mints
# from the QA testnet funding wallet. config.sh also refuses testnet unless E2E_LIVE_TARGET=1: the
# suite writes permanent documents to the live registration (QA-14). Prints a
# PASS/FAIL/SKIP/DROP/N/A matrix and exits non-zero if ANY scenario FAILs.
#
# A scenario SKIPs only when a check flaked on every retry or a prerequisite is missing; more than
# E2E_MAX_SKIPS (default 1) fails the run: too few verdicts to count as a pass (QA-V-04). Scenarios
# the harness DROPS for a missing local service (11, 13 and 30 need the local S3 store) are counted
# apart, against E2E_MAX_INFRA_DROPS (default 3), so a runner without `make infra-up` does not use
# up the flake budget. N/A is a scenario that does not apply on this network yet: it called
# na_scenario (lib.sh), which exits 3 and leaves a marker; listed, not counted. An exit 3 without the
# marker is a FAIL.
#
# Usage:
#   bash e2e/cli/run.sh                 # run the full default set (= `full`)
#   bash e2e/cli/run.sh core            # the nightly's core set (CORE below)
#   bash e2e/cli/run.sh 01 04 06        # run a subset (by leading number)
#   bash e2e/cli/run.sh --list core     # print what a selection runs, and run nothing
#   RUN_ID=my-tag bash e2e/cli/run.sh   # pin the run-id (branch namespace)
#   E2E_TIMEOUT=300 bash e2e/cli/run.sh # per-command timeout (seconds)
#   E2E_SCENARIO_TIMEOUT=900 …          # per-scenario timeout (seconds)
#   E2E_SUITE_BUDGET=2400 …             # whole-suite budget incl. cleanup (seconds)
#   E2E_ATTEMPTS=3 E2E_RETRY_PAUSE=20 … # flake retries per command, base pause
#   E2E_MAX_SKIPS=1 …                   # flake SKIPs tolerated before the run fails (default 1)
#   E2E_MAX_INFRA_DROPS=3 …             # scenarios dropped for missing local infra tolerated (default 3)
#   E2E_LIVE_TARGET=1 DASH_FORGE_NETWORK=testnet …  # production testnet (see config.sh for the rules)
#   E2E_NO_CLEANUP=1 bash e2e/cli/run.sh# leave test branches on the remote
#
# Exit: 0 = no FAIL, at most E2E_MAX_SKIPS SKIPs and at most E2E_MAX_INFRA_DROPS drops; 1 otherwise.
# Scenario exit codes: 0 PASS, 1 FAIL, 2 SKIP, 3 N/A (only with the na_scenario marker).

set -uo pipefail
HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SCENARIOS=(
  "01-round-trip"
  "02-non-ff"
  "03-ref-delete"
  "04-revoked-writer-push"
  "05-non-member-push"
  "06-third-party-verify"
  "07-depth-and-filter"
  "09-issue-lifecycle"
  "10-pr-from-fork"
  "11-release-asset"
  "12-star-unstar"
  "13-init-push"
  "14-auth-limited-key"
  "15-private-repo"
  "16-private-burn-repair"
  "17-ref-force-back-and-pr-base"
  "18-repo-settings"
  "19-private-collab"
  "20-config-storage-ux"
  "21-review-round-trip"
  "22-issue-parity"
  "23-request-budgets"
  "24-fresh-home-network"
  "25-sealed-key-push"
  "26-anonymous-reads"
  "27-watch-topics-milestones"
  "30-release-yank-keeps-assets"
  "31-import-merged-and-hashed"
  "32-import-failed-push-reports-landed"
  "33-browse-index-published-and-reindex"
  "34-import-phased-merged-prs"
  "35-ci-runner-report"
  "36-history-index"
  "37-forge-runner"
  "38-members-key-reader"
  "39-members-only-discussion"
  "40-environments"
)

# The nightly's core set: at least one scenario per area (push and fetch, consensus-refused
# writes, issues, a PR, a private repo, members-only content, a release asset, auth keys, a new
# user, request budgets), about 22 minutes on testnet. The rest of the full set runs once a week
# (nightly.yml): the slowest scenarios (10, 21, 18, 16, 19) and the deeper checks of areas the
# core already covers.
CORE=(01 02 04 05 06 09 11 12 13 14 15 17 20 23 24 26 35 38 40)

# 31-34 read GitHub (gh or GH_TOKEN) and create a repo per run; 32 and 33 also need a
# test-hooks git-remote-dash. 36 mints its own identity and creates two repos. 37 runs
# forge-runner with act and Docker. They run when named (`run.sh 31 32 33 34 36 37`), not in
# the full set.
NOT_IN_FULL=(31 32 33 34 36 37)

LIST_ONLY=0
if [[ "${1:-}" == "--list" ]]; then LIST_ONLY=1; shift; fi

# No argument is `full`. Otherwise `core`, `full`, or scenarios by leading number or substring.
[[ $# -gt 0 ]] || set -- full
wants=()
for want in "$@"; do
  case "$want" in
    core) wants+=("${CORE[@]}");;
    full)
      for s in "${SCENARIOS[@]}"; do
        [[ " ${NOT_IN_FULL[*]} " == *" ${s%%-*} "* ]] || wants+=("${s%%-*}")
      done;;
    *) wants+=("$want");;
  esac
done
filtered=()
for s in "${SCENARIOS[@]}"; do
  for want in "${wants[@]}"; do
    if [[ "$s" == "$want"* || "$s" == *"$want"* ]]; then filtered+=("$s"); break; fi
  done
done
SCENARIOS=(${filtered[@]+"${filtered[@]}"})
[[ ${#SCENARIOS[@]} -gt 0 ]] || { echo "run.sh: no scenario matches: $*" >&2; exit 1; }

if [[ $LIST_ONLY -eq 1 ]]; then
  printf '%s\n' "${SCENARIOS[@]}"
  exit 0
fi

# shellcheck source=lib.sh
source "${HARNESS_DIR}/lib.sh"

# run.sh owns a single shared workroot + run-id + cleanup for the whole suite.
harness_init
export RUN_ID WORKROOT BIN_DIR PATH DG
export HARNESS_SHARED=1

# The shared forge-v2 test repo: created (resumably, ~0.001 DASH) on the first run.
harness_ensure_repo "$E2E_REPO_NAME" || { log "${C_RED}fatal:${C_RST} could not create/resolve ${E2E_REMOTE}"; exit 1; }
# The setup's own dg --json output (the create above), checked like a scenario's.
SETUP_JSON_OK=1
check_json_outputs || SETUP_JSON_OK=0

# 11, 13 and 30 store on local RustFS (infra/docker-compose.yml). A runner without it does not
# start them (each would only fail slowly).
# They are not run, but they are counted as drops below, against E2E_MAX_INFRA_DROPS (a run without
# the service must not pass silently on the scenarios that did run, QA-V-04).
NO_INFRA=()
if ! curl -fsS -m 3 -o /dev/null "http://127.0.0.1:9000/health/ready" 2>/dev/null; then
  kept=()
  for s in "${SCENARIOS[@]}"; do
    if [[ "$s" == 11-* || "$s" == 13-* || "$s" == 30-* ]]; then NO_INFRA+=("$s"); else kept+=("$s"); fi
  done
  [[ ${#NO_INFRA[@]} -gt 0 ]] && info "the local S3 store (RustFS) is not up: not running ${NO_INFRA[*]} (make infra-up to include them); they count as infra drops"
  SCENARIOS=("${kept[@]}")
fi

declare -a NAMES RESULTS
FAILED=0; PASSED=0; SKIPPED=0; NA=0; DROPPED=0
for s in ${NO_INFRA[@]+"${NO_INFRA[@]}"}; do
  NAMES+=("$s  (not run: the local S3 store is down)"); RESULTS+=("DROP"); DROPPED=$((DROPPED+1))
done
if [[ $SETUP_JSON_OK -eq 0 ]]; then
  NAMES+=("suite setup: dg --json output matches docs/schemas"); RESULTS+=("FAIL"); FAILED=$((FAILED+1))
fi

printf '\n%s########  Dash Forge CLI e2e — run %s  ########%s\n' "${C_DIM}" "${RUN_ID}" "${C_RST}" >&2
printf '%snetwork: %s%s   repo: %s%s\n' "${C_DIM}" "${DASH_FORGE_NETWORK}" "${DASH_FORGE_DEVNET_NAME:+ ${DASH_FORGE_DEVNET_NAME}}" "${E2E_REMOTE}" "${C_RST}" >&2

# Every command inside a scenario is already bounded by E2E_TIMEOUT. On top of that each
# scenario is bounded (a scenario is a dozen commands plus retries), and the whole suite
# has a budget, cleanup included: a scenario never gets more time than the budget has
# left, and once it is spent the remaining scenarios are recorded as not run. So the
# matrix, the cleanup and the exit code always happen inside the CI step's timeout,
# however slow testnet is.
: "${E2E_SCENARIO_TIMEOUT:=900}"
: "${E2E_SUITE_BUDGET:=2400}"
SUITE_START=$SECONDS
CLEANUP_RESERVE=420  # cleanup: ls-remote + one batched delete push, E2E_TIMEOUT each

# Killing a scenario does not kill the command it was running: each command's timeout(1)
# is its own process group. Record every command's group and reap them all after a
# scenario ends, so an overrunning push cannot keep writing while the next scenario — or
# cleanup — runs.
export E2E_PGID_FILE="${WORKROOT}/command-pgids"
: >"$E2E_PGID_FILE"
TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"
[[ -n "$TIMEOUT_BIN" ]] || { log "${C_RED}fatal:${C_RST} no timeout(1) on PATH"; exit 1; }
reap_commands() {
  local pgid
  [[ -f "$E2E_PGID_FILE" ]] || return 0
  while read -r pgid; do
    kill -KILL -- "-${pgid}" 2>/dev/null || true
  done <"$E2E_PGID_FILE"
  : >"$E2E_PGID_FILE"
}

for s in "${SCENARIOS[@]}"; do
  NAMES+=("$s")
  left=$((E2E_SUITE_BUDGET - (SECONDS - SUITE_START) - CLEANUP_RESERVE))
  if [[ $left -lt 60 ]]; then
    printf '%sFAIL%s  %s  — not run: the %ss suite budget is spent\n' "${C_RED}" "${C_RST}" "$s" "${E2E_SUITE_BUDGET}" >&2
    RESULTS+=("FAIL"); FAILED=$((FAILED+1))
    continue
  fi
  limit=$(( left < E2E_SCENARIO_TIMEOUT ? left : E2E_SCENARIO_TIMEOUT ))
  script="${HARNESS_DIR}/scenarios/${s}.sh"
  printf '\n%s┌─ scenario %s ─────────────────────────────────%s\n' "${C_DIM}" "$s" "${C_RST}" >&2
  started=$SECONDS
  # na_scenario (lib.sh) leaves this marker: only then is an exit 3 an N/A
  E2E_NA_MARKER="${WORKROOT}/na-marker-${s}"; export E2E_NA_MARKER
  rm -f "$E2E_NA_MARKER"
  "$TIMEOUT_BIN" -k 15 "$limit" bash "$script"
  rc=$?
  reap_commands
  info "scenario ${s}: rc=${rc} in $((SECONDS - started))s"
  case $rc in
    0) RESULTS+=("PASS"); PASSED=$((PASSED+1));;
    2) RESULTS+=("SKIP"); SKIPPED=$((SKIPPED+1));;
    3)
      if [[ -e "$E2E_NA_MARKER" ]]; then
        RESULTS+=("N/A"); NA=$((NA+1))
      else
        printf '%sFAIL%s  %s  — exited 3 without calling na_scenario: not an N/A\n' "${C_RED}" "${C_RST}" "$s" >&2
        RESULTS+=("FAIL"); FAILED=$((FAILED+1))
      fi;;
    124|137)
      printf '%sFAIL%s  %s  — scenario exceeded %ss and was killed\n' "${C_RED}" "${C_RST}" "$s" "$limit" >&2
      RESULTS+=("FAIL"); FAILED=$((FAILED+1));;
    *) RESULTS+=("FAIL"); FAILED=$((FAILED+1));;
  esac
done

# Suite-level cleanup of every registered remote test ref (best effort), bounded by what
# the budget reserved for it: at most one attempt per ref batch, E2E_TIMEOUT each.
if [[ "${E2E_NO_CLEANUP:-0}" != "1" ]]; then
  E2E_ATTEMPTS=1 cleanup_refs
  reap_commands
else
  info "E2E_NO_CLEANUP=1 — leaving test refs on the remote"
fi

# --- matrix ------------------------------------------------------------------
printf '\n%s========  RESULT MATRIX  ========%s\n' "${C_DIM}" "${C_RST}" >&2
for i in "${!NAMES[@]}"; do
  r="${RESULTS[$i]}"
  case "$r" in
    PASS) col="${C_GRN}";; SKIP|DROP|N/A) col="${C_YEL}";; *) col="${C_RED}";;
  esac
  printf '  %s%-6s%s %s\n' "$col" "$r" "${C_RST}" "${NAMES[$i]}" >&2
done
printf '%s---------------------------------%s\n' "${C_DIM}" "${C_RST}" >&2
# The first three fields keep the order nightly.yml greps (passed= skipped= failed=); n/a and dropped come after.
printf '  passed=%d  skipped=%d  failed=%d  n/a=%d  dropped=%d\n' "$PASSED" "$SKIPPED" "$FAILED" "$NA" "$DROPPED" >&2

# Every scenario retries its flakes (E2E_ATTEMPTS each), so a SKIP already means "flaked on
# every attempt" (or a missing prerequisite). One is tolerated as testnet weather; more than
# E2E_MAX_SKIPS (default 1) means the suite did not really run, and it fails rather than passing on
# the scenarios that did (QA-V-04). Scenarios dropped for a missing local service (NO_INFRA) have
# their own ceiling, E2E_MAX_INFRA_DROPS (default 3: 11, 13 and 30).
: "${E2E_MAX_SKIPS:=1}"
: "${E2E_MAX_INFRA_DROPS:=3}"
if [[ "$SKIPPED" -gt "$E2E_MAX_SKIPS" ]]; then
  printf '%sFAIL%s  %d scenarios SKIPPED (limit %d): too few verdicts for this run to count as a pass\n' \
    "${C_RED}" "${C_RST}" "$SKIPPED" "$E2E_MAX_SKIPS" >&2
  exit 1
fi
if [[ "$DROPPED" -gt "$E2E_MAX_INFRA_DROPS" ]]; then
  printf '%sFAIL%s  %d scenarios DROPPED for missing local infrastructure (limit %d): too few verdicts for this run to count as a pass\n' \
    "${C_RED}" "${C_RST}" "$DROPPED" "$E2E_MAX_INFRA_DROPS" >&2
  exit 1
fi

[[ "$FAILED" -eq 0 ]] || exit 1
exit 0
