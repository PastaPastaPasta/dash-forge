# Networks

Dash Forge runs on Dash Platform. Each network has its own identities, repositories and DASH, and nothing moves between them. The web app shows the same table at [forge.dashhq.org/networks](https://forge.dashhq.org/networks/), read from the deployment files in [`forge-contracts/deployments/`](../forge-contracts/deployments/).

## Where Forge runs today

| Network | Status | Notes |
|---|---|---|
| **Mainnet** | Live since 2026-11-24 | [forge.dashhq.org](https://forge.dashhq.org). Dash Platform v5 (protocol 14), chain id `evo1`. Forge's four contracts (forge-core, forge-collab, forge-community, forge-meta) are registered in one contract group, `H5gXhGVabbSdDdZMesVXevfbvNU8CgSCcHdhx6ekL2eJ`. Real DASH. It also has the forge-user contract (`hxrzsQRUwprcekNur1N9ygc1zLX8jAuBaRTvnq3HmgK`, registered 2026-11-26), which keeps settings encrypted on Platform: the web app syncs them, and `dg` from v0.3.2; v0.3.1 and earlier keep mainnet settings on each computer. |
| **Testnet** | Live since 2026-10-26 | [testnet-forge.dashhq.org](https://testnet-forge.dashhq.org). Dash Platform v5.1 (protocol 15 since 2026-11-25 19:41:30Z), chain id `dash-testnet-51`, contract group `EXgzBMpwC7RMjSU4WQghLAnfboswsssMGiXRtiV1hmBC`. DASH is free test money from the [Dash testnet faucet](https://faucet.testnet.networks.dash.org) or [faucet.thepasta.org](https://faucet.thepasta.org). Testnet can be reset, and everything on it would go with it except your git clones and your own storage. Testnet also has the forge-user contract (`46phmETaASw6L1AsBc3MDTCQTMGkiVV8hGwsgi5ay6BU`, since 2026-11-25), which keeps your storage settings and preferences encrypted on Platform so they follow your identity to other devices you sign in to with your wallet, and the forge-org contract (`61dAELEsWbi1Nz9kyVo4WY2GGAUBzMw8AzNn74vhJHjx`, since 2026-11-28), which keeps [organizations'](guides/organizations.md) members, rosters and requests on Platform: the web app uses it, and `dg` from v0.4.0. |

`dg` and `git-remote-dash` use mainnet when nothing names a network. Pick one once and both tools keep it: `dg auth login --network mainnet` (or `dg auth new --network mainnet`) records mainnet as your default in `config.toml`, and `--network testnet` does the same for testnet. The released v0.3.2 still uses testnet when nothing is set; a `dg` newer than v0.3.2 uses mainnet. v0.3.0 is the first release that knows mainnet; the v0.2.0 binaries work on testnet only. On a network with no Forge deployment, `dg`, `git-remote-dash` and the web app stop with a "not deployed" error ([E702](errors.md#e702)).

## History

| Network | Dates | What happened |
|---|---|---|
| Mainnet | 2026-11-24 to now | Forge's four contracts were registered on mainnet from the same JSON as testnet, and forge.dashhq.org moved to mainnet. The testnet site moved to testnet-forge.dashhq.org. The registration evidence is in [`forge-contracts/evidence/mainnet/`](../forge-contracts/evidence/mainnet/). |
| Testnet | 2026-10-26 to now | The production four-contract set (forge-core, forge-collab, forge-community, forge-meta) was registered on testnet (Platform v5.0.0-rc.8, protocol 14) by a dedicated deployer, from the same JSON later registered on mainnet. forge.dashhq.org, `dg` and the guides moved to testnet. Nothing was carried over from sakura: create your identity again and re-push from your clone ([how](guides/devnet-move.md)). The registration evidence is in [`forge-contracts/evidence/testnet/`](../forge-contracts/evidence/testnet/). |

Before testnet, Forge ran on development networks (devnets moutai, bonsia and sakura); the last of them, sakura, went down around 2026-10-24. All three are retired, and everything Forge kept on them is gone. Used Forge on one of them? [Dash Forge moved to testnet](guides/devnet-move.md) says what was kept and how to push again.

The first version of Forge (forge-v1) was removed on 2026-09-26 with no backwards compatibility.
