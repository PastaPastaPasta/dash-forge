//! A private repository's keys on Platform: the documents behind [`crate::private`]'s pure
//! epoch rules (`docs/security/private-repos.md` §5), read, resolved and written.
//!
//! * [`Keyring::load`] reads the repository's current membership, every `config` and every
//!   `repoKey` (all proof-verified, complete), unwraps the reader's own wraps with the identity
//!   file's `ENCRYPTION` key, and runs [`resolve_epochs`]: the epochs that exist, the one to
//!   write under, the keys the reader holds (wraps plus the `prevEpochKey` chain), the alerts,
//!   and the repair check. It is loaded again **before every write** (§5.3, M2): a rotation
//!   that landed since the last read is picked up, and nothing is written under a superseded
//!   epoch by an honest client.
//! * [`Keyring::open`] is `open_content` (§8.1) for a fetched document: the AD's bind fields,
//!   `$createdAtBlockHeight` and the late-content rule come from the document itself.
//! * The writes: [`create_private_state`] (epoch 0 on a new repo: self-wrap, then the anchor),
//!   [`add_member_wrap`], [`rotate`] (§5.5: wraps for `n+1` to every remaining member, self
//!   first, then the anchor, then the "am I first" check) and [`repair`] (§5.6).
//!
//! No epoch key is ever written to disk. A rotation that dies between its wraps and its anchor
//! is resumed from the chain: the rotator's own self-wrap for the unanchored epoch *is* the
//! journal (it is posted first), and unwrapping it recovers the key.

use std::collections::{BTreeMap, BTreeSet};

use futures::{StreamExt as _, TryStreamExt as _};

use crate::envelope::{self, PrivateKey};
use crate::error::{Error, Result};
use crate::keystore::BridgeIdentity;
use crate::members::{Member, MemberReader};
use crate::platform::wrap::{open_wrap, seal_wrap, WrapParties, WrapProperties, WrapSecret};
use crate::platform::{
    self, best_encryption_key, EncryptionKeyTier, FetchedDocument, FieldValue, IdentityKeyInfo,
    LoadedContract, LoadedIdentity, PlatformClient, QueryFilter, QueryOrder, WriteEngine,
};
use crate::private::epoch::{ConfigRow, MemberRow, WrapRow};
use crate::private::{
    open_content, resolve_epochs, Alert, DocHeader, EpochKey, EpochKeys, EpochResolution, Fields,
    OpenContext, Opened, Private, Unreadable,
};
use crate::private::{release, DocKind, PrivateError};
use crate::rules::v2::{Role, Visibility};
use crate::scope::{DocScope, RepoRef};
use crate::user_error::{codes, UserError};

/// The `repoKey` document type.
pub const DOC_REPO_KEY: &str = "repoKey";
/// The repository `config` document type.
const DOC_CONFIG: &str = crate::refs::DOC_CONFIG;
/// How many proved reads [`rotate`] makes while it waits to see its own anchor, and the pause.
const ANCHOR_POLLS: usize = 20;
const ANCHOR_POLL_DELAY: std::time::Duration = std::time::Duration::from_millis(1500);

/// Identity reads a keyring load runs at once.
const IDENTITY_FETCH_WINDOW: usize = 8;

/// E311: a member of a public repository with members-only content holds no key for it yet
/// (an older client added them without sharing the key). DESIGN §10's copy.
#[must_use]
pub fn no_key_shared(repo: &RepoRef) -> Error {
    UserError::new(
        codes::NO_KEY_SHARED,
        format!(
            "you're a member of {}, but no key has been shared with you yet",
            repo.display()
        ),
    )
    .cause("members-only content is encrypted to each member's key, and no maintainer has shared that key with you yet")
    .fix(format!(
        "ask a maintainer to share it: Repair on the repo page, or `dg repo keys repair {}`",
        repo.display()
    ))
    .into()
}

/// E312: members-only content was asked for in public `repo`, where no maintainer has turned
/// it on (no members key exists).
#[must_use]
pub fn members_only_off(repo: &RepoRef) -> Error {
    UserError::new(
        codes::MEMBERS_ONLY_OFF,
        format!(
            "members-only content is not turned on in {}",
            repo.display()
        ),
    )
    .cause("no maintainer has set up a members key for this repository yet")
    .fix(format!(
        "a maintainer runs `dg repo members enable {}` (it shows the cost first)",
        repo.display()
    ))
    .note("nothing was written")
    .into()
}

const KEY_CHANGE_UNFINISHED: &str =
    "a maintainer's client has not finished changing the members' key";

/// Members-only content that can't be written for now, in words that call nothing private (D25).
fn members_write_refused(repo: &RepoRef, code: &'static str, cause: &str) -> Error {
    UserError::new(
        code,
        format!(
            "members-only content of {} can't be written right now",
            repo.display()
        ),
    )
    .cause(cause)
    .fix(fix_repair(repo))
    .note("nothing was written")
    .into()
}

/// E312 for a members-only write by `maintainer` or another member: a maintainer is told to
/// turn it on (and that the command shows the cost first), anyone else to ask a maintainer
/// (DESIGN §4.1 failure modes, §10).
#[must_use]
pub fn members_only_off_for(repo: &RepoRef, maintainer: bool) -> Error {
    if maintainer {
        return members_only_off(repo);
    }
    UserError::new(
        codes::MEMBERS_ONLY_OFF,
        format!(
            "members-only content is not turned on in {}",
            repo.display()
        ),
    )
    .cause("no maintainer has turned on members-only content for this repository yet")
    .fix(format!(
        "ask a maintainer to turn on members-only content for {}",
        repo.display()
    ))
    .note("nothing was written")
    .into()
}

/// E306 for members-only content when the signer's identity has no usable `ENCRYPTION` key on
/// chain at all (DESIGN D25: "Set up your encryption key", separate from turning members-only
/// content on in a repository).
#[must_use]
pub fn no_encryption_key_set_up(action: &str) -> Error {
    UserError::new(
        codes::NO_ENCRYPTION_KEY,
        format!("{action}: set up your encryption key first"),
    )
    .cause("members-only content is encrypted to each member's encryption key, and your identity has none yet")
    .fix(format!("set up your encryption key: `{FIX_ADD_ENCRYPTION_KEY}` (from your recovery words)"))
    .fix("or in the web app: Settings → Members-only and private content")
    .note("nothing was written")
    .into()
}

/// The fix every "no encryption key" error carries.
pub const FIX_ADD_ENCRYPTION_KEY: &str = "dg auth keys add --encryption";

/// The reader's own `ENCRYPTION` keys: the identity file's private keys whose public key is an
/// `ENCRYPTION` key of the identity on chain (enabled or not: a wrap to a since-disabled key
/// still opens history, §5.4 (1)), and which of them is usable to *send* with (enabled). The
/// default holds none (an anonymous reader's).
#[derive(Default)]
pub struct EncryptionKeys {
    /// key id → (private key, enabled on chain, its tier).
    keys: BTreeMap<u32, (PrivateKey, bool, EncryptionKeyTier)>,
    /// The identity's key every wrap to it goes to ([`platform::best_encryption_key`]).
    current: Option<u32>,
}

impl std::fmt::Debug for EncryptionKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EncryptionKeys")
            .field("ids", &self.keys.keys().collect::<Vec<_>>())
            .field("current", &self.current)
            .finish()
    }
}

impl EncryptionKeys {
    /// The identity file's `ENCRYPTION` keys that match one of `on_chain`'s `ENCRYPTION` keys
    /// (unbound, bound to `core`, or bound to forge-user `user`). An on-chain `ENCRYPTION` key
    /// whose private half the file does not hold (one `dg auth keys add --encryption` added later,
    /// which stores nothing) is derived from the file's recovery words at the identity's DIP-13
    /// key path, when the words reproduce the identity's keys; an identity with no primary key
    /// also gets its forge-user keys the words make at the application path (the key a wallet
    /// hands out at sign-in, [`platform::identity_keys::derive_app_encryption_secrets`]).
    pub fn held(
        bridge: &BridgeIdentity,
        on_chain: &[IdentityKeyInfo],
        core: &str,
        user: Option<&str>,
        network: &platform::Network,
    ) -> Self {
        let mut candidates = envelope::encryption_keys(bridge);
        let in_file: BTreeSet<u32> = candidates.iter().map(|(id, _)| *id).collect();
        let words_match = || platform::identity_keys::recorded_keys_match(bridge, on_chain);
        for k in on_chain
            .iter()
            .filter(|k| k.purpose == "ENCRYPTION" && !in_file.contains(&k.id))
        {
            if !words_match() {
                break;
            }
            if let Some(secret) =
                platform::identity_keys::derive_encryption_secret(bridge, k.id, network)
            {
                if let Ok(private) = PrivateKey::from_slice(secret.as_slice()) {
                    candidates.push((k.id, private));
                }
            }
        }
        if let Some(user) = user.filter(|_| best_encryption_key(on_chain, core, None).is_none()) {
            let forge_user: Vec<&IdentityKeyInfo> = on_chain
                .iter()
                .filter(|k| k.bound_to.as_deref() == Some(user))
                .collect();
            if !forge_user.is_empty() && words_match() {
                for (id, secret) in platform::identity_keys::derive_app_encryption_secrets(
                    bridge,
                    user,
                    &forge_user,
                    network,
                ) {
                    if let Ok(private) = PrivateKey::from_slice(secret.as_slice()) {
                        candidates.push((id, private));
                    }
                }
            }
        }
        let keys = candidates
            .into_iter()
            .filter_map(|(id, private)| {
                let k = on_chain.iter().find(|k| {
                    k.id == id && k.public_key.as_slice() == private.public_key().as_slice()
                })?;
                let tier = k.encryption_tier(core, user)?;
                Some((id, (private, !k.disabled, tier)))
            })
            .collect();
        let current = best_encryption_key(on_chain, core, user).map(|k| k.id);
        Self { keys, current }
    }

    /// Refuse a wrap to oneself when the identity's current encryption key, the one it is
    /// sealed to, is not one held here: it could not be read back.
    pub fn require_current(&self, action: &str) -> Result<()> {
        match self.current {
            Some(id) if !self.enabled_ids().contains(&id) => Err(UserError::new(
                codes::NO_ENCRYPTION_KEY,
                format!("{action}: the key stored on this computer does not hold your encryption key #{id}"),
            )
            .cause(format!("your own key wrap is sealed to your current encryption key, #{id}, and this computer could not read it back"))
            .fix(format!("store a source that holds key #{id}: {}", crate::user_error::FIX_FULL_KEY_LOGIN))
            .fix("for one command: DASH_FORGE_KEY=<identity file>")
            .fix(FIX_WALLET_LOGIN)
            .into()),
            _ => Ok(()),
        }
    }

    /// The **enabled** key the writer rule picks ([`platform::best_encryption_key`]): the one
    /// to wrap from (`senderKeyId`) and to wrap to oneself.
    pub fn sender(&self) -> Option<(u32, &PrivateKey)> {
        self.keys
            .iter()
            .filter(|(_, (_, enabled, _))| *enabled)
            .max_by_key(|(id, (_, _, tier))| (*tier, **id))
            .map(|(id, (k, _, _))| (*id, k))
    }

    /// The keys held, as identity-file entries (`ENCRYPTION` / `MEDIUM`, the private key as hex
    /// and as a WIF for `network`, no derivation path): what `dg auth login` keeps beside a
    /// limited signing key, so private repositories open with no master key on disk, as in the
    /// web app (QW2-004). Disabled ones are kept too: they still open history.
    pub fn to_identity_keys(
        &self,
        network: &platform::Network,
    ) -> Vec<crate::keystore::IdentityKey> {
        use platform::identity_keys::{encryption_key_entry, EncryptionSecret};
        self.keys
            .iter()
            .filter_map(|(id, (k, _, _))| {
                let secret = EncryptionSecret::new(*k.secret_bytes()).ok()?;
                Some(encryption_key_entry(&secret, *id, network, ""))
            })
            .collect()
    }

    /// The ids of the keys held that are enabled on chain.
    pub fn enabled_ids(&self) -> Vec<u32> {
        self.keys
            .iter()
            .filter(|(_, (_, enabled, _))| *enabled)
            .map(|(id, _)| *id)
            .collect()
    }

    /// Every key held, enabled or not (a letter or artifact sent to a since-disabled key still
    /// opens), for [`crate::private::named::Reader`].
    pub fn private_keys(&self) -> Vec<PrivateKey> {
        self.keys
            .values()
            .filter_map(|(k, _, _)| PrivateKey::from_slice(&*k.secret_bytes()).ok())
            .collect()
    }

    /// The private key with `id`, enabled or not.
    fn get(&self, id: u32) -> Option<&PrivateKey> {
        self.keys.get(&id).map(|(k, _, _)| k)
    }

    /// Whether the file holds none.
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

/// E306: `member` (someone else) has no enabled `ENCRYPTION` key on their identity, so the
/// repository key cannot be wrapped to them.
pub fn no_encryption_key(member: &str, action: &str) -> Error {
    UserError::new(
        codes::NO_ENCRYPTION_KEY,
        format!("{action}: {member} has no encryption key"),
    )
    .cause("private repositories encrypt their content to each member's identity ENCRYPTION key, and this identity has no enabled one")
    .fix(format!("they add one themselves: `{FIX_ADD_ENCRYPTION_KEY}`, or Settings → Members-only and private content in the web app"))
    .into()
}

/// E306: the key source on this computer holds no private half of an enabled `ENCRYPTION`
/// key of the signer's identity. Usually the identity has one (`dg auth new`, the bridge and the
/// web app create key 4) and the source is the limited signing key `dg auth login` and
/// `dg auth new` store (QW-040: it said the identity had none, and offered file-only routes).
pub fn no_encryption_key_held(action: &str) -> Error {
    let mut err = no_encryption_key_held_user(
        action,
        "private repositories encrypt their content to each member's identity ENCRYPTION key",
    );
    err = err.fix("for CI on one private repo: `dg repo keys export <owner>/<repo> --reveal-secrets -o repo.dfrk1` and pass it as DASH_FORGE_REPO_KEY");
    err.into()
}

/// [`no_encryption_key_held`] for members-only content of a public repository (DESIGN D25: no
/// "private repo" wording where nothing is private).
pub fn no_members_encryption_key_held(action: &str) -> Error {
    no_encryption_key_held_because(
        action,
        "members-only content is encrypted to each member's encryption key",
    )
}

/// [`no_encryption_key_held`] for an operation that needs the key for `why` (a webhook's secret
/// is encrypted from it, QW-071); the rest of the message and the fixes are the same.
pub fn no_encryption_key_held_because(action: &str, why: &str) -> Error {
    no_encryption_key_held_user(action, why).into()
}

fn no_encryption_key_held_user(action: &str, why: &str) -> UserError {
    UserError::new(
        codes::NO_ENCRYPTION_KEY,
        format!("{action}: the key stored on this computer holds no encryption key"),
    )
    .cause(format!("{why}; the key source in use holds none that matches an enabled one on your identity (a limited key stored by an older dg, or with --signing-only, is a signing key only)"))
    .fix(format!(
        "if your identity has an ENCRYPTION key (`dg auth keys list`), store a source that holds it: {}",
        crate::user_error::FIX_FULL_KEY_LOGIN
    ))
    .fix("for one command: DASH_FORGE_KEY=<identity file>")
    .fix(FIX_WALLET_LOGIN)
    .fix(format!("if it has none: `{FIX_ADD_ENCRYPTION_KEY}` (from the recovery phrase)"))
}

/// The fix for an identity whose encryption key is the one its wallet hands out at sign-in.
const FIX_WALLET_LOGIN: &str =
    "if your identity has no encryption key of its own and you use a DashPay wallet: `dg auth login --wallet` keeps your wallet's key";

/// A `repoKey` document, flattened.
#[derive(Debug, Clone)]
struct WrapDoc {
    id: [u8; 32],
    owner: [u8; 32],
    member: [u8; 32],
    epoch: u32,
    created_at_block_height: Option<u64>,
    recipient_key_id: u32,
    sender_key_id: u32,
    wrapped: Vec<u8>,
    /// The epoch key, when this is one of the reader's own wraps and it opened (§5.4 (4)).
    key: Option<EpochKey>,
}

impl WrapDoc {
    /// The row the epoch rules take; `key_enabled`: whether the wrapped key is still enabled.
    fn row(&self, key_enabled: bool) -> WrapRow {
        WrapRow {
            id: self.id,
            owner: self.owner,
            member_id: self.member,
            epoch: self.epoch,
            created_at_block_height: self.created_at_block_height,
            recipient_key_id: self.recipient_key_id,
            key_enabled,
            key: self.key.clone(),
        }
    }

    fn from_doc(d: &FetchedDocument) -> Option<Self> {
        Some(Self {
            id: platform::decode_identifier(&d.id).ok()?,
            owner: platform::decode_identifier(&d.owner_id).ok()?,
            member: d.field_bytes32("memberId")?,
            epoch: u32::try_from(d.field_u64("epoch")?).ok()?,
            created_at_block_height: d.created_at_block_height,
            recipient_key_id: u32::try_from(d.field_u64("recipientKeyId")?).ok()?,
            sender_key_id: u32::try_from(d.field_u64("senderKeyId")?).ok()?,
            wrapped: d.field_bytes("wrapped")?,
            key: None,
        })
    }
}

/// Every `config` document as the conversion facts take it (§18): `vis`, epoch, height, id.
pub fn config_stamps(configs: &[FetchedDocument]) -> Vec<crate::private::convert::ConfigStamp> {
    configs
        .iter()
        .filter_map(|d| {
            Some(crate::private::convert::ConfigStamp {
                id: platform::decode_identifier(&d.id).ok()?,
                epoch: d.field_u64("epoch").and_then(|e| u32::try_from(e).ok()),
                private: d.field_str("vis").as_deref() == Some(Visibility::Private.as_str()),
                height: d.created_at_block_height.unwrap_or(0),
            })
        })
        .collect()
}

/// A `config` document of a private repository, flattened.
fn config_row(d: &FetchedDocument) -> Option<ConfigRow> {
    Some(ConfigRow {
        id: platform::decode_identifier(&d.id).ok()?,
        owner: platform::decode_identifier(&d.owner_id).ok()?,
        epoch: u32::try_from(d.field_u64("epoch")?).ok()?,
        created_at_block_height: d.created_at_block_height?,
        created_at: d.created_at.unwrap_or(0),
        enc: d.field_bytes("enc").filter(|e| !e.is_empty())?,
    })
}

/// The decrypted state of a private repository's `config` timeline, for the ref rules.
#[derive(Debug, Clone, Default)]
pub struct PrivateConfig {
    /// The newest readable config's default branch (short name: `main`).
    pub default_branch: Option<String>,
    /// Every readable config as the ref rules take it (`$createdAt`, `$id`, patterns).
    pub history: Vec<crate::rules::ConfigDoc>,
    /// The newest readable config's protected patterns.
    pub protected_patterns: Vec<String>,
    /// The newest config's plaintext `backend` (mode, uris), carried into a rotation anchor.
    pub backend: Option<FieldValue>,
    /// The newest config's `archived` flag.
    pub archived: bool,
}

/// The environment variable carrying a single-repository epoch key for CI runners
/// (`dfrk1:<repoId>:<epoch>:<64-hex>`). Scoped to one private repository and epochs `<= epoch`,
/// so a CI runner never needs an identity's `ENCRYPTION` key.
pub const REPO_KEY_ENV: &str = "DASH_FORGE_REPO_KEY";

/// Prefix of an inline single-repository epoch key (`dfrk1:<repoId>:<epoch>:<64-hex>`).
pub const DFRK1_PREFIX: &str = "dfrk1:";

/// A single-repository epoch key parsed from `dfrk1:<repoId>:<epoch>:<64-hex>`.
///
/// The raw key bytes live in [`EpochKey`] (zeroized on drop, redacted `Debug`).
#[derive(Clone)]
pub struct RepoEpochKey {
    /// Repository id this key belongs to (32 bytes).
    pub repo_id: [u8; 32],
    /// Epoch number this key is for.
    pub epoch: u32,
    /// The 32-byte epoch key `K_e`.
    pub key: EpochKey,
}

impl std::fmt::Debug for RepoEpochKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RepoEpochKey")
            .field("repo_id", &platform::encode_identifier(self.repo_id))
            .field("epoch", &self.epoch)
            .field("key", &"<redacted>")
            .finish()
    }
}

impl RepoEpochKey {
    /// Format as `dfrk1:<repoId>:<epoch>:<64-hex>`. Handle the returned [`crate::keystore::Secret`]
    /// as a secret.
    #[must_use]
    pub fn format(&self) -> crate::keystore::Secret {
        let hex = zeroize::Zeroizing::new(hex::encode(self.key.expose()));
        crate::keystore::Secret::new(format!(
            "{DFRK1_PREFIX}{}:{}:{}",
            platform::encode_identifier(self.repo_id),
            self.epoch,
            hex.as_str()
        ))
    }

    /// Parse `dfrk1:<repoId>:<epoch>:<64-hex>`. Errors never echo the key material.
    pub fn parse(value: &str) -> Result<Self> {
        let bad = |why: &str| -> Error {
            UserError::new(
                codes::INVALID_CONFIG,
                format!("could not read {REPO_KEY_ENV}"),
            )
            .cause(format!(
                "{REPO_KEY_ENV} is not a valid dfrk1 key ({why}); expected \
                 dfrk1:<repoId>:<epoch>:<hex>"
            ))
            .fix("export one with `dg repo keys export <owner>/<repo> --reveal-secrets -o repo.dfrk1`")
            .into()
        };
        let rest = value
            .trim()
            .strip_prefix(DFRK1_PREFIX)
            .ok_or_else(|| bad("missing dfrk1: prefix"))?;
        let parts: Vec<&str> = rest.splitn(3, ':').collect();
        let [repo_str, epoch_str, key_hex] = parts[..] else {
            return Err(bad("expected three fields after dfrk1:"));
        };
        if repo_str.is_empty() || epoch_str.is_empty() || key_hex.is_empty() {
            return Err(bad("an empty field"));
        }
        let repo_id = platform::decode_identifier(repo_str)
            .map_err(|_| bad("the repository id is not a valid base58 identifier"))?;
        let epoch: u32 = epoch_str
            .parse()
            .map_err(|_| bad("the epoch is not a number"))?;
        if key_hex.len() != 64 || !key_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(bad("the key must be 64 hex characters (32 bytes)"));
        }
        let raw = zeroize::Zeroizing::new(
            hex::decode(key_hex).map_err(|_| bad("the key is not valid hex"))?,
        );
        let key = EpochKey::from_slice(&raw).ok_or_else(|| bad("the key must be 32 bytes"))?;
        Ok(Self {
            repo_id,
            epoch,
            key,
        })
    }

    /// Read [`REPO_KEY_ENV`] from the environment, if set and non-empty.
    pub fn from_env() -> Result<Option<Self>> {
        let Ok(raw) = std::env::var(REPO_KEY_ENV) else {
            return Ok(None);
        };
        let raw = zeroize::Zeroizing::new(raw);
        if raw.trim().is_empty() {
            return Ok(None);
        }
        Self::parse(&raw).map(Some)
    }
}

fn wrong_repo_key_error(repo: &RepoRef, got_repo_id: &[u8; 32]) -> Error {
    UserError::new(
        codes::INVALID_CONFIG,
        format!(
            "private repo {}: {REPO_KEY_ENV} is for another repository",
            repo.display()
        ),
    )
    .cause(format!(
        "{REPO_KEY_ENV} is for repository {}, but {} has id {}",
        platform::encode_identifier(*got_repo_id),
        repo.display(),
        repo.id()
    ))
    .fix(format!(
        "export the key for this repository: `dg repo keys export {} --reveal-secrets -o repo.dfrk1`",
        repo.display()
    ))
    .into()
}

async fn fetch_party_keys(
    client: &PlatformClient,
    parties: BTreeSet<[u8; 32]>,
) -> Result<BTreeMap<[u8; 32], Vec<IdentityKeyInfo>>> {
    let fetched: Vec<Option<([u8; 32], Vec<IdentityKeyInfo>)>> =
        futures::stream::iter(parties.into_iter().map(|p| async move {
            match client.fetch_identity(&platform::encode_identifier(p)).await {
                Ok(identity) => Ok(Some((p, identity.public_keys()))),
                Err(Error::NotFound) => Ok(None),
                Err(e) => Err(e),
            }
        }))
        .buffered(IDENTITY_FETCH_WINDOW)
        .try_collect()
        .await?;
    Ok(fetched.into_iter().flatten().collect())
}

