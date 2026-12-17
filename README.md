# Dash Forge

**Git hosting that nobody can take down.** Refs, issues, pull requests and access control live on Dash Platform, signed by your own keys. Your code lives in storage you choose. There is no Forge server, and every read is checked against a Platform proof and a hash.

## Status

| | |
|---|---|
| **Mainnet** | Live since 2026-11-24 at **[forge.dashhq.org](https://forge.dashhq.org)**. Real DASH. |
| **Testnet** | Live at **[testnet-forge.dashhq.org](https://testnet-forge.dashhq.org)**. Free test DASH; the network can be reset. |
| **Binaries** | The latest release, [v0.4.0](https://github.com/PastaPastaPasta/dash-forge/releases/tag/v0.4.0) (2026-12-17), works on **mainnet** and **testnet**. Mainnet is now its default network; v0.3.2 used testnet ([release notes](docs/releases/v0.4.0.md#upgrading-from-v032)). |

[Networks](docs/networks.md) has contract ids and history.

## Use it in the browser

1. Open [forge.dashhq.org](https://forge.dashhq.org) and choose **Sign in**.
2. Scan the QR code with **DashPay** for Android (11.9.2+) or **Dash Wallet** for iOS (9.1.4+). The wallet adds a *limited key* for Forge: a budget, an expiry, and usable only on Forge's contracts. No recovery phrase touches the browser. New to Dash? DashPay creates your identity and username.
3. Already signed in on another device? **Sign in with a passkey** you added there (Settings → Devices & keys).

Then **New → Repository**, and **Settings → Storage** to choose where code is kept.

## Use it from the terminal

`dg` is a `gh`-style CLI, and `git-remote-dash` lets plain git use `dash://` URLs. Install both from the latest release ([v0.4.0](docs/releases/v0.4.0.md); the script checks the release archive's SHA-256 and installs into `~/.local/bin`):

```sh
curl -fsSL https://raw.githubusercontent.com/PastaPastaPasta/dash-forge/master/install.sh | sh
```

Sign in with your wallet, then publish a repository:

```sh
dg auth login --network mainnet --wallet   # prints a QR code: scan it in DashPay (More → Tools → Connections)
dg storage add                             # where packs go: your S3 bucket, your IPFS node, or Platform
dg init                                    # creates the repository, adds `origin`, pushes this branch
```

Clone and push with plain git: `git clone dash://<owner>/<repo>`, `git push` (to clone from mainnet before you sign in there: `git clone -c dash.network=mainnet dash://<owner>/<repo>`). Every push prints its cost first ([costs](docs/guides/costs.md)).

Without git-remote-dash, public repositories clone over plain HTTPS: `git clone https://git-forge.dashhq.org/<owner>/<repo>.git` (testnet: `testnet-git-forge.dashhq.org`). **This mirror is centralized:** one read-only server run by dashhq, an optional convenience. `dash://` with git-remote-dash is the decentralized path, and `dg verify-mirror <url>` checks the mirror against Dash Platform ([forge-gateway](docs/hosting/forge-gateway.md)).

- **Network:** `--network mainnet` on the first sign-in makes mainnet your default for `dg` and `git`. Without it, `dg` v0.4.0 and later use mainnet when nothing is set; v0.3.2 and earlier use testnet. For testnet (free test DASH), sign in with `--network testnet`; to do that with your wallet, install the `-testnet.apk` from [DashPay for Android 12.1.0](https://github.com/dashpay/dash-wallet/releases/tag/v12.1.0).
- **Other installs:** Windows, manual downloads, attestations and building from source (Rust, `protoc` 25+ and, on Linux, a C compiler, `pkg-config` and the OpenSSL headers) are in [INSTALL.md](docs/INSTALL.md#build-from-source).

<details>
<summary>Other ways to sign in (CI, scripts, developers)</summary>

- **CI:** a pasteable `dfk1:` runner key in `DASH_FORGE_KEY` ([CI guide](docs/guides/ci.md)).
- **Identity file:** `dg auth login <file>`, from a bridge export or `dg auth export`.
- **Recovery phrase (developers only):** `dg auth new` and `dg auth login --mnemonic` handle the 12 words on this computer. Prefer the wallet.

[Identity and keys](docs/guides/identity-and-keys.md) explains every option.
</details>

## Storage

Platform holds only the small signed records. Git packs go where you choose:

- **IPFS:** your own node. `dg ipfs up` sets one up on your computer; on a Linux server, PC or NAS with Docker, one command does it ([Run your own backend](docs/guides/self-host-backend.md)). Readers try the repository's own gateway, then [ipfs.dashhq.org](https://ipfs.dashhq.org), then public gateways; the web app [asks IPFS peers directly](docs/guides/bring-your-own-storage.md#the-web-app-reads-ipfs-packs-peer-to-peer-first) first. Every byte is hash-checked, so no gateway can change your code.
- **S3-compatible bucket:** a hosted bucket or a store you run, such as RustFS or Garage on a NAS ([how](docs/guides/home-nas-storage.md)).
- **Platform:** packs stored on chain, with no extra account (up to about 0.39 DASH per MiB, quoted before each push).

You can replicate packs across several of these. [Bring your own storage](docs/guides/bring-your-own-storage.md) has the setup.

## What you can do

- **Host:** branches, tags, partial clones, releases with hash-checked assets, forks and stars. jj works too ([quick start](docs/guides/quick-start.md#jj)).
- **Collaborate:** issues, labels, pull requests with reviews and real merges, and writers and maintainers enforced at consensus.
- **Keep it private:** `dg repo create --private` encrypts code, issues and PRs to members' keys. [Collaborating](docs/guides/collaborating.md#private-repositories) lists what stays visible.
- **Bring a project from GitHub:** `dg import` copies code, issues, PRs, releases and labels, and the [Mirror Action](action/README.md) keeps a copy in sync.
- **Verify:** every repository page has a Verification card ([what is checked](docs/guides/verify-forge.md)).
- **Wire up CI:** `dg webhook add` plus a relay you run (`forge-relay`) turns on-chain activity into GitHub-style webhooks.

This repository's home is GitHub. Master and every tag are mirrored to Forge on mainnet every 6 hours by [forge-sync](tools/forge-sync/README.md): `git clone -c dash.network=mainnet dash://forg3/dash-forge` (`forg3` is the owner's username).

## Docs

- [Quick start](docs/guides/quick-start.md), [all guides](docs/guides/README.md), [FAQ](docs/FAQ.md), [error codes](docs/errors.md)
- [Moving from GitHub](docs/guides/moving-from-github.md) and [mirroring a GitHub repository](docs/guides/mirror-a-github-repo.md)
- [Installing binaries](docs/INSTALL.md) and [building from source](docs/BUILDING.md)

<details>
<summary>For developers</summary>

| Component | What it is |
|---|---|
| `forge-contracts` | The data contracts (forge-core, forge-collab, forge-community, forge-meta) in one contract group ([forge-v2](docs/contracts/forge-v2.md)). |
| `crates/git-remote-dash` | The git remote helper for `dash://` URLs. |
| `crates/dg` | The CLI. |
| `crates/forge-core` | The shared Rust library behind both. |
| `forge-web` | The static web app (Next.js and the Platform SDK's WebAssembly build), served from GitHub Pages or IPFS ([README](forge-web/README.md)). |
| `crates/forge-relay` | A user-run daemon that turns Platform events into webhooks ([README](crates/forge-relay/README.md)). |
| `crates/forge-import` | GitHub import and mirroring, behind `dg import` and the [Mirror Action](action/README.md). |

Build with `cargo build --workspace` (with the [prerequisites](docs/BUILDING.md#prerequisites)) and `pnpm install && pnpm build` in `forge-web/`. Contract ids come only from `forge-contracts/deployments/<network>.json`. Design notes: [architecture](docs/architecture.md), [economics](docs/economics.md), [limits](docs/limits.md), [deploying to a network](docs/deploying-to-a-network.md). End-to-end tests: [e2e/README.md](e2e/README.md).
</details>

## Contributing, security and license

- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md).
- **Security:** report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes, not in a public issue. Fixes are published as [security advisories](https://github.com/PastaPastaPasta/dash-forge/security/advisories).
- **Releases** are announced in [GitHub Releases](https://github.com/PastaPastaPasta/dash-forge/releases).
- **License:** [Apache-2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option.
