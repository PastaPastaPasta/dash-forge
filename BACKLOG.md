# Backlog

Small follow-ups that are known and accepted, not yet scheduled. Larger work lives in [docs/roadmap.md](docs/roadmap.md).

## Open

### Platform SDK

- **Price web writes with `documentCreateCost`.** `@dashevo/evo-sdk` `5.1.0` (introduced in `4.2.0-beta.7`, `platform#5159`) computes a document create's storage (exact, per index, new vs known index values) and processing (estimated) locally. Compare `documentCreateCost` against the measured table in `forge-web/lib/sdk/cost.ts` on the live mainnet and testnet contracts, keep the measured table as the regression check with explicit headroom (and keep measured `Admission` values, which `documentCreateCost` does not price), and retire per-type constants it matches within that headroom ([docs/dev/sdk-vendoring.md](docs/dev/sdk-vendoring.md#from-beta6-to-beta7)).

### Cost estimates

- **Recalibrate own-storage push estimates for existing repositories.** `forge-import` (via `push_fees::estimate_push` in `crates/forge-core/src/cost.rs`) prices every own-storage push as a first write: `MANIFEST_FIRST` at 140M credits (plus `URIS_PER_TARGET` 9M per external target) per manifest and `REF_FIRST` at 92M credits per ref update. That stays a safe upper bound, and it over-estimates pushes into existing repositories (`gitsync::tests::own_storage_estimates_cover_recorded_pushes` records one-ref pushes paying 136–214M credits). Collect traced samples on existing repositories with `RUST_LOG=forge_import::cost=debug`, give existing-repository pushes dedicated figures alongside `MANIFEST_LATER` and `REF_NEW_NAME`, and add the samples to `gitsync::tests::own_storage_estimates_cover_recorded_pushes`.

### Importer (`forge-import`)

- **Support unlimited release assets on public imports (`packManifest` kind 4).** Public release imports currently cap inline assets to the 4,096-byte `release.assets` field (`fit_assets` in `crates/forge-import/src/model.rs`, reporting omitted counts in the footer). Extend public release imports to write a kind-4 `packManifest` ([docs/design/release-asset-manifest.md](docs/design/release-asset-manifest.md)), matching private sealed imports.

## Done

- **Web blame: port xdiff's diff for exact blame parity.** Implemented in `forge-web/lib/view/xdiff.ts` (`xdl_do_diff`, `xdl_cleanup_records`, common-tail trimming) and `forge-web/lib/view/blame-core.ts`, with git-oracle parity assertions in `forge-web/lib/view/blame.test.ts`.
- **Web blame: follow renames with edits.** Implemented in `forge-web/lib/view/renames.ts` (`detectRenames`, porting `git diff -M` exact, basename, and 50% similarity matching with browser read budgets) and wired into `forge-web/lib/view/blame.ts`.
- **Importer (`forge-import`):** merged PR proofs without `code`, release asset prioritization and omitted/unhashed reporting, network chunk-tree depth allowance, unlimited release assets via `packManifest` kind 4 for private (sealed) imports ([docs/design/release-asset-manifest.md](docs/design/release-asset-manifest.md)), and `indexSkipped` reporting (#135).