fn supplied_key_error(repo: &RepoRef, err: crate::private::epoch::SuppliedKeyError) -> Error {
    match err {
        crate::private::epoch::SuppliedKeyError::UnknownEpoch { epoch, current } => UserError::new(
            codes::KEY_MISMATCH,
            format!(
                "{}: {REPO_KEY_ENV} names epoch {epoch}, which does not exist on chain",
                repo.display()
            ),
        )
        .cause(format!("the current epoch on chain is {current:?}"))
        .fix(format!(
            "export the current key: `dg repo keys export {} --reveal-secrets -o repo.dfrk1`",
            repo.display()
        ))
        .into(),
        crate::private::epoch::SuppliedKeyError::CommitMismatch { epoch } => UserError::new(
            codes::KEY_MISMATCH,
            format!(
                "{}: {REPO_KEY_ENV} does not match this repository's key (epoch {epoch})",
                repo.display()
            ),
        )
        .cause(format!(
            "the key in {REPO_KEY_ENV} does not commit to epoch {epoch}'s on-chain anchor"
        ))
        .fix(format!(
            "export the key again: `dg repo keys export {} --reveal-secrets -o repo.dfrk1`",
            repo.display()
        ))
        .into(),
    }
}

/// A private repository's keys, as one reader sees them now.
pub struct Keyring {
    repo_id: [u8; 32],
    /// The repository's visibility: a public repository's key chain ("lane 0") carries no
    /// settings in its anchors.
    visibility: Visibility,
    reader: [u8; 32],
    members: Vec<Member>,
    configs: Vec<FetchedDocument>,
    wraps: Vec<WrapDoc>,
    resolution: EpochResolution,
    /// The rows [`resolve_epochs`] ran over, kept to ask "what if this identity were (not) a
    /// maintainer" before a membership change (§5.3).
    rows: Rows,
    ctx: OpenContext,
    /// The decrypted config timeline, built once at load.
    config: PrivateConfig,
    /// Wraps this reader could not open, by epoch (for `dg repo keys status`).
    unreadable_wraps: Vec<u32>,
    /// A repository made public (§18): its conversion facts. The epoch keys its owner published
    /// are among the resolution's keys.
    conversion: Option<crate::private::convert::Conversion>,
    /// Loaded with no identity ([`Self::load_anonymous`]): no wraps, no identity keys.
    anonymous: bool,
    /// Epoch supplied via `DASH_FORGE_REPO_KEY`, if any (for clear rotation messages).
    supplied_epoch: Option<u32>,
    /// The narrower branches this reader holds keys for (phase 3F, [`Self::set_branch_ring`]):
    /// what opens an `enc` v0x06 ref update.
    branches: std::sync::RwLock<Option<std::sync::Arc<crate::private::branch_key::BranchRing>>>,
}

impl std::fmt::Debug for Keyring {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Keyring")
            .field("resolution", &self.resolution)
            .finish_non_exhaustive()
    }
}

/// The flattened rows of one load.
#[derive(Clone, Default)]
struct Rows {
    members: Vec<MemberRow>,
    configs: Vec<ConfigRow>,
    wraps: Vec<WrapRow>,
}

/// Everything [`Keyring::load`] reads, so a write path can re-use the contracts.
pub struct KeyringIo<'a> {
    /// The connection.
    pub client: &'a PlatformClient,
    /// forge-core, fetched (members and anchor configs).
    pub core: &'a LoadedContract,
    /// The contract that holds the `repoKey` wraps, fetched: forge-collab (RC1 moved them out
    /// of forge-core), or forge-meta on a four-contract set (D44).
    pub repo_keys: &'a LoadedContract,
    /// The repository's scope.
    pub scope: &'a DocScope,
}

impl Keyring {
    /// An offline public-repository reader that knows epoch 0's anchor but holds no epoch keys,
    /// for other crates' access tests. It holds no key material, so it is not feature-gated: a
    /// featured dev-dependency would unify forge-core's `test-support` (rs-dpp) into the shipped
    /// dependency graph the license notices read.
    #[doc(hidden)]
    pub fn keyless_for_tests(repo_id: [u8; 32], reader: [u8; 32], members: Vec<Member>) -> Self {
        Self {
            repo_id,
            visibility: Visibility::Public,
            reader,
            members,
            configs: Vec::new(),
            wraps: Vec::new(),
            resolution: EpochResolution::default(),
            rows: Rows::default(),
            ctx: OpenContext {
                anchors: [(
                    0,
                    crate::private::doc::AnchorRef {
                        id: [0; 32],
                        height: 1,
                        stated_height: 1,
                    },
                )]
                .into(),
                ..OpenContext::default()
            },
            config: PrivateConfig::default(),
            unreadable_wraps: Vec::new(),
            conversion: None,
            anonymous: false,
            supplied_epoch: None,
            branches: std::sync::RwLock::default(),
        }
    }

    /// Read and resolve the keys of `repo` for the identity `reader`, unwrapping its own wraps
    /// with `enc` (its file's `ENCRYPTION` keys). A reader with no keys still loads: it can
    /// see epochs, members and alerts, and every open is `Unreadable(NoKey)`.
    pub async fn load(
        client: &PlatformClient,
        repo: &RepoRef,
        reader: &str,
        enc: &EncryptionKeys,
    ) -> Result<Self> {
        let scope = repo.scope()?;
        let core = client.fetch_contract(&scope.contract_id).await?;
        let repo_keys = client
            .fetch_contract(repo.forge().home(DOC_REPO_KEY))
            .await?;
        Self::load_with(
            &KeyringIo {
                client,
                core: &core,
                repo_keys: &repo_keys,
                scope: &scope,
            },
            repo,
            reader,
            enc,
        )
        .await
    }

    /// [`Self::load`] with an already fetched contract and scope.
    pub async fn load_with(
        io: &KeyringIo<'_>,
        repo: &RepoRef,
        reader: &str,
        enc: &EncryptionKeys,
    ) -> Result<Self> {
        Self::load_as(io, repo, Some(platform::decode_identifier(reader)?), enc).await
    }

    /// The keys anyone holds for `repo` with no identity: none of its members' keys, only the
    /// epoch keys the owner of a repository made public published (§18.3). Reads the members and
    /// configs (the anchors) and, when the repository was made public, its owner's make-public
    /// bundles; never a wrap or an identity.
    pub async fn load_anonymous(client: &PlatformClient, repo: &RepoRef) -> Result<Self> {
        let scope = repo.scope()?;
        let core = client.fetch_contract(&scope.contract_id).await?;
        let repo_keys = client
            .fetch_contract(repo.forge().home(DOC_REPO_KEY))
            .await?;
        let io = KeyringIo {
            client,
            core: &core,
            repo_keys: &repo_keys,
            scope: &scope,
        };
        Self::load_as(&io, repo, None, &EncryptionKeys::default()).await
    }

    async fn load_as(
        io: &KeyringIo<'_>,
        repo: &RepoRef,
        reader: Option<[u8; 32]>,
        enc: &EncryptionKeys,
    ) -> Result<Self> {
        let anonymous = reader.is_none();
        let reader_bytes = reader.unwrap_or([0; 32]);
        let members = MemberReader::new(io.client).list(repo).await?;
        let configs = io
            .client
            .query_all_documents(
                io.core,
                DOC_CONFIG,
                &io.scope.filters([]),
                &[QueryOrder::asc("$createdAt")],
            )
            .await?;
        let wraps: Vec<WrapDoc> = if anonymous {
            Vec::new()
        } else {
            io.client
                .query_all_documents(
                    io.repo_keys,
                    DOC_REPO_KEY,
                    &io.scope.filters([]),
                    &[QueryOrder::asc("memberId")],
                )
                .await?
                .iter()
                .filter_map(WrapDoc::from_doc)
                .collect()
        };
        let supplied = if anonymous {
            None
        } else {
            RepoEpochKey::from_env()?
        };
        if let Some(rk) = &supplied {
            if rk.repo_id != io.scope.repo_id
                && enc.is_empty()
                && repo.visibility == Visibility::Private
            {
                return Err(wrong_repo_key_error(repo, &rk.repo_id));
            }
        }
        let matching_supplied = supplied.filter(|rk| rk.repo_id == io.scope.repo_id);
        let mut keyring = Self {
            repo_id: io.scope.repo_id,
            visibility: repo.visibility,
            reader: reader_bytes,
            members,
            configs,
            wraps,
            resolution: EpochResolution::default(),
            rows: Rows::default(),
            ctx: OpenContext::default(),
            config: PrivateConfig::default(),
            unreadable_wraps: Vec::new(),
            conversion: None,
            anonymous,
            supplied_epoch: matching_supplied.as_ref().map(|rk| rk.epoch),
            branches: std::sync::RwLock::default(),
        };
        keyring.resolve(io, repo, enc, matching_supplied).await?;
        Box::pin(keyring.resolve_conversion(io, repo)).await;
        Ok(keyring)
    }

    /// A repository made public (§18): its conversion facts, and the epoch keys its owner
    /// published, checked against the anchors and added to the keys this reader holds. Reading
    /// the bundles never fails the load: a bundle that cannot be read publishes nothing.
    async fn resolve_conversion(&mut self, io: &KeyringIo<'_>, repo: &RepoRef) {
        use crate::private::convert::{published_keys, Conversion};
        let stamps = config_stamps(&self.configs);
        let anchors = &self.resolution.anchors;
        self.conversion = Conversion::of(self.visibility == Visibility::Public, &stamps, |e| {
            anchors.contains_key(&e)
        });
        let Some(conversion) = self.conversion.filter(|c| c.seal_off_epoch.is_some()) else {
            return;
        };
        let Ok(owner) = platform::decode_identifier(repo.owner_id()) else {
            return;
        };
        let bundles = match crate::repo::RepoService::reader(io.client)
            .make_public_bundles(repo)
            .await
        {
            Ok(b) => b,
            Err(e) => {
                tracing::warn!(error = %e, "the repository's make-public bundles could not be read; its earlier history stays unreadable to this reader");
                return;
            }
        };
        let (keys, alerts) = published_keys(
            &self.repo_id,
            &owner,
            &conversion,
            &self.resolution.anchors,
            &bundles,
        );
        self.resolution
            .add_published(&self.repo_id, &self.rows.configs, keys, alerts);
        self.ctx = self.resolution.open_context(&self.repo_id);
        self.ctx.bots = bot_ids(&self.members);
        self.config = self.decrypt_config();
    }

    async fn resolve(
        &mut self,
        io: &KeyringIo<'_>,
        repo: &RepoRef,
        enc: &EncryptionKeys,
        supplied: Option<RepoEpochKey>,
    ) -> Result<()> {
        // Identity keys are read only where a decision needs them, so wraps nobody may delete
        // (a removed maintainer's, to arbitrary identities) cannot inflate every load: current
        // members (§5.6's "wrap to an enabled key") and the authors of the reader's own wraps
        // who are current maintainers (their sender keys; §5.4 ignores anyone else's wraps).
        let members: BTreeSet<[u8; 32]> = self
            .members
            .iter()
            .filter_map(|m| platform::decode_identifier(&m.identity_id).ok())
            .collect();
        let maintainers: BTreeSet<[u8; 32]> = self
            .members
            .iter()
            .filter(|m| m.role == Role::Maintainer)
            .filter_map(|m| platform::decode_identifier(&m.identity_id).ok())
            .collect();
        let mut parties = if self.anonymous {
            BTreeSet::new()
        } else {
            members
        };
        parties.extend(
            self.wraps
                .iter()
                .filter(|w| w.member == self.reader && maintainers.contains(&w.owner))
                .map(|w| w.owner),
        );
        let keys_of = fetch_party_keys(io.client, parties).await?;
        let enabled = |who: &[u8; 32], id: u32| {
            keys_of
                .get(who)
                .and_then(|ks| ks.iter().find(|k| k.id == id))
                .is_some_and(|k| !k.disabled && k.purpose == "ENCRYPTION")
        };

        let mut unreadable = Vec::new();
        for i in 0..self.wraps.len() {
            if self.wraps[i].member != self.reader {
                continue;
            }
            let key = unwrap_own(io.repo_keys, &self.repo_id, &self.wraps[i], enc, &keys_of);
            if key.is_none() {
                unreadable.push(self.wraps[i].epoch);
            }
            self.wraps[i].key = key;
        }
        let rows: Vec<WrapRow> = self
            .wraps
            .iter()
            .map(|w| w.row(enabled(&w.member, w.recipient_key_id)))
            .collect();
        // who the key is for: the roles `holds_members_key` names (every human role, DESIGN §3.5)
        let memberships: Vec<MemberRow> = self
            .members
            .iter()
            .filter(|m| crate::members::holds_members_key(m.role))
            .filter_map(|m| {
                Some(MemberRow {
                    identity: platform::decode_identifier(&m.identity_id).ok()?,
                    role: m.role,
                    created_at: m.created_at,
                })
            })
            .collect();
        let configs: Vec<ConfigRow> = self.configs.iter().filter_map(config_row).collect();
        self.resolution =
            resolve_epochs(&self.repo_id, &self.reader, &memberships, &configs, &rows);
        if let Some(rk) = supplied {
            self.resolution
                .apply_supplied(&self.repo_id, &configs, rk.epoch, rk.key)
                .map_err(|err| supplied_key_error(repo, err))?;
        }
        self.rows = Rows {
            members: memberships,
            configs,
            wraps: rows,
        };
        self.ctx = self.resolution.open_context(&self.repo_id);
        self.ctx.bots = bot_ids(&self.members);
        self.config = self.decrypt_config();
        unreadable.sort_unstable();
        unreadable.dedup();
        self.unreadable_wraps = unreadable;
        Ok(())
    }

    /// The identity these keys were resolved for.
    pub fn reader(&self) -> &[u8; 32] {
        &self.reader
    }

    /// The repository these keys belong to.
    pub fn repo_id(&self) -> &[u8; 32] {
        &self.repo_id
    }

    /// Whether the repository has a members key: any sealed `config` exists (every private
    /// repository; a public one once a maintainer turned members-only content on, DESIGN
    /// §4.1). The one definition every membership change, `enable` and members-only write
    /// keys on ([`has_members_key`] reads the same rows): it fails toward wrapping, rotating
    /// and refusing, so a sealed config whose anchor does not resolve still counts.
    #[must_use]
    pub fn has_members_key(&self) -> bool {
        !self.rows.configs.is_empty()
    }

    /// The members key of a PUBLIC repository to write with ([`Lane`]): the epoch new
    /// members-only content is sealed under, or the reason there is none (as [`Self::writer`]).
    /// Never a private repository's seams: a lane answers for no git-plane seam.
    pub fn lane(&self, repo: &RepoRef) -> Result<crate::private::Lane> {
        crate::private::Lane::from_resolution(&self.repo_id, &self.resolution)
            .ok_or_else(|| self.no_members_write(repo))
    }

    /// [`Self::no_write`] in the words of members-only content (DESIGN D25: no "private repo"
    /// or "key epoch" where nothing is private): no key shared yet (E311), an alert on the key
    /// (its own code), or a key change a maintainer's client has not finished (E310).
    fn no_members_write(&self, repo: &RepoRef) -> Error {
        if self.resolution.keys.is_empty() {
            return no_key_shared(repo);
        }
        let (code, cause) = match self.alert_error(repo) {
            Some(Error::User(u)) => (
                u.code,
                "the key a maintainer shared with you does not match this repository's",
            ),
            _ => (codes::ROTATION_PENDING, KEY_CHANGE_UNFINISHED),
        };
        members_write_refused(repo, code, cause)
    }

    /// The epoch a bot's new post is sealed under (§23): the current one, unless a non-member has
    /// its key, which opens that epoch's bot posts too.
    pub(crate) fn bot_post_epoch(&self, repo: &RepoRef) -> Result<u32> {
        if !self.has_members_key() {
            return Err(members_only_off_for(repo, false));
        }
        if let Some(e) = self.held_by_non_member(repo) {
            return Err(e);
        }
        self.resolution
            .current_epoch
            .ok_or_else(|| members_only_off_for(repo, false))
    }

    /// A repository made public (§18): its conversion facts, the seal-off epoch taken among
    /// anchored epochs only, as readers take it. `None` for one never private, or private now.
    #[must_use]
    pub fn conversion(&self) -> Option<crate::private::convert::Conversion> {
        self.conversion
    }

    /// The resolution: epochs, anchors, alerts, the repair check.
    pub fn resolution(&self) -> &EpochResolution {
        &self.resolution
    }

    /// The repository's current members.
    pub fn members(&self) -> &[Member] {
        &self.members
    }

    /// The reader's role now.
    pub fn reader_role(&self) -> Option<Role> {
        crate::members::best_role(&self.members, &platform::encode_identifier(self.reader))
    }

    /// The `ENCRYPTION` key ids the reader's own opened wraps for the current epoch went to
    /// (§5.2 rekey: a wrap to the new key means this repository already moved to it).
    pub fn own_current_wrap_keys(&self) -> Vec<u32> {
        let Some(n) = self.resolution.current_epoch else {
            return vec![];
        };
        self.wraps
            .iter()
            .filter(|w| w.member == self.reader && w.epoch == n && w.key.is_some())
            .map(|w| w.recipient_key_id)
            .collect()
    }

    /// Epochs with a wrap to the reader that it could not open.
    pub fn unreadable_wraps(&self) -> &[u32] {
        &self.unreadable_wraps
    }

    /// The epochs the reader can read.
    pub fn readable_epochs(&self) -> Vec<u32> {
        self.resolution.keys.keys().copied().collect()
    }

    /// The raw 32-byte key for `epoch`, when this keyring holds it (`dg repo keys export`).
    #[must_use]
    pub fn raw_epoch_key(&self, epoch: u32) -> Option<&EpochKey> {
        self.resolution.keys.get(&epoch)
    }

    /// The first epoch whose anchor would change (commitment, or which epoch is current) if
    /// `who` became a maintainer (§5.3: adding a maintainer must not change any anchor). Their
    /// earlier configs (from a past maintainer role) would count again, and may come first.
    #[must_use]
    pub fn maintainer_would_move_anchors(&self, who: [u8; 32]) -> Option<u32> {
        // (A config of theirs above the current epoch never counts: it predates the epoch
        // below it being stated, §5.3.)
        let before = &self.resolution;
        let after = self.resolution_if(who, true);
        if after.current_epoch != before.current_epoch {
            return Some(match (before.current_epoch, after.current_epoch) {
                (Some(b), Some(a)) => b.min(a).saturating_add(1),
                _ => 0,
            });
        }
        before
            .anchors
            .iter()
            .find(|(e, a)| after.anchors.get(e).map(|x| x.commit) != Some(a.commit))
            .map(|(&e, _)| e)
    }

    /// The resolution as it would be if `who` did (`maintainer = true`) or did not hold the
    /// maintainer role, everything else unchanged: anchors and wraps count only from current
    /// maintainers (§5.3, §5.4), so a role change can move them.
    #[must_use]
    pub fn resolution_if(&self, who: [u8; 32], maintainer: bool) -> EpochResolution {
        let mut members: Vec<MemberRow> = self
            .rows
            .members
            .iter()
            .filter(|m| m.identity != who || m.role != Role::Maintainer)
            .cloned()
            .collect();
        if maintainer {
            members.push(MemberRow {
                identity: who,
                role: Role::Maintainer,
                created_at: 0,
            });
        }
        resolve_epochs(
            &self.repo_id,
            &self.reader,
            &members,
            &self.rows.configs,
            &self.rows.wraps,
        )
    }

    /// Who anchored the current epoch, when it is burned (§5.3): the maintainer whose rotation
    /// closed it.
    #[must_use]
    pub fn burned_by(&self) -> Option<(u32, [u8; 32])> {
        let n = self.resolution.current_epoch?;
        self.resolution
            .burned
            .contains(&n)
            .then(|| (n, self.resolution.anchors[&n].owner))
    }

    /// The seams to write with: [`Private`] over the write epoch, or the reason there is none
    /// (E307 no key at all, E308/E309 an alert, E310 a current epoch this reader cannot use).
    pub fn writer(&self, repo: &RepoRef) -> Result<Private> {
        Private::from_resolution(&self.repo_id, &self.resolution).ok_or_else(|| self.no_write(repo))
    }

    /// Refuse a reader that holds no key at all (E307, or the alert that explains why).
    /// Reading needs no write epoch, so a member of a repo mid-rotation can still read history.
    pub fn require_key(&self, repo: &RepoRef) -> Result<()> {
        if self.resolution.keys.is_empty() {
            return Err(self.no_read(repo));
        }
        Ok(())
    }

    /// Open a whole sealed artifact whose manifest says `size_bytes` (§3.5), under any epoch
    /// the reader holds.
    pub fn open_pack(&self, repo: &RepoRef, sealed: &[u8], size_bytes: u64) -> Result<Vec<u8>> {
        self.require_key(repo)?;
        crate::private::pack::open(sealed, size_bytes, |e| self.ctx.keys.get(&e))
            .map_err(|e| sealed_error(&e))
    }

    fn alert_error(&self, repo: &RepoRef) -> Option<Error> {
        self.resolution.alerts.iter().find_map(|a| match a {
            Alert::KeyMismatch { epoch, author } => Some(
                UserError::new(
                    codes::KEY_MISMATCH,
                    format!("{}: a maintainer gave you a key that isn't this repo's key (epoch {epoch})", repo.display()),
                )
                .cause(format!(
                    "the repoKey from {} does not commit to epoch {epoch}'s anchor",
                    platform::encode_identifier(*author)
                ))
                .fix(fix_repair(repo))
                .into(),
            ),
            Alert::ChainBroken { epoch, author } => Some(
                UserError::new(
                    codes::KEY_CHAIN_BROKEN,
                    format!("{}: the key chain is broken at epoch {epoch}", repo.display()),
                )
                .cause(format!(
                    "the anchor by {} does not carry a previous key that opens the epoch before it",
                    platform::encode_identifier(*author)
                ))
                .fix("ask that maintainer to re-wrap the older epoch to you")
                .into(),
            ),
            Alert::RotationRequired { .. }
            | Alert::EpochGap { .. }
            | Alert::PublishedKeyMismatch { .. } => None,
        })
    }

    fn no_read(&self, repo: &RepoRef) -> Error {
        if let Some(e) = self.alert_error(repo) {
            return e;
        }
        if self.reader_role() == Some(Role::Bot) {
            // a bot never holds the members key (§23): no repair gives it one
            return UserError::new(
                codes::NOT_A_KEY_HOLDER,
                format!("private repo {}: a bot holds no key for it", repo.display()),
            )
            .cause("bots never get a repository's key; they read only what a member shares with them for one job")
            .fix("ask a member with Write access to share the thread with this bot")
            .into();
        }
        let member = self.reader_role().is_some();
        let (why, fix) = if member {
            (
                "you are a member, but no current maintainer has wrapped the repo key to your encryption key yet".to_string(),
                fix_repair(repo),
            )
        } else {
            // QW3-065: an add without the member's consent is refused (E604), so the accept
            // comes first; a removed member is told so instead of being sent to a repair.
            let joined = format!(
                "not a member yet? run `dg collab accept {repo}` first (your consent), then ask \
                 the owner to run `dg collab add {repo} {} --role writer`",
                platform::encode_identifier(self.reader),
                repo = repo.display(),
            );
            return UserError::new(
                codes::NOT_A_KEY_HOLDER,
                format!("private repo {}: you hold no key for it", repo.display()),
            )
            .cause("you are not a member of this private repository, or you were removed from it")
            .fix(joined)
            .fix("removed? what was written after your removal is sealed to keys you are not given")
            .into();
        };
        UserError::new(
            codes::NOT_A_KEY_HOLDER,
            format!("private repo {}: you hold no key for it", repo.display()),
        )
        .cause(why)
        .fix(fix)
        .into()
    }

    /// The refusal to write under a current key a non-member has (§5.6); `None` when none does.
    fn held_by_non_member(&self, repo: &RepoRef) -> Option<Error> {
        let n = self.resolution.current_epoch?;
        let r = self.resolution.repair.as_ref()?;
        if r.non_members.is_empty() {
            return None;
        }
        if repo.visibility != Visibility::Private {
            return Some(members_write_refused(
                repo,
                codes::ROTATION_PENDING,
                KEY_CHANGE_UNFINISHED,
            ));
        }
        let who: Vec<String> = r
            .non_members
            .iter()
            .map(|m| platform::encode_identifier(*m))
            .collect();
        Some(
            UserError::new(
                codes::ROTATION_PENDING,
                format!(
                    "private repo {}: a non-member holds the current key (epoch {n})",
                    repo.display()
                ),
            )
            .cause(format!(
                "{} has the key of epoch {n}; nothing is written until a maintainer rotates",
                who.join(", ")
            ))
            .fix(format!(
                "`dg repo keys repair {}` (a maintainer)",
                repo.display()
            ))
            .note("nothing was written")
            .into(),
        )
    }

