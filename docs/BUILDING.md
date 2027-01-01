# Building Dash Forge

You do not have to build Dash Forge to use it: the latest release, v0.3.2, ships prebuilt
binaries for Linux and macOS that work on mainnet and testnet ([INSTALL.md](INSTALL.md)). The
rest of this page is for contributors.

A fresh clone builds with no out-of-tree setup:

```sh
git clone https://github.com/PastaPastaPasta/dash-forge && cd dash-forge
cargo build --workspace          # Rust: dg, git-remote-dash, forge-relay, forge-import, forge-runner, forge-gateway, forge-notify
cd forge-web && pnpm install --frozen-lockfile && pnpm build   # the static web app
```

## Prerequisites

| Tool | Version | Why |
|---|---|---|
| Rust | pinned by `rust-toolchain.toml` (1.98.0) | install [rustup](https://rustup.rs); it installs the pinned toolchain automatically. MSRV floor is 1.98, which the pinned Platform packages (v5.1.3) require |
| **protoc** | ≥ 25 | `tenderdash-proto`, a transitive dependency of the Platform SDK, compiles `.proto` files in its build script |
| C compiler, `clang`, `pkg-config`, OpenSSL headers | any | on Linux, several dependencies build C code, and `openssl-sys` links the system OpenSSL. `rs-x11-hash` (Platform's core-proof hashing) runs `clang` by name, whatever the default compiler. On Debian or Ubuntu: `sudo apt-get install build-essential clang pkg-config libssl-dev` (plus `curl unzip git ca-certificates` for the protoc recipe and the clone) |
| Node | 22 | forge-web |
| pnpm | 11 | forge-web (`pnpm-lock.yaml` is committed) |

`protoc` is the one non-obvious requirement. Without it the **whole workspace** fails to
build, and the error names neither cargo nor the crate that needs it:

```
error: failed to run custom build command for `tenderdash-proto`
  [error] => proto compile failed: protoc not found in PATH
```

```sh
brew install protobuf                          # macOS
```

**The version matters, and distro packages are often too old.** The floor is 25 —
`DEP_PROTOC_VERSION` in rs-tenderdash-abci's proto-compiler — and it is enforced two
different ways, so an older protoc fails in one of two unhelpful ways. Ubuntu's
`protobuf-compiler` is protoc 3.21.x; protobuf renumbered its releases to
`<major>.<minor>` at v22, so 3.21 reports the three-component `libprotoc 3.21.12`, which
the version parser reads as a float and rejects outright:

```
[error] => proto compile failed: failed to parse protoc version libprotoc 3.21.12
: invalid float literal
```

protoc 22, 23 and 24 parse fine and then fail the explicit version check
(`protoc version must be 25 or higher`). Install a modern release directly — this is what
CI does, pinned:

```sh
PROTOC_VERSION=28.3
curl -sSLo /tmp/protoc.zip \
  "https://github.com/protocolbuffers/protobuf/releases/download/v${PROTOC_VERSION}/protoc-${PROTOC_VERSION}-linux-x86_64.zip"
sudo unzip -q -o /tmp/protoc.zip -d /usr/local bin/protoc 'include/*'
protoc --version   # libprotoc 28.3
```

Without `pkg-config` or the OpenSSL headers the build stops in `openssl-sys` ("Could not find
openssl via pkg-config"); install the packages in the table above.

## The pinned toolchain

`rust-toolchain.toml` pins rustc/clippy/rustfmt, for the same reason `Cargo.lock` pins
dependencies: `cargo clippy -- -D warnings` fails the moment a new stable ships a lint, with
no change to this repository. Pinning makes the lint set a property of the commit. rustup
reads the file automatically, so no setup is needed — the first cargo command in this
directory installs the pinned toolchain.

Bumping it is a deliberate change: raise `channel`, run
`cargo clippy --workspace --all-targets -- -D warnings`, fix what the new stable found, and
commit the toolchain file and the fixes together. It must stay at or above the workspace
`rust-version` in `Cargo.toml`.

## The Dash Platform SDK dependency

`forge-core` talks to Dash Platform through the Rust SDK (`dash-sdk`, `dapi-grpc`,
`drive-proof-verifier`, `rs-sdk-trusted-context-provider`, `simple-signer`). These are
declared in the root `Cargo.toml` as **git dependencies pinned to an immutable upstream
tag**, and `Cargo.lock` records the exact commit:

```toml
dash-sdk = { git = "https://github.com/dashpay/platform.git", tag = "v5.0.0-beta.1", default-features = false }
```

This is deliberate. They used to be path dependencies on a sibling `../platform` checkout,
which meant a fresh clone of this repo could not build at all, and two developers on the
same commit could compile against different Platform source. Pinning a tag makes the SDK
revision part of this repository's history.

Cargo will clone the Platform monorepo once into `~/.cargo/git` (a few hundred MB) and
cache it across builds.

### Bumping the pinned tag

1. Change the tag in **every** Platform entry (seven) under `[workspace.dependencies]` in `Cargo.toml`
   (the `PLATFORM_TAG` comment above them records the current value).
2. `cargo update -p dash-sdk`
3. `cargo test --workspace`
4. Commit the resulting `Cargo.lock`.

CI passes `--locked` to every cargo invocation, so a dependency change that forgets step 4
fails the build rather than silently re-resolving and un-pinning.

### Developing against a local Platform checkout

To build against a Platform working tree without editing `Cargo.toml`, patch the git
source in `.cargo/config.toml` (git-ignored):

```sh
mkdir -p .cargo
cat >> .cargo/config.toml <<'EOF'
[patch."https://github.com/dashpay/platform.git"]
dash-sdk = { path = "../platform/packages/rs-sdk" }
dapi-grpc = { path = "../platform/packages/dapi-grpc" }
drive-proof-verifier = { path = "../platform/packages/rs-drive-proof-verifier" }
rs-sdk-trusted-context-provider = { path = "../platform/packages/rs-sdk-trusted-context-provider" }
simple-signer = { path = "../platform/packages/simple-signer" }
platform-encryption = { path = "../platform/packages/rs-platform-encryption" }
dpp = { path = "../platform/packages/rs-dpp" }
EOF
```

Two things matter here:

* **`[patch]`, not `paths`.** Cargo's `paths` override only works for crates published to
  crates.io; these are git dependencies, so `paths` would be silently ignored.
* **All the packages, together.** Patching only some of them leaves `forge-core` holding
  git copies of the rest, and the graph ends up with two incompatible copies of `dpp` /
  `drive-proof-verifier` — which fails to compile with a type mismatch that does not
  mention the override at all.

The patch stays active until you remove it. Confirm which source is in use with
`cargo tree -p dash-sdk`, which prints the resolved source for the package.

### Protocol versions

The pinned SDK (`v5.1.3` in Rust; `@dashevo/evo-sdk` and `@dashevo/wasm-sdk` `5.1.3` from npm in forge-web; a tag missing from npm can be vendored: [dev/sdk-vendoring.md](dev/sdk-vendoring.md)) speaks
protocols 14 and 15. Mainnet and testnet both run protocol 15 (testnet since 2026-11-25 19:41:30Z, block 740732). Neither client pins
a version. The SDK starts at protocol 14 on every network and raises it from the metadata of the
first **proof-verified** response. So
`Sdk::version()` / `sdk.version()` gives the network's version only after a proved query
has succeeded. `dg doctor` issues one and then prints the protocol version.

Protocol 14 changes three things that a client has to handle:

- **Document ids.** A new document's id commits to the identity-contract nonce of its
  create transition as well as the entropy. Both clients derive the id with
  `Document::generate_document_id(.., nonce, version)` (forge-web:
  `Document.generateId(.., nonce, version)`) at the version they sign with, so the id they
  report before broadcast is the one that lands, on either protocol.
- **`indexOnly` document types** (forge-v2's `star` / `follow`). Their proofs only
  authenticate the resulting state, so forge-core waits with
  `broadcast_and_wait_for_affected_state`; the strict wait rejects them. Deleting one is a
  separate transition kind that carries the document's values, not just its id.
  `WriteEngine::prepare_delete` does not build that transition yet.
- **Serialization.** evo-sdk 4.2 `toJSON` returns identifier-typed byteArray fields
  (`repoContractId`) as base58, where 4.0 returned base64. Also,
  `new Document({ properties })` now turns a `Uint8Array` into an integer array, which
  Drive rejects. forge-web's `documentForCreate` builds documents through
  `Document.fromObject`, which keeps bytes as bytes.

The complete readers (`query_all_documents` / `queryAllDocuments`) page on the `startAfter`
cursor alone, in the requested order. On protocol 14 Drive lowers a `startAfter` off the
primary key as a `startAt` on the cursor's own index key, continues within that key by
document id and drops the cursor row (`DriveDocumentQuery::pads_cursor_page`). So documents
created in the same block as a page's last row are not skipped, and pages are not one row
short. Descending pages after a cursor prove and verify like ascending ones. The primary-key
path is not padded and needs no padding, because ids are unique. `indexOnly` types (`star`,
`watch`, `follow`) refuse a cursor outright, so their reads must stay within one page or page
by a range clause. Protocol 13 got
both wrong, and the readers used to work around it; forge-v2 needs protocol 14, so they no
longer do.

## Networks

Every binary and the web app target one of **testnet**, **mainnet**, or a **named devnet**.
Forge's four contracts are registered on testnet (Platform 5.0.0-rc.8, protocol 14, chain id
`dash-testnet-51`, since 2026-10-26) and on mainnet (chain id `evo1`, since 2026-11-24).
Every tool uses mainnet when nothing names a network (the released v0.3.2 uses testnet):
`dg auth login --network mainnet` records mainnet as `dg`'s and `git-remote-dash`'s default.
A web build defaults to testnet
unless `NEXT_PUBLIC_NETWORK` says otherwise. The e2e workflows target testnet; forge.dashhq.org
(`pages.yml`) and the release's IPFS build (`ipfs-release.sh`) target mainnet.

Before testnet, Forge ran on devnets: moutai, then bonsia, then sakura, which went down around
2026-10-24 ([networks.md](networks.md) has the history). Their deployment files stay in the
tree as the record. `devnet-bonsia.json` and `devnet-moutai.json` are marked `"retired": true`:
no "not deployed" message suggests them, a stale web build for them words its missing contracts
as the move to testnet, and only such a build honours the `moving` devnet notice
(`forge-web/lib/devnet-notice.ts`). A devnet's chain id is not derived from its name (bonsia's
was `dash-devnet-bonsia-g1`): the deployment file records it, with its DAPI addresses and
quorum service.

Contract ids are never written into code: they come from the `v2` section of
`forge-contracts/deployments/<key>.json`, where the key is `testnet`, `mainnet` or
`devnet-<name>`. The Rust crates embed every file in that directory at build time
(`crates/forge-core/build.rs`); forge-web bundles them through `forge-web/lib/deployments.ts`,
and a unit test fails if that map is missing a file.

A network whose deployment file has no registered forge-v2 pair (or has no file at all) is
**not deployed**. Commands that need the contracts fail with a "not deployed" error and never
fall back to another network's ids. Identity and balance reads still work there. `dg doctor`
prints the network, the forge-core, forge-collab and forge-community ids, and where they came from.

### Selecting a network

| Tool | Network | Devnet name | DAPI addresses (testnet/devnet) |
|---|---|---|---|
| `dg` (flags) | `--network testnet\|mainnet\|devnet` | `--devnet-name <name>` | `--dapi-addresses a,b` |
| `dg` (`~/.config/dash-forge/config.toml`) | `network` | `devnet_name` | `dapi_addresses` |
| `git-remote-dash` (git config) | `dash.network` | `dash.devnetName` | `dash.dapiAddresses` |
| `forge-relay` (flags / TOML) | `--network` / `network` | `--devnet-name` / `devnet-name` | `--dapi-addresses` / `dapi-addresses` |
| `forge-import` (flags) | `--network` | `--devnet-name` | `--dapi-addresses` |
| any of the above (env) | `DASH_FORGE_NETWORK` | `DASH_FORGE_DEVNET_NAME` | `DASH_FORGE_DAPI_ADDRESSES` |
| forge-web (build env) | `NEXT_PUBLIC_NETWORK` | `NEXT_PUBLIC_DEVNET_NAME` | `NEXT_PUBLIC_DAPI_ADDRESSES` |

Precedence is per field. For `forge-relay` and `forge-import` it is: flags, then the config
file, then the environment, then the deployment file. For `dg` it is: flags, then the git
config of the repository in the current directory (only its own `local` / `worktree` values,
which `dg init` and `dg repo clone` write; `dg auth`, `dg repo clone` and `dg repo create`
skip it), then `config.toml`, then the environment, then the
network the key in use records (`dfk1:<network>:…`, an identity file's `network`, so a CI runner
key needs no network setting), then the deployment file. `dg doctor` shows which one chose the
network. When `DASH_FORGE_NETWORK` or `DASH_FORGE_DEVNET_NAME` names a different network than
the one a higher layer chose, `dg` prints a warning to stderr that names both, because
`git-remote-dash` would use the environment's network. For `git-remote-dash` it is the
environment, then git config, then the network `dg` recorded in `config.toml` (by `dg auth new`
or `dg auth login`), then the deployment file. The environment comes first there because `dg`
and `forge-import` pass their resolved network to the helper through it. `dg init` and
`dg repo clone` write the network into the repository's git config, so the repository keeps it
when the default changes. Two more rules apply to every tool:

- `--devnet-name` on its own implies `--network devnet`.
- A network value may name the devnet itself, as the tools print it:
  `DASH_FORGE_NETWORK=devnet-bonsia` is `devnet` plus the name `bonsia`.
- A layer that names a different network contributes nothing network-specific. For example,
  `dapi_addresses` saved for a devnet in `config.toml` are ignored under
  `--network mainnet`.

A devnet's quorum keys come from `https://quorums.<name>.networks.dash.org`. Override the
URL with `--quorum-url`, `DASH_FORGE_QUORUM_URL` or git config `dash.quorumUrl` (forge-web:
`NEXT_PUBLIC_QUORUM_URL` at build time, or Settings → Quorum service), or with
`quorumBaseUrl` in the deployment file. The same settings choose another quorum service on
testnet and mainnet, where it must be `https://`.

On testnet, Rust clients take DAPI addresses from `--dapi-addresses`, config
(`dapi_addresses` / `dash.dapiAddresses`) or `DASH_FORGE_DAPI_ADDRESSES`, following the
precedence above. Without an override they use `dapiAddresses` in `deployments/testnet.json`;
an empty list falls back to the SDK seeds. This override is useful if the deployment's
node list changes before the next release. Mainnet keeps the SDK's built-in seeds.
`dg doctor` reports which list is in use.

A devnet's DAPI addresses are taken from the first of these that is set:

1. the flag, config or env setting;
2. `dapiAddresses` in `deployments/devnet-<name>.json`, else the `v2.devnet.addresses` that
   `deploy-v2.mjs` recorded there;
3. discovery through the quorum service's `/masternodes` endpoint.

Each address is `host`, `host:port` or `https://host:port`. The port defaults to 1443.

```sh
dg --network testnet --dapi-addresses 127.0.0.1:1443 doctor  # explicit testnet override
dg --devnet-name <name> doctor                       # a devnet, addresses from devnet-<name>.json
dg --network devnet --devnet-name <name> --dapi-addresses 10.0.0.1,10.0.0.2 repo list
git config dash.network devnet && git config dash.devnetName <name>   # per repo
git clone -c dash.network=testnet dash://<owner>/<repo>   # kept in the clone
dg repo clone <owner>/<repo>                            # the same, on dg's network
NEXT_PUBLIC_NETWORK=testnet pnpm build                  # forge-web
```

The web header shows a network badge on every network except mainnet. The hosted builds come
from master: `pages.yml` builds forge.dashhq.org for the network the `PAGES_NETWORK` repository
variable names (the workflow's fallback is testnet; the live site is mainnet), and
`pages-testnet.yml` builds testnet-forge.dashhq.org for testnet. On a network with no
forge-v2 deployment, the badge is amber and the pages that need the contracts show a "not
deployed" state instead of querying.

### Adding a network

To add a network, register forge-v2 there with `forge-contracts/scripts/deploy-v2.mjs`
([contracts/forge-v2.md §8](contracts/forge-v2.md#8-deploying)). It writes the `v2` section of
`forge-contracts/deployments/<network>.json` (`devnet-<name>.json` for a devnet). Commit the
file, then add a matching import to `forge-web/lib/deployments.ts`. The script's SDK is
pinned in `forge-contracts/sdk-v2` (`(cd forge-contracts/sdk-v2 && npm ci)` once). Deployment
resolution exposes the ids (forge-core `NetworkTarget::v2`, forge-web `NETWORKS[n].v2`) once
both contracts are `registered`. A fresh devnet's file starts with the network fields only
(`network`, `devnetName`, `chainId`, `quorumBaseUrl`, `dapiAddresses`, as the devnet files did
before their registration); `deploy-v2.mjs` adds the `v2` section to it.

## Which part of the SDK a page waits for

The Platform SDK's wasm is 31.6 MB, and reading a page runs a small part of it. `pnpm build` splits it by
function (`forge-web/scripts/wasm-split.cjs`), so a first visit downloads that part, shows the page, and
loads the rest afterwards, in files of about 3 MB. The published code is not changed, only divided: each
function that moves out leaves a stub that calls it, and a call that arrives before its file loads that
file on the spot.

`forge-web/scripts/sdk-profile.json` says which functions are in the first part. It belongs to one exact
wasm, and `pnpm build` refuses it for another, so record it again after every SDK bump:

```sh
cd forge-web
# 1. A build needs a profile, so make the first one without the split, and serve it.
FORGE_WASM_WHOLE=1 NEXT_PUBLIC_NETWORK=testnet npx next build
npx serve out -l 8080        # or any static server
# 2. Open the pages people read, in headless Chromium, then again with failing nodes. Nothing is signed or sent.
node scripts/sdk-profile.mjs http://localhost:8080 / /explore/ '/repo/?owner=<id>&name=<repo>' \
  '/repo/issues/?owner=<id>&name=<repo>' '/repo/pull/?owner=<id>&name=<repo>&number=<n>'
node scripts/sdk-profile.mjs --faults http://localhost:8080 / /explore/ '/repo/?owner=<id>&name=<repo>'
# 3. What a page reads for someone signed in, for any identity.
node scripts/sdk-profile.mjs --identity testnet:<id> --identity mainnet:<id>
```

Runs add up, so repeat it for mainnet and for more pages (repo, file, commits, issue, pull request,
releases, boards, profile, a name that does not exist) until a run adds next to nothing. A page that runs
a function the profile lacks still works, but holds while that function's file downloads, and leaves a
`forge:sdk-on-the-spot` performance mark: look for it with `performance.getEntriesByName(…)`.

## The dash.site build

`pnpm build:dash-site` (in `forge-web/`) builds the copy of the web app meant for
a [dash-sites](https://github.com/PastaPastaPasta/dash-sites) name such as
forg3.dash.site (registered; nothing published there as of 2026-11-25), where every
stored byte costs DASH. It is the ordinary export
with two changes made after the build by `scripts/dash-site-postbuild.mjs`:

- The docs hub is left out: each `/docs/<page>/` becomes a small redirect to the
  same page under `FORGE_DOCS_URL` (required, e.g. `https://forge.dashhq.org/docs`),
  keeping any `#anchor`.
- The Platform SDK's wasm is listed in `dash-site-external.json` as the file
  `dist/raw/wasm_sdk_bg.wasm` of the exact `@dashevo/wasm-sdk` version installed,
  with its SHA-384. The script refuses if the built file is not byte-identical to
  the package's. `dash-sites publish out --external dash-site-external.json` then
  publishes the site without storing it; readers fetch it from an npm CDN and use
  it only if the hash matches. That makes the copy a version 2 site: dash.site
  opens it, while the testnet host `id.dashhq.org` and dash-sites extension 0.1.0
  do not yet.

Like every build, it targets testnet unless `NEXT_PUBLIC_NETWORK=mainnet` is set,
and the `dash-sites` CLI publishes to testnet unless given `--network mainnet`.
A mainnet copy needs both, plus `--name <label>` and the owning identity
(`--identity-file <file>`, or `--identity <id>` with `DASH_SITES_KEY`). Run
`dash-sites publish … --dry-run` first to see the size and price.

`NEXT_PUBLIC_SITE_URL` must be the address the build is published at (e.g.
`https://forg3.dash.site`), and not forge.dashhq.org or testnet-forge.dashhq.org.
The wallet sign-in tells people to scan only codes shown on that address, so a
dash.site copy built with the default would name the wrong host. The build stops
without it, and checks the export names it.

`pnpm build` and `pnpm build:ipfs` are unchanged. The dash.site build's
`forge-manifest.json` lists the redirect pages and depends on `FORGE_DOCS_URL`;
no CI job attests it yet, so the app shows its unofficial-copy notice where it
checks attestations.

## Checks

```sh
make check         # everything below
make check-rust    # cargo fmt --check, clippy -D warnings, cargo test --workspace
make check-web     # pnpm typecheck, lint, test
```

`make check-rust` runs the same three commands as CI's `rust` workflow, with one
difference: CI passes `--locked`, so it also fails when a dependency change landed without
its `Cargo.lock`. A green `make check-rust` therefore does not by itself prove a green CI
run after a dependency bump — run `cargo test --locked --workspace` once before pushing
one.

## Storage integration tests (local RustFS + kubo)

* `make storage-it`: brings up `infra/docker-compose.yml`, then runs the bring-your-own
  storage tests against it. Covered: SigV4-signed S3 operations on a bucket that refuses
  anonymous writes, kubo CIDs matching the local CIDv1 derivation, and N-of-M
  replication with gateway read-back. Localhost only; no Platform network. `FORGE_IT_S3=1` /
  `FORGE_IT_IPFS=1` make an unreachable fixture fail instead of skip. CI runs it on every
  Rust change (the `storage-it` step of the `rust` job in `.github/workflows/rust.yml`). The S3 store is
  RustFS (`rustfs/rustfs`, pinned by digest), set up by a one-shot `amazon/aws-cli`
  container; the `minio/minio` and `minio/mc` images it replaced no longer pull.
* `make storage-e2e`: a real `git push` / `git clone` over `dash://` with packs on the
  local RustFS (S3) + kubo. Only the manifest and ref go to Platform, paid by the e2e OWNER
  identity. See `e2e/cli/storage-byo.sh`.

## End-to-end suites

Both e2e suites default to a devnet (`DASH_FORGE_NETWORK` / `E2E_NETWORK`, e2e/README.md) and
run against **live testnet** with `DASH_FORGE_NETWORK=testnet E2E_LIVE_TARGET=1` (CLI) or
`E2E_NETWORK=testnet` (Playwright). Testnet writes are permanent, so the harness refuses them
without `E2E_LIVE_TARGET=1`. Only the read-only Playwright specs are part of the per-push gate
(`Web e2e`, on PRs that touch the web app):

* `make e2e` — the CLI suite (`e2e/cli/run.sh`, 37 scenarios). Needs the funded fixture
  identities described in `e2e/cli/config.sh` under
  `~/.config/dash-forge/test-identities/testnet-scratch/` (OWNER, COLLAB, CONTRIB) on testnet,
  and a testnet funding key in `E2E_MINT_FUNDING` for the scenarios that mint.
* `cd forge-web && pnpm test:e2e` — the Playwright suite. `pnpm install` does not
  download browsers, so a fresh clone needs one extra step first:

  ```sh
  cd forge-web
  pnpm install --frozen-lockfile
  pnpm exec playwright install --with-deps chromium
  pnpm test:e2e
  ```

  The specs read the forge-v2 read fixture that `forge-contracts/scripts/seed-v2-fixture.mjs`
  seeds (idempotent) and that `deployments/fixtures/<network>.json` records; without that file
  they skip. The write specs need a funded identity.

The `Web e2e` workflow runs the read-only Playwright specs against a testnet build on every PR
and master push that touches the web app; the two tagged `@slow` (a Slow 3G load and a stalled
download) run on master pushes and manual runs, not on PRs. The `Testnet Nightly` workflow seeds the v2 fixture they
read and runs the CLI suite on testnet: its `core` set six nights a week, the `full` set on
Sunday. The funded jobs run only when the fixture secrets are configured, reporting a clear SKIP
when they are not.

## Notes for sandboxed / offline environments

`tenderdash-proto`'s build script downloads a Tenderdash source archive over HTTPS using
its own certificate store, so it fails behind a TLS-intercepting proxy even when `curl`
works. It reads a pre-populated cache, so you can seed the archive yourself:

```sh
curl -sSL -o "$CARGO_TARGET_DIR/tenderdash-v1.8.0.zip" \
  https://github.com/dashpay/tenderdash/archive/v1.8.0.zip
```

(with `CARGO_TARGET_DIR` exported; otherwise the cache lives under the crate's own
`OUT_DIR`, which changes per build profile). The version is `DEFAULT_VERSION` in that crate's
`build.rs` (override it with `TENDERDASH_COMMITISH`).
