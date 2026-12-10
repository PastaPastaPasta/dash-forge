# Cutting a release

1. Set `version` under `[workspace.package]` in `Cargo.toml` to the new version, and merge
   that change to `master`. That PR runs the release pipeline as a dry run, because it
   touches `Cargo.toml`. Make sure all six targets are green.
2. Tag the merge commit `v<version>` and push the tag. `release.yml` then does the rest:
   it builds all six targets (Linux and macOS binaries and the Windows zip) from scratch (no build cache), runs `install.sh` against the
   built archives, writes `SHA256SUMS`, attests the files, and publishes the release with
   generated notes: the install and verify commands, the web app's CID, a "Networks" block
   (the contract groups the binaries embed, read from `forge-contracts/deployments/` at the tag,
   as `dg --version` prints them) and, if `docs/releases/v<version>.md` exists, a link to it.
   The run fails before anything is published in two cases: the tag does not match the
   `Cargo.toml` version, or the tagged commit is not on `master`.
3. **Approve three times.** Three jobs use the protected `release` environment, and each
   waits for a reviewer: `attest + publish` (the GitHub Release), then, after it succeeds,
   `push forge-relay image` (pushes `ghcr.io/<owner>/forge-relay:<version>`, and `:latest`
   for a non-pre-release, built from the checksummed musl archive) and
   `push forge-gateway image` (pushes `ghcr.io/<owner>/forge-gateway:<version>`, and
   `:latest` for a non-pre-release, built from the tagged source, with a build provenance
   attestation stored next to it; its job summary prints the digest to deploy by, see
   [Deploy a release](../hosting/forge-gateway.md#deploy-a-release)). Approving only the first
   publishes the release without the images; the image jobs can be approved later from the
   same run. After the first push of each image, make the package public (owner, once:
   GitHub → Packages → forge-relay / forge-gateway → Package settings → Change visibility):
   ghcr creates new packages private, so `docker pull` and `gh attestation verify oci://…`
   fail for everyone else until then.
4. **Record the web app on Forge (owner, by hand).** The release also carries the web app's
   reproducible IPFS build (`forge-web-<version>.car` and `.cid`, built on two runners that
   must agree). Writing the matching Forge release on Forge's own mirror needs the owner's
   Platform identity, which CI never holds: reproduce the CID locally and run
   `dg release create` with the two files, as
   [Verify the app you loaded](../guides/verify-the-app.md#for-maintainers-publishing-the-forge-release)
   shows.

**If the run fails on a flake, re-run the failed jobs first.** On the tag's run page,
"Re-run failed jobs" repeats only what failed (a dropped crates connection, a macOS runner
timeout) and keeps the built archives. Do that before anything else.

**Emergency release without the web CAR.** A fix to `dg` must not wait on the web app's
IPFS build. If the `web app (IPFS)` job keeps failing and the fix cannot wait, a maintainer
can run the release without it: Actions → Release → Run workflow, on the `v<version>` tag,
with `dry_run` off and `skip_ipfs` on (`gh workflow run release.yml --ref v<version> -f
dry_run=false -f skip_ipfs=true`). It publishes the binaries, `SHA256SUMS` and the images as
usual, behind the same approvals, but no `forge-web-<version>.*` files, and the release notes
say that this release has no web app build. A dispatch runs the tag's own copy of the
workflow, so the tag must have been cut after `skip_ipfs` was added. A tag push never skips
the web build. Do not use this for a flake: re-run it first. Ship the web CAR with the next
release, and do not record a Forge release for the web app of a tag that has none.

The dry run also runs on a PR that touches `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`,
a crate's `Cargo.toml` or `build.rs`, `install.sh`, `build-support/`, the gateway Dockerfile, `release.yml` or
`web-ipfs.yml`. A PR that changes only crate source does not trigger it: the six-platform build
takes about an hour, so after a merge to `master` that touches `crates/` or any of those files
the same dry run builds every target. It builds and packages every target and uploads the
archives as workflow artifacts. It never attests anything or creates a release. Once
`release.yml` is on `master`, you can also
start one by hand: `gh workflow run release.yml --ref <branch> -f dry_run=true`.

**One-time repository setup (admin).** The workflow only publishes from `master` commits,
but the tag itself and the `release` environment are protected in the repository settings:

- Settings → Environments → `release`: add required reviewers, and a deployment rule that
  allows only tags matching `v*`.
- Settings → Rules → Rulesets: a tag ruleset for `v*` that restricts creating, updating
  and deleting those tags to maintainers.
