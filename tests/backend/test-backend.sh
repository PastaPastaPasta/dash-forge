#!/bin/sh
# shellcheck disable=SC2016,SC2034 # checks are single-quoted strings that check() evals
# Tests for backend.sh's generated files, settings and token handling (Linux; no containers
# start: every run uses --no-start). With Docker available, the Caddyfile is also validated.
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SCRIPT="$ROOT/backend.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
D="$WORK/backend"
fails=0

ok() { printf 'ok   %s\n' "$1"; }
bad() {
    printf 'FAIL %s\n' "$1"
    fails=$((fails + 1))
}
check() {
    if eval "$2"; then ok "$1"; else bad "$1"; fi
}
run() { sh "$SCRIPT" --no-start --dir "$D" "$@" >"$WORK/out" 2>"$WORK/err"; }
mode() { stat -c %a "$1"; }
token() { sed -n "s/^$1=//p" "$D/secrets.env"; }

run
check "first run writes every file" '[ -f "$D/compose.yaml" ] && [ -f "$D/Caddyfile" ] && [ -x "$D/init.d/001-forge.sh" ] && [ -f "$D/settings.env" ]'
check "secrets.env is 0600" '[ "$(mode "$D/secrets.env")" = 600 ]'
check "forge-auth is 0600" '[ "$(mode "$D/forge-auth")" = 600 ]'
check "directory is 0700" '[ "$(mode "$D")" = 700 ]'
owner1=$(token OWNER_TOKEN)
forge1=$(token FORGE_TOKEN)
check "tokens are 48 hex characters" 'printf "%s\n%s\n" "$owner1" "$forge1" | grep -cE "^[0-9a-f]{48}$" | grep -qx 2'
check "forge-auth holds the bearer header value" '[ "$(cat "$D/forge-auth")" = "Bearer $forge1" ]'
check "no token in the output" '! grep -qF "$forge1" "$WORK/out" "$WORK/err" && ! grep -qF "$owner1" "$WORK/out" "$WORK/err"'
check "no token in the generated config" '! grep -qrF "$forge1" "$D/compose.yaml" "$D/Caddyfile" "$D/init.d"'
check "init script is valid sh" 'sh -n "$D/init.d/001-forge.sh"'
check "both default web apps are allowed" 'grep -q "header Origin https://forge.dashhq.org" "$D/Caddyfile" && grep -q "header Origin https://testnet-forge.dashhq.org" "$D/Caddyfile"'
check "only the six Forge RPC calls pass" 'grep -q "path /api/v0/add /api/v0/pin/add /api/v0/pin/ls /api/v0/pin/rm /api/v0/id /api/v0/version" "$D/Caddyfile"'
check "kubo listens on loopback only" 'grep -q "Addresses.API /ip4/127.0.0.1/tcp/5101" "$D/init.d/001-forge.sh" && grep -q "Addresses.Gateway /ip4/127.0.0.1/tcp/8180" "$D/init.d/001-forge.sh"'
check "swarm is dual stack with WSS" 'grep -q "/ip6/::/tcp/4001/tls/sni/\*.libp2p.direct/ws" "$D/init.d/001-forge.sh" && grep -q "/ip4/0.0.0.0/udp/4001/quic-v1" "$D/init.d/001-forge.sh"'
check "gateway serves only local content" 'grep -q "Gateway.NoFetch true" "$D/init.d/001-forge.sh"'
check "plain-http ports refuse public clients" '[ "$(grep -c "@outside not remote_ip 127.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 ::1/128 fc00::/7 fe80::/10" "$D/Caddyfile")" = 2 ]'
check "images are pinned by digest" '[ "$(grep -c "image: .*@sha256:" "$D/compose.yaml")" = 2 ]'

run
check "a re-run keeps both tokens" '[ "$(token OWNER_TOKEN)" = "$owner1" ] && [ "$(token FORGE_TOKEN)" = "$forge1" ]'

run --rotate-token
check "--rotate-token replaces only the Forge token" '[ "$(token OWNER_TOKEN)" = "$owner1" ] && [ "$(token FORGE_TOKEN)" != "$forge1" ]'
check "rotated forge-auth matches" '[ "$(cat "$D/forge-auth")" = "Bearer $(token FORGE_TOKEN)" ]'

run --domain ipfs.forge-test.net --email ops@forge-test.net --origin https://forge.example.org --api-port 5002 --swarm-port 4002 --listen local
check "domain gets its own site block" 'grep -q "^ipfs.forge-test.net {" "$D/Caddyfile"'
check "email reaches Caddy" 'grep -q "email ops@forge-test.net" "$D/Caddyfile"'
check "extra origin is allowed by Caddy and kubo" 'grep -q "header Origin https://forge.example.org" "$D/Caddyfile" && grep -q "https://forge.example.org" "$D/init.d/001-forge.sh"'
check "--listen local binds loopback" 'grep -q "bind 127.0.0.1 \[::1\]" "$D/Caddyfile" && ! grep -q "remote_ip" "$D/Caddyfile"'
check "new ports are used" 'grep -q "^http://:5002 {" "$D/Caddyfile" && grep -q "/tcp/4002" "$D/init.d/001-forge.sh"'

