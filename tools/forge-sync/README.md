# Forge sync

`.github/workflows/forge-sync.yml` keeps the mainnet Forge copy of this repository,
`dash://CL4UTHLAyjYDvWNSgzmY7cXiBBba6fDt4BarAqt2XT3y/dash-forge` (owner `forg3.dash`), equal to
GitHub's master and tags. The owner is the identity that registered the mainnet contracts; its
name `forge.dash` is in a DPNS vote and does not resolve yet. It runs every 6 hours
(00:23, 06:23, 12:23 and 18:23 UTC) and on demand (with an optional dry run), pushing every merge
and tag since the last run in one push: a push costs about the same however many commits it
carries (a new tag adds about 0.001 DASH), so batching keeps the cost to at most four pushes a
day. Only master's code ever gets the key. GitHub is primary: [`mirror.sh`](mirror.sh) never force-pushes.
When Forge has a ref GitHub lacks, a master that is not in GitHub's history, or a tag that names
another object, it pushes nothing, fails, and opens (or comments on) the issue
"Forge mirror diverged from GitHub".

## Where things live

| | |
|---|---|
| Secrets | in the `forge-mainnet` environment, which only master may deploy from. |
| Signing key | secret `FORGE_MAINNET_KEY`: a `dfk1:` limited key of that identity, bound to forge-core only, with a budget and an expiry. It cannot write issues, PRs, stars or labels, but within forge-core it can still change repositories, their settings and collaborators: treat a leak as serious, and disable the key. |
| Packs | a kubo service container in the job, then copied as CARs to our IPFS node on build.thepasta.org (`~/forge-ipfs`, container `forge-ipfs`) and confirmed pinned there. Platform holds only the manifest, the ref update and the history index (about 0.004 DASH a push). |
| IPFS host access | secret `FORGE_IPFS_SSH_KEY`. In `~pasta/.ssh/authorized_keys` it is `restrict,command="/home/pasta/forge-ipfs/ci-import.sh"`: no shell, no forwarding. [`ci-import.sh`](ci-import.sh) (keep the installed copy equal to it) reads one CAR (512 MiB at most) from stdin, imports and pins it, and prints `confirmed<TAB><cid>` per root; empty stdin answers `ready`. The key runs as `pasta`, who can use docker, so a leaked key can fill that node's disk: rotate it like the signing key. |

Before pushing, [`mirror.sh`](mirror.sh) checks that the signing key's budget and the identity's
balance each hold at least 0.01 DASH (a push is estimated at up to about 0.007), and that the IPFS
host answers `ready`, so a push never lands while its packs have nowhere durable to go. A key or
identity that cannot pay stops the run before anything is stored and opens
"Forge sync key budget spent"; while it is open, the scheduled runs skip instead of rebuilding dg
to be refused again, except the 00:23 UTC run. Fix the key or the balance ([below](#rotating-the-key)), then
run the workflow by hand: a passing run closes the issue. The helper writes refs one at a time, so
a failed or cancelled push may still have moved some; [`replicate.sh`](replicate.sh) therefore
runs as its own step after any push attempt and copies whatever the push pinned. Any CAR the host did not
confirm is uploaded as the artifact `forge-sync-cars-<run id>-<attempt>` (kept 90 days) and the
job opens the issue "Forge mirror push or replication failed" (also on a cancel or timeout) unless
the failed push provably moved no ref on Forge. Any other failure on master opens
"Forge sync failing".

Every run then audits the whole repository read-only with [`audit.sh`](audit.sh): each pack
Forge names must be on Platform, at a recorded https copy, or served by the IPFS host's gateway
`https://ipfs.dashhq.org`, which runs with NoFetch and so answers only for what the host holds.
A pack on none of them opens "Forge names packs no durable node holds", so a pack lost in an
earlier run is caught on the next one, the daily run included. An audit that could not read the
manifests fails the run as "Forge sync failing" instead, never as a pass. A single-block pack (a
`bafkr…` CID) counts when the gateway answers; a larger one is read in full and must hash to its
manifest's `packHash`, since a failed import can leave some of its blocks on the host. A pack with
several uploaders' copies counts when any copy does. Import the CARs on the IPFS host with
`docker exec forge-ipfs ipfs dag import --pin-roots <file>`; if a pack is lost for good, push it
again from a clone with `dg reseed --from-local`.

Limits:

- Deleting or moving a tag on GitHub makes a permanent divergence: the old tag stays on Forge.
  Delete it there (or restore it on GitHub) before the next run can pass.
- Platform has no compare-and-swap. If another writer races a push, Forge holds both heads and
  `ls-remote` shows only the newest, so the comparison can miss the other one until master moves
  again and the helper refuses the push.

## Rotating the key

Each run's summary shows the key's budget left, its expiry and the identity's balance. Below 20%
of the budget, two weeks to expiry, or 0.1 DASH of balance, it opens "Forge sync key needs
rotating". A push costs about 0.004 DASH, paid from the identity's balance (the budget only caps
what the key may spend). When every merge was pushed, master's ~11 merges a day spent 0.5 DASH in
12 days (#900). Batched, it is at most 4 pushes a day, about 0.016 DASH a day or 1.5 DASH in 90
days, plus manual runs: a 2 DASH budget outlasts a 90-day key. To replace the key:

```sh
dg auth export --network mainnet --new-key --scope core --master <owner identity file> \
  --budget 2 --expires 90d --format dfk1 --reveal-secrets -o runner.dfk1
gh secret set FORGE_MAINNET_KEY --env forge-mainnet < runner.dfk1 && rm runner.dfk1
dg auth keys disable <old key id> --network mainnet --master <owner identity file>
gh workflow run forge-sync.yml --ref master
```

Registering the key costs about 0.0003 DASH and disabling the old one about 0.00002. Keep the
identity's balance above the budget's worth of pushes: top it up from a Dash wallet.

## Tests

`bash tools/forge-sync/test.sh` runs `mirror.sh` against local bare repositories and a stub kubo:
first sync, nothing to do, GitHub ahead with a stale checkout, each kind of divergence, a dry
run, a key or identity that cannot pay, a failed push that moved no ref or some refs, replication
(only new pins, after a failed push, and a CID the host does not confirm), and the pack audit.