    fn no_write(&self, repo: &RepoRef) -> Error {
        if self.resolution.keys.is_empty() {
            return self.no_read(repo);
        }
        if let Some(e) = self.alert_error(repo) {
            return e;
        }
        if let Some(e) = self
            .resolution
            .current_epoch
            .filter(|n| self.resolution.keys.contains_key(n))
            .and_then(|_| self.held_by_non_member(repo))
        {
            return e;
        }
        if let Some((n, by)) = self.burned_by() {
            return UserError::new(
                codes::ROTATION_PENDING,
                format!("private repo {}: key epoch {n} is burned", repo.display()),
            )
            .cause(format!(
                "{} closed it (its key may have reached someone it must not): nothing is written under it until a maintainer rotates",
                platform::encode_identifier(by)
            ))
            .fix(fix_repair(repo))
            .note("nothing was written")
            .into();
        }
        if let (Some(supplied), Some(current)) =
            (self.supplied_epoch, self.resolution.current_epoch)
        {
            if supplied < current && !self.resolution.keys.contains_key(&current) {
                return UserError::new(
                    codes::ROTATION_PENDING,
                    format!(
                        "private repo {}: {REPO_KEY_ENV} is for epoch {supplied}, but the repo rotated to epoch {current}",
                        repo.display()
                    ),
                )
                .cause(format!(
                    "a rotation to epoch {current} landed; {REPO_KEY_ENV} only covers epochs up to {supplied}"
                ))
                .fix(format!(
                    "export the new key: `dg repo keys export {} --reveal-secrets -o repo.dfrk1`, update the {REPO_KEY_ENV} secret, then delete repo.dfrk1",
                    repo.display()
                ))
                .note("nothing was written")
                .into();
            }
        }
        UserError::new(
            codes::ROTATION_PENDING,
            format!(
                "private repo {}: the current key epoch is not one you can write under yet",
                repo.display()
            ),
        )
        .cause(format!(
            "the current epoch is {:?} and you hold keys for {:?}: a rotation landed and no maintainer has wrapped its key to you",
            self.resolution.current_epoch,
            self.readable_epochs()
        ))
        .fix(fix_repair(repo))
        .note("nothing was written")
        .into()
    }

    /// `open_content` (§8.1) for a fetched document of `kind`, with its bind fields read from
    /// the document. A private document with no `enc` is `Malformed`.
    pub fn open(&self, kind: DocKind, d: &FetchedDocument) -> Opened {
        let Some(enc) = d.field_bytes("enc").filter(|e| !e.is_empty()) else {
            return Opened::Malformed;
        };
        // a stated `aud` (mainnet L1) names the envelope's class (consensus checks it too)
        if !crate::rules::aud::aud_agrees(d.field_u64("aud"), enc.first().copied()) {
            return Opened::Malformed;
        }
        let Some(mut header) = header_of(kind, d) else {
            return Opened::Malformed;
        };
        // a narrower branch's ref update (phase 3F) opens with its branch key, never the members
        // key; without the ring it is a later envelope, shown and never opened
        if enc[0] == crate::private::branch_key::V6 {
            let Some(ring) = self.branch_ring() else {
                return Opened::Unreadable(Unreadable::UnknownVersion);
            };
            if self.visibility != Visibility::Public
                || d.field_str("vis").as_deref() != Some("public")
            {
                return Opened::Malformed;
            }
            header.vis = Visibility::Public;
            return ring.open(&header, &enc);
        }
        // Which envelope a document may carry follows its OWN `vis` (private-repos.md §17, §18),
        // which consensus held equal to its repository's visibility when it was written: a
        // repository made public keeps its earlier documents' `vis: "private"`, and they open as
        // private documents. A type without one (an `event`) is the repository's, except a
        // v0x01 event in a repository made public, which only a private era wrote. A public
        // document in a private repository cannot exist (a repository never becomes private):
        // malformed.
        match crate::private::convert::open_vis(
            d.field_str("vis").as_deref(),
            self.visibility,
            self.conversion.is_some(),
            enc.first().copied(),
        ) {
            Some(vis) => header.vis = vis,
            None => return Opened::Malformed,
        }
        let opened = open_content(&self.ctx, &header, &enc);
        // judged by the newest write, as the late rule is: an edit re-seals the text
        let written = match (
            header.created_at_block_height,
            header.updated_at_block_height,
        ) {
            (Some(c), Some(u)) => Some(c.max(u)),
            (c, u) => c.or(u),
        };
        // A members-only (v0x03) document's commitment is to its own key: a mismatch is a
        // forged, relabelled or moved document, never an earlier use of the epoch number, so it
        // stays `CommitMismatch` and is counted, never dropped silently (DESIGN §4.1).
        let members = matches!(
            enc.first(),
            Some(&(crate::private::doc::V3 | crate::private::doc::V5))
        );
        let earlier = !members
            && matches!(
                opened,
                Opened::Unreadable(Unreadable::BadTag | Unreadable::CommitMismatch)
            )
            && self.earlier_use(header.epoch, written);
        if earlier {
            Opened::Unreadable(Unreadable::EarlierUse)
        } else {
            opened
        }
    }

    /// Attach the narrower branches this reader holds keys for (read from its `branchKey`
    /// letters), replacing any attached before: [`Self::open`] then opens their ref updates.
    pub fn set_branch_ring(&self, ring: std::sync::Arc<crate::private::branch_key::BranchRing>) {
        *self
            .branches
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(ring);
    }

    /// The narrower branches attached ([`Self::set_branch_ring`]).
    #[must_use]
    pub fn branch_ring(&self) -> Option<std::sync::Arc<crate::private::branch_key::BranchRing>> {
        self.branches
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// The per-object key `K_obj` of the members-only (`enc` v0x03) `kind` document `d`, which a
    /// maintainer publishes in a make-public bundle (DESIGN §4.6): only when this reader opens it
    /// ([`Self::open`]: the epoch, the late-content rule, the commitment, GCM), and only for a
    /// kind bundles publish. `None` otherwise.
    #[must_use]
    pub fn obj_key(
        &self,
        kind: DocKind,
        d: &FetchedDocument,
    ) -> Option<zeroize::Zeroizing<[u8; 32]>> {
        if !matches!(self.open(kind, d), Opened::Readable(_)) {
            return None;
        }
        let enc = d.field_bytes("enc")?;
        let header = header_of(kind, d)?;
        crate::private::doc::members_obj_key(self.ctx.keys.get(&header.epoch)?, &header, &enc)
    }

    /// [`Self::obj_key`] for the kinds a `read` key letter hands on (a pull request's own text
    /// and member events too, [`crate::private::doc::shares_kind`]), under the same conditions:
    /// only what this reader opens.
    #[must_use]
    pub fn read_obj_key(
        &self,
        kind: DocKind,
        d: &FetchedDocument,
    ) -> Option<zeroize::Zeroizing<[u8; 32]>> {
        if !matches!(self.open(kind, d), Opened::Readable(_)) {
            return None;
        }
        let enc = d.field_bytes("enc")?;
        let header = header_of(kind, d)?;
        crate::private::doc::read_obj_key(self.ctx.keys.get(&header.epoch)?, &header, &enc)
    }

    /// [`release::open`] (§16.4) for a fetched `release` document. A `BadTag` revision created
    /// before the block time of stated(e) is `EarlierUse`: a release has no block height, so
    /// this is judged by its client-set `$createdAt`, best-effort (§16.3).
    pub fn open_release(&self, d: &FetchedDocument) -> release::Opened {
        let Some(stored) = stored_release(d) else {
            return release::Opened::Malformed;
        };
        let opened = release::open(&self.ctx, &stored);
        let earlier = matches!(opened, release::Opened::Unreadable(Unreadable::BadTag))
            && matches!(
                (stored.epoch.and_then(|e| self.stated_at(e)), d.created_at),
                (Some(stated), Some(at)) if at < stated
            );
        if earlier {
            release::Opened::Unreadable(Unreadable::EarlierUse)
        } else {
            opened
        }
    }

    /// [`crate::private::board::open`] (private-repos.md §4.6) for a stored `board` or `card`
    /// under this reader's keys, anchors and members.
    #[must_use]
    pub fn open_board(
        &self,
        d: &crate::private::board::StoredBoardDoc,
    ) -> crate::private::board::Opened {
        crate::private::board::open(&self.ctx, d)
    }

    /// Whether an artifact sealed under `epoch` and first recorded at block height `height` was
    /// uploaded after the late-content cut-off for that epoch, whoever uploaded it (§8.2):
    /// `stated(next(e)) + GRACE_BLOCKS`, or at any height under a burned epoch. A named sealed
    /// release asset list stays readable (the revision's `enc` commits to it), but maintainers
    /// are warned: a member removed by the rotation may read it (§16.5).
    #[must_use]
    pub fn uploaded_late(&self, epoch: u32, height: u64) -> bool {
        crate::private::doc::is_late(&self.ctx.anchors, &self.ctx.burned, epoch, height, false)
    }

    /// Whether anything recorded at `height` could be [`Self::uploaded_late`] under some epoch:
    /// false before every epoch's cut-off, with none burned, so there is no header to read.
    #[must_use]
    pub fn may_be_late(&self, height: u64) -> bool {
        !self.ctx.burned.is_empty()
            || self
                .ctx
                .anchors
                .keys()
                .any(|&e| self.uploaded_late(e, height))
    }

    /// The subkeys of `epoch`, when this reader holds them: a sealed artifact names its own
    /// epoch, which may be older than the document that points at it (§16.5).
    pub fn epoch_keys(&self, epoch: u32) -> Option<&EpochKeys> {
        self.ctx.keys.get(&epoch)
    }

    /// The subkeys of the write epoch, when there is one and this reader holds them.
    pub fn write_epoch_keys(&self) -> Option<&EpochKeys> {
        self.resolution.write_epoch.and_then(|e| self.epoch_keys(e))
    }

    /// The `$createdAt` of stated(e): the earliest config of `epoch` at the block height where
    /// its key was first stated on chain (§5.3). A config without `enc` states no key and is
    /// not counted (as in the web's `statedAtOf`).
    fn stated_at(&self, epoch: u32) -> Option<u64> {
        let height = self.resolution.anchors.get(&epoch)?.stated_height;
        self.configs
            .iter()
            .filter(|c| {
                c.created_at_block_height == Some(height)
                    && c.field_u64("epoch") == Some(u64::from(epoch))
                    && c.field_bytes("enc").is_some_and(|e| !e.is_empty())
            })
            .filter_map(|c| c.created_at)
            .min()
    }

    /// Whether something written at `height` under `epoch` predates the moment the epoch's
    /// current key was first stated on chain (stated(e), §5.3; a re-anchor does not move it):
    /// it was sealed under an earlier use of the number, not tampered with.
    pub fn earlier_use(&self, epoch: u32, height: Option<u64>) -> bool {
        let anchor = self.resolution.anchors.get(&epoch);
        matches!((anchor, height), (Some(a), Some(h)) if h < a.stated_height)
    }

    /// Owner markers from every config, opened only with its anchored epoch key (§18.5).
    pub fn active_seal_off(&self, owner: &[u8; 32]) -> crate::private::convert::ActiveSealOff {
        crate::private::convert::active_seal_off(&self.seal_off_configs(), owner)
    }

    fn confirms_seal_off(
        &self,
        owner: &[u8; 32],
        marker: &crate::private::convert::SealOffMarker,
    ) -> bool {
        use crate::private::convert::SealOffOpening;
        let value = marker.encode();
        self.seal_off_configs().iter().any(|c| {
            c.owner == *owner
                && c.private
                && c.epoch == Some(marker.boundary_epoch)
                && matches!(&c.opening, SealOffOpening::Opened(Some(v)) if *v == value)
        })
    }

    fn seal_off_configs(&self) -> Vec<crate::private::convert::SealOffConfig> {
        use crate::private::convert::{SealOffConfig, SealOffOpening};
        self.configs
            .iter()
            .filter(|d| {
                !d.field_u64("epoch")
                    .and_then(|e| u32::try_from(e).ok())
                    .is_some_and(|e| self.resolution.burned.contains(&e))
            })
            .map(|d| {
                let epoch = d.field_u64("epoch").and_then(|e| u32::try_from(e).ok());
                let enc = d.field_bytes("enc").unwrap_or_default();
                let opening = match epoch.and_then(|e| self.resolution.anchors.get(&e)) {
                    Some(a)
                        if enc.first() == Some(&crate::private::doc::V2)
                            && enc.len() >= crate::private::doc::MIN_V2
                            && a.commit.is_some_and(|c| enc[1..33] != c) =>
                    {
                        SealOffOpening::OtherKey
                    }
                    Some(a) if a.commit.is_some() => match epoch
                        .and_then(|e| self.epoch_keys(e))
                        .filter(|keys| a.commit.is_some_and(|commit| keys.commits_to(&commit)))
                        .zip(header_of(DocKind::Config, d))
                    {
                        Some((keys, header)) => {
                            match crate::private::doc::open_with(keys, &header, &enc, true) {
                                Opened::Readable(f) => SealOffOpening::Opened(f.seal_off),
                                _ => SealOffOpening::Unreadable,
                            }
                        }
                        None => SealOffOpening::Unreadable,
                    },
                    _ => SealOffOpening::Unreadable,
                };
                SealOffConfig {
                    id: platform::decode_identifier(&d.id).unwrap_or_default(),
                    owner: platform::decode_identifier(&d.owner_id).unwrap_or_default(),
                    epoch,
                    private: d.field_str("vis").as_deref() == Some("private"),
                    height: d.created_at_block_height.unwrap_or(0),
                    opening,
                }
            })
            .collect()
    }

    /// The decrypted config timeline and the newest readable settings.
    pub fn config(&self) -> &PrivateConfig {
        &self.config
    }

    fn decrypt_config(&self) -> PrivateConfig {
        let mut out = PrivateConfig::default();
        let mut newest: Option<(&FetchedDocument, Fields)> = None;
        for d in &self.configs {
            let Opened::Readable(fields) = self.open(DocKind::Config, d) else {
                continue;
            };
            out.history.push(crate::rules::ConfigDoc {
                id: d.id.clone(),
                created_at: d.created_at.unwrap_or(0),
                protected_patterns: fields.protected_patterns.clone(),
                author: Some(d.owner_id.clone()),
            });
            let key = |doc: &FetchedDocument| (doc.created_at.unwrap_or(0), doc.id.clone());
            if newest.as_ref().is_none_or(|(n, _)| key(d) > key(n)) {
                newest = Some((d, *fields));
            }
        }
        if let Some((d, f)) = newest {
            out.default_branch = f.default_branch.map(|b| short_branch(&b).to_string());
            out.protected_patterns = f.protected_patterns;
            out.backend = d.fields.get("backend").cloned();
            out.archived = d.field_bool("archived");
        }
        out
    }

    /// The raw keys the resolution holds (for tests and for the rotation's `prevEpochKey`).
    fn epoch_key(&self, epoch: u32) -> Option<&EpochKey> {
        self.resolution.keys.get(&epoch)
    }

    /// The raw keys of the epochs below `seal_off` that this reader holds: what the owner of a
    /// repository made public publishes with "Everything" (mixed-visibility DESIGN §4.10 step 7,
    /// `private-repos.md` §18.3). Never an epoch at or above `seal_off`, the seal-off rotation's,
    /// under which everything written from the conversion on stays members-only.
    #[must_use]
    pub fn epoch_keys_below(&self, seal_off: u32) -> BTreeMap<u32, EpochKey> {
        self.resolution
            .keys
            .range(..seal_off)
            .map(|(&e, k)| (e, k.clone()))
            .collect()
    }

    /// The chain link of `epoch`'s anchor (`prevEpoch`, `prevEpochKey`, `skipEpochKey`, burned),
    /// which every later config of the epoch repeats (§4.3). `None` for epoch 0; an error when
    /// the anchor does not open.
    pub fn link_of(&self, epoch: u32) -> Result<Option<ChainLink>> {
        if epoch == 0 {
            return Ok(None);
        }
        let anchor = self
            .resolution
            .anchors
            .get(&epoch)
            .ok_or_else(|| Error::Config(format!("key epoch {epoch} has no anchor")))?;
        let doc = self
            .configs
            .iter()
            .find(|d| platform::decode_identifier(&d.id).ok() == Some(anchor.id))
            .ok_or_else(|| {
                Error::Config(format!("the anchor of key epoch {epoch} was not read"))
            })?;
        match self.open(DocKind::Config, doc) {
            Opened::Readable(f) => match f.prev_epoch {
                Some(prev) => Ok(Some(ChainLink {
                    prev,
                    prev_key: f.prev_epoch_key,
                    skip_key: f.skip_epoch_key,
                    burned: f.burned,
                })),
                None => Err(PrivateError::Malformed.into()),
            },
            _ => Err(Error::Config(format!(
                "the anchor of key epoch {epoch} does not open with your keys"
            ))),
        }
    }
}

/// The chain fields of a config for `e ≥ 1` (§4.3, §5.3): `prevEpoch = e − 1`; `prevEpochKey`
/// unless burned; `skipEpochKey` when `e − 1` is burned (the key of the nearest epoch below the
/// burned run that is not burned); the burned flag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainLink {
    /// `prevEpoch`.
    pub prev: u32,
    /// `prevEpochKey` (none on a burned config).
    pub prev_key: Option<EpochKey>,
    /// `skipEpochKey`.
    pub skip_key: Option<EpochKey>,
    /// Tag 11.
    pub burned: bool,
}

impl ChainLink {
    /// The link's fields on top of `f`.
    pub fn apply(&self, f: Fields) -> Fields {
        Fields {
            prev_epoch: Some(self.prev),
            prev_epoch_key: self.prev_key.clone(),
            skip_epoch_key: self.skip_key.clone(),
            burned: self.burned,
            ..f
        }
    }
}

/// E307 for a private repository whose newest ref updates are sealed under key `epoch`, which
/// the reader holds no key for ([`crate::refs::newer_unreadable_epoch`], QW4-012): the refs it
/// can read are out of date, so every ref read (`git fetch` / `ls-remote`, a push, `dg pr`)
/// stops here rather than take them as current. A removed member's existing clone meets this.
#[must_use]
pub fn refs_sealed_error(epoch: u32) -> Error {
    UserError::new(
        codes::NOT_A_KEY_HOLDER,
        format!("the repository's newest ref updates are sealed under key epoch {epoch}, which you hold no key for"),
    )
    .cause(format!(
        "key epoch {epoch} was not given to you: you were removed from the repository before it, or a maintainer has not wrapped it to your key yet; the refs you can read are from before it"
    ))
    .fix("`dg repo keys status <owner>/<repo>` says which keys you hold")
    .fix("removed? content from that epoch on is not readable to you; still a member? ask a maintainer to run `dg repo keys repair <owner>/<repo>`")
    .note("the refs you can read are from before it, so they are not used as the repository's current refs")
    .into()
}

/// A sealed-artifact failure as the user-facing class: a copy whose hash verified but whose
/// contents do not open is E508 (every copy of that hash is the same bytes).
pub fn sealed_error(e: &PrivateError) -> Error {
    match *e {
        // QW3-065: a removed member meets this for every pack pushed after the removal; a
        // repair is the way out only for a member the key was not wrapped to.
        PrivateError::NoKey(epoch) => UserError::new(
            codes::NOT_A_KEY_HOLDER,
            format!("a pack is sealed under key epoch {epoch}, which you hold no key for"),
        )
        .cause(format!(
            "key epoch {epoch} was not given to you: you were removed from the repository before it, or a maintainer has not wrapped it to your key yet"
        ))
        .fix("`dg repo keys status <owner>/<repo>` says which keys you hold")
        .fix("removed? content from that epoch on is not readable to you; still a member? ask a maintainer to run `dg repo keys repair <owner>/<repo>`")
        .into(),
        PrivateError::SizeMismatch => Error::Integrity,
        PrivateError::UnknownVersion(_) => UserError::new(
            codes::NOT_A_KEY_HOLDER,
            "a pack is encrypted in a format this version of Forge doesn't open",
        )
        .cause("a newer version of Forge wrote it, for a narrower audience")
        .fix("update Forge; if it still doesn't open, it wasn't shared with you")
        .into(),
        _ => UserError::new(
            codes::SEALED_PACK_CORRUPT,
            "a sealed pack failed its checks",
        )
        .cause(e.to_string())
        .fix("ask the member who pushed it to push again")
        .into(),
    }
}

/// The fix every "a maintainer must repair the key" error carries.
fn fix_repair(repo: &RepoRef) -> String {
    format!(
        "ask a maintainer to run `dg repo keys repair {}`",
        repo.display()
    )
}

/// `refs/heads/main` → `main`; a short name is returned as-is.
pub fn short_branch(b: &str) -> &str {
    b.strip_prefix("refs/heads/").unwrap_or(b)
}

/// The [`DocHeader`] of a fetched document: the §4.4 bind fields from its plaintext.
pub fn header_of(kind: DocKind, d: &FetchedDocument) -> Option<DocHeader> {
    let owner = platform::decode_identifier(&d.owner_id).ok()?;
    let epoch = u32::try_from(d.field_u64("epoch")?).ok()?;
    let mut h = DocHeader::new(kind, owner, epoch);
    // the document's own `vis` (consensus-checked to be its repository's): which envelope it
    // may carry (§17); a type without one keeps the default and the reader sets it
    if d.field_str("vis").as_deref() == Some(Visibility::Public.as_str()) {
        h.vis = Visibility::Public;
    }
    h.id = platform::decode_identifier(&d.id).ok();
    h.created_at_block_height = d.created_at_block_height;
    h.updated_at_block_height = d.updated_at_block_height;
    match kind {
        DocKind::Issue => h.number = u32::try_from(d.field_u64("number")?).ok(),
        DocKind::Patch => {
            h.number = u32::try_from(d.field_u64("number")?).ok();
            h.base_ref_name_hash = d.field_bytes32("baseRefNameHash");
            h.source_ref_name_hash = d.field_bytes32("sourceRefNameHash");
        }
        DocKind::Comment | DocKind::Event | DocKind::AuthorEvent => {
            h.target_id = d.field_bytes32("targetId");
        }
        DocKind::Review => h.patch_id = d.field_bytes32("patchId"),
        DocKind::RefUpdate | DocKind::ProtectedRefUpdate => {
            h.ref_name_hash = d.field_bytes32("refNameHash");
            h.new_oid = d.field_bytes("newOid");
            h.prev_oid = d.field_bytes("prevOid");
            h.force = Some(d.field_bool("force"));
        }
        DocKind::Config => {}
        DocKind::Release => h.tag_name = d.field_str("tagName"),
    }
    Some(h)
}

/// A release's plaintext fields as [`release::open`] judges them; `None` when its `$ownerId`
/// does not decode.
pub fn stored_release(d: &FetchedDocument) -> Option<release::StoredRelease> {
    Some(release::StoredRelease {
        owner_id: platform::decode_identifier(&d.owner_id).ok()?,
        epoch: d.field_u64("epoch").and_then(|e| u32::try_from(e).ok()),
        tag_name: d.field_str("tagName").unwrap_or_default(),
        vis: d.field_str("vis").unwrap_or_default(),
        delta: d
            .fields
            .get("delta")
            .and_then(FieldValue::as_i64)
            .unwrap_or(0),
        enc: d.field_bytes("enc"),
        plaintext: [
            "name",
            "notes",
            "assets",
            "assetManifest",
            "yanked",
            "imported",
        ]
        .iter()
        .any(|k| d.fields.contains_key(*k)),
    })
}

/// The identities among `members` with a Bot row (`writer.role` 4): the only authors whose
/// posts (`enc` v0x05) open (§23).
pub fn bot_ids(members: &[Member]) -> BTreeSet<[u8; 32]> {
    members
        .iter()
        .filter(|m| m.role == Role::Bot)
        .filter_map(|m| platform::decode_identifier(&m.identity_id).ok())
        .collect()
}

/// Why a document did not open, in the three buckets the UI and `dg` report (§9 Reading).
pub fn hidden_bucket(o: &Opened) -> Option<&'static str> {
    match o {
        Opened::Readable(_) => None,
        // a commitment that does not match is a document made for another key (forged,
        // relabelled or moved), like a failed tag
        Opened::Malformed | Opened::Unreadable(Unreadable::BadTag | Unreadable::CommitMismatch) => {
            Some("not encrypted for this repo")
        }
        Opened::Unreadable(Unreadable::Late) => Some("written after the key was rotated"),
        Opened::Unreadable(Unreadable::LateEdit) => {
            Some("edited after its author was removed (the original text is gone)")
        }
        Opened::Unreadable(Unreadable::EarlierUse) => {
            Some("sealed under an earlier use of its key epoch")
        }
        Opened::Unreadable(Unreadable::UnknownVersion) => {
            Some("written by a newer version of Forge")
        }
        Opened::Unreadable(Unreadable::NotABot) => {
            Some("posted as a bot by someone who isn't a bot here now")
        }
        Opened::Unreadable(_) => Some("wrong or missing key"),
    }
}

/// The key in one of the reader's own wraps: the reader's private key named by
/// `recipientKeyId`, and the sender's public key named by `senderKeyId`. `None` when either is
/// missing or the wrap does not open (version / KCV, §5.4 (4)).
fn unwrap_own(
    repo_keys: &LoadedContract,
    repo_id: &[u8; 32],
    w: &WrapDoc,
    enc: &EncryptionKeys,
    keys_of: &BTreeMap<[u8; 32], Vec<IdentityKeyInfo>>,
) -> Option<EpochKey> {
    let mine = enc.get(w.recipient_key_id)?;
    let sender_pub = &keys_of
        .get(&w.owner)?
        .iter()
        .find(|k| k.id == w.sender_key_id && k.purpose == "ENCRYPTION")?
        .public_key;
    let secret = secret_of(mine).ok()?;
    open_wrap(repo_keys, repo_id, w.epoch, &w.wrapped, &secret, sender_pub).ok()
}

