#!/usr/bin/env bash
# Offline tests for mirror.sh: a local bare repository stands in for the Forge remote.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export FORGE_NETWORK=testnet DASH_FORGE_KEY=unused
passed=0
# A stub dg answers `dg auth status --json` from $root/status (budget and balance in credits).
mkdir -p "$root/bin"
cat >"$root/bin/dg" <<SH
#!/bin/sh
cat "$root/status"
SH
chmod +x "$root/bin/dg"
export PATH="$root/bin:$PATH"
ok_status='{"budgetRemainingCredits": 5000000000, "balanceCredits": 40000000000}'
printf '%s\n' "$ok_status" >"$root/status"

commit() { git -C "$1" commit -q --allow-empty -m "$2"; }
# mirror.sh, then replicate.sh whatever mirror.sh did (as the workflow runs them); fails if either does.
run_mirror() {
    local rc=0
    rm -rf "$root/state"
    (cd "$root/github" && FORGE_REMOTE="$root/forge.git" GITHUB_OUTPUT="$root/out" STATE_DIR="$root/state" \
        bash "$here/mirror.sh") >"$root/log" 2>&1 || rc=$?
    STATE_DIR="$root/state" bash "$here/replicate.sh" >>"$root/log" 2>&1 || rc=$?
    return "$rc"
}
expect() {
    local want=$1 name=$2 got=0
    : >"$root/out"
    run_mirror || got=$?
    if { [ "$want" = ok ] && [ "$got" != 0 ]; } || { [ "$want" = fail ] && [ "$got" = 0 ]; }; then
        echo "FAIL: $name (exit $got)"
        cat "$root/log"
        exit 1
    fi
    passed=$((passed + 1))
}
forge_ref() { git -C "$root/forge.git" rev-parse -q --verify "$1" || true; }
diverged() {
    grep -qx "diverged=true" "$root/out" || { echo "FAIL: diverged=true expected"; exit 1; }
    grep -qx "pushed=true" "$root/out" && { echo "FAIL: a divergence must push nothing"; exit 1; }
    return 0
}
check() { [ "$1" = "$2" ] || { echo "FAIL: $3: got '$1', want '$2'"; cat "$root/log"; exit 1; }; }

git init -q -b master "$root/github"
commit "$root/github" one
git -C "$root/github" tag v1
git -C "$root/github" tag -a v1-annotated -m annotated
git init -q --bare "$root/forge.git"

expect ok "first sync"
check "$(forge_ref refs/heads/master)" "$(git -C "$root/github" rev-parse master)" "master after the first sync"
check "$(forge_ref refs/tags/v1-annotated)" "$(git -C "$root/github" rev-parse v1-annotated)" "annotated tag object"
grep -qx "pushed=true" "$root/out" || { echo "FAIL: pushed=true expected"; exit 1; }

expect ok "nothing to do"
grep -qx "pushed=false" "$root/out" || { echo "FAIL: a second run must push nothing"; exit 1; }

commit "$root/github" two
git -C "$root/github" tag v2
git -C "$root/github" checkout -q -b stale HEAD~1
git -C "$root/github" update-ref refs/remotes/origin/master master
expect ok "GitHub ahead, with a stale checkout"
check "$(forge_ref refs/heads/master)" "$(git -C "$root/github" rev-parse master)" "fast-forward from origin/master"
check "$(forge_ref refs/tags/v2)" "$(git -C "$root/github" rev-parse v2)" "new tag"
git -C "$root/github" checkout -q master
git -C "$root/github" update-ref -d refs/remotes/origin/master

git clone -q "$root/forge.git" "$root/other"
commit "$root/other" forge-only
git -C "$root/other" push -q origin master
before=$(forge_ref refs/heads/master)
commit "$root/github" three
expect fail "Forge-only commit on master"
diverged
check "$(forge_ref refs/heads/master)" "$before" "a diverged master is left alone"
git -C "$root/forge.git" update-ref refs/heads/master "$(git -C "$root/github" rev-parse master~1)"

