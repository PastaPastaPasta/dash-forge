#!/usr/bin/env bash
# Offline checks for the GitLab CI template:
#   1. it validates against GitLab's CI schema (check-jsonschema, when available);
#   2. every script block passes shellcheck (as sh);
#   3. forge-mirror-code, run against a local "GitLab" repository with a stub `git push`,
#      fetches every branch and tag and pushes only refs/heads/* and refs/tags/*, never
#      GitLab's hidden refs or --mirror;
#   4. the rules gate the jobs on FORGE_REPO and FORGE_IMPORT.
# Run: bash integrations/gitlab/test.sh
# Literal $VARS in single quotes below are GitLab rule expressions.
# shellcheck disable=SC2016
set -euo pipefail
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null

here=$(cd "$(dirname "$0")" && pwd)
tpl="$here/dash-forge-mirror.yml"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
fail() {
    echo "FAIL: $*"
    fails=$((fails + 1))
}

python3 -c 'import yaml' 2>/dev/null || { echo "python3 with PyYAML is required"; exit 1; }
# yq <path> <file>: a value of the template, by a /-separated path (list indexes as numbers,
# `[]` for every element of a list), printed one per line.
yq() {
    python3 - "$1" "$2" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[2]))
vals = [doc]
for part in sys.argv[1].split("/"):
    nxt = []
    for v in vals:
        if part == "[]":
            nxt.extend(v)
        elif isinstance(v, list):
            nxt.append(v[int(part)])
        else:
            nxt.append(v.get(part))
    vals = nxt
for v in vals:
    print("" if v is None else v)
PY
}

# 1. Schema.
if command -v check-jsonschema >/dev/null; then
    check-jsonschema --builtin-schema vendor.gitlab-ci "$tpl" >/dev/null || fail "schema"
elif command -v uvx >/dev/null; then
    uvx --quiet --from check-jsonschema check-jsonschema --builtin-schema vendor.gitlab-ci "$tpl" >/dev/null ||
        fail "schema"
else
    echo "skip: schema (no check-jsonschema)"
fi

# 2. shellcheck every script block (GitLab runs them with sh in this image).
for key in .dash-forge/before_script/0 .dash-forge/after_script/0 forge-mirror-code/script/0 forge-import/script/0; do
    yq "$key" "$tpl" >"$tmp/block.sh"
    [ -s "$tmp/block.sh" ] || fail "no script at $key"
    # SC2016: single-quoted refspecs are literal on purpose.
    # SC2153: FORGE_* come from the template's variables block, not the script.
    shellcheck -s sh -e SC2016,SC2153 "$tmp/block.sh" || fail "shellcheck $key"
done

# 3. The code push, against a local upstream with GitLab's hidden refs.
up="$tmp/upstream.git"
git init -q --bare "$up"
work="$tmp/seed"
git init -q -b main "$work"
git -C "$work" -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
git -C "$work" branch feature
git -C "$work" tag v1
git -C "$work" push -q "$up" main feature v1
oid=$(git -C "$work" rev-parse HEAD)
for hidden in refs/merge-requests/1/head refs/pipelines/9 refs/environments/prod/deployments/1 refs/keep-around/$oid; do
    git -C "$up" update-ref "$hidden" "$oid"
done
# The runner's checkout: only the pipeline's branch, as GitLab fetches it.
job="$tmp/job"
git clone -q --depth 1 --branch main "file://$up" "$job"
# A stub git that records `push` and passes everything else to the real git.
mkdir -p "$tmp/bin"
real_git=$(command -v git)
cat >"$tmp/bin/git" <<EOF
#!/bin/sh
for a in "\$@"; do
    if [ "\$a" = push ]; then printf '%s\n' "\$@" >"$tmp/push-args"; exit 0; fi
