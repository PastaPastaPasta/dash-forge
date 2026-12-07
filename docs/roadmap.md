# Dash Forge — Product Roadmap (refreshed to `master` @ `9388a4758`, 2026-12-07)

**The promise:** git hosting that nobody can take down. Refs, issues, pull requests, and access control live on Dash Platform under users' own keys. Bulk pack data lives in storage the repository owner chooses (S3-compatible buckets, IPFS, HTTPS) or on Platform, verified against Platform proofs and content hashes. Every convenience host is optional and replaceable; hosted web users verify the static build (`dg verify-app`) or self-host the IPFS release, and CLI proof verification currently relies on one HTTPS quorum service until independent quorum verification lands (D-C).

Sections 1 and 2 preserve the project history and the 2026-09-24 forge-v1 baseline as dated history. Everything else — Current State, §3 (who it is for), §4 (ethos), §5 (decisions), §6 (roadmap and execution tracker), §7 (launch criteria), and §8 (risks) — reflects `master` at `9388a4758` (2026-12-07). Smaller accepted follow-ups live in [BACKLOG.md](../BACKLOG.md).

## Current state (2026-12-07)

| Area | Status on `master` (`9388a4758`) |
|---|---|
| **Mainnet** | Live since 2026-11-24 at [forge.dashhq.org](https://forge.dashhq.org) and `git-forge.dashhq.org` (Platform protocol 14, chain `evo1`). Contract group `H5gXhGVabbSdDdZMesVXevfbvNU8CgSCcHdhx6ekL2eJ` holds `forge-core`, `forge-collab`, `forge-community`, `forge-meta`, and `forge-user` (registered 2026-11-26). Real DASH. |
| **Testnet** | Live since 2026-10-26 at [testnet-forge.dashhq.org](https://testnet-forge.dashhq.org) and `testnet-git-forge.dashhq.org` (Platform protocol 15 since 2026-11-25 19:41:30Z, chain `dash-testnet-51`). Contract group `EXgzBMpwC7RMjSU4WQghLAnfboswsssMGiXRtiV1hmBC` holds the four core contracts (`forge-meta` updated in place to v3), `forge-user` (2026-11-25), and `forge-org` (2026-11-28). |
| **Releases & defaults** | Binaries shipped for Linux, macOS, and Windows across `v0.2.0` (2026-11-22), `v0.3.0` (2026-11-26), `v0.3.1` (2026-11-26), and `v0.3.2` (2026-11-27), with `install.sh`, `cargo binstall`, `SHA256SUMS`, GitHub provenance attestations, container images (`forge-relay`, `forge-gateway`), and reproducible IPFS web builds. Testnet remains the default network of `dg`, `git-remote-dash`, and the GitHub Actions until `v0.4.0` (#804). |
| **Platform SDK** | `v5.1.0` pinned in lockstep across Rust (`Cargo.toml`) and JS (`@dashevo/evo-sdk@5.1.0`, `@dashevo/wasm-sdk@5.1.0`), speaking protocol 14 (mainnet) and protocols 14/15 (testnet). |
| **Wallet & identity** | App Connect v2 (`dashpay://connect`) live in `forge-web` and `dg auth login` (v1 DashConnect removed 2026-11-23). Passkey Vault (`forge-meta` `vaultEntry`), identity-synced settings, and repo-scoped maintainer storage sharing (`forge-user`) are live on both testnet and mainnet. DashPay Android v11.9.2 passed end-to-end verification on a testnet emulator (2026-11-22, before protocol 15 broke testnet wallet sign-in); Dash Wallet iOS v9.1.4 and mainnet real-device verification remain open. |
| **Product features** | Public and private repos, mixed visibility (members-only issues, PRs, branches, environments, bots/agents, make-public, publication dates — Beta items labelled in `forge-web/lib/beta.ts`), and Boards (`forge-meta` `board`/`card`, Kanban/Table/Roadmap web + `dg board`) are live on testnet and mainnet. Organizations (`forge-org`, N-of-M BLS12-381, in-Forge creation and growth) are live on testnet and held on mainnet pending owner approval (#855). |
| **Storage, hosting & ops** | Managed local IPFS (`dg ipfs up`/`pin`/`connect`), one-command Docker backend (`backend.sh`), browser P2P IPFS reads (`libp2p`) with `ipfs.dashhq.org` as the first default gateway, repo pinning and fork copies (`dg repo pin`, `dg repo fork`, web **Pin**/**Fork**), `forge-gateway`, optional `forge-notify` (not yet operated by dashhq), `dash.site` static build, Cloudflare Workers static assets dual-deploy alongside GitHub Pages, and 6-hourly mainnet mirroring (`forge-sync` → `forg3/dash-forge`). |

---

## 1. History

| When | What happened |
|---|---|
| 2026-07-22 | Design brief (`INIT.md`), planning suite (research, architecture, contracts, 6 PRDs, economics model), and nine de-risking spikes led to Design Freeze #1 (**GO**). Testnet forge-v1 registry deployed. |
| 2026-07-22 → 23 | Stages 2–6 built: `forge-core`, `git-remote-dash` (**M1**: byte-identical `git clone`/`git push` round-trip on testnet), `dg` plus `forge-relay` (**M2**: push → webhook → CI check written back), `forge-web` plus `forge-import` (**M3**: web app live, GitHub import within 1.1% of cost estimate), backends and repack/GC (**M4**), and CLI/Playwright e2e suites. |
| 2026-08-06 → 26 | Maintenance: stalled-push watchdog in the importer, GFM tables, persistent in-browser clone cache, and web app moved to `forge.dashhq.org`. |
| 2026-09-10 → 22 | Honesty and correctness pass (PRs #1–#4): repaired broken Rust workspace and silent nightly pass (#1), removed silent 100-row read cap across folds (#2), fixed PR commands that reported unperformed work (#3), and added browse-index publication on push (#4). |
| 2026-09-24 → 26 | `forge-v2` (D-A) registered on devnet moutai and built across CLI, web, importer, relay, and Mirror Action. `forge-v1` removed with no backwards compatibility (D-M). |
| 2026-10-01 → 16 | Devnet sakura replaced bonsia (both now retired; sakura went down on 2026-10-24). Parity wave P1 (#343–#356), `packMirror` (#411), and mixed visibility (Phase 5b, #445–#488) landed. `v0.1.0` was tagged on 2026-10-04 and never published. The 2026-10-16 release audit defined testnet launch criteria L1–L12 (§7). |
| 2026-10-26 → 11-22 | Production four-contract set registered on testnet (2026-10-26); `forge-meta` updated in place for Passkey Vault (`vaultEntry`, v2, 2026-10-26) and Boards (`board`/`card`, v3, 2026-10-27). Managed IPFS (`dg ipfs`), App Connect v2, and `forge-gateway` landed. `v0.2.0` published (2026-11-22) as the first public release. |
| 2026-11-23 → 27 | v1 DashConnect removed (2026-11-23). Mainnet contracts registered (2026-11-24): `forge.dashhq.org` moved to mainnet and testnet moved to `testnet-forge.dashhq.org`. `forge-user` registered on testnet (2026-11-25) and mainnet (2026-11-26). Testnet upgraded to protocol 15 (2026-11-25). `v0.3.0`, `v0.3.1` (Platform SDK `v5.1.0`), and `v0.3.2` shipped. `git-forge.dashhq.org` switched to mainnet (2026-11-27). |
| 2026-11-28 → 12-07 | `forge-org` registered on testnet (2026-11-28, #785) with in-Forge organization creation and growth. Cloudflare Workers static assets dual-deploy (#815) and cutover runbook (#851) landed. `forge-sync` switched to 6-hourly batched mainnet mirrors (`forg3/dash-forge`, #909). |

**What the history shows.** The protocol architecture works on mainnet: consensus-enforced ACLs, proof-verified reads, resumable pushes, encrypted private and members-only content, bring-your-own storage, and cross-client rules verified against shared conformance vectors are live. The next job is security hardening, operational finish (Workers cutover, security headers, legal notices, default network flip), and daily-driver polish.

---

## 2. Historical baseline (verified on `master` @ `b0bc7bb`, 2026-09-24)

> **Historical record.** This section preserves the `forge-v1` starting point that the roadmap was written to fix. Every gap below except the CLI single-source quorum check (gap 6, tracked under D-C) is closed on `master` today.

### What worked on 2026-09-24
- `git clone`/`git push` over `dash://<ownerId>/<repo>`: resumable push, partial clone, `jj` compatibility, consensus-rejected unauthorized pushes.
- `dg`: issues, PRs, releases, collaborator grant/suspend/revoke, cost estimate and audit, repack, reseed, doctor.
- `forge-import`: GitHub import of code, issues, PRs, releases, labels, and milestones with spending cap, dry run, and resume.
- Web: code browsing (tree, blob, README, highlighting, branch switcher), issues, repo creation with cost preview, collaborator management, in-browser fallback clone.

### Gaps that blocked real users on 2026-09-24 (closed unless noted)
1. **Testnet only (closed):** no mainnet registry, hard-coded testnet ids. Closed by per-network deployment records (`forge-contracts/deployments/*.json`) and the 2026-11-24 mainnet registration.
2. **~1.18 DASH per repo with no refund (closed):** structural fee of one contract per repo in `forge-v1`. Closed by shared `forge-v2` contracts (~0.0027 DASH for a public repo create with members-only enabled, [economics.md §5](economics.md)) and removal of `forge-v1`.
3. **Storage backends not wired into push (closed):** `git push` always wrote Platform chunks, S3 lacked SigV4, IPFS lacked pinning and multi-gateway fallback. Closed in Phase 1 (`git push` honors configured storage, SigV4 S3, IPFS/pinning, `dg ipfs`, `backend.sh`, browser `libp2p`, `packMirror`).
4. **No path in for a new user (closed):** no binaries, no DPNS names, raw key paste. Closed by `v0.2.0`–`v0.3.2` binaries and `install.sh`, DPNS everywhere, App Connect v2 wallet sign-in, and Passkey Vault.
5. **Misleading web UI (closed):** hard-coded "verified" chips, fake "Merge" button, broken star/follow/archive controls. Closed in Phase 0 and Phase 5.
6. **Single points of failure in trust and hosting (mostly closed; CLI quorum check open):** GitHub Pages single host, single IPFS gateway, single quorum HTTPS endpoint in web and CLI. Web now cross-checks two quorum sources, supports browser `libp2p` IPFS plus multi-gateway fallback, ships reproducible IPFS and `dash.site` builds, and dual-deploys to Cloudflare Workers. CLI two-source quorum check and SPV remain open (D-C).
7. **No real code review (closed):** no PR diffs, inline comments, web reviews, web PRs/merges, or working forks. Closed in Phase 5.
8. **Red CI nightly (closed for root causes; 14-day mainnet beta gate open):** contrast failure, scenario 07 hang, and transport SKIPs fixed (#10, #14); weekly mainnet smoke run remains open.

---

## 3. Who it's for (the beachhead)

**Users keep custody of their keys and code.** Forge is a static web app plus a CLI and git remote helper. A repository owner chooses where bulk git packs live: an S3-compatible bucket (AWS, R2, B2, RustFS, Garage, MinIO), an IPFS node or pinning service (`dg ipfs up` or `backend.sh`), or Dash Platform credits (highest cost, no external storage). Refs, issues, PRs, releases, and access control live on Dash Platform under users' own keys.

Optional dashhq convenience hosts (`forge.dashhq.org` / `testnet-forge.dashhq.org`, `git-forge.dashhq.org` / `testnet-git-forge.dashhq.org`, `ipfs.dashhq.org`) make reading, cloning over plain HTTPS, and first visits fast, without entering the trust path. Any user or team can ignore them, verify them against Platform, or run their own copies.

Trust comes before commitment. Teams do not move their primary repository to a new host on day one; they add a takedown-resistant mirror first with one workflow file and their own bucket.

| Persona | Why they care | First product they touch |
|---|---|---|
| **OSS maintainer at risk of takedown** (privacy tools, crypto, anything near DMCA or sanctions) | Centralized hosts remove repositories without recourse | **Forge Mirror Action**: continuous GitHub → Forge mirror into their own storage |
| **Dash ecosystem** (target: **`dashpay` mainnet mirrors**) | Dogfooding; credible self-hosting on Dash Platform | Mainnet mirror (`forg3/dash-forge`, `dashpay/*`), then primary hosting |
| **Developers who own their infrastructure** | Own identity, own bucket or NAS (`backend.sh`), own history | `dg` + `git-remote-dash` |
| **Teams with sensitive code** | Private repositories and members-only threads that no host can read | Private repos and mixed-visibility repos (encrypted to members) |
| **Organizations with shared custody** | Repository ownership governed by N-of-M BLS12-381 signatures | `dg org` + `/org` (live on testnet; mainnet gated on #855) |
| **Visitors and contributors** | Browse, clone, file issues, open and review PRs | `forge-web` + plain HTTPS gateway or `dash://` |

**Adoption path:** first a mirror (insurance), then Forge issues, PRs, and boards (a second home), then Forge mainnet as primary host with GitHub as the mirror.

---

## 4. Non-negotiable invariants (the ethos)

Every feature and operational change preserves all six invariants:

1. **Zero trusted servers (optional, replaceable convenience hosts only).** No core capability depends on infrastructure run by the Forge project. Reading, writing, cloning, pushing, verifying, and self-hosted CI all run directly against Dash Platform and user-controlled storage (`dash://` via `git-remote-dash`, direct browser `libp2p` IPFS fetches, self-hosted or IPFS static web builds, user-run `forge-relay` and `forge-runner`). Optional convenience services operated by dashhq — static web hosting (`forge.dashhq.org` / `testnet-forge.dashhq.org` on Cloudflare Workers and GitHub Pages), the read-only HTTPS git gateway (`git-forge.dashhq.org` / `testnet-git-forge.dashhq.org`, [forge-gateway.md](hosting/forge-gateway.md)), the default `ipfs.dashhq.org` gateway, and any optional `forge-notify` instance ([forge-notify.md](hosting/forge-notify.md)) — hold no user keys, own no state, and can vanish or be replaced at any time without data loss.
2. **No server in the data trust path.** Any data host a client talks to (DAPI node, IPFS gateway, HTTPS git gateway, relay, notification service, storage bucket) can lie or disappear. Data correctness comes from Dash Platform cryptographic proofs and content hashes, and availability comes from replication the user controls. Two remaining host-trust boundaries are disclosed explicitly: (a) a compromised static web host can serve modified JavaScript to access unlocked browser keys, so users who do not trust a hosted origin verify the attested static build (`dg verify-app`) or self-host the reproducible IPFS build; (b) CLI proof verification currently reads quorum keys from one HTTPS service until two-source and SPV quorum verification land (D-C).
3. **No protocol moderation.** Forge contracts are registered without Platform contract moderation, so no party can ban identities or delete content at the protocol level. Hosted web builds apply only a transparent, build-time operator curation list (`forge-contracts/config/curation.json`, [hosted-curation.md](hosted-curation.md)) that hides entries from that build's discovery pages without altering Platform state or `dash://` access.
4. **The UI shows only what was verified.** Every verification chip comes from a check that ran and passed, and every button label states exactly what the click performs.
5. **Cost honesty.** Quote every paid write before signing, split into deposit and burn, with DASH primary and optional fiat display. Never spend silently, including on `git push` and `dg org` commands.
6. **Zero workflow change.** Plain `git` and `jj` work through `git-remote-dash`; `dg` mirrors `gh`.

---

## 5. Decisions

### Decided (owner)

| # | Decision | Status (2026-12-07) |
|---|---|---|
| D-A | **Shared `forge-v2` contracts in one contract group with PV14 writer gates** ([forge-v2.md](contracts/forge-v2.md)). Owner-only `maintainer`/`writer` membership docs; `ownerRefersTo` write gates; non-deletable audit types; no per-repo sovereign contract tier. | **Shipped.** Four core contracts (`forge-core`, `forge-collab`, `forge-community`, `forge-meta`) plus `forge-user` are live on testnet and mainnet; `forge-org` is live on testnet and pending mainnet approval (#855). |
| D-B | **Bring your own storage.** Repository packs go to owner-configured backends (S3-compatible, IPFS) or Platform. Manifests and refs stay on Platform. No Forge-run pack hosting defaults. | **Shipped.** Enforced across `git-remote-dash`, `dg`, `forge-web`, `dg ipfs`, `backend.sh`, repo pinning, and fork copies. |
| D-D | **Dedicated deployer identity owns mainnet contracts.** Offline-escrowed identity used exclusively for Forge contract registrations and updates. | **Shipped.** Mainnet deployer `CL4UTHLAyjYDvWNSgzmY7cXiBBba6fDt4BarAqt2XT3y` (contract group `H5gXhGVabbSdDdZMesVXevfbvNU8CgSCcHdhx6ekL2eJ`, no group admins); testnet deployer `3pjHaytsQJg5aKZj3VeqwBPccN7uN3bCJiUNkT8KUBwM`. |
| D-F | **No protocol moderation** on any Forge contract. | **Shipped.** Verified on all testnet and mainnet contracts. |
| D-G | **Users fund their own identities.** No sponsored grants and no mainnet faucet in the product. | **Shipped.** Mainnet onboarding points users to DashPay; faucet links show only on testnet. |
| D-H | **Private repositories ship from the start.** | **Shipped.** Encrypted packs, issues, PRs, comments, reviews, releases, and boards live on testnet and mainnet; independent implementation review open (Criterion 6 / L4). |
| D-I | **Static web hosting only** (no backend runtime), plus reproducible IPFS and `dash.site` builds users can verify and self-host. | **In transition.** Dual-deploying to GitHub Pages and Cloudflare Workers static assets ([hosting.md §9](hosting.md#9-cloudflare-workers-static-assets)); DNS cutover to Workers and Pages retirement precede January 2027 ([workers-cutover.md](launch/workers-cutover.md)). |
| D-J | **Production contracts registered by the owner on testnet and mainnet.** | **Shipped.** Testnet registered 2026-10-26; mainnet registered 2026-11-24 ([networks.md](networks.md)). Retired devnets (moutai, bonsia, sakura) are gone. |
| D-K | **No required external vendor accounts for CI or core testing.** S3 and IPFS tests run against local RustFS and kubo; macOS signing/notarization deferred. | **Active.** macOS release binaries remain unsigned; `SHA256SUMS` and GitHub build-provenance attestations cover every archive. |
| D-L | **Mobile Dash wallet sign-in (App Connect v2) is primary on web and CLI.** | **Shipped in Forge; real-device mainnet + iOS verification open.** `dashpay://connect` shipped in `forge-web` and `dg auth login`; v1 DashConnect removed 2026-11-23 ([wallet-login.md](design/wallet-login.md), [wallet-primary.md](design/wallet-primary.md)). |
| D-M | **`forge-v1` removed with no backwards compatibility** (2026-09-26). | **Done.** |

### Open decisions

| # | Question | Current behavior until decided |
|---|---|---|
| D-C | **CLI trust anchor for quorum keys.** Web cross-checks two HTTPS quorum sources; CLI reads one (`TrustedHttpContextProvider`). | Disclose honestly in `dg doctor` and Verification card; add two-source quorum cross-check in CLI, then SPV quorum verification. |
| D-E | **PR opening spam control.** | Open to any identity with client-side filtering; no token gate. |
| D-N | **Mainnet `forge-org` deployment (#855) and `MEMBER_DOCS_BOUND`.** Approve mainnet registration of `forge-org` and settle the per-member-key `orgMember` lookup cap (`MEMBER_DOCS_BOUND = 1000` in `crates/forge-core/src/org/session.rs`). | Organizations stay enabled on testnet and disabled on mainnet until owner approval. |
| D-O | **Private-repo plaintext label definitions.** `label` already carries `enc`/`epoch` in `forge-core`, while label definitions stay plaintext today (label event values are encrypted). Decide whether to encrypt label definitions or keep plaintext definitions explicitly disclosed. | Disclosed as plaintext in private-repo documentation and UI; sealed private labels stay on the product roadmap pending decision. |
| D-P | **Default network flip to `mainnet` in `v0.4.0` (#804).** | `dg`, `git-remote-dash`, Mirror Action, check action, and GitLab template default to `testnet` until `v0.4.0` ships with the announcement. |
| D-Q | **Durability/risk statement, Terms of Service, and Privacy Notice (L10).** | Owner sign-off required before publishing final legal and risk notices on `forge.dashhq.org`. |

---

## 6. Roadmap

### Completed foundation (Phases 0–5, 5b, and 6a core)

#### Phase 0 — Make it true and green
- [x] Browse index on push (#4) and PR/commit diff renderer (#8).
- [x] Verification card driven by real proof/hash checks (`verified`, `partial`, `unverified`), removing hard-coded badges (#6, #34).
- [x] Honest write controls: Merge gated to writers/maintainers, star/follow read live state, archive implemented (#6).
- [x] Per-network contract configuration loaded from `forge-contracts/deployments/<network>.json` with zero hard-coded ids (#11).
- [x] Nightly root-cause fixes: a11y contrast, scenario 07 timeout, and transport retry verdicts (#10, #14). *(Continuous 14-night mainnet public-beta gate stays tracked in §7.)*

#### Phase 1 — Bring your own storage, for real
- [x] `git push` honors repository storage config (S3 SigV4, IPFS/pinning, Platform fallback) and replication policy (N confirmed targets) (#12).
- [x] Storage profiles in CLI (`dg storage add`, OS keychain / sealed fallback) and web settings, plus encrypted identity sync (`forge-user`) and repo-scoped maintainer storage sharing (`dg storage share`) on testnet and mainnet (#37, #41, #729, #750, #766).
- [x] Browser uploads directly to user storage for public merges, PR branch updates, and release assets.
- [x] `packMirror` on-chain mirror records (`dg storage mirror add`, #411), repo pinning (`dg repo pin` / web **Pin**), and fork pack copies (`dg repo fork` / web **Fork**, #718, #720).
- [x] Managed local IPFS (`dg ipfs up`/`pin`/`connect`), one-command Docker storage backend (`backend.sh`, #719), browser P2P IPFS reads (`libp2p`, #717), and `ipfs.dashhq.org` as first default gateway (#702).
- [x] Survivability drill in CI (`.github/workflows/survivability.yml`, `make survivability`): deletes RustFS bucket, stops kubo, serves app from alternate host and IPFS build, and verifies gateway/relay stay off the `dash://` read path (#192).
- [ ] **On-chain IPFS web release recording:** `release.yml` builds and attests reproducible x86_64/arm64 IPFS CAR, CID, and manifest assets on every release (`v0.2.0`–`v0.3.2`, [verify-the-app.md](guides/verify-the-app.md)); recording each release's CAR and CID SHA-256 on Platform with `dg release create` on `forg3/dash-forge` remains open.

#### Phase 2 — Shared contracts on PV14/PV15
- [x] Shared contract group (`forge-core`, `forge-collab`, `forge-community`, `forge-meta`, plus `forge-user`, plus `forge-org` on testnet), consensus-enforced `maintainer`/`writer` gates, `forge-v1` removed (#38), and `git push` cost guard.
- [x] Platform SDK pinned to `v5.1.0` in lockstep across Rust and JS (#756, #758), supporting protocol 14 (mainnet) and protocols 14/15 (testnet), plus unconfirmed state-transition settlement (#759).
- [x] Limited keys (budget + expiry + contract-group or `--scope core` bounds, #713), `encryptedFor` webhook secrets, and `indexOnly` stars/follows/watches.

#### Phase 3 — Private repositories
- [x] Reviewed cryptographic design ([private-repos.md](security/private-repos.md)): per-repo epoch keys wrapped per member via ECDH, key rotation on member removal, encrypted packs/issues/PRs/comments/reviews/releases/boards, hashed ref names, late-content cut-off (#288), CLI and web decrypt paths, and Verification card disclosure.
- [ ] **Independent client/crypto implementation security review** of private repositories and members-only content (Mainnet Launch Criterion 6 / L4).
- [ ] **Owner decision on private-repo plaintext labels** (D-O) and sealing remaining private metadata (milestones, labels).

#### Phase 4 — Adoptable & mobile wallet sign-in (D-L)
- [x] Release pipeline (`v0.2.0`–`v0.3.2`), checksummed `install.sh`, `cargo binstall`, GitHub provenance attestations, and `forge-relay` / `forge-gateway` container images.
- [x] `dg auth` with OS keychain, sealed 0600 fallback, key backups on replace/logout (#741, #771), DPNS everywhere, and Passkey Vault (`forge-meta` `vaultEntry`, #605, #608).
- [x] App Connect v2 (`dashpay://connect`) live in `forge-web` and `dg auth login` (#655, #663, #712); v1 DashConnect removed 2026-11-23 ([wallet-login.md](design/wallet-login.md), [wallet-primary.md](design/wallet-primary.md)). DashPay Android v11.9.2 verified end-to-end on a testnet emulator (2026-11-22, before protocol 15 broke testnet wallet sign-in).
- [x] Forge Mirror Action, GitHub and GitLab `dg import`, GitLab CI mirror template, `/mirror` wizard, and full user guide suite.
- [ ] **Real-device wallet verification:** complete end-to-end App Connect v2 sign-in and write verification on DashPay Android v11.9.2+ (mainnet) and Dash Wallet iOS v9.1.4+ (mainnet and testnet).
- [ ] **Upstream wallet proposals (`docs/upstream/`):** file and land responder authentication (`app-connect-responder-auth.md`), key-rotation salt, and Dash Forge's known-app branding/callback entry in `dashpay/dash-wallet` and `dashpay/dashwallet-ios`.
- [ ] **Continuous `dg import` loop / `--since` mode:** continuous mirroring currently runs via the Mirror Action or GitLab CI schedule rather than a built-in `dg import` daemon loop.

#### Phase 5 — Daily-driver parity
- [x] Line-level diffs, inline review comments, approve/request-changes, re-review, suggestions, batch apply, and real browser merges for public repositories (fast-forward, 3-way xdiff merge commit, squash, and rebase merge).
- [x] Web PR creation, forks, releases with assets (plus edit/yank/unpublish/restore for sealed releases), Boards (Kanban, Table, Roadmap + `dg board`, #611), labels, assignees, milestones, commit pagination, xdiff-parity blame with edit-aware rename detection, in-repo code search (#345), poll-based inbox, `forge-relay`, `forge-runner`, `forge-gateway`, optional `forge-notify`, and parity wave P1 (#343–#356).
- [ ] **Web file editing** (CodeMirror → commit → push).
- [ ] **Private-repo browser merges and private-to-private mirroring:** open (`forge-web/lib/merge/runner.ts:248` refuses private repositories and directs maintainers to `dg pr merge`).
- [ ] **Public release edit, yank, and restore in the web app** (`dg release` supports `--yanked`; web UI covers sealed releases only).

#### Phase 5b — Mixed visibility (members-only content in public repositories)
- [x] Members-only issues, comments, reviews, letters, maintainer bundles, author **Make public**, environments (`dg env`), Read role, SECURITY.md page, members-only branches and PRs (`dg publish`), narrower branches, branch sharing, bots and agents (`dg bot`, runner agents mode), whole-repo **Make public**, and publication dates (`dg embargo`), with Beta surfaces labelled in `forge-web/lib/beta.ts` (#445–#488, #511).
- [ ] **Graduate Beta features** (`forge-web/lib/beta.ts`: narrower branches, branch sharing, bots and runners, access notices and read letters, agents, bot push access, make this repo public, publication dates).
- [ ] **Deferred mixed-visibility gaps:** members-only releases; PRs from/into narrower branches and web publishing of narrower branches; web UI for branch shares and exposure ledger; embargo reminders from `forge-notify`; `dg` polish (`dg issue comment --public`, `make-public --check` pricing on converted repos, live tests for E812 and deleted-history secrets, required check matching on members-only PRs); Phase 6 audience model (scopes, mounts, `dg publish --to`, `dg repack --publish`, `dg repo private-copy`, time-lock encryption, `.forge/audiences.toml`); upstream Platform asks A1, A3, and A5–A9.

#### Phase 6a — Testnet launch
- [x] Four-contract production set registered on testnet (2026-10-26), followed by `forge-meta` v2/v3, `forge-user` (2026-11-25), and `forge-org` (2026-11-28).
- [x] `v0.2.0`–`v0.3.2` published; `testnet-forge.dashhq.org` and `testnet-git-forge.dashhq.org` live; testnet nightly running.
- [ ] **Durability/risk statement, Terms of Service, and Privacy Notice** (L10) — carried into Phase 6 launch readiness below.

---

### Active work — Phase 6: Mainnet launch hardening & operations

Shipped on mainnet:
- [x] Mainnet contracts registered (2026-11-24, `forge-contracts/deployments/mainnet.json`) and `forge-user` registered on mainnet (2026-11-26, #750).
- [x] `forge.dashhq.org` and `git-forge.dashhq.org` serving mainnet; `testnet-forge.dashhq.org` and `testnet-git-forge.dashhq.org` serving testnet (#678, #685).
- [x] `v0.3.0`, `v0.3.1` (Platform SDK `v5.1.0`), and `v0.3.2` (mainnet `forge-user` + sync key rotation) shipped.
- [x] Cloudflare Workers static assets dual-deploy (`forge-web-mainnet`, `forge-web-testnet`, split `< 20 MiB` WASM chunks, shared attestations) and `dash.site` static build (#726, #815).
- [x] 6-hourly mainnet mirror of Dash Forge (`forge-sync` → `forg3/dash-forge`, #710, #907, #909).

Open launch hardening & operational work (priority order):
- [ ] **P0 security hardening wave:** land fixes across all six lanes — runner (`forge-runner`), core/transport (`forge-core` / `git-remote-dash`), web (`forge-web`), CLI/import (`dg` / `forge-import`), gateway/notify (`forge-gateway` / `forge-notify`), and scripts/CI — and disable `forge-import claim` pending cryptographic on-chain verification (#915).
- [ ] **Cloudflare Workers cutover, 6 HTTP security headers, and GitHub Pages retirement before January 2027:** execute [workers-cutover.md](launch/workers-cutover.md) (testnet first, then mainnet), enforce all six security headers (`Strict-Transport-Security`, `X-Content-Type-Options`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`; [hosting.md §7](hosting.md#7-security-headers)), and retire GitHub Pages before January 2027 (Pages certificates expire 2027-02-18 mainnet and 2027-02-22 testnet, and DNS renewal stops after cutover).
- [ ] **Independent client/crypto security review & label decision:** complete independent client and cryptographic implementation review of private repositories and members-only content (Mainnet Criterion 6 / L4) and resolve the owner decision on private-repo plaintext labels (D-O).
- [ ] **Mainnet `forge-org` deployment (#855) & `MEMBER_DOCS_BOUND` decision:** settle `MEMBER_DOCS_BOUND` (currently 1,000 `orgMember` docs per member key in `crates/forge-core/src/org/session.rs`), obtain owner approval, register `forge-org` on mainnet, and enable mainnet organizations.
- [ ] **Published legal and durability notices (L10):** publish the owner-approved durability/risk statement, Terms of Service, and Privacy Notice on `forge.dashhq.org` alongside live abuse/privacy/security contacts.
- [ ] **On-chain IPFS web release recording:** publish each release's IPFS CAR and CID SHA-256 on Platform with `dg release create` on `forg3/dash-forge`.
- [ ] **Mainnet real-device wallet verification:** verify App Connect v2 sign-in and a write on mainnet with DashPay Android v11.9.2+ and Dash Wallet iOS v9.1.4+.
- [ ] **Mainnet curation, smoke automation, and `v0.4.0` default flip:** populate `SHOWCASE` (`forge-web/lib/view/showcase.ts`), launch `dashpay` mainnet mirrors, enable a weekly mainnet smoke run from a user-funded CI identity, and flip the default network of `dg`, `git-remote-dash`, and the GitHub Actions to `mainnet` in `v0.4.0` (#804).

### Product & engineering roadmap (next & later)

- [ ] **Web file editing:** CodeMirror editor → commit → push from the browser.
- [ ] **Private-repo browser merges and private-to-private mirroring:** open (`forge-web/lib/merge/runner.ts:248` refuses private repositories and directs maintainers to `dg pr merge`).
- [ ] **Sealed private milestones and labels:** encrypt private milestones and (pending D-O) label definitions.
- [ ] **Public release edit, yank, and restore in `forge-web`:** match CLI and sealed-release web parity.
- [ ] **Next.js 14 → 15 upgrade:** upgrade `forge-web` from Next.js `14.2.35` to Next.js 15.
- [ ] **Upstream wallet & Platform proposals (`docs/upstream/`):** responder authentication, login-key rotation salt, Dash Forge known-app branding/callback list, and Platform contract asks A1, A3, and A5–A9.
- [ ] **Beta feature graduation:** polish rough edges and remove Beta badges in `forge-web/lib/beta.ts`.
- [ ] **CLI trust hardening (D-C):** two-source quorum cross-check in `forge-core`/`dg`, followed by SPV quorum verification.
- [ ] **Git LFS pointers:** large file support through content-addressed pointers to user storage.
- [ ] **SHA-256 repositories:** full support for Git SHA-256 object format.
- [ ] **macOS binary signing and notarization:** Apple Developer signing and notarization for release archives.
- [ ] **Self-host Dash Forge primary development on mainnet:** move Dash Forge's primary home from GitHub to `forg3/dash-forge` on mainnet, with GitHub as the mirror.
- [ ] **Later platform evolution:** contract/template versioning, audit-log compaction, and an optional user-run indexer for global cross-repo code search.

### Execution tracker (updated 2026-12-07)

**Landed through 2026-10-16:**
- **Phases 0–2:** browse index (#4), honest UI (#6), diffs (#8), per-network config (#11), nightly fixes (#10, #14), BYO storage on push (#12, #37, #41), survivability drill (#192), reproducible IPFS web build (#233), `forge-v2` contracts and removal of `forge-v1` (#5, #7, #9, #15–#39, #154).
- **Phases 3–5 & 5b:** private repos (#21, #29, #47, #51, #67, #68, #200, #211, #215, #288), limited-key web/CLI auth and Mirror Action (#24, #31, #32, #42, #43, #60, #230), review/merge/blame/code-search parity (#34, #40, #58, #61, #81, #96–#133, #343–#356), `forge-runner` CI (#148, #157, #160, #232, #235, #241), `packMirror` (#411), mixed visibility (#445–#488, #511), and release hardening (`rel1`, #490–#530).

**Landed 2026-10-17 → 2026-12-07:**
- **Testnet launch & `v0.2.0`:** four-contract registration on testnet (2026-10-26), Passkey Vault `vaultEntry` (`forge-meta` v2, #605, #608), Boards `board`/`card` (`forge-meta` v3, #611), managed `dg ipfs` (#589, #594), `forge-gateway`, `forge-notify` wallet-key & expiry hardening (#659, #662), and first published release `v0.2.0` (2026-11-22).
- **Wallet primary & mainnet launch:** App Connect v2 (`dashpay://connect`) in web and `dg auth login` (#655, #663, #712), removal of v1 DashConnect (2026-11-23), mainnet QA pass ([mainnet-qa-2026-11-24.md](launch/mainnet-qa-2026-11-24.md)), mainnet contract registration (2026-11-24, #700), dual mainnet/testnet web sites (#678, #685), and `v0.3.0` (2026-11-26).
- **SDK `v5.1.0`, `forge-user`, and `v0.3.1`–`v0.3.2`:** Platform SDK `v5.1.0` across Rust and JS for protocol 14/15 (#756, #758), unconfirmed write settlement (#759), `forge-user` identity-synced settings and maintainer storage sharing on testnet (#729, #740) and mainnet (#750), sync key rotation (`dg storage sync move-key` / `add-key`, #766), key backup safety (#741, #771), `v0.3.1` (2026-11-26), and `v0.3.2` (2026-11-27).
- **Storage, hosting & organizations:** browser `libp2p` IPFS (#717), `ipfs.dashhq.org` default gateway (#702), `backend.sh` (#719), repo pinning and fork copies (#718, #720, #910, #911, #914), `dash.site` static build (#726, #728), `forge-org` N-of-M BLS12-381 organizations and in-Forge creation/growth on testnet (#723, #724, #785, #786, #788, #789, #821, #822, #824, #825, #848, #849, #892, #906), Cloudflare Workers static assets dual-deploy and cutover runbook (#815, #851), and 6-hourly `forge-sync` mainnet mirroring (#710, #907, #909).

Launch UX/DX remains specified in [docs/design/ux-dx-spec.md](design/ux-dx-spec.md) §11.

---

## 7. Launch criteria (public beta on mainnet)

Public beta is complete when all seven criteria below hold on **mainnet** and the open testnet carryover criteria (L4, L6, L10, L11, L12) are closed:

| # | Criterion | Status (2026-12-07) |
|---|---|---|
| 1 | A user signs in with their mobile Dash wallet via QR code (D-L) and performs a write. | **Partial.** App Connect v2 (`dashpay://connect`) shipped in web and `dg auth login` (one approval per device). Android v11.9.2 passed on a testnet emulator (2026-11-22); iOS v9.1.4 and mainnet real-device verification remain open. |
| 2 | A GitHub user with their own bucket sets up a takedown-resistant continuous mirror in **under 10 minutes**, without building from source and without any Forge-run service. | **Met.** `v0.3.2` binaries, `install.sh`, `/mirror` wizard, and Mirror Action ship end-to-end. |
| 3 | The **survivability drill** passes in CI: for a repository with a second copy (IPFS or Platform) of its packs, any single host, bucket, gateway, relay, or domain disappears and clone and browse keep working. | **Met** for replicated repositories. `.github/workflows/survivability.yml` (`make survivability`) enforces this in CI. Repositories with only one bucket copy are not covered. |
| 4 | Nothing in the UI claims more than was verified; nightly stays green for 14 consecutive days. | **Partial.** Verification card reflects live proof/hash state; 14 consecutive green nights plus weekly mainnet smoke run remain open. |
| 5 | Creating a repo costs **≤ 0.01 DASH**; a 100 KiB push to the user's own bucket costs **< $0.05** in Platform fees. | **Partial.** Public repo create costs ~0.0027 DASH (≤ 0.01 DASH met); a 100 KiB push to own storage costs ~0.004–0.0055 DASH (~$0.12–$0.17 in [economics.md §5](economics.md); recorded pushes in `crates/forge-import/src/gitsync.rs` paid 0.0014–0.0028 DASH), above the $0.05 bound. |
| 6 | Private repos pass independent security review. | **Open.** Design review complete; independent client/crypto implementation review (L4) and owner plaintext-label decision remain open. |
| 7 | `dashpay` and Dash Forge itself run on Forge mainnet. | **Partial.** Dash Forge mirrors `master` and tags to `forg3/dash-forge` every 6 hours (`forge-sync`), while GitHub stays primary; `dashpay` mainnet mirrors and `SHOWCASE` curation remain open. |

### Testnet launch criteria (L1 to L12) — status & mainnet carryover

The testnet release plan defined L1–L12 as its release gate. Criteria that remain open carry directly into mainnet public-beta readiness:

| # | Criterion | Status (2026-12-07) |
|---|---|---|
| L1 | Four production contracts byte-equal to owner-signed Freeze Sheet JSON; group verified; `dg doctor` green. | **Met** on both testnet (2026-10-26) and mainnet (2026-11-24). |
| L2 | SDK pins match live network; live contract and fee suites 100% green. | **Met** (`v5.1.0` lockstep across protocol 14 mainnet and protocol 15 testnet). |
| L3 | Rehearsal stages complete; zero open S1/S2 blockers without signed waiver. | **Met** for testnet and mainnet registration; P0 security hardening wave active for mainnet public beta. |
| L4 | Security sign-off: consensus-rule review before freeze, independent client/crypto review before announcement, vulnerability reporting, secret scanning, push protection, and Dependabot enabled. | **Partial.** Consensus review and repo security controls done; independent client/crypto implementation review remains **open**. |
| L5 | Final GitHub Release with live contract records; `install.sh` and `gh attestation verify` pass on Linux and macOS; Mirror Action mirrors cleanly. | **Met** (`v0.2.0`–`v0.3.2`). |
| L6 | Hosted site serves attested build (`dg verify-app` green), six security headers (`hosting.md §7`), and CAA live. | **Partial.** `dg verify-app` green on mainnet and testnet; six HTTP security headers remain **open** pending Cloudflare Workers cutover ([workers-cutover.md](launch/workers-cutover.md)). |
| L7 | Gateway `/readyz` matches network; HTTPS clone, badges, feeds, cards, and deny list live. | **Met** (`git-forge.dashhq.org` mainnet, `testnet-git-forge.dashhq.org` testnet). |
| L8 | Smoke suite passes; kill switch (`PAGES_NOTICE`) and rollback rehearsed. | **Met.** |
| L9 | Required PR checks network-neutral; testnet nightly green 3 consecutive nights. | **Met** for testnet launch; 14-night gate and weekly mainnet smoke run remain open for mainnet beta. |
| L10 | No user-facing `sakura` outside history and developer pages (`tools/audit/no-devnet-copy.sh`); durability/risk statement, Terms of Service, Privacy Notice, abuse contact, and license notices published. | **Partial.** `no-devnet-copy.sh` and license notices live; owner-approved durability/risk statement, Terms of Service, and Privacy Notice remain **open**. |
| L11 | Incident runbook, credential inventory, announcement channel, curation hide list, gateway deny list, and pinned `SHOWCASE` entries live. | **Partial.** Runbooks, curation list, and deny list live; `SHOWCASE` (`forge-web/lib/view/showcase.ts`) remains empty and **open**. |
| L12 | Real-device wallet run (Android 11.9.2+ and iOS 9.1.4+) completing sign-in and a Forge write. | **Partial.** Android 11.9.2 passed on testnet emulator (2026-11-22); iOS 9.1.4 and mainnet real-device runs remain **open**. |

---

## 8. Risks

| Risk | Mitigation |
|---|---|
| **Platform protocol upgrades break older clients or wallets** (testnet moved to protocol 15 on 2026-11-25, breaking `v0.3.0` and testnet wallet sign-in) | Pin SDK tags in lockstep (`tools/check-sdk-pins.sh`), keep SDK auto-detecting protocol version from proved responses (`v5.1.0`), test against prerelease Platform versions before mainnet activation, and ship patch releases rapidly (`v0.3.1`). |
| **GitHub Pages certificates expire before Pages retirement** (2027-02-18 mainnet, 2027-02-22 testnet; DNS renewal stops after Workers cutover) | Complete Workers DNS cutover, verify live headers and `dg verify-app`, and retire GitHub Pages before January 2027 ([workers-cutover.md](launch/workers-cutover.md)). |
| **Client or cryptographic bugs in private repos or members-only content** | Complete the independent client/crypto security review (Criterion 6 / L4), keep shared Rust/TS conformance vectors pinning every envelope and cut-off rule, and settle the owner decision on plaintext label definitions (D-O). |
| **Security gaps across runner, transport, web, CLI, gateway, and CI** | Execute the six-lane P0 security hardening wave before public beta announcement and disable `forge-import claim` pending cryptographic on-chain verification (#915). |
| **Revoked member deletes their own deletable documents** (Platform does not reference-check deletes) | Every history-bearing type (refs, packs, chunks, config, events, issues, PRs, releases) is non-deletable ([forge-v2.md §4](contracts/forge-v2.md#4-non-deletable-audit-types)). |
| **Single-endpoint quorum trust in CLI** | Web cross-checks two quorum sources; disclose CLI single-source mode honestly until two-source quorum checking and SPV land (D-C). |
| **User storage bucket or IPFS node disappears** | User-chosen N-target replication, `dg reseed --from-local` to restore recorded addresses, `packMirror` (`dg storage mirror add`, `dg repo pin`), fork copies, storage-health warnings, and Platform fallback storage. |
| **Testnet instability disrupts CI** | Distinguish transport flakes from real failures, retry with backoff, and keep required PR checks network-neutral while tracking nightly stability separately. |
| **DASH price volatility** | DASH-primary pricing, optional fiat display, and bring-your-own storage keeping Platform spend small. |
| **Mainnet contract changes cannot be undone** | Rehearse every contract addition or update on testnet first (`forge-org` soaked on testnet since 2026-11-28 before #855), keep dedicated offline-escrowed deployer keys, and register additive contracts (`forge-user`, `forge-org`) rather than mutating live core contracts. |