git -C "$root/forge.git" update-ref refs/tags/forge-tag "$(git -C "$root/github" rev-parse master~1)"
expect fail "tag only on Forge"
diverged
git -C "$root/forge.git" update-ref -d refs/tags/forge-tag

git -C "$root/forge.git" update-ref refs/tags/v1 "$(git -C "$root/github" rev-parse master~1)"
expect fail "tag moved on Forge"
diverged
check "$(forge_ref refs/tags/v1)" "$(git -C "$root/github" rev-parse master~1)" "a moved tag is left alone"
git -C "$root/forge.git" update-ref refs/tags/v1 "$(git -C "$root/github" rev-parse v1)"

git -C "$root/forge.git" update-ref refs/heads/feature "$(git -C "$root/github" rev-parse master~1)"
expect fail "branch only on Forge"
diverged
git -C "$root/forge.git" update-ref -d refs/heads/feature

expect ok "recovered"
check "$(forge_ref refs/heads/master)" "$(git -C "$root/github" rev-parse master)" "master after recovery"

# DRY_RUN compares and pushes nothing.
commit "$root/github" four
before=$(forge_ref refs/heads/master)
DRY_RUN=1 expect ok "dry run"
grep -qx "pushed=false" "$root/out" || { echo "FAIL: a dry run must push nothing"; exit 1; }
check "$(forge_ref refs/heads/master)" "$before" "a dry run leaves Forge alone"

# The key's budget or the identity's balance cannot pay for a push: nothing is pushed.
commit "$root/github" broke
before=$(forge_ref refs/heads/master)
echo '{"budgetRemainingCredits": 320000000, "balanceCredits": 40000000000}' >"$root/status"
expect fail "key budget spent"
check "$(forge_ref refs/heads/master)" "$before" "a spent key pushes nothing"
grep -qx "budget=spent" "$root/out" || { echo "FAIL: budget=spent expected"; exit 1; }
grep -qx "pushed=true" "$root/out" && { echo "FAIL: a spent key must push nothing"; exit 1; }
echo '{"budgetRemainingCredits": null, "balanceCredits": 100000000}' >"$root/status"
expect fail "identity balance spent"
grep -qx "budget=spent" "$root/out" || { echo "FAIL: budget=spent expected for a low balance"; exit 1; }
echo '{"budgetCredits": 50000000000, "budgetRemainingCredits": null, "balanceCredits": 40000000000}' >"$root/status"
expect fail "a budget that did not read"
grep -qx "pushed=true" "$root/out" && { echo "FAIL: an unread budget must push nothing"; exit 1; }
echo '{"budgetRemainingCredits": null, "balanceCredits": 40000000000}' >"$root/status"
expect ok "a key with no budget pays from the balance"
check "$(forge_ref refs/heads/master)" "$(git -C "$root/github" rev-parse master)" "pushed with a key that has no budget"
printf '%s\n' "$ok_status" >"$root/status"