done
exec "$real_git" "\$@"
EOF
chmod +x "$tmp/bin/git"
yq forge-mirror-code/script/0 "$tpl" >"$tmp/push.sh"
# The job's checkout is shallow (depth 1), as a runner that ignored GIT_DEPTH would leave
# it: the script's fetch of every branch must still work, as is.
[ -f "$job/.git/shallow" ] || fail "the test checkout is not shallow"
(cd "$job" && PATH="$tmp/bin:$PATH" FORGE_REPO=dash://Owner/repo FORGE_PUSH_CAP=0.05 sh "$tmp/push.sh") ||
    fail "the code push script failed"
grep -qx -- '--prune' "$tmp/push-args" || fail "push without --prune"
grep -qx -- 'dash.confirm=refuse' "$tmp/push-args" || fail "push not capped (dash.confirm=refuse)"
grep -qx -- 'dash.costWarnThreshold=0.05' "$tmp/push-args" || fail "push without FORGE_PUSH_CAP"
grep -qx -- '--mirror' "$tmp/push-args" && fail "push uses --mirror"
grep -qx -- '+refs/forge/heads/\*:refs/heads/\*' "$tmp/push-args" || fail "no heads refspec"
grep -qx -- '+refs/tags/\*:refs/tags/\*' "$tmp/push-args" || fail "no tags refspec"
grep -q 'merge-requests\|pipelines\|environments\|keep-around' "$tmp/push-args" && fail "a hidden ref namespace is pushed"
refs=$(git -C "$job" for-each-ref --format='%(refname)' refs/forge/heads refs/tags | tr '\n' ' ')
[ "$refs" = "refs/forge/heads/feature refs/forge/heads/main refs/tags/v1 " ] || fail "fetched refs: $refs"
git -C "$job" for-each-ref --format='%(refname)' | grep -q 'merge-requests\|pipelines' && fail "hidden refs were fetched"

# 4. Rules.
[ "$(yq forge-mirror-code/rules/0/if "$tpl")" = '$FORGE_REPO == ""' ] || fail "code job not gated on FORGE_REPO"
yq forge-import/rules/0/if "$tpl" | grep -q 'FORGE_IMPORT != "true"' || fail "import job not gated on FORGE_IMPORT"
[ "$(yq .dash-forge/variables/GIT_DEPTH "$tpl")" = 0 ] || fail "GIT_DEPTH is not 0"
[ "$(yq .dash-forge/resource_group "$tpl")" = dash-forge-mirror ] || fail "no resource_group"
for src in push schedule web; do
    yq 'forge-mirror-code/rules/[]/if' "$tpl" | grep -q "\"$src\"" || fail "code job lacks the $src rule"
done
for job_name in forge-mirror-code forge-import; do
    yq "$job_name/rules/1/if" "$tpl" | grep -qx '$CI_COMMIT_REF_PROTECTED != "true"' ||
        fail "$job_name runs on unprotected refs"
    [ "$(yq "$job_name/rules/1/when" "$tpl")" = never ] || fail "$job_name protected rule is not never"
done
[ "$(yq 'forge-import/allow_failure/exit_codes/0' "$tpl")" = 4 ] || fail "partial (4) is not a warning"

# 5. before_script: the key must be a file (and dfk1: unless opted in); pins are validated;
# nothing installs without a pinned version; binaries are never cached.
yq '.dash-forge/cache/paths/[]' "$tpl" | grep -q '\.forge/bin' && fail ".forge/bin/ must not be cached"
yq '.dash-forge/after_script/0' "$tpl" | grep -q '\.forge/work' || fail "after_script does not clean .forge/work"
[ "$(yq variables/FORGE_ALLOW_UNLIMITED_KEY "$tpl")" = false ] || fail "FORGE_ALLOW_UNLIMITED_KEY must default to false"

yq .dash-forge/before_script/0 "$tpl" >"$tmp/before.sh"
# Stop the script right after the key checks and the install decision: replace the rest
# with a marker (the lines up to "Network and storage" are what is tested here).
sed '/--- Network and storage/,$d' "$tmp/before.sh" >"$tmp/before-head.sh"
printf '%s\n' 'echo REACHED-END' >>"$tmp/before-head.sh"
mkdir -p "$tmp/fakebin"
for b in git-remote-dash forge-import dg; do printf '#!/bin/sh\necho "%s 0.0.0"\n' "$b" >"$tmp/fakebin/$b"; done
chmod +x "$tmp/fakebin"/*
before() {
    env -i PATH="$tmp/fakebin:/usr/bin:/bin" CI_PROJECT_DIR="$tmp/proj" FORGE_VERSION="" FORGE_SOURCE_REF="" \
        FORGE_SOURCE_REPO="https://github.com/PastaPastaPasta/dash-forge" FORGE_ALLOW_UNLIMITED_KEY="false" \
        "$@" sh "$tmp/before-head.sh" >"$tmp/before.out" 2>&1
}
mkdir -p "$tmp/proj"
secret='{"identityId":"X","identityKeys":[{"privateKeyWif":"cSECRETwif"}]}'
dfk1='dfk1:testnet:X:3:cSECRETwif'
if before DASH_FORGE_KEY="$secret"; then fail "a non-file DASH_FORGE_KEY was accepted"; fi
grep -q 'must be a File variable' "$tmp/before.out" || fail "no File-variable message"
grep -q cSECRET "$tmp/before.out" && fail "the key was printed"
if before DASH_FORGE_KEY="$dfk1"; then fail "an inline dfk1 key was accepted"; fi
grep -q cSECRET "$tmp/before.out" && fail "the dfk1 key was printed"
printf '%s\n' "$dfk1" >"$tmp/key.dfk1"
before DASH_FORGE_KEY="$tmp/key.dfk1" || fail "a dfk1 File variable was refused: $(cat "$tmp/before.out")"
grep -q REACHED-END "$tmp/before.out" || fail "before_script stopped early with a dfk1 key file"
# Unlimited identity JSON file is refused unless FORGE_ALLOW_UNLIMITED_KEY=true.
printf '%s' "$secret" >"$tmp/key.json"
if before DASH_FORGE_KEY="$tmp/key.json"; then fail "an identity JSON file was accepted without FORGE_ALLOW_UNLIMITED_KEY=true"; fi
grep -q 'FORGE_ALLOW_UNLIMITED_KEY' "$tmp/before.out" || fail "no unlimited-key message"
grep -q cSECRET "$tmp/before.out" && fail "the identity key was printed"
before DASH_FORGE_KEY="$tmp/key.json" FORGE_ALLOW_UNLIMITED_KEY=true || fail "identity JSON with opt-in was refused: $(cat "$tmp/before.out")"
grep -q REACHED-END "$tmp/before.out" || fail "before_script stopped early with opt-in identity JSON"
# Strict validation of FORGE_VERSION and FORGE_SOURCE_REF.
before DASH_FORGE_KEY="$tmp/key.dfk1" FORGE_VERSION="0.3.2" || fail "valid FORGE_VERSION 0.3.2 refused"
before DASH_FORGE_KEY="$tmp/key.dfk1" FORGE_VERSION="v0.3.2-rc.1" || fail "valid FORGE_VERSION v0.3.2-rc.1 refused"
for bad_ver in "master" "vv0.3.2" "0.3.2/../../evil" "0.3.2;id" $'0.3.2\nevil'; do
    if before DASH_FORGE_KEY="$tmp/key.dfk1" FORGE_VERSION="$bad_ver"; then fail "bad FORGE_VERSION '$bad_ver' accepted"; fi
done
before DASH_FORGE_KEY="$tmp/key.dfk1" FORGE_SOURCE_REF="0123456789abcdef0123456789abcdef01234567" || fail "valid FORGE_SOURCE_REF refused"
for bad_ref in "master" "0123456" "0123456789ABCDEF0123456789ABCDEF01234567" "0123456789abcdef0123456789abcdef01234567;id" $'0123456789abcdef0123456789abcdef01234567\nevil'; do
    if before DASH_FORGE_KEY="$tmp/key.dfk1" FORGE_SOURCE_REF="$bad_ref"; then fail "bad FORGE_SOURCE_REF '$bad_ref' accepted"; fi
done
# Nothing on PATH and nothing pinned: refuse to install.
rm -rf "$tmp/fakebin"
if before DASH_FORGE_KEY="$tmp/key.dfk1"; then fail "installed with neither FORGE_VERSION nor FORGE_SOURCE_REF"; fi
grep -q 'FORGE_VERSION' "$tmp/before.out" || fail "no pinning message"
# Release download verifies SHA256SUMS directly and refuses a checksum mismatch.
mkdir -p "$tmp/rel/dash-forge-0.3.2-x86_64-unknown-linux-gnu" "$tmp/dlbin"
for b in dg git-remote-dash forge-import; do
    printf '#!/bin/sh\necho "%s 0.3.2"\n' "$b" >"$tmp/rel/dash-forge-0.3.2-x86_64-unknown-linux-gnu/$b"
done
tar -czf "$tmp/rel/dash-forge-0.3.2-x86_64-unknown-linux-gnu.tar.gz" -C "$tmp/rel" dash-forge-0.3.2-x86_64-unknown-linux-gnu
good_sha=$(sha256sum "$tmp/rel/dash-forge-0.3.2-x86_64-unknown-linux-gnu.tar.gz" | awk '{print $1}')
printf '%s  dash-forge-0.3.2-x86_64-unknown-linux-gnu.tar.gz\n' "$good_sha" >"$tmp/rel/SHA256SUMS"
printf '#!/bin/sh\necho x86_64\n' >"$tmp/dlbin/uname"
cat >"$tmp/dlbin/curl" <<EOF
#!/bin/sh
[ -z "\${DASH_FORGE_KEY:-}" ] || { echo "secret leaked to curl" >&2; exit 9; }
out=""
url=""
while [ \$# -gt 0 ]; do
    case "\$1" in
        -o) out=\$2; shift ;;
        https://*) url=\$1 ;;
    esac
    shift
done
case "\$url" in
    */SHA256SUMS) cp "$tmp/rel/SHA256SUMS" "\$out" ;;
    *.tar.gz)
        if [ -n "\${TAMPER:-}" ]; then printf 'tampered' >"\$out"; else cp "$tmp/rel/dash-forge-0.3.2-x86_64-unknown-linux-gnu.tar.gz" "\$out"; fi
        ;;
    *) exit 22 ;;