run
check "a re-run without options keeps the saved settings" 'grep -q "^ipfs.forge-test.net {" "$D/Caddyfile" && grep -q "^http://:5002 {" "$D/Caddyfile" && grep -q "^LISTEN=local$" "$D/settings.env"'

run --domain none --listen all --origin none
check "--domain none removes the site" '! grep -q "forge-test.net {" "$D/Caddyfile"'
check "--listen all drops the bind" '! grep -q "bind 127.0.0.1" "$D/Caddyfile"'
check "--origin none forgets the extra origins" '! grep -q "forge.example.org" "$D/Caddyfile" && grep -q "^ORIGINS=$" "$D/settings.env" && grep -q "header Origin https://forge.dashhq.org" "$D/Caddyfile"'

mkdir -p "$WORK/shared" && : >"$WORK/shared/unrelated"
if sh "$SCRIPT" --no-start --dir "$WORK/shared" >/dev/null 2>&1; then bad "refuses a directory with other files"; else ok "refuses a directory with other files"; fi
mkdir -p "$WORK/linked" && ln -s /etc/passwd "$WORK/linked/forge-auth" && : >"$WORK/linked/settings.env"
if sh "$SCRIPT" --no-start --dir "$WORK/linked" >/dev/null 2>&1; then bad "refuses to write through a symlink"; else ok "refuses to write through a symlink"; fi
mkdir -p "$WORK/linked-initd" && ln -s /tmp "$WORK/linked-initd/init.d" && : >"$WORK/linked-initd/settings.env"
if sh "$SCRIPT" --no-start --dir "$WORK/linked-initd" >/dev/null 2>&1; then bad "refuses symlink init.d"; else ok "refuses symlink init.d"; fi
mkdir -p "$WORK/linked-initsh/init.d" && ln -s /etc/passwd "$WORK/linked-initsh/init.d/001-forge.sh" && : >"$WORK/linked-initsh/settings.env"
if sh "$SCRIPT" --no-start --dir "$WORK/linked-initsh" >/dev/null 2>&1; then bad "refuses symlink init.d/001-forge.sh"; else ok "refuses symlink init.d/001-forge.sh"; fi
ln -s "$WORK/linked-dir-target" "$WORK/linked-dir"
if sh "$SCRIPT" --no-start --dir "$WORK/linked-dir" >/dev/null 2>&1; then bad "refuses symlink dir"; else ok "refuses symlink dir"; fi
mkdir -p "$WORK/extra-init/init.d" && : >"$WORK/extra-init/settings.env" && : >"$WORK/extra-init/init.d/002-evil.sh"
if sh "$SCRIPT" --no-start --dir "$WORK/extra-init" >/dev/null 2>&1; then bad "refuses unexpected file in init.d"; else ok "refuses unexpected file in init.d"; fi

# SEC-H12: --origin glob expansion is rejected immediately and settings.env ORIGINS cannot glob.
mkdir -p "$WORK/globcwd" && : >"$WORK/globcwd/sentinel-file"
if (cd "$WORK/globcwd" && sh "$SCRIPT" --no-start --dir "$WORK/globtest" --origin '*') >"$WORK/out" 2>"$WORK/err"; then
    bad "refuses --origin '*'"
else
    check "refuses --origin '*' without globbing" 'grep -qF "not *" "$WORK/err" && ! grep -qF "sentinel-file" "$WORK/err"'
fi
mkdir -p "$WORK/globsettings"
printf 'ORIGINS=*\nAPI_PORT=5001\nGATEWAY_PORT=8080\nSWARM_PORT=4001\nLISTEN=all\n' >"$WORK/globsettings/settings.env"
if (cd "$WORK/globcwd" && sh "$SCRIPT" --no-start --dir "$WORK/globsettings") >"$WORK/out" 2>"$WORK/err"; then
    bad "refuses ORIGINS=* from settings.env"
else
    check "refuses ORIGINS=* from settings.env without globbing" 'grep -qF "not *" "$WORK/err" && ! grep -qF "sentinel-file" "$WORK/err"'
fi

# SEC-H12: missing Docker refuses instead of piping get.docker.com to sh (even as root).
mkdir -p "$WORK/nodocker-bin"
for cmd in uname printf cat sed awk grep tr od mktemp chmod mv rm mkdir ls stat dirname head cut find; do
    p=$(command -v "$cmd" 2>/dev/null || true)
    [ -n "$p" ] && ln -sf "$p" "$WORK/nodocker-bin/$cmd"