# Replication. A stub kubo serves pin/ls from $root/pins and dag/export as `CAR:<cid>`; the
# Forge stand-in's pre-receive hook "pins" $root/pins-add (as the helper's storage would) and
# exits $HOOK_RC; the pin command confirms each CAR unless its CID is $FAIL_CID.
cat >"$root/kubo.py" <<'PY'
import http.server, json, sys, urllib.parse
pins = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == "/api/v0/pin/ls":
            body = json.dumps({"Keys": {c: {"Type": "recursive"} for c in open(pins).read().split()}}).encode()
        elif u.path == "/api/v0/dag/export":
            body = ("CAR:" + urllib.parse.parse_qs(u.query)["arg"][0]).encode()
        else:
            self.send_response(404); self.end_headers(); return
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    # Gateway stand-in for audit.sh: serves /ipfs/<cid> for the CIDs in $root/pins.
    def do_GET(self):
        cid = self.path.rsplit("/", 1)[-1]
        ok = self.path.startswith("/ipfs/") and cid in open(pins).read().split()
        self.send_response(206 if ok else 404); self.send_header("Content-Length", "1" if ok else "0"); self.end_headers()
        if ok: self.wfile.write(b"x")
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[2], "w").write(str(s.server_port))
s.serve_forever()
PY
CID_PRE=bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi
CID_A=bafybeiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
CID_B=bafybeibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
CID_C=bafybeicccccccccccccccccccccccccccccccccccccccccccccccccccc
CID_D=bafybeidddddddddddddddddddddddddddddddddddddddddddddddddddd
CID_E=bafybeieeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
CID_F=bafybeiffffffffffffffffffffffffffffffffffffffffffffffffffff
CID_RAW=bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
CID_GONE=bafybeigggggggggggggggggggggggggggggggggggggggggggggggggggg
CID_V0=QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG
echo "$CID_PRE" >"$root/pins"
: >"$root/pins-add"
python3 "$root/kubo.py" "$root/pins" "$root/port" &
kubo_pid=$!
disown "$kubo_pid"
trap 'kill "$kubo_pid" 2>/dev/null; rm -rf "$root"' EXIT
for _ in $(seq 1 50); do [ -s "$root/port" ] && break; sleep 0.1; done
cat >"$root/forge.git/hooks/pre-receive" <<SH
#!/bin/sh
cat "$root/pins-add" >>"$root/pins"
[ -z "\${HOOK_MSG:-}" ] || echo "\$HOOK_MSG" >&2
exit \${HOOK_RC:-0}
SH
cat >"$root/forge.git/hooks/update" <<'SH'
#!/bin/sh
[ "$1" != "${REJECT_REF:-}" ]
SH
chmod +x "$root/forge.git/hooks/pre-receive" "$root/forge.git/hooks/update"
cat >"$root/pin.sh" <<'SH'
#!/bin/sh
[ -z "${DASH_FORGE_KEY:-}" ] || { echo "the pin command must not see DASH_FORGE_KEY"; exit 1; }
car=$(cat)
if [ -z "$car" ]; then
    [ -n "${NOT_READY:-}" ] || echo ready
    exit 0
