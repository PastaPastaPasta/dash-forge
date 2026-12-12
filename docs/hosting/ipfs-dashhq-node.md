# The ipfs.dashhq.org node

dashhq runs one kubo node that holds the packs of the mainnet repositories it mirrors and serves them two ways:

- **`https://ipfs.dashhq.org`**, a read-only path gateway (first in `forge-contracts/config/storage-defaults.json`, so the web app, `dg` and `git-remote-dash` try it first).
- **A libp2p peer** the web app dials over secure WebSockets (AutoTLS, `*.libp2p.direct`) to read pack blocks in the browser.

Both are the same process. When it stalls, the gateway and the peer stall together, and repository and file pages on forge.dashhq.org slow down by the length of the stall. This page records how the node is set up and the settings that keep it from stalling. It is centralized and optional: any gateway or peer that has the blocks serves the same content-addressed bytes, and the app checks every pack against its Platform hash.

The node is not in this repository's deployment automation. Apply changes by hand on the host.

## Layout

| Item | Value |
|---|---|
| Host | pasta1 (DigitalOcean, IPv4 and IPv6) |
| Compose project | `~/forge-ipfs`, container `forge-ipfs`, `network_mode: host` |
| Image | `ipfs/kubo:v0.43.1` |
| Peer id | `12D3KooWStivEr79LLQWg8xH8ynEc8tit1GWrDFaxXtE6QNVBmQR` |
| RPC API | `127.0.0.1:15001` (local only) |
| Gateway | `127.0.0.1:18080`, published by Caddy as `ipfs.dashhq.org` (GET, HEAD and OPTIONS under `/ipfs/*` only) |
| Swarm | tcp and udp 4001 on IPv4 and IPv6, with the AutoTLS WebSocket listener on tcp 4001 |
| Pins | added by [`tools/forge-sync/ci-import.sh`](../../tools/forge-sync/ci-import.sh) (forced ssh command) |

Host networking is what lets the node announce its IPv6 addresses and `/dns6` AutoTLS names; under Docker port mapping, WebSockets over IPv6 failed.

## Settings that keep it fast

The node stalled for 0.5–5 s every 15–60 s (measured 2026-12-10, both on `/ipfs/bafkqaaa` and over bitswap). The cause was memory: the container had a 1 GiB `mem_limit`, the full DHT server filled it, and the kernel swapped kubo's pages in and out. Three settings fix it:

1. **DHT client mode.** The node only needs to serve the blocks it has pinned and to announce them, so it does not need to answer DHT queries for the rest of the network. Client mode still publishes provider records; browsers dial the node directly by its address and never look it up.
   ```sh
   docker exec forge-ipfs ipfs config Routing.Type autoclient
   ```
2. **A memory cap kubo enforces itself**, well under the container limit:
   ```sh
   docker exec forge-ipfs ipfs config --json Swarm.ResourceMgr.MaxMemory '"768MB"'
   ```
3. **A container limit with room above that cap, and no swap.** Set `mem_limit: 2g` and `memswap_limit: 2g` (the same value means no swap), and `GOMEMLIMIT=1600MiB` so Go's garbage collector works hard before the limit instead of after it.

The healthcheck must probe a port the node listens on. The API is on 15001, not kubo's default 5001, so a probe of `:5001` fails while the node is healthy. Probe the gateway with the identity CID, which needs no data:

```yaml
services:
  ipfs:
    image: ipfs/kubo:v0.43.1
    container_name: forge-ipfs
    restart: unless-stopped
    network_mode: host
    mem_limit: 2g
    memswap_limit: 2g
    environment:
      GOMEMLIMIT: 1600MiB
    volumes:
      - ./data:/data/ipfs
    command: ["daemon", "--migrate=true"]
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:18080/ipfs/bafkqaaa || exit 1"]
      interval: 15s
      timeout: 5s
      retries: 8
      start_period: 20s
```

The other gateway settings stay as they are: `Gateway.NoFetch` true (serve only what is pinned), `Gateway.DeserializedResponses` true (the clients send plain path GETs with `Range`), and `Gateway.HTTPHeaders` with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`.

`Routing.Type autoclient` and the `768MB` cap were checked on `ipfs/kubo:v0.43.1`: the daemon starts, `ipfs swarm resources` shows the system memory limit as 768000000, and `ipfs stats dht` lists WAN peers in client mode.

## Apply a change

Back up first, then restart once:

```sh
cd ~/forge-ipfs
cp docker-compose.yml docker-compose.yml.bak-$(date +%Y%m%d)
cp data/config data/config.bak-$(date +%Y%m%d)
docker exec forge-ipfs ipfs config Routing.Type autoclient
docker exec forge-ipfs ipfs config --json Swarm.ResourceMgr.MaxMemory '"768MB"'
# edit docker-compose.yml: mem_limit, memswap_limit, GOMEMLIMIT, healthcheck
docker compose up -d
```

The restart drops the browser peers' connections for a few seconds; pages fall back to the gateway, which also restarts, then to the other gateways in the list. Pick a quiet time.

## Check it

From any machine, a stall shows as a slow answer for the identity CID:

```sh
for i in $(seq 1 120); do
  curl -s -o /dev/null -w '%{time_total}\n' https://ipfs.dashhq.org/ipfs/bafkqaaa
  sleep 1
done | sort -n | tail -5
```

Healthy is under about 0.3 s for every probe over two minutes. On the host, `docker stats forge-ipfs` should stay under the limit, and `grep -E 'pswpin|pswpout' /proc/vmstat` should not grow while the node serves.