done
printf '#!/bin/sh\necho 0\n' >"$WORK/nodocker-bin/id"
printf '#!/bin/sh\necho called >"%s/curl-called"\nexit 0\n' "$WORK" >"$WORK/nodocker-bin/curl"
chmod +x "$WORK/nodocker-bin/id" "$WORK/nodocker-bin/curl"
real_sh=$(command -v sh)
if PATH="$WORK/nodocker-bin" "$real_sh" "$SCRIPT" --dir "$WORK/nodocker" >"$WORK/out" 2>"$WORK/err"; then
    bad "refuses to auto-install Docker when missing"
else
    check "missing Docker prints package manager instructions without calling curl" '[ ! -e "$WORK/curl-called" ] && grep -q "docker.io" "$WORK/err" && grep -q "docs.docker.com" "$WORK/err"'
fi
check "script never curls get.docker.com" '! grep -q "get\.docker\.com" "$SCRIPT"'
check "script never chowns DIR to OWNER_USER" '! grep -qE "chown.*OWNER_USER" "$SCRIPT"'
check "script does not pass ipfs --api-auth on argv" '! grep -q "ipfs --api-auth" "$SCRIPT"'

# SEC-H12 upgrade safety: under sudo, an existing ~$SUDO_USER/forge-backend install is never silently replaced by /opt/forge-backend.
mkdir -p "$WORK/legacy-bin" "$WORK/legacy-home/forge-backend"
: >"$WORK/legacy-home/forge-backend/settings.env"
for cmd in uname printf cat sed awk grep tr od mktemp chmod mv rm mkdir ls stat dirname head cut find; do
    p=$(command -v "$cmd" 2>/dev/null || true)
    [ -n "$p" ] && ln -sf "$p" "$WORK/legacy-bin/$cmd"
done
printf '#!/bin/sh\necho 0\n' >"$WORK/legacy-bin/id"
printf '#!/bin/sh\necho "alice:x:1000:1000::%s:/bin/sh"\n' "$WORK/legacy-home" >"$WORK/legacy-bin/getent"
chmod +x "$WORK/legacy-bin/id" "$WORK/legacy-bin/getent"
for subcmd in "" status down; do
    # shellcheck disable=SC2086 # subcmd is intentionally empty or one word
    if PATH="$WORK/legacy-bin" SUDO_USER=alice "$real_sh" "$SCRIPT" --no-start $subcmd >"$WORK/out" 2>"$WORK/err"; then
        bad "sudo refuses to ignore legacy install (${subcmd:-up})"
    else
        check "sudo refuses to ignore legacy install (${subcmd:-up})" 'grep -qF -- "--dir $WORK/legacy-home/forge-backend" "$WORK/err"'
    fi
done

# SEC-H12: partial secrets.env.XXXXXX temp file is cleaned up on failure/exit.
mkdir -p "$WORK/trap-bin" "$WORK/trap-dir"
real_chmod=$(command -v chmod)
cat >"$WORK/trap-bin/chmod" <<EOF
#!/bin/sh
case "\$2" in
    */secrets.env.*) exit 1 ;;
esac
exec "$real_chmod" "\$@"
EOF
chmod +x "$WORK/trap-bin/chmod"
if PATH="$WORK/trap-bin:$PATH" sh "$SCRIPT" --no-start --dir "$WORK/trap-dir" >"$WORK/out" 2>"$WORK/err"; then
    bad "write_file failure exits non-zero"
else
    leftover=$(find "$WORK/trap-dir" -name 'secrets.env.*' 2>/dev/null || true)
    check "trap cleans up partial secrets.env temp file" '[ -z "$leftover" ]'
fi

refused() {
    if sh "$SCRIPT" --no-start --dir "$WORK/refused" "$@" >/dev/null 2>&1; then bad "refuses $*"; else ok "refuses $*"; fi
}
refused --origin 'https://*.example.org'
refused --origin http://forge.example.org
refused --origin https://forge.example.org/path
refused --domain 'bad name'
refused --api-port 0
refused --api-port 05001
refused --swarm-port 443
refused --domain ipfs.example.org
refused --api-port 8080
refused --api-port 5101
refused --email 'x; rm'
refused --listen everywhere
refused --bogus

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    run --domain ipfs.forge-test.net
    image=$(sed -n 's/^ *image: \(caddy:.*\)$/\1/p' "$D/compose.yaml")
    check "Caddy accepts the generated Caddyfile" 'docker run --rm -v "$D/Caddyfile:/etc/caddy/Caddyfile:ro" "$image" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1'
else
    printf 'skip Caddyfile validation (no Docker)\n'
fi

[ "$fails" -eq 0 ] || {
    printf '%s test(s) failed\n' "$fails"
    exit 1
}
printf 'all backend.sh tests passed\n'