fi
cid=${car#CAR:}
echo "$cid" >>"$ROOT/received"
[ "$cid" != "${FAIL_CID:-}" ] || exit 1
printf 'confirmed\t%s\n' "$cid"
SH
chmod +x "$root/pin.sh"
port=$(cat "$root/port")
export KUBO_API="http://127.0.0.1:$port" PIN_CMD="bash $root/pin.sh" ROOT="$root" CAR_DIR="$root/cars"

commit "$root/github" not-ready
before=$(forge_ref refs/heads/master)
NOT_READY=1 expect fail "IPFS host not ready"
check "$(forge_ref refs/heads/master)" "$before" "nothing is pushed while the IPFS host is not ready"
grep -qx "pushed=true" "$root/out" && { echo "FAIL: no push without a ready IPFS host"; exit 1; }

# SEC-H13b: PIN_CMD executes directly without shell evaluation (metacharacters do not run).
PIN_CMD="$root/pin.sh; touch $root/pwned" expect fail "PIN_CMD metacharacter injection refused"
[ ! -e "$root/pwned" ] || { echo "FAIL: PIN_CMD evaluated shell metacharacters"; exit 1; }
PIN_CMD="echo \$(touch $root/pwned)" expect fail "PIN_CMD command substitution not evaluated"
[ ! -e "$root/pwned" ] || { echo "FAIL: PIN_CMD evaluated command substitution"; exit 1; }

printf '%s\n%s\n' "$CID_A" "$CID_B" >"$root/pins-add"
PIN_CMD="$root/pin.sh" expect ok "replicates what the push pinned (direct executable PIN_CMD)"
check "$(sort "$root/received" | tr '\n' ' ')" "$CID_A $CID_B " "replicated CIDs (not the pin from before)"
[ ! -e "$root/cars" ] || { echo "FAIL: CAR_DIR must be removed after a full replication"; exit 1; }

commit "$root/github" five
: >"$root/received"
printf '%s\n' "$CID_C" >"$root/pins-add"
HOOK_RC=1 HOOK_MSG="dash: error: push stopped: this key's budget is too low [E402]" \
    expect fail "a failed push still replicates what it pinned"
check "$(cat "$root/received")" "$CID_C" "replicated after a failed push"
grep -qx "pushed=true" "$root/out" || { echo "FAIL: an attempted push sets pushed=true"; exit 1; }
[ -e "$root/state/unmoved" ] || { echo "FAIL: a refused push that moved no ref must leave 'unmoved'"; exit 1; }
grep -qx "budget=spent" "$root/out" || { echo "FAIL: an E402 refusal sets budget=spent"; exit 1; }
grep -q "Rotate DASH_FORGE_KEY" "$root/log" || { echo "FAIL: testnet budget message should name DASH_FORGE_KEY, not hardcoded FORGE_MAINNET_KEY"; cat "$root/log"; exit 1; }
grep -q "FORGE_MAINNET_KEY" "$root/log" && { echo "FAIL: testnet budget message leaked FORGE_MAINNET_KEY"; cat "$root/log"; exit 1; }

git -C "$root/github" tag v3
: >"$root/received" "$root/pins-add"
REJECT_REF=refs/tags/v3 expect fail "a push that moved some refs"
check "$(forge_ref refs/heads/master)" "$(git -C "$root/github" rev-parse master)" "master landed"
[ ! -e "$root/state/unmoved" ] || { echo "FAIL: a push that moved a ref must not leave 'unmoved'"; exit 1; }
grep -qx "budget=spent" "$root/out" && { echo "FAIL: budget=spent without E402"; exit 1; }
expect ok "the rejected tag goes on the next run"
commit "$root/github" six

: >"$root/received"
printf '%s\n%s\n%s\n' "$CID_D" "$CID_E" "$CID_F" >"$root/pins-add"
FAIL_CID="$CID_E" expect fail "one CID not confirmed"
check "$(sort "$root/received" | tr '\n' ' ')" "$CID_D $CID_E $CID_F " "every CID is tried"
check "$(ls "$root/cars")" "$CID_E.car" "only the unconfirmed CAR is kept"

# SEC-H13b: replicate.sh rejects path-traversal and malformed CIDs without writing outside CAR_DIR.
rm -rf "$root/cars" "$root/escape.car"
commit "$root/github" traversal
: >"$root/received"
printf '../escape\n-flag\n*\n' >"$root/pins-add"
expect fail "replicate.sh refuses path-traversal and malformed CIDs"
[ ! -e "$root/escape.car" ] || { echo "FAIL: replicate.sh wrote outside CAR_DIR via path traversal"; exit 1; }
[ ! -e "$root/cars/-flag.car" ] || { echo "FAIL: replicate.sh wrote flag-like CID"; exit 1; }
check "$(cat "$root/received")" "" "no malformed CID was sent to PIN_CMD"
printf '%s\n' "$CID_PRE" "$CID_A" "$CID_B" "$CID_C" "$CID_D" "$CID_E" "$CID_F" >"$root/pins"

# audit.sh: a pack is held on Platform, by a recorded https copy, or by a CID the gateway serves.
audit() {
    local want=$1 name=$2 got=0
    FORGE_REMOTE=dash://o/r STATUS_JSON="$root/status.json" DURABLE_GATEWAY="http://127.0.0.1:$port" \
        bash "$here/audit.sh" >"$root/log" 2>&1 || got=$?
    if { [ "$want" = ok ] && [ "$got" != 0 ]; } || { [ "$want" = fail ] && [ "$got" = 0 ]; }; then
        echo "FAIL: audit: $name (exit $got)"
        cat "$root/log"
        exit 1
    fi
    passed=$((passed + 1))
}
pack() { printf '{"packHash":"%s","mirrors":[%s]}' "$1" "$2"; }
gw() { printf '{"uri":"https://dweb.example/ipfs/%s","scheme":"https","ok":%s}' "$1" "$2"; }
# The stub gateway serves "x" for every CID in $root/pins; a multi-block pack must hash to it.
x=$(printf x | sha256sum | cut -c1-64)
printf '%s\n%s\n' "$CID_RAW" "$CID_V0" >>"$root/pins"
cat >"$root/status.json" <<JSON
{"packs":[
 $(pack aaaa '{"uri":"platform://x","scheme":"platform","ok":true}'),
 $(pack bbbb '{"uri":"https://r2.example/p","scheme":"https","ok":true}'),
 $(pack cccc "$(gw "$CID_RAW" false)"),
 $(pack "$x" "$(gw "$CID_GONE" false),$(gw "$CID_B" false)"),
 $(pack "$x" "$(gw "$CID_V0" false)"),
 $(pack gggg "$(gw "$CID_GONE" false)"), $(pack gggg '{"uri":"https://r2.example/g","scheme":"https","ok":true}'),
 {"packHash":"hhhh","mirrors":[$(gw "$CID_GONE" false)],"packMirror":{"serving":{"uri":"https://m.example/h"}}}
]}
JSON
audit ok "every pack held (including CIDv0 and CIDv1 raw)"
echo '{"packCount":0,"packs":[]}' >"$root/status.json"
audit fail "no manifests read is not a pass"
cat >"$root/status.json" <<JSON
{"packs":[$(pack eeee "$(gw "$CID_GONE" true)"), $(pack ffff '{"uri":"platform://x","scheme":"platform","ok":false}'),
 $(pack iiii "$(gw "$CID_B" false)")]}
JSON
audit fail "a public gateway's cache, a broken Platform copy and a partial pack do not count"
for h in eeee ffff iiii; do
    grep -q "missing: $h" "$root/log" || { echo "FAIL: audit must name missing pack $h"; cat "$root/log"; exit 1; }
done

# SEC-H13b: audit.sh rejects invalid/glob/traversal CIDs from untrusted manifests.
cat >"$root/status.json" <<JSON
{"packs":[
 $(pack jjjj "$(gw '*' false),$(gw '../../etc/passwd' false),$(gw '-flag' false)"),
 $(pack kkkk '{"uri":"http://127.0.0.1:'"$port"'/ipfs/bafkr-invalid","scheme":"https","ok":true}')
]}
JSON
audit fail "audit rejects malformed, glob, and traversal CIDs"
grep -q "ignoring invalid CID" "$root/log" || { echo "FAIL: audit did not warn on invalid CID"; cat "$root/log"; exit 1; }
for h in jjjj kkkk; do
    grep -q "missing: $h" "$root/log" || { echo "FAIL: audit must treat invalid-CID pack $h as missing"; cat "$root/log"; exit 1; }
done

# SEC-H13b: ci-import.sh validates CIDs, passes --, and bounds concurrent routing provide.
mkdir -p "$root/ci-bin" "$root/ci-track"
cat >"$root/ci-bin/docker" <<'SH'
#!/usr/bin/env bash
case "$1" in
cp)
    exit 0
    ;;
