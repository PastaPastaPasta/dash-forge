#!/bin/bash
# balances (credits) of org, alice(OWNER), bob(MAINTAINER), carol(COLLAB) from Platform Explorer
declare -A I=([org]=7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL [alice]=AyvEsSQfK5qBotCsi2gZpePa7DcniqWzZ281TaNsJGv7 [bob]=HJu2c168iR72DYPVTakTBSy68zs1PpQrTpQgcHTLiLkD [carol]=EXHftJ1DQ9SsLFSJgv8p2GiVNC4qtCbKdmNmub9ktGNu)
printf '%s' "$(date -u +%H:%M:%S) $1"
for k in org alice bob carol; do printf ' %s=%s' $k "$(curl -s https://testnet.platform-explorer.pshenmic.dev/identity/${I[$k]} | jq -r .balance)"; done; echo