esac
EOF
chmod +x "$tmp/dlbin/uname" "$tmp/dlbin/curl"
env -i PATH="$tmp/dlbin:/usr/bin:/bin" CI_PROJECT_DIR="$tmp/proj-dl" FORGE_VERSION="0.3.2" FORGE_SOURCE_REF="" \
    FORGE_SOURCE_REPO="https://github.com/PastaPastaPasta/dash-forge" FORGE_ALLOW_UNLIMITED_KEY="false" \
    DASH_FORGE_KEY="$tmp/key.dfk1" sh "$tmp/before-head.sh" >"$tmp/before.out" 2>&1 || fail "verified release install failed: $(cat "$tmp/before.out")"
grep -q REACHED-END "$tmp/before.out" || fail "release install did not complete"
[ -x "$tmp/proj-dl/.forge/bin/dg" ] || fail "release install did not install dg"
if env -i PATH="$tmp/dlbin:/usr/bin:/bin" CI_PROJECT_DIR="$tmp/proj-bad" FORGE_VERSION="0.3.2" FORGE_SOURCE_REF="" \
    FORGE_SOURCE_REPO="https://github.com/PastaPastaPasta/dash-forge" FORGE_ALLOW_UNLIMITED_KEY="false" \
    DASH_FORGE_KEY="$tmp/key.dfk1" TAMPER=1 sh "$tmp/before-head.sh" >"$tmp/before.out" 2>&1; then
    fail "tampered release archive was accepted"
fi
[ ! -e "$tmp/proj-bad/.forge/bin/dg" ] || fail "tampered release installed dg"
# Installers run without secrets, enforce HTTPS+TLS1.2, use mktemp, never fetch raw install.sh, and verify SHA256.
grep -q 'env -u DASH_FORGE_KEY -u GITLAB_TOKEN' "$tmp/before.sh" || fail "an installer sees the secrets"
grep -q -- "--proto '=https'" "$tmp/before.sh" || fail "curl does not enforce --proto '=https'"
grep -q -- '--tlsv1.2' "$tmp/before.sh" || fail "curl does not enforce --tlsv1.2"
grep -q 'sha256sum -c' "$tmp/before.sh" || fail "downloads are not checksummed"
grep -q '/tmp/protoc\.zip' "$tmp/before.sh" && fail "predictable /tmp/protoc.zip path still used"
grep -q 'raw\.githubusercontent\.com' "$tmp/before.sh" && fail "still fetches unverified raw install.sh"
grep -q 'dash.replicas' "$tmp/before.sh" || fail "s3 storage does not set dash.replicas"

if [ "$fails" -ne 0 ]; then
    echo "$fails check(s) failed"
    exit 1
fi
echo "integrations/gitlab/test.sh: all checks passed"