exec)
    shift # exec
    shift # forge-ipfs
    case "$1" in
    rm) exit 0 ;;
    ipfs)
        shift
        case "$1" in
        id) exit 0 ;;
        dag)
            printf '%s\n' "$FAKE_IMPORT_OUT"
            ;;
        pin)
            printf '%s\n' "$*" >>"$CI_LOG/pin"
            ;;
        routing)
            # Track active concurrent routing provide workers to assert bounded concurrency.
            f="$CI_TRACK/active.$$"
            : >"$f"
            active=$(find "$CI_TRACK" -name 'active.*' | wc -l | tr -d ' ')
            printf '%s\n' "$active" >>"$CI_LOG/concurrency"
            sleep 0.1
            rm -f "$f"
            printf '%s\n' "$*" >>"$CI_LOG/provide"
            ;;
        esac
        ;;
    esac
    ;;
esac
SH
chmod +x "$root/ci-bin/docker"
mkdir -p "$root/ci-log"
# Preflight empty stdin -> ready.
out=$(PATH="$root/ci-bin:$PATH" CI_LOG="$root/ci-log" CI_TRACK="$root/ci-track" sh "$here/ci-import.sh" </dev/null)
check "$out" "ready" "ci-import.sh preflight"
passed=$((passed + 1))