fn secret_of(k: &PrivateKey) -> Result<WrapSecret> {
    WrapSecret::from_bytes(&k.secret_bytes())
}

/// A `repoKey`'s fields besides `repoId`: `member`'s wrap of the key of `epoch`, sealed by
/// [`seal_wrap`].
pub(crate) fn repo_key_fields(
    member: [u8; 32],
    epoch: u32,
    sealed: WrapProperties,
) -> [(&'static str, FieldValue); 5] {
    [
        ("memberId", FieldValue::identifier(member)),
        ("epoch", FieldValue::integer(u64::from(epoch))),
        (
            "recipientKeyId",
            FieldValue::integer(u64::from(sealed.recipient_key_id)),
        ),
        (
            "senderKeyId",
            FieldValue::integer(u64::from(sealed.sender_key_id)),
        ),
        ("wrapped", FieldValue::bytes(sealed.wrapped)),
    ]
}

/// `repoKey.mr` (mainnet L4, `mainnet_bot_role`): the role the recipient's member row proves.
/// Only a contract that declares it takes it (feature detection: sakura's has none).
const REPO_KEY_ROLE: &str = "mr";

/// The `mr` a wrap to `member` carries: its `writer` row's role code (consensus checks it with
/// `where {"role": "mr"}`), or 1 for a maintainer, whose operand checks no role. A member this
/// keyring does not list gets 1 and consensus answers for the row (40120).
fn wrap_role_code(members: &[Member], member: &str) -> u64 {
    members
        .iter()
        .filter(|m| m.identity_id == member)
        .map(|m| m.role)
        .min()
        .and_then(Role::writer_role_code)
        .unwrap_or(1)
}

/// Whether `repo` has a members key chain: every private repository, and a public one in which
/// a maintainer turned members-only content on (a sealed `config`, the epoch-0 anchor, exists:
/// DESIGN §4.1, "lane 0"). Membership changes key on this, never on visibility alone: in such a
/// repository an add must wrap the key and a removal must rotate it. Any sealed `config` counts,
/// even one whose author is no longer a maintainer, so a removal never skips its rotation.
pub async fn has_members_key(client: &PlatformClient, repo: &RepoRef) -> Result<bool> {
    if repo.visibility == crate::rules::v2::Visibility::Private {
        return Ok(true);
    }
    let scope = repo.scope()?;
    let core = client.fetch_contract(&scope.contract_id).await?;
    let configs = client
        .query_all_documents(
            &core,
            DOC_CONFIG,
            &scope.filters([]),
            &[QueryOrder::asc("$createdAt")],
        )
        .await?;
    Ok(has_members_key_in(&configs))
}

/// Whether `configs`, a repository's `config` rows, include a sealed one: the members key of a
/// public repository exists ([`has_members_key`] over rows already read).
#[must_use]
pub fn has_members_key_in(configs: &[FetchedDocument]) -> bool {
    configs.iter().any(|d| config_row(d).is_some())
}

/// Whether `member` holds any wrap (`repoKey`) of `repo`'s members key: one read of the
/// `memberEpoch` index. A member, and also a removed member, who can still open what was
/// written while they were one (DESIGN §9 phase 1: "a removed member ... can read earlier
/// ones").
pub async fn holds_wrap(client: &PlatformClient, repo: &RepoRef, member: &str) -> Result<bool> {
    let scope = repo.scope()?;
    let repo_keys = client
        .fetch_contract(repo.forge().home(DOC_REPO_KEY))
        .await?;
    let docs = client
        .query_documents(
            &repo_keys,
            DOC_REPO_KEY,
            &scope.filters([QueryFilter::eq(
                "memberId",
                FieldValue::identifier(platform::decode_identifier(member)?),
            )]),
            &[],
            1,
            None,
        )
        .await?;
    Ok(!docs.is_empty())
}

/// A signer's view of a private repository: its client, identity, key file and the keys that
/// file holds.
pub struct PrivateSigner<'a> {
    /// The connection.
    pub client: &'a PlatformClient,
    /// The signing identity.
    pub identity: &'a LoadedIdentity,
    /// Its key file.
    pub bridge: &'a BridgeIdentity,
}

impl<'a> PrivateSigner<'a> {
    /// The signer's `ENCRYPTION` keys for `repo` (matched against its on-chain keys).
    pub fn encryption_keys(&self, repo: &RepoRef) -> EncryptionKeys {
        EncryptionKeys::held(
            self.bridge,
            &self.identity.public_keys(),
            &repo.forge().core,
            repo.forge().user.as_deref(),
            self.client.network(),
        )
    }

    /// Whether this signer holds key material that can open private `repo`: either an identity
    /// `ENCRYPTION` key, or a matching `DASH_FORGE_REPO_KEY` (`dfrk1:`) scoped to this repo.
    /// Returns an error if `DASH_FORGE_REPO_KEY` is malformed or targets a different repository
    /// when no identity encryption key is held.
    pub fn can_open_private(&self, repo: &RepoRef) -> Result<bool> {
        if !self.encryption_keys(repo).is_empty() {
            return Ok(true);
        }
        let Some(rk) = RepoEpochKey::from_env()? else {
            return Ok(false);
        };
        if rk.repo_id != repo.scope()?.repo_id {
            return Err(wrong_repo_key_error(repo, &rk.repo_id));
        }
        Ok(true)
    }

    /// [`Keyring::load`] as this signer.
    pub async fn keyring(&self, repo: &RepoRef) -> Result<Keyring> {
        Keyring::load(
            self.client,
            repo,
            &self.identity.id(),
            &self.encryption_keys(repo),
        )
        .await
    }

    fn engine(&self) -> Result<WriteEngine<'a>> {
        WriteEngine::new(self.client, self.identity, self.bridge.doc_op_key()?)
    }

    /// Post one `repoKey`: `key` (of `epoch`) wrapped from the signer's sender key to
    /// `member`'s highest enabled `ENCRYPTION` key. Returns the document id.
    async fn post_wrap(
        &self,
        w: &WriteCtx,
        epoch: u32,
        key: &EpochKey,
        member: [u8; 32],
    ) -> Result<WrapOutcome> {
        let (repo_keys, scope) = (&w.repo_keys, &w.scope);
        let (sender_id, sender) = w
            .enc
            .sender()
            .ok_or_else(|| no_encryption_key_held("cannot wrap the repo key"))?;
        if member == w.me {
            w.enc
                .require_current("cannot wrap the repo key to yourself")?;
        }
        let member_b58 = platform::encode_identifier(member);
        let recipient_keys = self.client.fetch_identity(&member_b58).await?.public_keys();
        let Some(recipient) =
            best_encryption_key(&recipient_keys, &scope.contract_id, w.user.as_deref())
        else {
            return Ok(WrapOutcome::NoRecipientKey);
        };
        let secret = secret_of(sender)?;
        let props = seal_wrap(
            repo_keys,
            &scope.repo_id,
            epoch,
            key,
            &WrapParties {
                sender: &secret,
                sender_key_id: sender_id,
                recipient_public_key: &recipient.public_key,
                recipient_key_id: recipient.id,
            },
        )?;
        let mut doc = scope.props(repo_key_fields(member, epoch, props));
        if repo_keys.has_property(DOC_REPO_KEY, REPO_KEY_ROLE) {
            doc.insert(
                REPO_KEY_ROLE.to_string(),
                FieldValue::integer(wrap_role_code(&w.kr.members, &member_b58)),
            );
        }
        match self
            .engine()?
            .create_document(repo_keys, DOC_REPO_KEY, doc)
            .await
        {
            Ok(_) => Ok(WrapOutcome::Posted),
            // RC1 `wrap_member`: a wrap names a current maintainer or writer. They were removed
            // since this plan was read; nothing landed, and the caller re-plans without them.
            Err(Error::ReferenceNotFound { path, .. }) if path == "memberId" => {
                Ok(WrapOutcome::NotAMember)
            }
            // (repoId, memberId, epoch, $ownerId) is unique: this signer already wrapped this
            // epoch to them, and that wrap stands. It counts only if it holds the same key to
            // the member's current key; read it back and say which.
            Err(Error::DuplicateUniqueIndex(_)) => {
                let existing = self
                    .read_own_wrap(w, epoch, member, &recipient_keys)
                    .await?;
                Ok(match existing {
                    Some((k, kid)) if &k == key && kid == recipient.id => WrapOutcome::Same,
                    other => WrapOutcome::Different(other.map(|(k, _)| k)),
                })
            }
            Err(e) => Err(e),
        }
    }

    /// This signer's standing wrap of `epoch` to `member`, opened with the signer's own key
    /// (ECDH is symmetric: a sender reads its own wraps with the recipient's public key):
    /// the key it holds and the recipient key id it names. `None` when it cannot be read.
    async fn read_own_wrap(
        &self,
        w: &WriteCtx,
        epoch: u32,
        member: [u8; 32],
        recipient_keys: &[IdentityKeyInfo],
    ) -> Result<Option<(EpochKey, u32)>> {
        let docs = self
            .client
            .query_documents(
                &w.repo_keys,
                DOC_REPO_KEY,
                &w.scope.filters([
                    QueryFilter::eq("memberId", FieldValue::identifier(member)),
                    QueryFilter::eq("epoch", FieldValue::integer(u64::from(epoch))),
                    QueryFilter::eq("$ownerId", FieldValue::identifier(w.me)),
                ]),
                &[],
                1,
                None,
            )
            .await?;
        let Some(d) = docs.first().and_then(WrapDoc::from_doc) else {
            return Ok(None);
        };
        let Some(mine) = w.enc.get(d.sender_key_id) else {
            return Ok(None);
        };
        let Some(pubkey) = recipient_keys
            .iter()
            .find(|k| k.id == d.recipient_key_id && k.purpose == "ENCRYPTION")
        else {
            return Ok(None);
        };
        let secret = secret_of(mine)?;
        Ok(open_wrap(
            &w.repo_keys,
            &w.scope.repo_id,
            epoch,
            &d.wrapped,
            &secret,
            &pubkey.public_key,
        )
        .ok()
        .map(|k| (k, d.recipient_key_id)))
    }

    /// Post the anchor `config` of `epoch` sealed under `key` ([`anchor_content`]): in a
    /// private repository the current config's fields, in a public one none; plus
    /// `prevEpoch`/`prevEpochKey` for `epoch ≥ 1`.
    async fn post_anchor(&self, w: &WriteCtx, anchor: &AnchorInput<'_>) -> Result<String> {
        let (core, scope, owner) = (&w.core, &w.scope, w.me);
        let keys = EpochKeys::derive(&scope.repo_id, anchor.epoch, anchor.key);
        let content = anchor_content(
            anchor.visibility,
            &anchor.settings,
            anchor.link.clone(),
            anchor.seal_off.as_ref(),
        );
        let enc = crate::private::doc::seal(
            &keys,
            &DocHeader::new(DocKind::Config, owner, anchor.epoch),
            &content.fields,
        )?;
        let mut props = scope.props([
            ("enc", FieldValue::bytes(enc)),
            ("epoch", FieldValue::integer(u64::from(anchor.epoch))),
        ]);
        props.extend(content.plaintext);
        crate::layout::stamp_vis(&mut props, content.vis);
        self.engine()?
            .create_document(core, DOC_CONFIG, props)
            .await
    }
}

/// How posting one wrap ended.
#[derive(Debug)]
enum WrapOutcome {
    /// A new `repoKey` landed.
    Posted,
    /// This signer's wrap for (member, epoch) already stands, with the same key to the
    /// member's current key: nothing to do.
    Same,
    /// This signer's wrap for (member, epoch) already stands with another key, or to a key the
    /// member no longer uses (the unique index keeps it; it cannot be replaced). The key it
    /// holds, when the signer can read it back.
    Different(Option<EpochKey>),
    /// The member has no usable `ENCRYPTION` key: nothing was written.
    NoRecipientKey,
    /// The member holds no maintainer or writer document any more (removed since the plan was
    /// read; consensus refused the wrap, 40120 on `memberId`): nothing was written.
    NotAMember,
}

/// Everything a keyring write needs: the contract, the scope, the signer's keys and the
/// keyring read now (§5.3: before every write).
struct WriteCtx {
    core: LoadedContract,
    repo_keys: LoadedContract,
    scope: DocScope,
    me: [u8; 32],
    enc: EncryptionKeys,
    kr: Keyring,
    /// forge-user, whose bound keys are a member's fallback recipient key.
    user: Option<String>,
}

impl PrivateSigner<'_> {
    /// A fresh proved read of the keyring, re-using `w`'s contract, scope and keys.
    async fn reload(&self, w: &WriteCtx, repo: &RepoRef) -> Result<Keyring> {
        let io = KeyringIo {
            client: self.client,
            core: &w.core,
            repo_keys: &w.repo_keys,
            scope: &w.scope,
        };
        Keyring::load_with(&io, repo, &self.identity.id(), &w.enc).await
    }

    /// Reload up to `polls` times, `ANCHOR_POLL_DELAY` apart, until `check` returns `Some`.
    async fn poll<T>(
        &self,
        w: &WriteCtx,
        repo: &RepoRef,
        polls: usize,
        mut check: impl FnMut(&Keyring) -> Option<T>,
    ) -> Result<Option<T>> {
        for attempt in 0..polls {
            if let Some(t) = check(&self.reload(w, repo).await?) {
                return Ok(Some(t));
            }
            if attempt + 1 < polls {
                tokio::time::sleep(ANCHOR_POLL_DELAY).await;
            }
        }
        Ok(None)
    }

    async fn open(&self, repo: &RepoRef) -> Result<WriteCtx> {
        let scope = repo.scope()?;
        let core = self.client.fetch_contract(&scope.contract_id).await?;
        let repo_keys = self
            .client
            .fetch_contract(repo.forge().home(DOC_REPO_KEY))
            .await?;
        let enc = self.encryption_keys(repo);
        let kr = Keyring::load_with(
            &KeyringIo {
                client: self.client,
                core: &core,
                repo_keys: &repo_keys,
                scope: &scope,
            },
            repo,
            &self.identity.id(),
            &enc,
        )
        .await?;
        let me = kr.reader;
        Ok(WriteCtx {
            core,
            repo_keys,
            scope,
            me,
            enc,
            kr,
            user: repo.forge().user.clone(),
        })
    }
}

/// The settings a private repository's anchor `config` repeats: `config` is newest-wins
/// there, so every anchor carries the current ones. A public repository's anchors carry none
/// (DESIGN D1): its settings live in its plaintext configs, which the git plane reads.
#[derive(Debug, Clone)]
pub struct AnchorSettings {
    /// The default branch (short name).
    pub default_branch: String,
    /// The protected patterns.
    pub protected_patterns: Vec<String>,
    /// The plaintext `backend` object.
    pub backend: FieldValue,
    /// The plaintext `archived` flag.
    pub archived: bool,
}

impl AnchorSettings {
    /// The settings of a private repository's current config (`config` is newest-wins).
    #[must_use]
    pub fn current(cfg: &PrivateConfig) -> Self {
        Self {
            default_branch: cfg.default_branch.as_deref().unwrap_or("main").to_string(),
            protected_patterns: cfg.protected_patterns.clone(),
            backend: cfg.backend.clone().unwrap_or_else(|| backend_object(0)),
            archived: cfg.archived,
        }
    }
}

/// What an anchor `config` carries besides `repoId`, `enc` and `epoch` ([`anchor_content`]).
#[derive(Debug, Clone)]
pub struct AnchorContent {
    /// The `vis` it is stamped with: the repository's (consensus refuses a `"private"` config
    /// in a public repository, 40127).
    pub vis: Visibility,
    /// The sealed fields (the TLV).
    pub fields: Fields,
    /// The plaintext properties beside `enc` (`backend`, `archived`), by name.
    pub plaintext: BTreeMap<String, FieldValue>,
}

/// What the anchor `config` of an epoch of a `visibility` repository carries (DESIGN D1, §4.1;
/// `private-repos.md` §17), given its current `settings`:
///
/// * a **private** repository's: `vis: "private"`, the settings sealed (default branch,
///   protected patterns) and in plaintext (`backend`, `archived`), byte for byte as before;
/// * a **public** repository's members key: `vis: "public"` and none of the settings, whatever
///   they are: an empty TLV at epoch 0, and above it only the chain link. Rotations and
///   re-anchors carry nothing forward, so the anchor can never be read as the repository's
///   settings (they stay in its plaintext configs, which the git plane reads).
///
/// `link` is the chain link of an epoch `e ≥ 1` (`None` for epoch 0). Pure: the
/// `mixed_anchor__*` vectors pin it.
#[must_use]
pub fn anchor_content(
    visibility: Visibility,
    settings: &AnchorSettings,
    link: Option<ChainLink>,
    seal_off: Option<&crate::private::convert::SealOffMarker>,
) -> AnchorContent {
    let (base, plaintext) = match visibility {
        Visibility::Private => (
            Fields {
                default_branch: Some(settings.default_branch.clone()),
                protected_patterns: settings.protected_patterns.clone(),
                seal_off: seal_off.map(crate::private::convert::SealOffMarker::encode),
                ..Fields::default()
            },
            BTreeMap::from([
                ("backend".to_string(), settings.backend.clone()),
                (
                    "archived".to_string(),
                    FieldValue::boolean(settings.archived),
                ),
            ]),
        ),
        Visibility::Public => (Fields::default(), BTreeMap::new()),
    };
    AnchorContent {
        vis: visibility,
        fields: match link {
            Some(l) => l.apply(base),
            None => base,
        },
        plaintext,
    }
}

/// What an anchor `config` carries.
struct AnchorInput<'k> {
    seal_off: Option<crate::private::convert::SealOffMarker>,
    epoch: u32,
    key: &'k EpochKey,
    /// The chain link (`None` for epoch 0).
    link: Option<ChainLink>,
    /// The repository's visibility: a public one's anchor carries no settings
    /// ([`anchor_content`]).
    visibility: Visibility,
    /// The current settings (repeated by a private repository's anchor only).
    settings: AnchorSettings,
}

impl<'k> AnchorInput<'k> {
    /// An anchor of `kr`'s repository: a private one repeats the current config's fields
    /// (`config` is newest-wins), a public one carries none.
    fn current(kr: &Keyring, epoch: u32, key: &'k EpochKey, link: Option<ChainLink>) -> Self {
        Self {
            epoch,
            key,
            link,
            visibility: kr.visibility,
            settings: AnchorSettings::current(kr.config()),
            seal_off: None,
        }
    }
}

/// The plaintext `backend` object of a new repository's config.
pub fn backend_object(mode: u8) -> FieldValue {
    FieldValue::Object(BTreeMap::from([(
        "mode".to_string(),
        FieldValue::integer(u64::from(mode)),
    )]))
}

/// Epoch 0 of a new private repository (§5.5 "create", §9): the owner's self-wrap, then the
/// anchor `config`. Resumable: an existing self-wrap for epoch 0 is unwrapped and reused (the
/// key is never stored locally), and an existing anchor is left alone. Returns whether
/// anything was written.
pub async fn create_private_state(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    default_branch: &str,
    protected_patterns: &[String],
    backend: FieldValue,
) -> Result<bool> {
    let w = signer.open(repo).await?;
    if w.kr.resolution.anchors.contains_key(&0) {
        return Ok(false);
    }
    // Resume: our own epoch-0 self-wrap, if it landed, is the key.
    let key = match pending_key(&w.kr, w.me, 0) {
        Some(k) => k,
        None => self_wrap(signer, &w, 0, EpochKey::generate()?).await?.0,
    };
    signer
        .post_anchor(
            &w,
            &AnchorInput {
                seal_off: None,
                epoch: 0,
                key: &key,
                link: None,
                visibility: Visibility::Private,
                settings: AnchorSettings {
                    default_branch: short_branch(default_branch).to_string(),
                    protected_patterns: protected_patterns.to_vec(),
                    backend,
                    archived: false,
                },
            },
        )
        .await?;
    Ok(true)
}

/// What [`enable_members_key`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Enabled {
    /// This run posted the epoch-0 anchor (false: it already stood, and this run finished the
    /// wraps).
    pub anchored: bool,
    /// Members the key was shared with (wrapped), this signer excluded.
    pub wrapped: Vec<String>,
    /// Members it could not be shared with yet: no usable encryption key (a repair wraps them
    /// once they add one).
    pub skipped: Vec<String>,
    /// The bots sent their post key (§23).
    pub post_keys: crate::bot_keys::Issued,
}

/// Turn members-only content on in a public repository (DESIGN D1, §4.1): epoch 0 of its members
/// key chain ("lane 0"). The signer's own wrap, then the anchor `config` (`vis: "public"`, no
/// settings, an empty TLV: [`anchor_content`]), confirmed on a proved read, then a wrap to every
/// current member whose role holds the key ([`crate::members::holds_members_key`]; never a
/// runner, which is not a member). A maintainer only. Resumable: an existing epoch-0 self-wrap
/// is reused, an anchor that stands is kept, and only the missing wraps are posted ([`repair`]).
pub async fn enable_members_key(signer: &PrivateSigner<'_>, repo: &RepoRef) -> Result<Enabled> {
    if repo.visibility == Visibility::Private {
        return Err(UserError::new(
            codes::USAGE,
            format!(
                "{} is private: everything in it is already members-only",
                repo.display()
            ),
        )
        .into());
    }
    let w = signer.open(repo).await?;
    require_rotator(&w.kr, repo)?;
    let mut out = Enabled::default();
    // Epoch 0 is minted only when no sealed config exists at all: one that does not resolve
    // (a removed maintainer's, a broken one) is never papered over by a second epoch 0.
    let step = enable_step(w.kr.has_members_key(), !w.kr.resolution.anchors.is_empty());
    if step == EnableStep::Refuse {
        return Err(unresolved_members_key(repo));
    }
    if step == EnableStep::MintEpochZero {
        // Resume: our own epoch-0 self-wrap, if it landed, is the key.
        let key = match pending_key(&w.kr, w.me, 0) {
            Some(k) => k,
            None => self_wrap(signer, &w, 0, EpochKey::generate()?).await?.0,
        };
        // The one half state (the owner's key share without its anchor): a re-run reuses the share.
        test_fault("enable-after-share")?;
        let input = AnchorInput {
            seal_off: None,
            epoch: 0,
            key: &key,
            link: None,
            visibility: Visibility::Public,
            settings: AnchorSettings::current(w.kr.config()),
        };
        if !anchor_and_confirm(signer, &w, repo, &input).await? {
            return Err(UserError::new(
                codes::ROTATION_PENDING,
                format!(
                    "another maintainer turned members-only content on in {} at the same time",
                    repo.display()
                ),
            )
            .cause("their key stands; yours was not used")
            .fix(format!(
                "ask them to run `dg repo keys repair {}`, which shares the key with every member",
                repo.display()
            ))
            .into());
        }
        out.anchored = true;
    }
    let report = repair(signer, repo).await?;
    out.wrapped = report.wrapped;
    out.skipped = report.skipped;
    out.post_keys = report.post_keys;
    if let Some(r) = report.rotated {
        out.wrapped.extend(r.wrapped.into_iter().skip(1));
        out.skipped.extend(r.skipped);
        out.post_keys = r.post_keys;
    }
    Ok(out)
}

/// What turning members-only content on does (pure; review item 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnableStep {
    /// No sealed config exists at all: post epoch 0.
    MintEpochZero,
    /// A members key resolves: post only the missing wraps.
    Finish,
    /// A sealed config exists and nothing resolves: never mint a second epoch 0 over it.
    Refuse,
}

/// [`EnableStep`] for a repository that has a sealed config (`has_sealed_config`) whose anchors
/// resolve (`resolves`) or not.
fn enable_step(has_sealed_config: bool, resolves: bool) -> EnableStep {
    match (has_sealed_config, resolves) {
        (false, _) => EnableStep::MintEpochZero,
        (true, true) => EnableStep::Finish,
        (true, false) => EnableStep::Refuse,
    }
}

/// The refusal to mint epoch 0 of a public repository that already has a sealed `config` whose
/// anchor does not resolve (a removed maintainer's, a broken one): never papered over by a
/// second epoch 0.
#[must_use]
pub fn unresolved_members_key(repo: &RepoRef) -> Error {
    UserError::new(
        codes::ROTATION_PENDING,
        format!(
            "{} already has a members key that does not resolve",
            repo.display()
        ),
    )
    .cause("a sealed config exists, but no current maintainer's anchor makes an epoch of it")
    .fix(format!(
        "`dg repo keys status {}` says why; `dg repo keys repair {}` (a maintainer)",
        repo.display(),
        repo.display()
    ))
    .note("nothing was written")
    .into()
}

