#!/bin/sh
# Forced command for the forge-ci SSH key on the IPFS host (tools/forge-sync/README.md):
# read ONE CAR from stdin, import it into the forge-ipfs kubo container and pin its roots,
# printing `confirmed<TAB><cid>` for each root that is pinned. Empty stdin is the workflow's
# preflight and answers `ready`. SSH_ORIGINAL_COMMAND is ignored on purpose.
# Installed as ~pasta/forge-ipfs/ci-import.sh, with this in ~pasta/.ssh/authorized_keys:
#   restrict,command="/home/pasta/forge-ipfs/ci-import.sh" ssh-ed25519 AAAA... forge-ci-github-actions
set -eu
max=$((512 * 1024 * 1024))
umask 077
tmp=$(mktemp /tmp/forge-ci-XXXXXXXX)
cids_file=$(mktemp /tmp/forge-ci-cids-XXXXXXXX)
name="${tmp##*/}.car"
cleanup() {
  rm -f -- "$tmp" "$cids_file"
  docker exec forge-ipfs rm -f -- "/tmp/$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

valid_cid() {
  [ "$(printf '%s\n' "$1" | wc -l | tr -d ' ')" -eq 1 ] &&
    printf '%s\n' "$1" | grep -Eq '^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})$'
}

head -c $((max + 1)) > "$tmp"
size=$(stat -c %s "$tmp")
if [ "$size" -eq 0 ]; then
  docker exec forge-ipfs ipfs id >/dev/null 2>&1 || { echo "kubo is not answering" >&2; exit 3; }
  echo ready
  exit 0
fi
[ "$size" -le "$max" ] || { echo "refused: CAR over 512 MiB" >&2; exit 3; }
docker cp "$tmp" "forge-ipfs:/tmp/$name"
out=$(docker exec forge-ipfs ipfs dag import --pin-roots -- "/tmp/$name")
printf '%s\n' "$out"
printf '%s\n' "$out" | awk -F'\t' '$1 == "Pinned root" && $3 == "success" && $2 != "" {print $2}' >"$cids_file"
while IFS= read -r cid; do
  [ -n "$cid" ] || continue
  valid_cid "$cid" || { echo "refused: invalid CID in ipfs dag import output" >&2; exit 3; }
  docker exec forge-ipfs ipfs pin ls --type=recursive -- "$cid" >/dev/null
  printf 'confirmed\t%s\n' "$cid"
done <"$cids_file"
if [ -s "$cids_file" ]; then
  # Detach so slow DHT provides never push the SSH session past replicate.sh's timeout.
  # Open "$cids_file" on fd 3 synchronously before EXIT cleanup unlinks its path, then
  # dup fd 3 onto stdin on the backgrounded command (POSIX forces bare `&` stdin to /dev/null).
  (
    exec 3<"$cids_file" >/dev/null 2>&1
    # shellcheck disable=SC2016 # $1 is expanded by the inner sh invoked by xargs
    xargs -n 1 -P 4 sh -c 'docker exec forge-ipfs ipfs routing provide -- "$1" >/dev/null 2>&1 || true' sh <&3 3<&- &
  )
fi