# 8 valid CIDs: all confirmed with `--`, detached routing provide bounded to <= 4 concurrent jobs.
import_lines=""
for c in "$CID_A" "$CID_B" "$CID_C" "$CID_D" "$CID_E" "$CID_F" "$CID_RAW" "$CID_V0"; do
    import_lines="${import_lines}$(printf 'Pinned root\t%s\tsuccess\n' "$c")"$'\n'
done
out=$(printf 'CAR' | PATH="$root/ci-bin:$PATH" CI_LOG="$root/ci-log" CI_TRACK="$root/ci-track" \
    FAKE_IMPORT_OUT="$import_lines" sh "$here/ci-import.sh")
check "$(printf '%s\n' "$out" | grep -c '^confirmed	')" "8" "ci-import.sh confirmed 8 CIDs"
grep -q -- "-- $CID_A" "$root/ci-log/pin" || { echo "FAIL: ci-import.sh must pass -- before CID in pin ls"; exit 1; }
# Wait for the detached backgrounded xargs pool to finish all 8 provides.
waited=0
while [ ! -f "$root/ci-log/provide" ] || [ "$(wc -l <"$root/ci-log/provide" | tr -d ' ')" -lt 8 ]; do
    waited=$((waited + 1))
    [ "$waited" -le 50 ] || { echo "FAIL: detached ci-import.sh routing provide timed out"; exit 1; }
    sleep 0.1
done
grep -q -- "-- $CID_A" "$root/ci-log/provide" || { echo "FAIL: ci-import.sh must pass -- before CID in routing provide"; exit 1; }
check "$(wc -l <"$root/ci-log/provide" | tr -d ' ')" "8" "ci-import.sh provided all 8 CIDs"
max_conc=$(sort -n "$root/ci-log/concurrency" | tail -n 1)
[ "$max_conc" -le 4 ] || { echo "FAIL: ci-import.sh concurrency exceeded 4 (saw $max_conc)"; exit 1; }
passed=$((passed + 1))

# Invalid CID in dag import output is refused and never reaches pin ls or routing provide.
: >"$root/ci-log/pin"
: >"$root/ci-log/provide"
bad_import=$(printf 'Pinned root\t../evil\tsuccess\n')
if printf 'CAR' | PATH="$root/ci-bin:$PATH" CI_LOG="$root/ci-log" CI_TRACK="$root/ci-track" \
    FAKE_IMPORT_OUT="$bad_import" sh "$here/ci-import.sh" >/dev/null 2>&1; then
    echo "FAIL: ci-import.sh accepted invalid CID"
    exit 1
fi
[ ! -s "$root/ci-log/pin" ] || { echo "FAIL: ci-import.sh ran pin ls on invalid CID"; exit 1; }
[ ! -s "$root/ci-log/provide" ] || { echo "FAIL: ci-import.sh ran routing provide on invalid CID"; exit 1; }
passed=$((passed + 1))

echo "forge-sync: $passed cases passed"