/// Post the signer's own wrap of `key` for `epoch` and return the key the epoch must use, and
/// whether it is a standing one: a self-wrap that already stands (a resumed run whose read
/// lagged the landed wrap) wins, since the unique index keeps it and the signer would otherwise
/// anchor a key it cannot read.
async fn self_wrap(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    epoch: u32,
    key: EpochKey,
) -> Result<(EpochKey, bool)> {
    match signer.post_wrap(w, epoch, &key, w.me).await? {
        WrapOutcome::Posted | WrapOutcome::Same => Ok((key, false)),
        WrapOutcome::Different(Some(standing)) => Ok((standing, true)),
        WrapOutcome::NotAMember => Err(UserError::new(
            codes::NOT_A_WRITER,
            format!("you are not a maintainer of this repository any more (epoch {epoch})"),
        )
        .cause("a key wrap names a current member, and yours was removed")
        .fix("ask the owner to add you again, or rotate from another maintainer")
        .into()),
        WrapOutcome::Different(None) | WrapOutcome::NoRecipientKey => Err(UserError::new(
            codes::ROTATION_PENDING,
            format!("your own key wrap for epoch {epoch} stands and cannot be read back"),
        )
        .cause("it was sealed from an encryption key your identity file no longer holds")
        .fix("run the command again with the identity file that holds that key, or rotate from another maintainer")
        .into()),
    }
}

/// Post a `repoKey` wrap to `member` (a Bot row) of a **fresh random key** under the write
/// epoch, never the members key: the e2e suites' way (`DASH_FORGE_SKIP_WRITE_PRECHECK`) to see
/// consensus refuse a wrap to a bot (L4, `repoKey.mr` admits no 4) without any real key leaving
/// this client in the refused transition. Clients never wrap to a bot otherwise.
pub async fn wrap_probe_to_bot(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    member: &str,
) -> Result<()> {
    let w = signer.open(repo).await?;
    let epoch = w.kr.writer(repo)?.write_epoch();
    match signer
        .post_wrap(
            &w,
            epoch,
            &EpochKey::generate()?,
            platform::decode_identifier(member)?,
        )
        .await?
    {
        WrapOutcome::Posted | WrapOutcome::Same => Ok(()),
        other => Err(Error::Config(format!(
            "the probe wrap was not posted: {other:?}"
        ))),
    }
}

/// Wrap the current epoch's key to `member` (§5.5 "add member"): the second of the two
/// transitions of an add. Idempotent: the signer's own standing wrap with the same key counts.
/// A standing wrap that cannot be replaced (the member changed keys since) needs a rotation.
pub async fn add_member_wrap(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    member: &str,
    role: Role,
) -> Result<()> {
    let mut w = signer.open(repo).await?;
    // The member row was just written and the read may lag it: the wrap's `mr` (mainnet L4)
    // still names the role granted, not the unlisted member's 1, which consensus would refuse.
    if !w.kr.members.iter().any(|m| m.identity_id == member) {
        w.kr.members.push(Member {
            identity_id: member.to_string(),
            role,
            document_id: String::new(),
            created_at: 0,
        });
    }
    let epoch = w.kr.writer(repo)?.write_epoch();
    let key =
        w.kr.epoch_key(epoch)
            .expect("the write epoch's key is held")
            .clone();
    match signer
        .post_wrap(&w, epoch, &key, platform::decode_identifier(member)?)
        .await?
    {
        WrapOutcome::Posted | WrapOutcome::Same => Ok(()),
        WrapOutcome::NoRecipientKey => Err(no_encryption_key(member, "cannot wrap the repo key")),
        WrapOutcome::NotAMember => Err(UserError::new(
            codes::NOT_A_WRITER,
            format!("{member} is not a member of {} (any more)", repo.display()),
        )
        .cause("a key wrap names a current maintainer or writer (40120 on memberId)")
        .fix(format!(
            "`dg collab list {}` shows the members; add them again with `dg collab add`",
            repo.display()
        ))
        .note("the key was not wrapped to them")
        .into()),
        WrapOutcome::Different(_) => Err(UserError::new(
            codes::ROTATION_PENDING,
            format!("{member} already has a wrap of epoch {epoch} from you that it cannot use"),
        )
        .cause("they changed their encryption key since; a wrap cannot be replaced within an epoch")
        .fix(format!(
            "rotate the key: `dg repo keys rotate {}`",
            repo.display()
        ))
        .into()),
    }
}

/// Whether `member` has a usable `ENCRYPTION` key to wrap to (§5.5: add is refused without).
pub async fn member_can_receive(
    client: &PlatformClient,
    repo: &RepoRef,
    member: &str,
) -> Result<bool> {
    let keys = client.fetch_identity(member).await?.public_keys();
    let forge = repo.forge();
    Ok(best_encryption_key(&keys, &forge.core, forge.user.as_deref()).is_some())
}

/// What [`rotate`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Rotation {
    /// The new epoch.
    pub epoch: u32,
    /// Members wrapped (self first).
    pub wrapped: Vec<String>,
    /// Members skipped: no usable `ENCRYPTION` key (the repair check wraps them once they add
    /// one).
    pub skipped: Vec<String>,
    /// Whether this signer's anchor is the epoch's anchor (false: another current
    /// maintainer's won a concurrent rotation, and theirs stands).
    pub won: bool,
    /// An epoch this rotation anchored burned on the way (§5.3): an earlier run's key for it
    /// may have reached someone outside the remaining members, so it only links the chain.
    pub burned: Option<u32>,
    /// The bots sent their post key for the new epoch (§23), when this rotation won.
    pub post_keys: crate::bot_keys::Issued,
}

/// The private repositories an identity is a current member of (§5.2 rekey), from the
/// `byMember` index of `maintainer` and `writer`.
#[derive(Debug, Default)]
pub struct PrivateMemberships {
    /// Where it is a maintainer: it can rotate the key itself.
    pub maintained: Vec<RepoRef>,
    /// Where it is only a writer, triage or reader: a maintainer must rotate (§5.6 repair).
    pub member_only: Vec<RepoRef>,
}

/// [`PrivateMemberships`] of `identity` (base58) on `forge`'s contracts. A membership whose
/// repository is gone is skipped; public repositories have no keys and are left out.
pub async fn private_memberships(
    client: &PlatformClient,
    forge: &crate::network::ForgeIds,
    identity: &str,
) -> Result<PrivateMemberships> {
    let me = platform::decode_identifier(identity)?;
    let core = client.fetch_contract(&forge.core).await?;
    let mut by_type = Vec::new();
    for doc_type in ["maintainer", "writer"] {
        let docs = client
            .query_all_documents(
                &core,
                doc_type,
                &[QueryFilter::eq("memberId", FieldValue::identifier(me))],
                &[QueryOrder::asc("memberId")],
            )
            .await?;
        // Each membership document records its repository's visibility (`vis`): public ones
        // have no keys and are not even resolved.
        by_type.push(
            docs.iter()
                .filter(|d| d.field_str("vis").as_deref() == Some("private"))
                .filter_map(|d| d.field_bytes32("repoId"))
                .collect::<BTreeSet<_>>(),
        );
    }
    let (maintains, writes) = (&by_type[0], &by_type[1]);
    let mut out = PrivateMemberships::default();
    for id in maintains.union(writes) {
        let repo = match crate::resolve::resolve_id(client, &platform::encode_identifier(*id)).await
        {
            Ok(r) => r,
            Err(Error::NotFound) => continue,
            Err(e) => return Err(e),
        };
        if repo.visibility != crate::rules::v2::Visibility::Private {
            continue;
        }
        if maintains.contains(id) {
            out.maintained.push(repo);
        } else {
            out.member_only.push(repo);
        }
    }
    Ok(out)
}

/// The epoch a rotation chains from: the current epoch and its key. A burned current epoch
/// still chains (§5.3); one the rotator cannot read cannot.
fn chain_from(kr: &Keyring, repo: &RepoRef) -> Result<(u32, EpochKey)> {
    kr.resolution
        .current_epoch
        .and_then(|n| kr.epoch_key(n).map(|k| (n, k.clone())))
        .ok_or_else(|| kr.no_write(repo))
}

/// The chain link the anchor of `from.0 + 1` carries (§5.3): `prevEpoch = n`, and unless it is
/// itself burned, `prevEpochKey = K_n` and, when `n` is burned, `skipEpochKey` = the key of the
/// nearest epoch below the burned run that is not burned. `skip_below` is that key when the
/// rotator already knows it (a burn it just posted), else it is looked up in `kr`.
fn next_link(
    kr: &Keyring,
    from: &(u32, EpochKey),
    from_burned: bool,
    burned: bool,
    skip_below: Option<&EpochKey>,
) -> Result<ChainLink> {
    let (n, k_n) = from;
    if burned {
        // the burned key may sit with someone who never held K_n: it carries no key below
        return Ok(ChainLink {
            prev: *n,
            prev_key: None,
            skip_key: None,
            burned: true,
        });
    }
    let skip_key = if from_burned {
        Some(if let Some(k) = skip_below {
            k.clone()
        } else {
            below_burned_run(kr, *n)?
        })
    } else {
        None
    };
    Ok(ChainLink {
        prev: *n,
        prev_key: Some(k_n.clone()),
        skip_key,
        burned: false,
    })
}

/// Whether the reader's next rotation may have to burn `n + 1` first (§5.5): an earlier run of
/// theirs left a self-wrap there. For cost estimates only; the rotation decides for itself.
pub fn rotation_may_burn(kr: &Keyring) -> bool {
    kr.resolution
        .current_epoch
        .and_then(|n| n.checked_add(1))
        .is_some_and(|next| {
            kr.wraps
                .iter()
                .any(|w| w.epoch == next && w.owner == kr.reader && w.member == kr.reader)
        })
}

/// The key of the nearest epoch below burned epoch `n`'s run that is not burned, from the
/// reader's keys: every epoch between must be known burned.
fn below_burned_run(kr: &Keyring, n: u32) -> Result<EpochKey> {
    let res = &kr.resolution;
    (0..n)
        .rev()
        .find(|e| !res.burned.contains(e))
        .filter(|s| (s + 1..n).all(|e| res.burned.contains(&e)))
        .and_then(|s| res.keys.get(&s).cloned())
        .ok_or_else(|| {
            Error::Config(format!(
                "key epoch {n} is burned and the epoch below its burned run is not readable to you"
            ))
        })
}

/// This signer's own self-wrap for `epoch`, opened: the key an earlier run drew for it (the
/// unique index keeps that wrap, so it is the only key `epoch` can have for this signer).
fn pending_key(kr: &Keyring, me: [u8; 32], epoch: u32) -> Option<EpochKey> {
    kr.wraps
        .iter()
        .find(|w| w.epoch == epoch && w.member == me && w.owner == me)
        .and_then(|w| w.key.clone())
}

/// A crash injected for the e2e suite (`DASH_FORGE_TEST_FAULT=<point>`), honoured only in debug
/// builds: the step stops at `point` as if the process died there.
///
/// # Errors
///
/// At `point`, in a debug build with the variable set to it.
pub fn test_fault(point: &str) -> Result<()> {
    if cfg!(debug_assertions) && std::env::var("DASH_FORGE_TEST_FAULT").is_ok_and(|p| p == point) {
        return Err(Error::Config(format!("test fault injected at {point}")));
    }
    Ok(())
}

/// What a rotation does with the key it holds for `n + 1` (§5.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// Wrap it to the remaining members and anchor it.
    Use,
    /// It may have reached someone outside the remaining members: wrap it to the remaining
    /// members anyway (so any maintainer can see the burn and chain from it), anchor it burned,
    /// and rotate on to `n + 2`.
    Burn,
}

/// What a rotation knows about the key it holds for `n + 1`.
#[derive(Debug, Clone, Copy, Default)]
#[allow(clippy::struct_excessive_bools)]
struct KeyFacts {
    /// The rotation excludes someone (a removal).
    removing: bool,
    /// The key came from this signer's own earlier self-wrap.
    resumed: bool,
    /// A standing self-wrap with another key was found only on posting (a read that lagged it).
    adopted: bool,
    /// This signer's wraps at `n + 1` to someone outside the targets are visible.
    strays: bool,
    /// A standing wrap to a remaining member holds another key or names a key they no longer
    /// use.
    unusable: bool,
}

/// The decision of §5.5 for `n + 1` (pure).
fn step_for(f: KeyFacts) -> Step {
    // a removal cannot trust a read that may lag an earlier run's wrap to the member being
    // removed; any run can see such a wrap once it is visible; and a wrap cannot be replaced
    // within an epoch
    if (f.removing && (f.resumed || f.adopted)) || f.strays || f.unusable {
        Step::Burn
    } else {
        Step::Use
    }
}

/// Rotate to the next epoch (§5.5 "remove member", steps 1–4): epochs are contiguous, so it is
/// always `n + 1`. Wrap its key to every current member except `exclude` (self first), post
/// the anchor with its chain link ([`next_link`]), and wait until a proved read shows whether
/// this anchor is first.
///
/// `exclude` names identities that must not be wrapped even if a stale read still lists them
/// (the member just removed). Resumable without a local journal: this signer's self-wrap for an
/// unanchored `n + 1` is unwrapped and its key reused (§5.5 "crash between steps 2 and 3").
/// When that key may have reached someone outside the remaining members ([`step_for`]), `n + 1`
/// is wrapped to the remaining members, anchored **burned** (a chain link only, carrying no key
/// below it) and the rotation continues to `n + 2`; if another maintainer's anchor for `n + 1`
/// wins that race, nothing more is posted and the result says the rotation lost.
#[allow(clippy::too_many_lines)] // one rotation: the wraps, a burn, the anchor and the bots' post keys
pub async fn rotate(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    exclude: &[String],
) -> Result<Rotation> {
    Box::pin(rotate_with_seal_off(signer, repo, exclude, None)).await
}

/// Rotate for make-public; the marker is carried by the anchor before it is confirmed.
/// A losing owner anchor is followed by a config under the winning anchored key.
pub async fn rotate_seal_off(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    marker: crate::private::convert::SealOffMarker,
) -> Result<Rotation> {
    let rotation = rotate_with_seal_off(signer, repo, &[], Some(&marker)).await?;
    let mut marker = marker;
    marker.boundary_epoch = rotation.epoch;
    ensure_seal_off_marker(signer, repo, &marker).await?;
    Ok(rotation)
}

/// Confirm the marker at an existing boundary, finishing a rotation whose answer was lost.
/// A follow-up config repeats the anchored epoch's settings and chain link under its winning key.
pub async fn ensure_seal_off_marker(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    marker: &crate::private::convert::SealOffMarker,
) -> Result<()> {
    let w = signer.open(repo).await?;
    if w.kr.visibility != Visibility::Private || signer.identity.id() != repo.owner_id() {
        return Err(Error::Config(
            "only the owner confirms a private repository's seal-off".into(),
        ));
    }
    let me = w.me;
    ensure_seal_off_marker_with(&mut SealOffMarkerWriter { signer, repo, w }, me, marker).await
}

/// The reads and post used by marker confirmation; offline tests exercise the same polling and
/// dry-seal path as the signer without sending documents.
trait SealOffMarkerIo {
    fn keyring(&self) -> &Keyring;
    async fn reload(&mut self) -> Result<()>;
    async fn wait(&self);
    async fn post(&self, input: &AnchorInput<'_>) -> Result<()>;
}

struct SealOffMarkerWriter<'a, 's> {
    signer: &'a PrivateSigner<'s>,
    repo: &'a RepoRef,
    w: WriteCtx,
}

impl SealOffMarkerIo for SealOffMarkerWriter<'_, '_> {
    fn keyring(&self) -> &Keyring {
        &self.w.kr
    }
    async fn reload(&mut self) -> Result<()> {
        self.w.kr = self.signer.reload(&self.w, self.repo).await?;
        Ok(())
    }
    async fn wait(&self) {
        tokio::time::sleep(ANCHOR_POLL_DELAY).await;
    }
    async fn post(&self, input: &AnchorInput<'_>) -> Result<()> {
        self.signer.post_anchor(&self.w, input).await?;
        Ok(())
    }
}

async fn ensure_seal_off_marker_with(
    io: &mut impl SealOffMarkerIo,
    me: [u8; 32],
    marker: &crate::private::convert::SealOffMarker,
) -> Result<()> {
    for attempt in 0..ANCHOR_POLLS {
        let kr = io.keyring();
        if kr.resolution.current_epoch > Some(marker.boundary_epoch)
            || (kr.resolution.current_epoch == Some(marker.boundary_epoch)
                && kr.epoch_key(marker.boundary_epoch).is_some())
        {
            break;
        }
        if attempt + 1 == ANCHOR_POLLS {
            if kr.resolution.current_epoch < Some(marker.boundary_epoch) {
                return Err(Error::Timeout { retryable: true });
            }
            return Err(Error::Config(
                "repair keys before confirming the seal-off marker".into(),
            ));
        }
        io.wait().await;
        io.reload().await?;
    }
    let kr = io.keyring();
    if kr.resolution.current_epoch != Some(marker.boundary_epoch) {
        return Err(Error::Config(
            "the seal-off boundary has passed; run make-public again".into(),
        ));
    }
    if kr.resolution.burned.contains(&marker.boundary_epoch) {
        return Err(Error::Config(
            "repair keys before confirming the seal-off marker".into(),
        ));
    }
    if !kr.confirms_seal_off(&me, marker) {
        let key = kr.epoch_key(marker.boundary_epoch).ok_or_else(|| {
            Error::Config("repair keys before confirming the seal-off marker".into())
        })?;
        let mut input = AnchorInput::current(
            kr,
            marker.boundary_epoch,
            key,
            kr.link_of(marker.boundary_epoch)?,
        );
        input.seal_off = Some(marker.clone());
        preflight_seal_off(&kr.repo_id, me, &input.settings, marker)?;
        io.post(&input).await?;
        for attempt in 0..ANCHOR_POLLS {
            io.reload().await?;
            if io.keyring().confirms_seal_off(&me, marker) {
                return Ok(());
            }
            if attempt + 1 < ANCHOR_POLLS {
                io.wait().await;
            }
        }
        return Err(Error::Timeout { retryable: true });
    }
    Ok(())
}

/// Dry-seal the maximum chain link plus marked settings, before any wrap is posted.
pub fn preflight_seal_off(
    repo_id: &[u8; 32],
    owner: [u8; 32],
    settings: &AnchorSettings,
    marker: &crate::private::convert::SealOffMarker,
) -> Result<()> {
    let key = EpochKey::from_bytes([0; 32]);
    let keys = EpochKeys::derive(repo_id, marker.boundary_epoch, &key);
    let link = ChainLink {
        prev: marker.boundary_epoch.saturating_sub(1),
        prev_key: Some(key.clone()),
        skip_key: Some(key),
        burned: false,
    };
    let content = anchor_content(Visibility::Private, settings, Some(link), Some(marker));
    crate::private::doc::seal(
        &keys,
        &DocHeader::new(DocKind::Config, owner, marker.boundary_epoch),
        &content.fields,
    )
    .map(|_| ())
    .map_err(|_| {
        UserError::new(
            codes::ROTATION_PENDING,
            "shorten the protected patterns before making this repo public",
        )
        .note("nothing was written")
        .into()
    })
}

#[allow(clippy::too_many_lines)]
async fn rotate_with_seal_off(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    exclude: &[String],
    seal_off: Option<&crate::private::convert::SealOffMarker>,
) -> Result<Rotation> {
    let w = signer.open(repo).await?;
    if let Some(marker) = seal_off {
        if w.kr.visibility != Visibility::Private || signer.identity.id() != repo.owner_id() {
            return Err(Error::Config(
                "only the owner marks a private repository's seal-off".into(),
            ));
        }
        if marker
            .replaces_epoch
            .is_some_and(|r| w.kr.resolution.current_epoch < Some(r))
        {
            return Err(Error::Timeout { retryable: true });
        }
        preflight_seal_off(
            &w.scope.repo_id,
            w.me,
            &AnchorSettings::current(w.kr.config()),
            marker,
        )?;
    }
    let me_b58 = signer.identity.id();
    require_rotator(&w.kr, repo)?;
    let mut from = chain_from(&w.kr, repo)?;
    let mut from_burned = w.kr.resolution.burned.contains(&from.0);
    // the key a burned run skips to, once this rotation burned an epoch itself
    let mut skip_below: Option<EpochKey> = None;
    // A member with no usable key is skipped rather than blocking the rotation: the removed
    // member must lose the key now; the skipped one is wrapped by a repair later.
    let targets = rotation_targets(&w.kr, &me_b58, exclude);
    let removing = !exclude.is_empty();
    if removing {
        member_list_is_stable(signer, repo, &me_b58, exclude, &targets).await?;
    }
    let mut burned = None;
    loop {
        let epoch = from
            .0
            .checked_add(1)
            .ok_or_else(|| Error::Config("key epoch overflow".into()))?;
        let pending = pending_key(&w.kr, w.me, epoch);
        let resumed = pending.is_some();
        let (key, adopted) = self_wrap(
            signer,
            &w,
            epoch,
            pending.map_or_else(EpochKey::generate, Ok)?,
        )
        .await?;
        test_fault("after-self-wrap")?;
        let strays = !stray_wraps(signer, &w, repo, epoch, &targets)
            .await?
            .is_empty();
        let mut facts = KeyFacts {
            removing,
            resumed,
            adopted,
            strays,
            unusable: false,
        };
        let mut step = step_for(facts);
        let (mut wrapped, mut skipped) = (Vec::new(), Vec::new());
        if step == Step::Use {
            match wrap_all(signer, &w, epoch, &key, &targets).await? {
                Ok((a, b)) => (wrapped, skipped) = (a, b),
                Err(member) => {
                    tracing::info!(epoch, %member, "a resumed epoch holds an unusable wrap; burning it");
                    facts.unusable = true;
                    step = step_for(facts);
                }
            }
        }
        if step == Step::Burn {
            if burned.is_some() {
                return Err(UserError::new(
                    codes::ROTATION_PENDING,
                    format!("key epoch {epoch} needs burning too; it was left unanchored"),
                )
                .fix(format!(
                    "run `dg repo keys repair {}` again",
                    repo.display()
                ))
                .into());
            }
            // C1: every remaining member gets the burned key, so any maintainer sees the burn
            // and can chain from it; nothing is ever sealed under it. Wraps that cannot be
            // posted (no key, a standing one that cannot be replaced) are skipped.
            wrap_remaining(signer, &w, epoch, &key, &targets).await?;
            let link = next_link(&w.kr, &from, from_burned, true, None)?;
            let input = AnchorInput::current(&w.kr, epoch, &key, Some(link));
            if !anchor_and_confirm(signer, &w, repo, &input).await? {
                // another maintainer's anchor for this epoch won: theirs stands, and posting
                // n + 2 from a key that is not the epoch's would fork the chain
                return Ok(Rotation {
                    epoch,
                    ..Rotation::default()
                });
            }
            test_fault("after-burn-anchor")?;
            burned = Some(epoch);
            if !from_burned {
                skip_below = Some(from.1.clone());
            }
            from = (epoch, key);
            from_burned = true;
            continue;
        }
        if let Some(stray) = stray_wraps(signer, &w, repo, epoch, &targets)
            .await?
            .first()
        {
            return Err(stray_error(epoch, *stray));
        }
        let link = next_link(&w.kr, &from, from_burned, false, skip_below.as_ref())?;
        let mut input = AnchorInput::current(&w.kr, epoch, &key, Some(link));
        input.seal_off = seal_off.cloned().map(|mut m| {
            m.boundary_epoch = epoch;
            m
        });
        let won = anchor_and_confirm(signer, &w, repo, &input).await?;
        let post_keys = Box::pin(rotation_post_keys(signer, &w, repo, (epoch, &key), won)).await?;
        return Ok(Rotation {
            epoch,
            wrapped,
            skipped,
            won,
            burned,
            post_keys,
        });
    }
}

/// The bots' post keys for a rotation's new epoch (`epoch`, its key), sent once its anchor `won`,
/// in the same run as the wraps (§23): a bot never gets the members key, so a rotation that
/// sent none would silently stop its members-only posts. Every current Bot row whose access
/// notice allows members-only replies gets one ([`crate::bot_keys::with_post_access`]), also a
/// maintainer who keeps a Bot row while the rotation takes the members key away from them
/// (removing a Bot row never rotates).
async fn rotation_post_keys(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    repo: &RepoRef,
    (epoch, key): (u32, &EpochKey),
    won: bool,
) -> Result<crate::bot_keys::Issued> {
    if !won {
        // A seal-off excludes nobody, so a lost anchor needs no membership-removal repair.
        // Match the web: its follow-up confirms the marker under the winning key, without
        // issuing post keys for the losing key.
        return Ok(crate::bot_keys::Issued::default());
    }
    let keys = EpochKeys::derive(&w.scope.repo_id, epoch, key);
    let bots = crate::bot_keys::bots_of(w.kr.members(), &[]);
    // the rotation stands whatever happens here: a failed send (or an unreadable notice) is
    // reported, and a repair finishes it
    let bots = match crate::bot_keys::with_post_access(signer, repo, bots.clone()).await {
        Ok(allowed) => allowed,
        Err(e) => {
            return Ok(crate::bot_keys::Issued {
                epoch,
                sent: Vec::new(),
                skipped: bots,
                failed: Some(e.to_string()),
            })
        }
    };
    Ok(
        match crate::bot_keys::issue(signer, repo, &keys, &bots).await {
            Ok(issued) => issued,
            Err(e) => crate::bot_keys::Issued {
                epoch,
                sent: Vec::new(),
                skipped: bots,
                failed: Some(e.to_string()),
            },
        },
    )
}

fn require_rotator(kr: &Keyring, repo: &RepoRef) -> Result<()> {
    if kr.reader_role() == Some(Role::Maintainer) {
        return Ok(());
    }
    Err(Error::NotPermitted {
        action: format!("change the members key of {}", repo.display()),
        reason: "only a current maintainer can turn on or rotate a repository's members key".into(),
        needs: "maintainer".into(),
    })
}

/// Post `anchor` (the commit point), then wait for a proved read that lists the epoch's configs
/// and say whether its anchor is this one: the same author **and** the same commitment
/// (`select_anchors` orders by `($createdAtBlockHeight, raw $id)` among current maintainers). A
/// resumed run may post a second anchor with the same key; the first is still this signer's.
async fn anchor_and_confirm(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    repo: &RepoRef,
    anchor: &AnchorInput<'_>,
) -> Result<bool> {
    signer.post_anchor(w, anchor).await?;
    let ours = *EpochKeys::derive(&w.scope.repo_id, anchor.epoch, anchor.key).commit();
    signer
        .poll(w, repo, ANCHOR_POLLS, |now| {
            let a = now.resolution.anchors.get(&anchor.epoch)?;
            Some(a.owner == w.me && a.commit == Some(ours))
        })
        .await?
        .ok_or(Error::Timeout { retryable: true })
}

/// Wrap a burned epoch's key to every target but self (already wrapped); a member who cannot
/// be wrapped is skipped (nothing is sealed under a burned key, and `n + 2` wraps everyone).
async fn wrap_remaining(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    epoch: u32,
    key: &EpochKey,
    targets: &[String],
) -> Result<()> {
    for t in &targets[1..] {
        signer
            .post_wrap(w, epoch, key, platform::decode_identifier(t)?)
            .await?;
    }
    Ok(())
}

/// Wrap `key` of `epoch` to every target but the first (self, already wrapped): `Ok` with who
/// was wrapped (self first) and who was skipped (no usable key), or `Err(member)` when a
/// standing wrap to that member holds another key or names a key they no longer use.
async fn wrap_all(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    epoch: u32,
    key: &EpochKey,
    targets: &[String],
) -> Result<std::result::Result<(Vec<String>, Vec<String>), String>> {
    let (mut wrapped, mut skipped) = (vec![targets[0].clone()], Vec::new());
    for t in &targets[1..] {
        match signer
            .post_wrap(w, epoch, key, platform::decode_identifier(t)?)
            .await?
        {
            WrapOutcome::Posted | WrapOutcome::Same => wrapped.push(t.clone()),
            // removed since the plan was read: not a member, so not wrapped (re-planned out)
            WrapOutcome::NoRecipientKey | WrapOutcome::NotAMember => skipped.push(t.clone()),
            WrapOutcome::Different(_) => return Ok(Err(t.clone())),
        }
    }
    Ok(Ok((wrapped, skipped)))
}

/// What [`reanchor_before_removal`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reanchor {
    /// Epochs re-anchored under the same key, chain link and burned flag.
    pub reanchored: Vec<u32>,
    /// Epochs that stop existing with the removal (§5.3 contiguity): the leaving maintainer
    /// anchored every one of them, no maintainer who stays wrote or received a wrap for them,
    /// and nothing readable sits above them. The next rotation takes the lowest number again.
    pub dropped: Vec<u32>,
    /// Members who stay and hold a wrap for a dropped epoch: content under it becomes
    /// unreadable to them too.
    pub losing: Vec<String>,
}

