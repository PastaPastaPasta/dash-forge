//! `forge-core` — the shared substance behind every Dash Forge binary.
//!
//! Module map (mirrors `docs/design/style-guide.md` §B repo layout):
//!
//! - [`network`] — the network model (testnet / mainnet / named devnet) and per-network
//!   contract ids from the embedded `forge-contracts/deployments/*.json`.
//! - [`platform`] — `PlatformClient` (rs-sdk wrapper, live testnet/mainnet/devnet) and the
//!   `WriteEngine` document create/delete lifecycle + idempotent-retry journal types.
//! - [`repo`] — `RepoService`: the repo-lifecycle API (`create_repo` / `resolve_repo` /
//!   ref + pack-manifest + chunk read/write) `git-remote-dash` calls.
//! - [`refs`] — complete ref-update reads (keyset scan + completeness fallback) shared by
//!   ref listing and PR base-tip resolution.
//! - [`members`] — repository membership: `maintainer` / `writer` documents.
//! - [`collab`] — issues, PRs, reviews, releases, labels, stars and follows on forge-collab,
//!   folding state through [`rules`].
//! - [`pack`] — chunk geometry and the pure split/join chunker.
//! - [`backends`] — the `PackBackend` trait (`platform | ipfs | s3 | https`).
//! - [`storage`] — bring-your-own storage: user profiles, a repo's replication policy,
//!   the push-side `StorageTarget` fan-out, and the gateway-racing reader.
//! - [`rules`] — `FORGE_RULES_V2`: ref resolution, event folds, protected-pattern matching,
//!   membership, numbering, approvals and the pack reader rule.
//! - [`cost`] — fee constants and the storage-cost estimator.
//! - [`cost_audit`] — `dg cost audit`: an identity's estimated Forge spend, from proved
//!   counts of what it created (there is no spend ledger on forge-v2).
//! - [`app_connect`] — App Connect v2, the app side: ask a Dash wallet for a limited key
//!   (request codec, response crypto, verifier, poller) and read its answer from Platform.
//! - [`keystore`] — bridge-format identity JSON parsing with redacted secrets.
//! - [`keyring`] — a private repository's keys on Platform: load and resolve the epochs,
//!   open sealed documents, and write wraps, anchors, rotations and repairs.
//! - [`envelope`] — the `encryptedFor` scheme (`ecdh-secp256k1-aes256-cbc`), matching Platform.
//! - [`webhooks`] — forge-v2 `webhook` documents: create/list/remove, newest-wins, secrets.
//! - [`error`] — the `thiserror` taxonomy mirroring the product error classes.
//! - [`user_error`] — [`user_error::UserError`]: stable code + cause + fix, the exit-code
//!   table, and the mapping from [`Error`] / SDK messages that `dg` and the helper render.
//! - `test_support` (tests and the `test-support` feature only) — the RC1 conformance
//!   validator other crates' tests call.
//!
//! The async rs-sdk integration is confined to [`platform`] (style guide §B: the SDK
//! is touched in exactly one module); every other module is SDK-free, and synchronous except
//! [`app_connect`]'s poll over its own read ports (`test_support` validates with rs-dpp
//! directly, and never ships).

pub mod app_connect;
pub mod backends;
pub mod bot_keys;
pub mod browser_key;
pub mod budget;
pub mod cache;
pub mod ci;
pub mod collab;
pub mod config_file;
pub mod cost;
pub mod cost_audit;
pub mod create;
pub mod env;
pub mod envelope;
pub mod error;
pub mod fiat;
pub mod fork;
pub mod funding;
pub mod history;
pub mod key_handoff;
pub mod key_letters;
pub mod keychain;
pub mod keyring;
pub mod keystore;
pub mod layout;
#[cfg(feature = "cli-logging")]
pub mod logging;
pub mod members;
pub mod members_git;
pub mod mirror;
pub mod narrow;
pub mod network;
pub mod org;
pub mod own_copy;
pub mod pack;
pub mod pack_mirror;
pub mod platform;
pub mod private;
pub mod profile;
pub mod refs;
pub mod repo;
pub mod repo_pin;
pub mod resolve;
pub mod rules;
pub mod scope;
pub mod sealed;
pub mod signing_keys;
pub mod storage;
#[cfg(test)]
pub(crate) mod test_http;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
pub mod unlock_cache;
pub mod user_error;
pub mod user_sync;
pub mod webhooks;

pub use error::{Error, Result};
pub use user_error::UserError;