/// Which of `leaving`'s anchors a remover re-anchors, and the epochs that go (pure; §5.3):
/// `Ok((reanchor, top))` where `top` is the current epoch once `leaving` is gone. `leaving`'s
/// lowest unreadable epoch and everything above it are dropped, but only when `leaving`
/// anchored all of them, nothing above it is readable to the remover, and no maintainer who
/// stays wrote or received a wrap for any of them (`rows`: wrap rows are public, so this needs
/// no keys; a remover whose own wrap lags must not drop an epoch another maintainer holds).
/// `Err(e)` when the removal needs a maintainer who can read epoch `e`: dropping it is not
/// allowed, or `e` is the surviving current epoch and the remover cannot chain the removal's
/// rotation from it (`None`: nothing would survive at all). Refused before anything is written.
fn reanchor_plan(
    res: &EpochResolution,
    rows: &Rows,
    leaving: [u8; 32],
) -> std::result::Result<(Vec<u32>, Option<u32>), Option<u32>> {
    let Some(current) = res.current_epoch else {
        return Ok((Vec::new(), None));
    };
    let theirs: Vec<u32> = res
        .anchors
        .iter()
        .filter(|(_, a)| a.owner == leaving)
        .map(|(&e, _)| e)
        .collect();
    let lost = theirs.iter().copied().find(|e| !res.keys.contains_key(e));
    let staying: BTreeSet<[u8; 32]> = rows
        .members
        .iter()
        .filter(|m| m.role == Role::Maintainer && m.identity != leaving)
        .map(|m| m.identity)
        .collect();
    let droppable = |u: u32| {
        !res.keys.keys().any(|&r| r > u)
            && (u..=current).all(|e| res.anchors.get(&e).is_some_and(|a| a.owner == leaving))
            && !rows.wraps.iter().any(|w| {
                // the leaving maintainer's own wraps stop counting with the role (§5.4 (2)),
                // and could otherwise pin an epoch they alone can read
                w.owner != leaving
                    && w.epoch >= u
                    && w.epoch <= current
                    && (staying.contains(&w.owner) || staying.contains(&w.member_id))
            })
    };
    let top = match lost {
        None => current,
        Some(u) if !droppable(u) => return Err(Some(u)),
        // nothing would be left to chain a rotation from
        Some(0) => return Err(None),
        Some(u) => u - 1,
    };
    if !res.keys.contains_key(&top) {
        return Err(Some(top));
    }
    Ok((
        theirs.into_iter().filter(|&e| e <= top).collect(),
        Some(top),
    ))
}

/// Whether `after` (the resolution once `leaving` is gone and the re-anchors landed) keeps
/// every epoch up to `top` as it was in `before`: the same anchor commitments and burned flags,
/// every key the remover held, a readable `top` to rotate from, and no new broken chain link.
/// `Err` names the first epoch that changed.
fn removal_preserves(
    before: &EpochResolution,
    after: &EpochResolution,
    top: u32,
) -> std::result::Result<(), u32> {
    if after.current_epoch != Some(top) {
        return Err(after.current_epoch.map_or(0, |c| c.min(top)));
    }
    for e in 0..=top {
        let commit = |r: &EpochResolution| r.anchors.get(&e).map(|a| a.commit);
        if commit(before) != commit(after)
            || before.burned.contains(&e) != after.burned.contains(&e)
            || (before.keys.contains_key(&e) && !after.keys.contains_key(&e))
        {
            return Err(e);
        }
    }
    if !after.keys.contains_key(&top) {
        return Err(top);
    }
    let broken = |r: &EpochResolution| -> BTreeSet<u32> {
        r.alerts
            .iter()
            .filter_map(|a| match a {
                Alert::ChainBroken { epoch, .. } => Some(*epoch),
                _ => None,
            })
            .collect()
    };
    match broken(after).difference(&broken(before)).next() {
        Some(&e) => Err(e),
        None => Ok(()),
    }
}

/// Before `leaving` loses the maintainer role: re-anchor every epoch whose anchor `leaving`
/// wrote, under the same key, chain link and burned flag, so each epoch keeps its commitment
/// once `leaving`'s configs stop counting (§5.3). Otherwise the current epoch would fall back to
/// an older one (a key earlier removed members hold) and the epoch's content would open under
/// nobody's key. Then check, on a proved read with `leaving` taken out, that nothing up to the
/// surviving current epoch changed; refuse (nothing removed) if it did.
pub async fn reanchor_before_removal(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    leaving: &str,
) -> Result<Reanchor> {
    let w = signer.open(repo).await?;
    let leaving = platform::decode_identifier(leaving)?;
    if leaving == w.me {
        let mine = anchored_by(&w.kr.resolution, w.me);
        if mine.is_empty() {
            return Ok(Reanchor::default());
        }
        return Err(UserError::new(
            codes::ROTATION_PENDING,
            format!(
                "you can't remove your own maintainer role while you anchor key epochs {mine:?} of {}",
                repo.display()
            ),
        )
        .cause("your anchors stop counting with the role and nobody can re-anchor them first: every epoch from the lowest of them up would stop existing")
        .fix("keep the role")
        .note("nothing was removed")
        .into());
    }
    let before = &w.kr.resolution;
    let (theirs, top) =
        reanchor_plan(before, &w.kr.rows, leaving).map_err(|e| unremovable(repo, leaving, e))?;
    let Some(top) = top else {
        return Ok(Reanchor::default());
    };
    let dropped: Vec<u32> = (top + 1..=before.current_epoch.unwrap_or(top)).collect();
    let losing: BTreeSet<[u8; 32]> =
        w.kr.rows
            .wraps
            .iter()
            .filter(|x| dropped.contains(&x.epoch) && x.member_id != leaving)
            .filter(|x| w.kr.rows.members.iter().any(|m| m.identity == x.member_id))
            .map(|x| x.member_id)
            .collect();
    let mut out = Reanchor {
        reanchored: Vec::new(),
        dropped,
        losing: losing
            .into_iter()
            .map(platform::encode_identifier)
            .collect(),
    };
    for epoch in theirs {
        let key = &before.keys[&epoch];
        let input = AnchorInput::current(&w.kr, epoch, key, w.kr.link_of(epoch)?);
        signer.post_anchor(&w, &input).await?;
        out.reanchored.push(epoch);
    }
    // Wraps from `leaving` stop counting with their role too (§5.4 (2)). If this signer's only
    // accepted wrap of `top` is theirs, it would lose the epoch it must chain the coming
    // rotation from: wrap it to itself first (older epochs follow through the chain).
    let posted =
        wrap_held_through(signer, &w, repo, leaving, top).await? || !out.reanchored.is_empty();
    confirm_removal(signer, &w, repo, leaving, top, posted)
        .await
        .map(|()| out)
}

/// Wrap to this signer every epoch up to `top` it reads only through `leaving`'s wraps (they
/// stop counting with the role, §5.4 (2), and the chain may not reach the epoch from `top`), and
/// `top` itself when so. Returns whether anything was posted; a standing self-wrap with another
/// key is an error (a wrap cannot be replaced within an epoch).
async fn wrap_held_through(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    repo: &RepoRef,
    leaving: [u8; 32],
    top: u32,
) -> Result<bool> {
    let before = &w.kr.resolution;
    let maintainers: BTreeSet<[u8; 32]> =
        w.kr.rows
            .members
            .iter()
            .filter(|m| m.role == Role::Maintainer && m.identity != leaving)
            .map(|m| m.identity)
            .collect();
    let held_otherwise = |e: u32| held_from_others(&w.kr.wraps, before, &maintainers, w.me, e);
    // every epoch this signer reads only through `leaving`'s wraps (the chain may not reach it
    // from `top` once those stop counting): wrap it to itself first
    let only_theirs: Vec<u32> =
        w.kr.wraps
            .iter()
            .filter(|x| x.member == w.me && x.owner == leaving && x.key.is_some())
            .map(|x| x.epoch)
            .filter(|&e| e <= top && !held_otherwise(e))
            .chain((!held_otherwise(top)).then_some(top))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
    let mut posted = false;
    for e in only_theirs {
        let Some(key) = before.keys.get(&e).cloned() else {
            continue;
        };
        let (_, adopted) = self_wrap(signer, w, e, key).await?;
        if adopted {
            return Err(UserError::new(
                codes::ROTATION_PENDING,
                format!("your own key wrap for epoch {e} of {} holds another key", repo.display()),
            )
            .cause("an earlier run of yours (a rotation that lost a race) left it, and a wrap cannot be replaced within an epoch")
            .fix(format!("run `dg repo keys rotate {}` first, then the removal", repo.display()))
            .note("nothing was removed")
            .into());
        }
        posted = true;
    }
    Ok(posted)
}

/// Whether `me` holds epoch `e`'s key through a wrap from a maintainer who stays, carrying the
/// very key the resolution uses for `e` (a wrap of another key, a race loser's, proves nothing).
fn held_from_others(
    wraps: &[WrapDoc],
    before: &EpochResolution,
    staying: &BTreeSet<[u8; 32]>,
    me: [u8; 32],
    e: u32,
) -> bool {
    wraps.iter().any(|x| {
        x.epoch == e
            && x.member == me
            && staying.contains(&x.owner)
            && x.key.is_some()
            && x.key.as_ref() == before.keys.get(&e)
    })
}

/// Poll until the resolution without `leaving` keeps every epoch up to `top` as it was
/// ([`removal_preserves`]): a later config of the same epoch by another current maintainer,
/// earlier than the re-anchor, would become the anchor instead, so the outcome is checked, not
/// the intent. The refusal names who took an anchor over.
async fn confirm_removal(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    repo: &RepoRef,
    leaving: [u8; 32],
    top: u32,
    posted: bool,
) -> Result<()> {
    let before = &w.kr.resolution;
    let polls = if posted { ANCHOR_POLLS } else { 1 };
    let mut changed: Option<(u32, Option<[u8; 32]>)> = None;
    let ok = signer
        .poll(w, repo, polls, |now| {
            let after = now.resolution_if(leaving, false);
            match removal_preserves(before, &after, top) {
                Ok(()) => Some(()),
                Err(e) => {
                    let by = displaced_by(before, &after, e, w.me);
                    changed = Some((e, by));
                    None
                }
            }
        })
        .await?;
    if ok.is_some() {
        return Ok(());
    }
    let (epoch, by) = changed.unwrap_or((top, None));
    let mut err = UserError::new(
        codes::ROTATION_PENDING,
        format!(
            "removing {} would change key epoch {epoch} of {}",
            platform::encode_identifier(leaving),
            repo.display()
        ),
    )
    .cause("once their key statements stop counting, that epoch's anchor, burned flag or chain link would differ from today's (or the re-anchor is not visible yet)");
    if let Some(by) = by {
        err = err.cause(format!(
            "a config for epoch {epoch} by {} would take over its anchor; remove them first",
            platform::encode_identifier(by)
        ));
    }
    Err(err
        .fix("run the command again in a moment; if it keeps failing, run `dg repo keys status`")
        .note("nothing was removed")
        .into())
}

/// Who took over epoch `e`'s anchor in `after` (the resolution once the leaving maintainer is
/// gone): named only when the commitment actually changed and it is not this signer.
fn displaced_by(
    before: &EpochResolution,
    after: &EpochResolution,
    e: u32,
    me: [u8; 32],
) -> Option<[u8; 32]> {
    let a = after.anchors.get(&e)?;
    let was = before.anchors.get(&e).and_then(|b| b.commit);
    (a.commit != was && a.owner != me).then_some(a.owner)
}

/// The existing epochs `who` anchors: a maintainer cannot drop their own role while this is not
/// empty, since nobody could re-anchor them first (§5.3).
fn anchored_by(res: &EpochResolution, who: [u8; 32]) -> Vec<u32> {
    res.anchors
        .iter()
        .filter(|(_, a)| a.owner == who)
        .map(|(&e, _)| e)
        .collect()
}

/// The refusal of a maintainer removal that would lose readable epochs (see [`reanchor_plan`]).
fn unremovable(repo: &RepoRef, leaving: [u8; 32], epoch: Option<u32>) -> Error {
    let who = platform::encode_identifier(leaving);
    let what = epoch.map_or_else(
        || "the repository's first key epoch".to_string(),
        |e| format!("key epoch {e}"),
    );
    UserError::new(
        codes::ROTATION_PENDING,
        format!("removing {who} from {} needs a maintainer who can read {what}", repo.display()),
    )
    .cause("you cannot read it: either it would stop existing with every epoch above it while another maintainer, or an epoch above it, still holds it, or it stays current and the removal's rotation must chain from it")
    .fix("ask a maintainer who holds that epoch to wrap it to you (if it is the current epoch, `dg repo keys repair` on their side does it), then run the removal again")
    .note("nothing was removed")
    .into()
}

/// (Removal) Two reads of the member list that disagree mean a node is behind: nothing is
/// wrapped from a list that may still name the member being removed.
async fn member_list_is_stable(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    me: &str,
    exclude: &[String],
    targets: &[String],
) -> Result<()> {
    let again = MemberReader::new(signer.client).list(repo).await?;
    if targets_of(&again, me, exclude) == targets {
        return Ok(());
    }
    Err(UserError::new(
        codes::ROTATION_PENDING,
        "the member list changed between two reads; nothing was rotated",
    )
    .fix("run the command again in a moment")
    .into())
}

/// Every wrap this signer posted at `epoch` to someone outside `targets`, on a fresh read: one
/// (an earlier run's, hidden from the first read) would hand them the key.
async fn stray_wraps(
    signer: &PrivateSigner<'_>,
    w: &WriteCtx,
    repo: &RepoRef,
    epoch: u32,
    targets: &[String],
) -> Result<Vec<[u8; 32]>> {
    let allowed: BTreeSet<[u8; 32]> = targets
        .iter()
        .filter_map(|t| platform::decode_identifier(t).ok())
        .collect();
    let now = signer.reload(w, repo).await?;
    Ok(now
        .wraps
        .iter()
        .filter(|x| x.epoch == epoch && x.owner == w.me && !allowed.contains(&x.member))
        .map(|x| x.member)
        .collect())
}

fn stray_error(epoch: u32, stray: [u8; 32]) -> Error {
    UserError::new(
        codes::ROTATION_PENDING,
        format!(
            "key epoch {epoch} was also wrapped to {}; nothing was anchored",
            platform::encode_identifier(stray)
        ),
    )
    .cause("an earlier run's wrap to someone outside the remaining members stands at this epoch")
    .fix("run the command again: it closes that epoch (burned) and rotates past it")
    .into()
}

/// Who a rotation wraps to: this signer first, then every current member not in `exclude`.
fn rotation_targets(kr: &Keyring, me: &str, exclude: &[String]) -> Vec<String> {
    targets_of(kr.members(), me, exclude)
}

/// This signer first, then every member whose role holds the members key
/// ([`crate::members::holds_members_key`]) and who is not in `exclude`. A runner is never a
/// member, so never a target.
fn targets_of(members: &[Member], me: &str, exclude: &[String]) -> Vec<String> {
    let mut targets: Vec<String> = vec![me.to_string()];
    for m in members {
        if crate::members::holds_members_key(m.role)
            && !exclude.contains(&m.identity_id)
            && !targets.contains(&m.identity_id)
        {
            targets.push(m.identity_id.clone());
        }
    }
    targets
}

/// What [`repair`] did (§5.6).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RepairReport {
    /// A rotation it ran (a non-member held the current key).
    pub rotated: Option<Rotation>,
    /// The non-members that caused it.
    pub non_members: Vec<String>,
    /// Members wrapped for the current epoch (no rotation needed).
    pub wrapped: Vec<String>,
    /// Members still without a wrap: no usable `ENCRYPTION` key yet.
    pub skipped: Vec<String>,
    /// The bots sent the current epoch's post key, which none of this signer's letters gave
    /// them yet (§23).
    pub post_keys: crate::bot_keys::Issued,
}

/// The repair check of §5.6, applied: rotate when the current epoch is wrapped to a
/// non-member or burned (§5.3; `repair.rotate` either way, excluding the non-members, if any),
/// else wrap each member with no wrap to an enabled key, then send each bot the current post
/// key none of this signer's letters gave it yet (§23). A maintainer only.
pub async fn repair(signer: &PrivateSigner<'_>, repo: &RepoRef) -> Result<RepairReport> {
    let kr = signer.keyring(repo).await?;
    let Some(r) = kr.resolution.repair.clone() else {
        let mut report = RepairReport::default();
        if require_rotator(&kr, repo).is_ok() {
            report.post_keys = Box::pin(missing_post_keys(signer, repo, &kr)).await?;
        }
        return Ok(report);
    };
    let mut report = RepairReport {
        non_members: r
            .non_members
            .iter()
            .map(|m| platform::encode_identifier(*m))
            .collect(),
        ..RepairReport::default()
    };
    if r.rotate {
        report.rotated = Some(rotate(signer, repo, &report.non_members).await?);
        return Ok(report);
    }
    let w = signer.open(repo).await?;
    let epoch = w.kr.writer(repo)?.write_epoch();
    let key =
        w.kr.epoch_key(epoch)
            .expect("the write epoch's key is held")
            .clone();
    for m in &r.missing_wraps {
        let id = platform::encode_identifier(*m);
        match signer.post_wrap(&w, epoch, &key, *m).await? {
            WrapOutcome::Posted | WrapOutcome::Same => report.wrapped.push(id),
            WrapOutcome::NoRecipientKey | WrapOutcome::NotAMember => report.skipped.push(id),
            // A standing wrap of ours to a key they no longer use cannot be replaced within
            // the epoch: a new epoch wraps everyone to their current key.
            WrapOutcome::Different(_) => {
                report.rotated = Some(rotate(signer, repo, &[]).await?);
                return Ok(report);
            }
        }
    }
    report.post_keys = Box::pin(missing_post_keys(signer, repo, &w.kr)).await?;
    Ok(report)
}

/// Send each bot of `kr`'s repository the post key of the write epoch that none of this
/// signer's letters gave it yet (§23). Nothing when the signer cannot write (no current key).
async fn missing_post_keys(
    signer: &PrivateSigner<'_>,
    repo: &RepoRef,
    kr: &Keyring,
) -> Result<crate::bot_keys::Issued> {
    let bots = crate::bot_keys::bots_of(kr.members(), &[]);
    let Some(keys) = kr.write_epoch_keys().filter(|_| !bots.is_empty()) else {
        return Ok(crate::bot_keys::Issued::default());
    };
    let bots = crate::bot_keys::with_post_access(signer, repo, bots).await?;
    if bots.is_empty() {
        return Ok(crate::bot_keys::Issued::default());
    }
    let missing = crate::bot_keys::missing(signer, repo, keys, &bots).await?;
    crate::bot_keys::issue(signer, repo, keys, &missing).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::FieldValue;

    /// QW3-065: a pack sealed under an epoch the reader was not given does not read as a
    /// repository fault to repair: a removed member is told why, a member how.
    #[test]
    fn a_pack_under_an_unheld_epoch_names_both_reasons() {
        let Error::User(u) = sealed_error(&PrivateError::NoKey(1)) else {
            panic!("not a user error");
        };
        assert_eq!(u.code, codes::NOT_A_KEY_HOLDER);
        let cause = u.cause.as_deref().unwrap();
        assert!(cause.contains("you were removed"), "{cause}");
        assert!(u.fix[0].contains("dg repo keys status"), "{u:?}");
        assert!(
            u.fix[1].starts_with("removed? content from that epoch on is not readable"),
            "{u:?}"
        );
    }

    /// QW-040: when the signer's own key source lacks the encryption key, E306 says so (not
    /// that the identity has none) and gives the words-only route; a member without one is told
    /// to add it themselves.
    #[test]
    fn e306_tells_the_stored_key_from_the_identity() {
        let held = |e: Error| match e {
            Error::User(u) => *u,
            other => panic!("{other:?}"),
        };
        let u = held(no_encryption_key_held("cannot create a private repository"));
        assert_eq!(u.code, "E306");
        assert!(
            u.message.contains("the key stored on this computer"),
            "{}",
            u.message
        );
        assert!(
            u.fix
                .iter()
                .any(|f| f.contains("dg auth login --mnemonic --replace")),
            "{:?}",
            u.fix
        );
        let u = held(no_encryption_key("Abc", "cannot wrap the repo key"));
        assert!(
            u.message.contains("Abc has no encryption key"),
            "{}",
            u.message
        );
        assert!(u.fix[0].contains(FIX_ADD_ENCRYPTION_KEY), "{:?}", u.fix);
    }

    fn doc(kind_fields: Vec<(&str, FieldValue)>) -> FetchedDocument {
        FetchedDocument {
            id: platform::encode_identifier([7; 32]),
            owner_id: platform::encode_identifier([0x22; 32]),
            created_at: Some(10),
            created_at_block_height: Some(5),
            updated_at_block_height: None,
            updated_at: None,
            revision: None,
            fields: kind_fields
                .into_iter()
                .map(|(k, v)| (k.to_string(), v))
                .collect(),
        }
    }

    fn member(id: [u8; 32], role: Role) -> Member {
        Member {
            identity_id: platform::encode_identifier(id),
            role,
            document_id: format!("d{}", id[0]),
            created_at: 1,
        }
    }

    /// `repoKey.mr` (mainnet L4): a wrap names its recipient's writer-row role, 1 for a
    /// maintainer (whose operand checks no role) or a member this keyring does not list. Parity:
    /// forge-web `wrapRoleCode`.
    #[test]
    fn a_wrap_names_its_recipients_role_code() {
        let members = [
            member([1; 32], Role::Maintainer),
            member([1; 32], Role::Writer),
            member([2; 32], Role::Triage),
            member([3; 32], Role::Reader),
        ];
        let code = |id: [u8; 32]| wrap_role_code(&members, &platform::encode_identifier(id));
        assert_eq!(code([1; 32]), 1, "the best row wins: a maintainer");
        assert_eq!(code([2; 32]), 2);
        assert_eq!(code([3; 32]), 3);
        assert_eq!(code([9; 32]), 1, "unlisted: consensus answers for the row");
    }

    fn wrap(owner: [u8; 32], member: [u8; 32], epoch: u32, key: Option<u8>) -> WrapDoc {
        WrapDoc {
            id: [u8::try_from(epoch).unwrap_or(0xff); 32],
            owner,
            member,
            epoch,
            created_at_block_height: None,
            recipient_key_id: 4,
            sender_key_id: 4,
            wrapped: vec![0; 64],
            key: key.map(|b| EpochKey::from_bytes([b; 32])),
        }
    }

    /// Rows for `resolve_epochs`, built with `config`/`wrap`; `keyring(reader)` resolves them.
    struct Fixture {
        repo_id: [u8; 32],
        members: Vec<MemberRow>,
        configs: Vec<ConfigRow>,
        wraps: Vec<WrapRow>,
    }

    fn k(b: u8) -> EpochKey {
        EpochKey::from_bytes([b; 32])
    }

    impl Fixture {
        fn new(members: &[([u8; 32], Role)]) -> Self {
            Self {
                repo_id: [0x11; 32],
                members: members
                    .iter()
                    .map(|&(identity, role)| MemberRow {
                        identity,
                        role,
                        created_at: 1,
                    })
                    .collect(),
                configs: Vec::new(),
                wraps: Vec::new(),
            }
        }

        /// A config for `epoch` under key byte `key`, chaining to `prev` (key byte), by `owner`.
        fn config(
            &mut self,
            owner: [u8; 32],
            epoch: u32,
            key: u8,
            prev: Option<u8>,
            height: u64,
            burned: bool,
        ) -> &mut Self {
            let keys = EpochKeys::derive(&self.repo_id, epoch, &k(key));
            let fields = Fields {
                default_branch: Some("main".into()),
                prev_epoch: prev.map(|_| epoch - 1),
                prev_epoch_key: prev.filter(|_| !burned).map(k),
                burned,
                ..Fields::default()
            };
            let enc = crate::private::doc::seal(
                &keys,
                &DocHeader::new(DocKind::Config, owner, epoch),
                &fields,
            )
            .unwrap();
            let n = u8::try_from(self.configs.len()).unwrap();
            self.configs.push(ConfigRow {
                id: [0x40 + n; 32],
                owner,
                epoch,
                created_at_block_height: height,
                created_at: height,
                enc,
            });
            self
        }

        /// A wrap of key byte `key` for `epoch` from `owner` to `member` (opened: `member` is
        /// the reader).
        fn wrap(&mut self, owner: [u8; 32], member: [u8; 32], epoch: u32, key: u8) -> &mut Self {
            let n = u8::try_from(self.wraps.len()).unwrap();
            self.wraps.push(WrapRow {
                id: [0x80 + n; 32],
                owner,
                member_id: member,
                epoch,
                created_at_block_height: None,
                recipient_key_id: 4,
                key_enabled: true,
                key: Some(k(key)),
            });
            self
        }

        fn rows(&self) -> Rows {
            Rows {
                members: self.members.clone(),
                configs: self.configs.clone(),
                wraps: self.wraps.clone(),
            }
        }

        fn keyring(&self, reader: [u8; 32]) -> Keyring {
            let resolution = resolve_epochs(
                &self.repo_id,
                &reader,
                &self.members,
                &self.configs,
                &self.wraps,
            );
            Keyring {
                repo_id: self.repo_id,
                visibility: Visibility::Private,
                reader,
                members: self
                    .members
                    .iter()
                    .map(|m| member(m.identity, m.role))
                    .collect(),
                configs: Vec::new(),
                wraps: Vec::new(),
                ctx: resolution.open_context(&self.repo_id),
                resolution,
                rows: self.rows(),
                config: PrivateConfig::default(),
                unreadable_wraps: Vec::new(),
                conversion: None,
                anonymous: false,
                supplied_epoch: None,
                branches: std::sync::RwLock::default(),
            }
        }
    }

    #[test]
    fn owner_marker_discovery_uses_all_configs_and_anchored_keys() {
        use crate::private::convert::{ActiveSealOff, SealOffMarker, SealOffMode};
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer), (BOB, Role::Maintainer)]);
        f.config(ALICE, 0, 10, None, 1, false)
            .config(ALICE, 1, 11, Some(10), 2, false)
            .config(ALICE, 2, 12, Some(11), 3, false)
            .wrap(ALICE, ALICE, 2, 12);
        let mut kr = f.keyring(ALICE);
        kr.configs = f
            .configs
            .iter()
            .map(|c| FetchedDocument {
                id: platform::encode_identifier(c.id),
                owner_id: platform::encode_identifier(c.owner),
                created_at: Some(c.created_at),
                created_at_block_height: Some(c.created_at_block_height),
                updated_at: None,
                updated_at_block_height: None,
                revision: Some(1),
                fields: BTreeMap::from([
                    ("vis".into(), FieldValue::text("private")),
                    ("epoch".into(), FieldValue::integer(u64::from(c.epoch))),
                    ("enc".into(), FieldValue::bytes(c.enc.clone())),
                ]),
            })
            .collect();
        let marker = SealOffMarker {
            mode: SealOffMode::CodeOnly,
            conversion_id: [1; 16],
            boundary_epoch: 1,
            started_at_ms: 123,
            replaces_epoch: None,
        };
        let fields = Fields {
            prev_epoch: Some(0),
            prev_epoch_key: Some(k(10)),
            seal_off: Some(marker.encode()),
            ..Fields::default()
        };
        let enc = crate::private::doc::seal(
            kr.epoch_keys(1).unwrap(),
            &DocHeader::new(DocKind::Config, ALICE, 1),
            &fields,
        )
        .unwrap();
        kr.configs[1]
            .fields
            .insert("enc".into(), FieldValue::bytes(enc));
        assert!(matches!(
            kr.active_seal_off(&ALICE),
            ActiveSealOff::Active { epoch: 1, .. }
        ));
        assert!(kr.confirms_seal_off(&ALICE, &marker));
        let mut other = kr.configs[1].clone();
        other.owner_id = platform::encode_identifier(BOB);
        other
            .fields
            .insert("enc".into(), FieldValue::bytes(vec![2]));
        kr.configs.push(other);
        assert!(matches!(
            kr.active_seal_off(&ALICE),
            ActiveSealOff::Active { epoch: 1, .. }
        ));
        let mut loser = kr.configs[1].clone();
        let keys = EpochKeys::derive(&f.repo_id, 1, &k(99));
        loser.fields.insert(
            "enc".into(),
            FieldValue::bytes(
                crate::private::doc::seal(
                    &keys,
                    &DocHeader::new(DocKind::Config, ALICE, 1),
                    &fields,
                )
                .unwrap(),
            ),
        );
        kr.configs.push(loser);
        assert!(matches!(
            kr.active_seal_off(&ALICE),
            ActiveSealOff::Active { epoch: 1, .. }
        ));
        let mut unreadable = kr.configs[1].clone();
        unreadable
            .fields
            .insert("enc".into(), FieldValue::bytes(vec![2]));
        kr.configs.push(unreadable);
        assert_eq!(kr.active_seal_off(&ALICE), ActiveSealOff::Unknown);
        // A proved burned epoch carries no marker, even without its key.
        kr.resolution.burned.insert(1);
        assert_eq!(kr.active_seal_off(&ALICE), ActiveSealOff::None);
    }

    struct MarkerIo {
        kr: Keyring,
        reads: std::collections::VecDeque<Keyring>,
        pending: std::cell::RefCell<Option<FetchedDocument>>,
        events: std::cell::RefCell<Vec<&'static str>>,
    }

    #[allow(clippy::unused_async_trait_impl)] // the in-memory adapter implements async I/O without waiting
    impl SealOffMarkerIo for MarkerIo {
        fn keyring(&self) -> &Keyring {
            &self.kr
        }
        async fn reload(&mut self) -> Result<()> {
            self.events.borrow_mut().push("read");
            if let Some(kr) = self.reads.pop_front() {
                self.kr = kr;
            }
            if let Some(doc) = self.pending.borrow_mut().take() {
                self.kr.configs.push(doc);
            }
            Ok(())
        }
        async fn wait(&self) {
            self.events.borrow_mut().push("wait");
        }
        async fn post(&self, input: &AnchorInput<'_>) -> Result<()> {
            self.events.borrow_mut().push("post");
            let keys = EpochKeys::derive(&self.kr.repo_id, input.epoch, input.key);
            let content = anchor_content(
                input.visibility,
                &input.settings,
                input.link.clone(),
                input.seal_off.as_ref(),
            );
            let enc = crate::private::doc::seal(
                &keys,
                &DocHeader::new(DocKind::Config, ALICE, input.epoch),
                &content.fields,
            )?;
            let mut posted = doc(vec![
                ("vis", FieldValue::text("private")),
                ("epoch", FieldValue::integer(u64::from(input.epoch))),
                ("enc", FieldValue::bytes(enc)),
            ]);
            posted.owner_id = platform::encode_identifier(ALICE);
            *self.pending.borrow_mut() = Some(posted);
            Ok(())
        }
    }

    fn marker_io(kr: Keyring) -> MarkerIo {
        MarkerIo {
            kr,
            reads: std::collections::VecDeque::new(),
            pending: std::cell::RefCell::default(),
            events: std::cell::RefCell::default(),
        }
    }

    fn confirmation_marker() -> crate::private::convert::SealOffMarker {
        crate::private::convert::SealOffMarker {
            mode: crate::private::convert::SealOffMode::CodeOnly,
            conversion_id: [1; 16],
            boundary_epoch: 1,
            started_at_ms: 1,
            replaces_epoch: Some(0),
        }
    }

    fn confirmation_keyring() -> Keyring {
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer)]);
        f.config(ALICE, 0, 10, None, 1, false)
            .config(ALICE, 1, 11, Some(10), 2, false)
            .wrap(ALICE, ALICE, 1, 11);
        let mut kr = f.keyring(ALICE);
        kr.configs = f
            .configs
            .iter()
            .map(|c| {
                let mut raw = doc(vec![
                    ("vis", FieldValue::text("private")),
                    ("epoch", FieldValue::integer(u64::from(c.epoch))),
                    ("enc", FieldValue::bytes(c.enc.clone())),
                ]);
                raw.id = platform::encode_identifier(c.id);
                raw.owner_id = platform::encode_identifier(c.owner);
                raw.created_at_block_height = Some(c.created_at_block_height);
                raw
            })
            .collect();
        kr
    }

    #[tokio::test]
    async fn ensure_seal_off_marker_polls_lagging_anchors_and_keys_before_posting() {
        for anchor_lagging in [false, true] {
            let mut lagging = confirmation_keyring();
            lagging.resolution.keys.remove(&1);
            if anchor_lagging {
                lagging.resolution.current_epoch = Some(0);
            }
            let mut io = marker_io(lagging);
            io.reads.push_back(confirmation_keyring());
            let marker = confirmation_marker();
            ensure_seal_off_marker_with(&mut io, ALICE, &marker)
                .await
                .unwrap();
            assert_eq!(*io.events.borrow(), ["wait", "read", "post", "read"]);
            assert!(io.kr.confirms_seal_off(&ALICE, &marker));
        }
    }

    #[tokio::test]
    async fn ensure_seal_off_marker_times_out_on_node_lag_without_posting() {
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer)]);
        f.config(ALICE, 0, 10, None, 1, false)
            .wrap(ALICE, ALICE, 0, 10);
        let mut io = marker_io(f.keyring(ALICE));
        let result = ensure_seal_off_marker_with(&mut io, ALICE, &confirmation_marker()).await;
        assert!(matches!(result, Err(Error::Timeout { retryable: true })));
        let events = io.events.borrow();
        assert_eq!(
            events.iter().filter(|&&e| e == "wait").count(),
            ANCHOR_POLLS - 1
        );
        assert!(!events.contains(&"post"));
    }

    #[tokio::test]
    async fn ensure_seal_off_marker_dry_seals_before_posting_the_follow_up() {
        let mut kr = confirmation_keyring();
        kr.config.default_branch = Some("b".repeat(255));
        kr.config.protected_patterns = vec!["a".repeat(100); 7];
        kr.config
            .protected_patterns
            .push(format!("{}é{}", "𐀀".repeat(93), "a".repeat(6)));
        let mut io = marker_io(kr);
        let result = ensure_seal_off_marker_with(&mut io, ALICE, &confirmation_marker()).await;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("shorten the protected patterns"));
        assert!(io.events.borrow().is_empty());
    }

    fn test_repo() -> RepoRef {
        RepoRef {
            forge: crate::network::ForgeIds::test_forge(),
            repo_id: "R".into(),
            owner_id: "alice".into(),
            name: "proj".into(),
            visibility: crate::rules::v2::Visibility::Private,
        }
    }

    const ALICE: [u8; 32] = [1; 32];
    const BOB: [u8; 32] = [2; 32];
    const DAVE: [u8; 32] = [4; 32];

    /// Epochs 0..=2 by alice (keys 10, 11, 12), all wrapped to alice at 2.
    fn three_epochs(members: &[([u8; 32], Role)]) -> Fixture {
        let mut f = Fixture::new(members);
        f.config(ALICE, 0, 10, None, 10, false)
            .config(ALICE, 1, 11, Some(10), 20, false)
            .config(ALICE, 2, 12, Some(11), 30, false)
            .wrap(ALICE, ALICE, 2, 12);
        f
    }

    #[test]
    fn a_rotation_chains_from_a_burned_current_epoch_it_cannot_write_under() {
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer)]);
        f.config(ALICE, 0, 10, None, 10, false)
            .config(ALICE, 1, 11, Some(10), 20, true)
            .wrap(ALICE, ALICE, 1, 11);
        let kr = f.keyring(ALICE);
        let repo = test_repo();
        assert!(
            kr.writer(&repo).is_err(),
            "nothing is written under a burned epoch"
        );
        let (n, key) = chain_from(&kr, &repo).unwrap();
        assert_eq!(
            (n, key),
            (1, k(11)),
            "the next epoch is 2, chained from burned 1"
        );
        assert_eq!(kr.burned_by(), Some((1, ALICE)));
        let r = kr.resolution.repair.as_ref().unwrap();
        assert!(
            r.rotate && r.non_members.is_empty(),
            "repair rotates with nobody to exclude"
        );
    }

    #[test]
    fn a_pending_self_wrap_is_the_next_epochs_key() {
        let mut kr = Fixture::new(&[(ALICE, Role::Maintainer), (BOB, Role::Writer)]).keyring(ALICE);
        kr.wraps = vec![
            wrap(ALICE, ALICE, 1, Some(9)),
            wrap(ALICE, BOB, 1, None),
            wrap(BOB, ALICE, 2, Some(7)),
        ];
        assert_eq!(pending_key(&kr, ALICE, 1), Some(k(9)));
        assert_eq!(
            pending_key(&kr, ALICE, 2),
            None,
            "only this signer's own self-wrap"
        );
    }

    #[test]
    fn removing_a_maintainer_drops_only_their_unreadable_top_epochs() {
        let members = [(ALICE, Role::Maintainer), (DAVE, Role::Maintainer)];
        // dave anchored epoch 3 and wrapped it only to himself
        let mut f = three_epochs(&members);
        f.config(DAVE, 3, 13, Some(12), 40, false);
        let before = f.keyring(ALICE).resolution;
        assert_eq!(before.current_epoch, Some(3));
        assert_eq!(
            reanchor_plan(&before, &f.rows(), DAVE),
            Ok((vec![], Some(2)))
        );
        // an epoch 4 chaining from it makes it readable through the chain: re-anchored
        let mut g = three_epochs(&members);
        g.config(DAVE, 3, 13, Some(12), 40, false)
            .config(ALICE, 4, 14, Some(13), 50, false)
            .wrap(ALICE, ALICE, 4, 14);
        assert_eq!(
            reanchor_plan(&g.keyring(ALICE).resolution, &g.rows(), DAVE),
            Ok((vec![3], Some(4)))
        );
        // unreadable (4's link to it is broken) with a readable epoch above: cannot be dropped
        f.config(ALICE, 4, 14, Some(0x55), 50, false)
            .wrap(ALICE, ALICE, 4, 14);
        let before = f.keyring(ALICE).resolution;
        assert_eq!(reanchor_plan(&before, &f.rows(), DAVE), Err(Some(3)));
        // carol anchored epoch 3 (unreadable to alice), dave epoch 4: 3 survives as current and
        // alice cannot rotate from it, so she cannot remove dave (refused before any write)
        let carol = [3; 32];
        let mut h = three_epochs(&[
            (ALICE, Role::Maintainer),
            (DAVE, Role::Maintainer),
            (carol, Role::Maintainer),
        ]);
        h.config(carol, 3, 13, Some(12), 40, false)
            .config(DAVE, 4, 14, Some(13), 50, false);
        assert_eq!(
            reanchor_plan(&h.keyring(ALICE).resolution, &h.rows(), DAVE),
            Err(Some(3))
        );
        // dave's readable anchors are re-anchored
        let f = {
            let mut g = Fixture::new(&members);
            g.config(ALICE, 0, 10, None, 10, false)
                .config(DAVE, 1, 11, Some(10), 20, false)
                .config(ALICE, 2, 12, Some(11), 30, false)
                .wrap(ALICE, ALICE, 2, 12);
            g
        };
        let before = f.keyring(ALICE).resolution;
        assert_eq!(
            reanchor_plan(&before, &f.rows(), DAVE),
            Ok((vec![1], Some(2)))
        );
    }

    #[test]
    fn an_epoch_a_staying_maintainer_holds_is_never_dropped() {
        let carol = [3; 32];
        let members = [
            (ALICE, Role::Maintainer),
            (DAVE, Role::Maintainer),
            (carol, Role::Maintainer),
        ];
        // dave anchored epoch 3; alice's wrap for it lags, while carol (who stays) wrapped it
        // to herself: she holds it
        let mut f = three_epochs(&members);
        f.config(DAVE, 3, 13, Some(12), 40, false);
        f.wraps.push(WrapRow {
            key: None,
            ..f.wraps[0].clone()
        });
        let last = f.wraps.len() - 1;
        f.wraps[last].epoch = 3;
        f.wraps[last].owner = carol;
        f.wraps[last].member_id = carol;
        assert_eq!(
            reanchor_plan(&f.keyring(ALICE).resolution, &f.rows(), DAVE),
            Err(Some(3))
        );
        // dave's wrap for it, only to a writer who stays: dropped, and they are named
        f.wraps[last].owner = DAVE;
        f.wraps[last].member_id = BOB;
        f.members.push(MemberRow {
            identity: BOB,
            role: Role::Writer,
            created_at: 1,
        });
        assert_eq!(
            reanchor_plan(&f.keyring(ALICE).resolution, &f.rows(), DAVE),
            Ok((vec![], Some(2)))
        );
    }

    #[test]
    fn a_regranted_maintainers_preposted_future_config_is_inert() {
        let members = [(ALICE, Role::Maintainer), (BOB, Role::Writer)];
        let mut f = three_epochs(&members);
        // dave, a past maintainer, pre-posted epoch 4: above the gap at 3, invisible today
        f.config(DAVE, 4, 14, Some(13), 25, false);
        let kr = f.keyring(ALICE);
        assert_eq!(kr.resolution.current_epoch, Some(2));
        assert_eq!(
            kr.maintainer_would_move_anchors(DAVE),
            None,
            "a config posted before the epoch below it was stated never counts (§5.3)"
        );
    }

    #[test]
    fn a_rotation_burns_what_may_have_leaked_and_uses_the_rest() {
        let f = KeyFacts::default;
        assert_eq!(step_for(f()), Step::Use);
        let resumed = KeyFacts {
            resumed: true,
            ..f()
        };
        assert_eq!(step_for(resumed), Step::Use, "a plain rotation resumes");
        let removing = KeyFacts {
            removing: true,
            ..f()
        };
        assert_eq!(step_for(removing), Step::Use, "a removal with a fresh key");
        assert_eq!(
            step_for(KeyFacts {
                resumed: true,
                ..removing
            }),
            Step::Burn,
            "never resumes"
        );
        assert_eq!(
            step_for(KeyFacts {
                adopted: true,
                ..removing
            }),
            Step::Burn,
            "nor adopts"
        );
        assert_eq!(
            step_for(KeyFacts {
                strays: true,
                ..f()
            }),
            Step::Burn,
            "a visible stray"
        );
        assert_eq!(
            step_for(KeyFacts {
                unusable: true,
                ..resumed
            }),
            Step::Burn,
            "unreplaceable"
        );
    }

    #[test]
    fn a_burned_anchor_carries_no_key_below_and_the_next_one_skips_the_run() {
        let kr = three_epochs(&[(ALICE, Role::Maintainer)]).keyring(ALICE);
        let from = (2, k(12));
        let burn = next_link(&kr, &from, false, true, None).unwrap();
        assert_eq!(
            (
                burn.prev,
                burn.prev_key.is_none(),
                burn.skip_key.is_none(),
                burn.burned
            ),
            (2, true, true, true)
        );
        // right after burning 3 (from 2): epoch 4 chains to 3 and skips to 2
        let after = next_link(&kr, &(3, k(13)), true, false, Some(&k(12))).unwrap();
        assert_eq!(after.prev, 3);
        assert_eq!(after.prev_key, Some(k(13)));
        assert_eq!(after.skip_key, Some(k(12)));
        // a plain link has no skip key
        let plain = next_link(&kr, &from, false, false, None).unwrap();
        assert_eq!((plain.prev_key, plain.skip_key), (Some(k(12)), None));
    }

    #[test]
    fn any_maintainer_finishes_a_burn_it_was_wrapped() {
        // alice burned epoch 1 and crashed; the burn path wrapped K_1 to carol (a maintainer)
        let carol = [3; 32];
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer), (carol, Role::Maintainer)]);
        f.config(ALICE, 0, 10, None, 10, false)
            .config(ALICE, 1, 11, Some(10), 20, true)
            .wrap(ALICE, carol, 0, 10)
            .wrap(ALICE, carol, 1, 11);
        let kr = f.keyring(carol);
        let repo = test_repo();
        assert_eq!(kr.burned_by(), Some((1, ALICE)), "carol sees the burn");
        assert_eq!(
            chain_from(&kr, &repo).unwrap(),
            (1, k(11)),
            "and can chain from it"
        );
        let r = kr.resolution.repair.as_ref().unwrap();
        assert!(r.rotate, "her repair rotates");
        // the rotation's anchor for 2 skips the burned run down to epoch 0
        let link = next_link(&kr, &(1, k(11)), true, false, None).unwrap();
        assert_eq!((link.prev, link.skip_key), (1, Some(k(10))));
    }

    #[test]
    fn an_owner_cannot_drop_their_role_while_anchoring_an_epoch() {
        let f = three_epochs(&[(ALICE, Role::Maintainer), (DAVE, Role::Maintainer)]);
        let kr = f.keyring(ALICE);
        assert_eq!(anchored_by(&kr.resolution, ALICE), vec![0, 1, 2]);
        assert!(
            anchored_by(&kr.resolution, DAVE).is_empty(),
            "dave may leave"
        );
    }

    #[test]
    fn the_leaving_maintainers_own_wraps_never_pin_an_epoch() {
        // dave anchored 3 and wrapped it only to alice (the remover), with a key she can't use
        let mut f = three_epochs(&[(ALICE, Role::Maintainer), (DAVE, Role::Maintainer)]);
        f.config(DAVE, 3, 13, Some(12), 40, false);
        f.wraps.push(WrapRow {
            id: [0xee; 32],
            owner: DAVE,
            member_id: ALICE,
            epoch: 3,
            created_at_block_height: None,
            recipient_key_id: 4,
            key_enabled: true,
            key: None,
        });
        let kr = f.keyring(ALICE);
        assert_eq!(
            reanchor_plan(&kr.resolution, &f.rows(), DAVE),
            Ok((vec![], Some(2)))
        );
    }

    #[test]
    fn content_older_than_an_epochs_current_anchor_is_an_earlier_use() {
        let kr = three_epochs(&[(ALICE, Role::Maintainer)]).keyring(ALICE);
        // epoch 2's anchor is at height 30
        assert!(kr.earlier_use(2, Some(29)));
        assert!(!kr.earlier_use(2, Some(30)));
        assert!(!kr.earlier_use(2, None));
        assert!(!kr.earlier_use(9, Some(1)), "no such epoch");
    }

    /// §16.5: a sealed release's asset list is "uploaded under an old key" when its first copy
    /// was recorded after stated(next epoch) plus GRACE_BLOCKS, whoever uploaded it.
    #[test]
    fn an_asset_list_uploaded_after_the_grace_period_is_late() {
        let kr = three_epochs(&[(ALICE, Role::Maintainer)]).keyring(ALICE);
        // epoch 2's key was first stated (by its anchor) at height 30: epoch 1's cut-off is
        // 30 + GRACE_BLOCKS
        let cutoff = 30 + crate::private::GRACE_BLOCKS;
        assert!(!kr.uploaded_late(1, cutoff));
        assert!(kr.uploaded_late(1, cutoff + 1));
        assert!(
            !kr.uploaded_late(2, u64::MAX),
            "the current epoch has no cut-off"
        );
        // nothing to fetch before the earliest cut-off (epoch 0's: stated(1) + grace)
        assert!(kr.may_be_late(cutoff + 1));
        assert!(!kr.may_be_late(0));
    }

    /// §16.3: a release has no block height, so a `BadTag` revision is an earlier use when its
    /// `$createdAt` predates the block time of stated(e), and tampering after it.
    #[test]
    fn a_release_opens_and_an_old_bad_tag_is_an_earlier_use() {
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer)]);
        f.config(ALICE, 0, 10, None, 10, false)
            .wrap(ALICE, ALICE, 0, 10);
        let mut kr = f.keyring(ALICE);
        // stated(0) is the config at height 10, created at t = 50
        let mut stated = doc(vec![
            ("epoch", FieldValue::integer(0)),
            ("enc", FieldValue::bytes(vec![2; 61])),
        ]);
        (stated.created_at, stated.created_at_block_height) = (Some(50), Some(10));
        kr.configs = vec![stated];
        let keys = EpochKeys::derive(&f.repo_id, 0, &k(10));
        let fields = release::ReleaseFields {
            tag: "v1.0.0".into(),
            ..release::ReleaseFields::default()
        };
        let sealed = release::seal_with_nonce(&keys, &ALICE, &fields, [0; 12]).unwrap();
        let rel = |enc: &[u8], at: u64, extra: Option<(&str, FieldValue)>| {
            let mut d = doc(vec![
                ("tagName", FieldValue::text(sealed.tag_name.clone())),
                ("vis", FieldValue::text("private")),
                ("delta", FieldValue::integer(0)),
                ("epoch", FieldValue::integer(0)),
                ("enc", FieldValue::bytes(enc.to_vec())),
            ]);
            d.owner_id = platform::encode_identifier(ALICE);
            d.created_at = Some(at);
            if let Some((k, v)) = extra {
                d.fields.insert(k.into(), v);
            }
            d
        };
        assert_eq!(
            kr.open_release(&rel(&sealed.enc, 60, None)),
            release::Opened::Readable(Box::new(fields))
        );
        let mut tampered = sealed.enc.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert_eq!(
            kr.open_release(&rel(&tampered, 40, None)),
            release::Opened::Unreadable(Unreadable::EarlierUse)
        );
        assert_eq!(
            kr.open_release(&rel(&tampered, 60, None)),
            release::Opened::Unreadable(Unreadable::BadTag)
        );
        // a plaintext `yanked: false` next to `enc` is never written: malformed
        assert_eq!(
            kr.open_release(&rel(
                &sealed.enc,
                60,
                Some(("yanked", FieldValue::Bool(false)))
            )),
            release::Opened::Malformed
        );
    }

    #[test]
    fn a_removal_refusal_names_only_who_changed_the_commitment() {
        let before = three_epochs(&[(ALICE, Role::Maintainer), (DAVE, Role::Maintainer)])
            .keyring(ALICE)
            .resolution;
        // the same commitment re-anchored by dave: nobody displaced anything
        let mut after = before.clone();
        after.anchors.get_mut(&1).unwrap().owner = DAVE;
        assert_eq!(displaced_by(&before, &after, 1, ALICE), None);
        // another commitment: dave took it over
        after.anchors.get_mut(&1).unwrap().commit = Some([0x77; 32]);
        assert_eq!(displaced_by(&before, &after, 1, ALICE), Some(DAVE));
        // never the remover itself
        after.anchors.get_mut(&1).unwrap().owner = ALICE;
        assert_eq!(displaced_by(&before, &after, 1, ALICE), None);
    }

    #[test]
    fn an_earlier_use_is_judged_from_the_keys_first_statement_not_the_reanchor() {
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer), (DAVE, Role::Maintainer)]);
        f.config(ALICE, 0, 10, None, 10, false)
            .config(DAVE, 1, 11, Some(10), 20, false)
            .config(ALICE, 1, 11, Some(10), 50, false)
            .wrap(ALICE, ALICE, 1, 11);
        // dave is gone: alice's re-anchor at 50 is the anchor, but K_1 was stated at 20
        f.members.retain(|m| m.identity != DAVE);
        let kr = f.keyring(ALICE);
        assert_eq!(kr.resolution.anchors[&1].height, 50);
        assert_eq!(kr.resolution.anchors[&1].stated_height, 20);
        assert!(
            !kr.earlier_use(1, Some(30)),
            "content at 30 is this key's, not an earlier use"
        );
        assert!(kr.earlier_use(1, Some(19)));
    }

    #[test]
    fn nothing_is_written_while_a_non_member_holds_the_current_key() {
        let mallory = [7; 32];
        let mut f = three_epochs(&[(ALICE, Role::Maintainer)]);
        f.wrap(ALICE, mallory, 2, 12);
        let kr = f.keyring(ALICE);
        let err = kr.writer(&test_repo()).map(|_| ()).unwrap_err().to_string();
        assert!(err.contains("a non-member holds the current key"), "{err}");
    }

    #[test]
    fn a_wrap_of_another_key_does_not_count_as_holding_the_epoch() {
        let carol = [3; 32];
        let f = three_epochs(&[(ALICE, Role::Maintainer), (carol, Role::Maintainer)]);
        let before = f.keyring(ALICE).resolution;
        let staying = BTreeSet::from([ALICE, carol]);
        let wrap_of = |key: u8| WrapDoc {
            id: [0xab; 32],
            owner: carol,
            member: ALICE,
            epoch: 2,
            created_at_block_height: None,
            recipient_key_id: 4,
            sender_key_id: 4,
            wrapped: vec![0; 64],
            key: Some(k(key)),
        };
        assert!(held_from_others(
            &[wrap_of(12)],
            &before,
            &staying,
            ALICE,
            2
        ));
        assert!(
            !held_from_others(&[wrap_of(0x55)], &before, &staying, ALICE, 2),
            "a race loser's wrap holds another key"
        );
    }

    #[test]
    fn a_removal_must_keep_every_anchor_burned_flag_and_chain_link() {
        let members = [(ALICE, Role::Maintainer), (DAVE, Role::Maintainer)];
        let mut g = Fixture::new(&members);
        g.config(ALICE, 0, 10, None, 10, false)
            .config(DAVE, 1, 11, Some(10), 20, true)
            .config(ALICE, 2, 12, Some(11), 30, false)
            .wrap(ALICE, ALICE, 2, 12);
        let kr = g.keyring(ALICE);
        let before = kr.resolution.clone();
        // without a re-anchor, epoch 1 has no anchor once dave goes: epoch 2 is above a gap
        assert!(removal_preserves(&before, &kr.resolution_if(DAVE, false), 2).is_err());
        // a re-anchor that drops the burned flag changes epoch 1
        g.config(ALICE, 1, 11, Some(10), 35, false);
        let kr = g.keyring(ALICE);
        assert_eq!(
            removal_preserves(&before, &kr.resolution_if(DAVE, false), 2),
            Err(1)
        );
        // one that repeats it keeps everything
        g.configs.pop();
        g.config(ALICE, 1, 11, Some(10), 35, true);
        let kr = g.keyring(ALICE);
        assert_eq!(
            removal_preserves(&before, &kr.resolution_if(DAVE, false), 2),
            Ok(())
        );
        // a re-anchor under another key changes the commitment
        g.configs.pop();
        g.config(ALICE, 1, 0x77, Some(10), 35, true);
        let kr = g.keyring(ALICE);
        // epoch 1's anchor changes (and with it epoch 2, which came before this key was stated)
        assert_eq!(
            removal_preserves(&before, &kr.resolution_if(DAVE, false), 2),
            Err(1)
        );
    }

    #[test]
    fn adding_a_maintainer_must_not_move_an_anchor() {
        let members = [(ALICE, Role::Maintainer), (BOB, Role::Writer)];
        let mut f = three_epochs(&members);
        assert_eq!(f.keyring(ALICE).maintainer_would_move_anchors(BOB), None);
        // dave, a past maintainer, posted an earlier config for epoch 1 under another key
        f.config(DAVE, 1, 0x77, Some(10), 15, false);
        assert_eq!(
            f.keyring(ALICE).maintainer_would_move_anchors(DAVE),
            Some(1)
        );
        // or a config for epoch 3, which would become the current epoch
        let mut f = three_epochs(&members);
        f.config(DAVE, 3, 13, Some(12), 40, false);
        assert_eq!(
            f.keyring(ALICE).maintainer_would_move_anchors(DAVE),
            Some(3)
        );
    }

    #[test]
    fn header_binds_what_the_ad_needs() {
        let d = doc(vec![
            ("epoch", FieldValue::integer(2)),
            ("refNameHash", FieldValue::bytes32([1; 32])),
            ("newOid", FieldValue::bytes(vec![0xaa; 20])),
        ]);
        let h = header_of(DocKind::RefUpdate, &d).unwrap();
        assert_eq!(h.epoch, 2);
        assert_eq!(h.ref_name_hash, Some([1; 32]));
        assert_eq!(h.new_oid.as_deref(), Some(&[0xaa; 20][..]));
        assert_eq!(h.prev_oid, None);
        assert_eq!(
            h.force,
            Some(false),
            "force is always bound, false when absent"
        );
        assert_eq!(h.created_at_block_height, Some(5));
        assert!(
            header_of(DocKind::Issue, &d).is_none(),
            "an issue needs its number"
        );
    }

    #[test]
    fn rotation_wraps_self_first_and_never_an_excluded_member() {
        let m = |id: &str, role| Member {
            identity_id: id.into(),
            role,
            document_id: format!("d-{id}"),
            created_at: 1,
        };
        let members = [
            m("bob", Role::Writer),
            m("alice", Role::Maintainer),
            m("carol", Role::Maintainer),
            // carol also holds the writer role: one wrap each, not two
            m("carol", Role::Writer),
        ];
        // a stale read still lists bob after his removal: excluded anyway
        assert_eq!(
            targets_of(&members, "alice", &["bob".into()]),
            ["alice", "carol"]
        );
        assert_eq!(
            targets_of(&members, "alice", &[]),
            ["alice", "bob", "carol"]
        );
        // the rotator is wrapped first even when not listed yet (a lagging read)
        assert_eq!(targets_of(&[], "alice", &[]), ["alice"]);
    }

    #[test]
    fn short_branch_strips_refs_heads_only() {
        assert_eq!(short_branch("refs/heads/main"), "main");
        assert_eq!(short_branch("main"), "main");
        assert_eq!(short_branch("refs/tags/v1"), "refs/tags/v1");
    }

    /// QW2-004: the encryption keys a source holds, as the entries a limited-key login stores
    /// beside its signing key: only those matching the identity's keys on chain, and they are
    /// held again when read back.
    #[test]
    fn held_encryption_keys_become_identity_file_entries() {
        use crate::platform::identity_keys::{encryption_key_entry, EncryptionSecret};
        let net = platform::Network::from_key("testnet");
        let entry = |seed: u8, id| {
            encryption_key_entry(&EncryptionSecret::new([seed; 32]).unwrap(), id, &net, "m/x")
        };
        let mut bridge = BridgeIdentity::from_dfk1(
            "dfk1:testnet:8hJmcHWTsdvkHyCrk4UgjbyugDAmE7QfuCTQXpXAc7nB:5:cN9spWsvaxA8taS7DFMxnk1yJD2gaF2PX1npuTpy3vuZFJdwavaw",
        )
        .unwrap();
        // key 4 is on chain; key 9 is not (a stale file): only 4 is kept
        bridge.identity_keys.extend([entry(7, 4), entry(8, 9)]);
        let on_chain = |e: &crate::keystore::IdentityKey| IdentityKeyInfo {
            id: e.id,
            purpose: "ENCRYPTION".into(),
            security_level: "MEDIUM".into(),
            key_type: "ECDSA_SECP256K1".into(),
            public_key: hex::decode(&e.public_key_hex).unwrap(),
            disabled: false,
            expires_at: None,
            bound_to: None,
            bounds: None,
        };
        let chain = [on_chain(&entry(7, 4))];
        let kept = EncryptionKeys::held(&bridge, &chain, "CORE", None, &net).to_identity_keys(&net);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, 4);
        assert_eq!(kept[0].purpose, "ENCRYPTION");
        assert_eq!(kept[0].public_key_hex, entry(7, 4).public_key_hex);
        assert_eq!(kept[0].derivation_path, "");
        // stored beside the signing key, they open again
        let mut stored = BridgeIdentity::from_dfk1(
            "dfk1:testnet:8hJmcHWTsdvkHyCrk4UgjbyugDAmE7QfuCTQXpXAc7nB:5:cN9spWsvaxA8taS7DFMxnk1yJD2gaF2PX1npuTpy3vuZFJdwavaw",
        )
        .unwrap();
        stored.identity_keys.extend(kept);
        let mut back =
            BridgeIdentity::from_source_text(stored.to_json_with_secrets().expose()).unwrap();
        let again = EncryptionKeys::held(&back, &chain, "CORE", None, &net);
        assert_eq!(again.sender().map(|(id, _)| id), Some(4));

        // the forge-user sync key a wallet sign-in holds: sent from only without a primary key
        let mut sync = on_chain(&entry(8, 9));
        sync.bound_to = Some("USER".into());
        back.identity_keys.push(entry(8, 9));
        let both = [chain[0].clone(), sync.clone()];
        let held = |chain: &[IdentityKeyInfo], user| {
            EncryptionKeys::held(&back, chain, "CORE", user, &net)
        };
        assert_eq!(
            held(&both, Some("USER")).sender().map(|(id, _)| id),
            Some(4)
        );
        assert_eq!(held(&both, Some("USER")).enabled_ids(), vec![4, 9]);
        assert_eq!(held(&both, None).enabled_ids(), vec![4]);
        assert_eq!(
            held(&[sync.clone()], Some("USER"))
                .sender()
                .map(|(id, _)| id),
            Some(9)
        );
        assert!(held(&both, Some("USER")).require_current("x").is_ok());

        // a primary key the file does not hold is still where a self-wrap goes: refused
        let mut other = chain[0].clone();
        other.id = 10;
        other.public_key = hex::decode(&entry(6, 10).public_key_hex).unwrap();
        let unheld = held(&[sync, other], Some("USER"));
        assert_eq!(unheld.sender().map(|(id, _)| id), Some(9));
        assert!(unheld.require_current("x").is_err());
        assert!(back.master_key().is_none());
        assert_eq!(back.doc_op_key().unwrap().id, 5);
    }

    #[test]
    fn recipient_is_the_highest_enabled_encryption_key() {
        let k = |id, disabled, purpose: &str| IdentityKeyInfo {
            id,
            purpose: purpose.into(),
            security_level: "MEDIUM".into(),
            key_type: "ECDSA_SECP256K1".into(),
            public_key: vec![2; 33],
            disabled,
            expires_at: None,
            bound_to: None,
            bounds: None,
        };
        let keys = vec![
            k(4, false, "ENCRYPTION"),
            k(6, true, "ENCRYPTION"),
            k(7, false, "AUTHENTICATION"),
        ];
        assert_eq!(
            best_encryption_key(&keys, "CORE", None).map(|k| k.id),
            Some(4)
        );
        assert!(best_encryption_key(&keys[1..], "CORE", None).is_none());
    }

    /// Review item 4: epoch 0 is minted only where no sealed config exists at all; one that
    /// does not resolve is refused (repair), never papered over by a second epoch 0.
    #[test]
    fn enable_never_mints_over_an_existing_sealed_config() {
        assert_eq!(enable_step(false, false), EnableStep::MintEpochZero);
        assert_eq!(enable_step(true, true), EnableStep::Finish);
        assert_eq!(enable_step(true, false), EnableStep::Refuse);
    }

    #[test]
    fn hidden_buckets_follow_the_ux_spec() {
        assert_eq!(
            hidden_bucket(&Opened::Malformed),
            Some("not encrypted for this repo")
        );
        assert_eq!(
            hidden_bucket(&Opened::Unreadable(Unreadable::Late)),
            Some("written after the key was rotated")
        );
        assert_eq!(
            hidden_bucket(&Opened::Unreadable(Unreadable::NoKey)),
            Some("wrong or missing key")
        );
        assert_eq!(
            hidden_bucket(&Opened::Unreadable(Unreadable::CommitMismatch)),
            Some("not encrypted for this repo")
        );
        assert_eq!(hidden_bucket(&Opened::Readable(Box::default())), None);
    }

    #[test]
    fn repo_epoch_key_parse_format_and_redaction() {
        let repo_id = [0x42u8; 32];
        let key = EpochKey::from_bytes([0xab; 32]);
        let rk = RepoEpochKey {
            repo_id,
            epoch: 3,
            key: key.clone(),
        };
        let formatted = rk.format();
        let expected_repo = platform::encode_identifier(repo_id);
        assert!(formatted
            .expose()
            .starts_with(&format!("dfrk1:{expected_repo}:3:")));
        let parsed = RepoEpochKey::parse(formatted.expose()).expect("valid dfrk1");
        assert_eq!(parsed.repo_id, repo_id);
        assert_eq!(parsed.epoch, 3);
        assert_eq!(parsed.key, key);
        // Debug never exposes the hex key.
        let dbg = format!("{parsed:?}");
        assert!(!dbg.contains("abababab"), "debug leaked key: {dbg}");
        assert!(dbg.contains("<redacted>"), "{dbg}");

        // Malformed inputs fail without echoing the secret.
        let bad_secret = "deadbeef".repeat(8);
        for bad in [
            format!("dfrk1:notbase58!:0:{bad_secret}"),
            format!("dfrk1:{expected_repo}:notanum:{bad_secret}"),
            format!("dfrk1:{expected_repo}:0:short"),
            format!("wrong:{expected_repo}:0:{bad_secret}"),
        ] {
            let err = RepoEpochKey::parse(&bad).unwrap_err().to_string();
            assert!(!err.contains(&bad_secret), "error leaked secret: {err}");
        }
    }

    #[test]
    fn a_key_a_former_maintainer_made_rotates_before_the_next_write() {
        let mut f = Fixture::new(&[(ALICE, Role::Maintainer), (DAVE, Role::Writer)]);
        f.config(ALICE, 0, 10, None, 1, false)
            .config(BOB, 1, 11, Some(10), 2, false)
            .config(ALICE, 1, 11, Some(10), 3, false)
            .wrap(ALICE, ALICE, 1, 11)
            .wrap(ALICE, DAVE, 1, 11)
            .wrap(BOB, BOB, 1, 11);
        for reader in [ALICE, DAVE] {
            let kr = f.keyring(reader);
            assert_eq!(kr.resolution.write_epoch, None);
            assert!(kr.resolution.keys.contains_key(&1), "reading goes on");
            let refusal = kr.no_write(&test_repo()).to_string();
            assert!(refusal.contains("a non-member holds"), "{refusal}");
            let r = kr.resolution.repair.as_ref().unwrap();
            assert!(r.rotate);
            assert_eq!(r.non_members, [BOB]);
        }
        // a bot has no epoch key of its own, and its posts are readable with this one
        let bot = f.keyring([9; 32]);
        let refused = bot.bot_post_epoch(&test_repo()).unwrap_err().to_string();
        assert!(refused.contains("a non-member holds"), "{refused}");
        let public = RepoRef {
            visibility: crate::rules::v2::Visibility::Public,
            ..test_repo()
        };
        let refused = bot.bot_post_epoch(&public).unwrap_err().to_string();
        assert!(refused.contains("members-only content of"), "{refused}");
        assert!(!refused.contains("private"), "{refused}");

        let me = platform::encode_identifier(ALICE);
        let bob = platform::encode_identifier(BOB);
        assert!(!rotation_targets(&f.keyring(ALICE), &me, &[]).contains(&bob));

        f.config(ALICE, 2, 12, Some(11), 9, false)
            .wrap(ALICE, ALICE, 2, 12)
            .wrap(ALICE, DAVE, 2, 12);
        let after = f.keyring(ALICE);
        assert_eq!(after.resolution.write_epoch, Some(2));
        assert!(!after.resolution.repair.as_ref().unwrap().rotate);
        assert_eq!(f.keyring([9; 32]).bot_post_epoch(&test_repo()).unwrap(), 2);
    }

    #[test]
    fn a_wrap_document_keeps_its_block_height() {
        let d = doc(vec![
            ("memberId", FieldValue::Bytes32([2; 32])),
            ("epoch", FieldValue::Integer(1)),
            ("recipientKeyId", FieldValue::Integer(4)),
            ("senderKeyId", FieldValue::Integer(4)),
            ("wrapped", FieldValue::Bytes(vec![0; 64])),
        ]);
        let row = WrapDoc::from_doc(&d).unwrap().row(true);
        assert_eq!(row.created_at_block_height, Some(5));
    }

    #[test]
    fn apply_supplied_verifies_commitment_walks_chain_and_stops_on_rotation() {
        use crate::private::doc::{seal, DocHeader};
        use crate::private::epoch::SuppliedKeyError;
        use crate::private::{resolve_epochs, DocKind, EpochKeys, Fields};

        let repo_id = [7u8; 32];
        let owner = [1u8; 32];
        let k0 = EpochKey::from_bytes([0x11; 32]);
        let k1 = EpochKey::from_bytes([0x22; 32]);
        let wrong = EpochKey::from_bytes([0x99; 32]);

        let c0_enc = seal(
            &EpochKeys::derive(&repo_id, 0, &k0),
            &DocHeader::new(DocKind::Config, owner, 0),
            &Fields {
                default_branch: Some("main".into()),
                ..Fields::default()
            },
        )
        .unwrap();
        let c1_enc = seal(
            &EpochKeys::derive(&repo_id, 1, &k1),
            &DocHeader::new(DocKind::Config, owner, 1),
            &Fields {
                default_branch: Some("main".into()),
                prev_epoch: Some(0),
                prev_epoch_key: Some(k0.clone()),
                ..Fields::default()
            },
        )
        .unwrap();

        let members = vec![MemberRow {
            identity: owner,
            role: Role::Maintainer,
            created_at: 1,
        }];
        let configs = vec![
            ConfigRow {
                id: [10u8; 32],
                owner,
                epoch: 0,
                created_at_block_height: 100,
                created_at: 100,
                enc: c0_enc,
            },
            ConfigRow {
                id: [11u8; 32],
                owner,
                epoch: 1,
                created_at_block_height: 200,
                created_at: 200,
                enc: c1_enc,
            },
        ];

        // 1. Supplying epoch 1 key opens epoch 1 AND walks chain to epoch 0, enabling writes.
        let mut res = resolve_epochs(&repo_id, &owner, &members, &configs, &[]);
        assert_eq!(res.write_epoch, None);
        res.apply_supplied(&repo_id, &configs, 1, k1.clone())
            .unwrap();
        assert_eq!(res.write_epoch, Some(1));
        assert!(res.keys.contains_key(&0) && res.keys.contains_key(&1));

        // 2. Supplying old epoch 0 key after rotation to epoch 1 opens epoch 0 ONLY, write_epoch = None!
        let mut stale = resolve_epochs(&repo_id, &owner, &members, &configs, &[]);
        stale
            .apply_supplied(&repo_id, &configs, 0, k0.clone())
            .unwrap();
        assert!(stale.keys.contains_key(&0));
        assert!(!stale.keys.contains_key(&1));
        assert_eq!(stale.write_epoch, None);

        // 3. Wrong key fails commitment check.
        let mut bad = resolve_epochs(&repo_id, &owner, &members, &configs, &[]);
        assert_eq!(
            bad.apply_supplied(&repo_id, &configs, 1, wrong),
            Err(SuppliedKeyError::CommitMismatch { epoch: 1 })
        );

        // 4. Unknown epoch fails.
        let mut unknown = resolve_epochs(&repo_id, &owner, &members, &configs, &[]);
        assert_eq!(
            unknown.apply_supplied(&repo_id, &configs, 9, k1),
            Err(SuppliedKeyError::UnknownEpoch {
                epoch: 9,
                current: Some(1)
            })
        );
    }
}
