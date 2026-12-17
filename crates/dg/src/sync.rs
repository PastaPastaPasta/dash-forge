//! Settings that follow the identity, dg's side (`docs/design/identity-synced-state.md` §7):
//! storage profiles synced through forge-user, merged in memory with `storage.toml` (which
//! wins on a name and is never rewritten), and repository storage lent to maintainers.
//!
//! On only where forge-user is registered and this computer holds the identity's forge-user
//! key `E` (`dg auth login --wallet`); everywhere else dg behaves exactly as before.

use anyhow::Result;
use forge_core::user_error::{codes, UserError};
use serde_json::json;

use forge_core::network::Network;
use forge_core::platform::{IdentityKeyInfo, LoadedIdentity, PlatformClient, WriteEngine};
use forge_core::storage::policy::{run_git_config, GitConfigRun};
use forge_core::storage::{StoragePolicy, StorageProfiles};
use forge_core::user_sync::{
    self, key::LocalKey, platform::PlatformUserStore, Effective, SlotDoc, SyncKey, UserStore,
    UserSync, SLOT_STORAGE,
};

use crate::context::Ctx;

/// The one line shown when sync is off on a network that has it and the identity has no sync
/// key: `add-key` turns it on from the recovery phrase.
pub const OFF_HINT: &str =
    "storage on this computer only: run `dg storage sync add-key` to sync storage across devices";

/// The line shown before anyone signed in on this computer, on a network that has sync.
pub const NOT_SIGNED_IN_HINT: &str =
    "after you sign in with your wallet (`dg auth login --wallet`), storage settings follow your identity across devices";

/// Whether `keys` hold a live forge-user sync key: an enabled secp256k1 encryption key bound to
/// `contract`.
pub fn has_sync_key(keys: &[IdentityKeyInfo], contract: &str) -> bool {
    current_sync_key(keys, contract).is_some()
}

fn current_sync_key<'a>(
    keys: &'a [IdentityKeyInfo],
    contract: &str,
) -> Option<&'a IdentityKeyInfo> {
    let bound = Some(forge_core::platform::KeyBounds::Contract {
        id: contract.to_string(),
        document_type: None,
    });
    keys.iter()
        .filter(|k| {
            !k.disabled
                && k.purpose == "ENCRYPTION"
                && k.key_type == "ECDSA_SECP256K1"
                && k.bounds == bound
        })
        .max_by_key(|k| k.id)
}

/// Why [`SyncState::Off`] is off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OffReason {
    /// No identity is signed in on this computer.
    NotSignedIn,
    /// The identity has no sync key (or dg couldn't tell).
    Off,
    /// The identity syncs under a key this computer doesn't hold.
    HeldElsewhere,
}

impl OffReason {
    /// The one line that says so.
    pub fn line(self) -> &'static str {
        match self {
            OffReason::NotSignedIn => NOT_SIGNED_IN_HINT,
            OffReason::Off => OFF_HINT,
            OffReason::HeldElsewhere => NOT_HELD_NOTE,
        }
    }
}

/// Why sync is off for the context's identity: one identity read (at most 8 s) tells whether it
/// has a sync key on Platform; a read that fails or times out says [`OffReason::Off`].
pub async fn off_reason(ctx: &Ctx) -> OffReason {
    let Some(identity) = ctx.identity_id_hint() else {
        return OffReason::NotSignedIn;
    };
    let Some(contract) = ctx.target.v2.as_ref().and_then(|f| f.user.clone()) else {
        return OffReason::Off;
    };
    let read = async {
        let client = ctx.connect().await?;
        anyhow::Ok(client.fetch_identity(&identity).await?)
    };
    match tokio::time::timeout(std::time::Duration::from_secs(8), read).await {
        Ok(Ok(i)) if has_sync_key(&i.public_keys(), &contract) => OffReason::HeldElsewhere,
        _ => OffReason::Off,
    }
}

/// The guide a maintainer removal points to.
pub const ROTATE_GUIDE: &str = user_sync::ROTATE_GUIDE;

/// Whether sync applies to this run.
#[derive(Debug)]
pub enum SyncState {
    /// The network has no forge-user contract: nothing changes.
    Unavailable,
    /// No identity, or one this computer holds no forge-user key for.
    Off,
    /// The key is in a sealed file and its passphrase is not in the environment.
    Locked,
    /// On.
    On {
        /// `E`.
        key: SyncKey,
        /// forge-user's contract id.
        contract: String,
    },
}

impl SyncState {
    /// What it is, for `--json`.
    pub fn label(&self) -> &'static str {
        match self {
            SyncState::Unavailable => "unavailable",
            SyncState::Off => "off",
            SyncState::Locked => "locked",
            SyncState::On { .. } => "on",
        }
    }
}

/// The sync state of the context's identity, read without prompting.
pub fn state(ctx: &Ctx) -> SyncState {
    let Some(contract) = ctx.target.v2.as_ref().and_then(|f| f.user.clone()) else {
        return SyncState::Unavailable;
    };
    let Some(identity) = ctx.identity_id_hint() else {
        return SyncState::Off;
    };
    match user_sync::key::load(&ctx.network_label(), &identity) {
        LocalKey::Held(key) => SyncState::On { key, contract },
        LocalKey::Absent => SyncState::Off,
        LocalKey::Locked => SyncState::Locked,
    }
}

// ---------------------------------------------------------------------------------------
// user-sync.toml: this computer's device id and when each identity's first sync was checked
// ---------------------------------------------------------------------------------------

/// When this computer's first upload for `key`'s identity was checked, if it was.
pub fn synced_at(key: &SyncKey) -> Option<u64> {
    user_sync::local::synced_at(&key.network, &key.identity_id)
}

// ---------------------------------------------------------------------------------------
// The storage slot
// ---------------------------------------------------------------------------------------

/// The user's global default policy (`git config --global dash.storage`), when set.
pub fn global_default_policy() -> Option<StoragePolicy> {
    let get = |key: &str| match run_git_config(&["config", "--global", "--get", key]) {
        GitConfigRun::Found(v) => Some(v.trim().to_string()).filter(|v| !v.is_empty()),
        _ => None,
    };
    StoragePolicy::from_git_values(
        Some(&get("dash.storage")?),
        get("dash.replicas").as_deref(),
        get("dash.platformFallback").as_deref(),
    )
    .ok()
    .filter(|p| !p.is_platform_only())
}

/// A writer for an identity a command already holds.
pub struct Writer<'c> {
    client: &'c PlatformClient,
    bridge: &'c forge_core::keystore::BridgeIdentity,
    identity: &'c LoadedIdentity,
}

impl<'c> Writer<'c> {
    /// Over a client and identity a command already holds.
    pub fn new(
        client: &'c PlatformClient,
        bridge: &'c forge_core::keystore::BridgeIdentity,
        identity: &'c LoadedIdentity,
    ) -> Self {
        Self {
            client,
            bridge,
            identity,
        }
    }

    /// Run `f` with a forge-user store that writes as this identity.
    pub async fn with_store<T>(
        &self,
        contract: &str,
        f: impl AsyncFnOnce(&dyn UserStore) -> Result<T>,
    ) -> Result<T> {
        let engine = WriteEngine::new(self.client, self.identity, self.bridge.doc_op_key()?)?;
        let store = PlatformUserStore::open(self.client, contract, Some(&engine)).await?;
        f(&store).await
    }
}

fn sync_estimate_line(credits: u64) -> String {
    format!(
        "Estimated settings sync cost: {} DASH.",
        crate::fmt::dash_rounded(credits)
    )
}

/// [`first_sync`] for the context's identity when it has not passed on this computer yet;
/// prints one line when it uploaded something. Failures are a note, never an error.
pub async fn ensure_first_sync(ctx: &Ctx, writer: &Writer<'_>, key: &SyncKey, contract: &str) {
    if synced_at(key).is_some() {
        return;
    }
    let Ok(local) = StorageProfiles::load() else {
        return;
    };
    let device = user_sync::local::device();
    let policy = global_default_policy();
    let run = writer
        .with_store(contract, async |store| {
            Ok(user_sync::first_sync(store, key, &local, policy.as_ref(), &device).await?)
        })
        .await;
    match run {
        Ok(done) => {
            if done.recorded {
                let _ = user_sync::local::record_synced(
                    &key.network,
                    &key.identity_id,
                    user_sync::now_ms(),
                );
            }
            if ctx.json {
                return;
            }
            if let Some(credits) = done.estimated_credits {
                eprintln!("{}", sync_estimate_line(credits));
            }
            if !done.uploaded.is_empty() {
                let names: Vec<String> = done
                    .uploaded
                    .iter()
                    .map(|(l, s)| {
                        if l == s {
                            l.clone()
                        } else {
                            format!("{l} (as {s})")
                        }
                    })
                    .collect();
                eprintln!(
                    "storage profiles now synced with your identity: {}",
                    names.join(", ")
                );
            }
            for (name, why) in &done.skipped {
                eprintln!("note: storage profile {name} stays on this computer only ({why})");
            }
        }
        Err(e) => {
            if ctx.json {
                return;
            }
            if moved_away(writer.client, contract, key).await {
                eprintln!("note: {ADD_KEY_NOTE}");
            } else {
                eprintln!("note: your storage profiles were not synced yet ({e:#}); dg tries again next time");
            }
        }
    }
}

/// Run the first sync if it has not passed here yet, else record one `dg storage` change: entry
/// `entry` set to `value`, or tombstoned (`None`, only when the synced copy holds it). A no-op
/// when sync is off; a failure is a note: the local change stands.
async fn record_change(ctx: &Ctx, entry: String, value: Option<serde_json::Value>) -> bool {
    let SyncState::On { key, contract } = state(ctx) else {
        return false;
    };
    let run = async {
        let (client, bridge, identity) = ctx.connect_with_identity().await?;
        let writer = Writer::new(&client, &bridge, &identity);
        ensure_first_sync(ctx, &writer, &key, &contract).await;
        writer
            .with_store(&contract, async |store| {
                let sync = UserSync::new(&key, store);
                let current = sync.read_slot(SLOT_STORAGE).await?;
                let held = current.as_ref().and_then(|r| r.doc.get(&entry));
                if held == value.as_ref() {
                    return Ok(true);
                }
                let mut changes = SlotDoc::new(SLOT_STORAGE);
                match &value {
                    Some(v) => changes.set(&entry, user_sync::now_ms(), v.clone()),
                    None => changes.remove(&entry, user_sync::now_ms()),
                };
                let back = sync.merge_into(SLOT_STORAGE, &changes).await?;
                let written = back.get(&entry) == value.as_ref();
                if written && !ctx.json {
                    if let Some(credits) = back.estimated_write_credits() {
                        eprintln!("{}", sync_estimate_line(credits));
                    }
                }
                Ok(written)
            })
            .await
    };
    match run.await {
        Ok(true) => true,
        Ok(false) => {
            if !ctx.json {
                eprintln!(
                    "note: another device changed {entry} later; its change is the one that syncs"
                );
            }
            false
        }
        Err(e) => {
            if ctx.json {
                return false;
            }
            let moved = match ctx.connect().await {
                Ok(client) => moved_away(&client, &contract, &key).await,
                Err(_) => false,
            };
            if moved {
                eprintln!("note: the change was saved here only; {ADD_KEY_NOTE}");
            } else {
                eprintln!("note: the change was saved here but not synced to your identity ({e:#}); run the same `dg storage` command again to sync it");
            }
            false
        }
    }
}

/// Record that profile `name` was added or edited (`Some`) or removed (`None`). Whether the
/// synced copy now says so.
pub async fn after_profile_change(
    ctx: &Ctx,
    name: &str,
    profile: Option<&forge_core::storage::Profile>,
) -> bool {
    // Secrets are resolved (a keychain read) only when sync is on for this network and session.
    if !matches!(state(ctx), SyncState::On { .. }) {
        return false;
    }
    let value = match profile.map(user_sync::storage::profile_to_synced) {
        None => None,
        Some(Ok(v)) => Some(v),
        Some(Err(e)) => {
            if !ctx.json {
                eprintln!("note: {name} stays on this computer only ({e})");
            }
            return false;
        }
    };
    record_change(ctx, user_sync::storage::profile_key(name), value).await
}

/// Record a new global default policy.
pub async fn after_default_policy(ctx: &Ctx, policy: &StoragePolicy) {
    let _ = record_change(
        ctx,
        user_sync::storage::DEFAULT_KEY.to_string(),
        Some(user_sync::storage::policy_to_synced(policy)),
    )
    .await;
}

/// `local` plus the synced profiles (when sync is on and readable). Never fails on account of
/// sync: a read that fails leaves `local` as it is.
pub async fn merged(ctx: &Ctx, local: &StorageProfiles) -> Effective {
    let SyncState::On { key, contract } = state(ctx) else {
        return user_sync::effective(local, None);
    };
    let doc = async {
        let client = ctx.connect().await?;
        let store = PlatformUserStore::open(&client, &contract, None).await?;
        let read = UserSync::new(&key, &store).read_slot(SLOT_STORAGE).await?;
        anyhow::Ok(read.map(|r| r.doc))
    }
    .await
    .ok()
    .flatten();
    user_sync::effective(local, doc.as_ref())
}

// ---------------------------------------------------------------------------------------
// Maintainers
// ---------------------------------------------------------------------------------------

/// The line a removal prints when the member could read the shared storage.
pub fn rotate_line(member: &str) -> String {
    format!(
        "{member} could read this repository's shared storage credentials; they can't read new ones, but rotate what they saw: {ROTATE_GUIDE}"
    )
}

/// The one line an owner sees when a reconcile stopped a share (about the default storage when the
/// repository never had storage of its own): once, as the share is already empty after. Whether
/// it was printed (it points to the rotation guide, so no per-member line repeats it).
pub fn print_stopped_default(ctx: &Ctx, repo: &str, done: &user_sync::Reconciled) -> bool {
    let line = user_sync::stopped_line(repo, done).filter(|_| !ctx.json);
    if let Some(line) = &line {
        println!("{line}");
    }
    line.is_some()
}

/// As the owner of the session's repository, after its members changed: lend its shared
/// storage to the current maintainers that have a forge-user key and revoke anyone else
/// (`identity-synced-state.md` §5), the share holding what [`user_sync::ShareRule`] says.
/// `removed`: a member this command just removed. `None` when sync is off, the signer is not the
/// owner, or it failed (a note says so).
pub async fn after_membership_change(
    ctx: &Ctx,
    s: &crate::common::Session,
    removed: Option<&str>,
) -> Option<user_sync::Reconciled> {
    let contract = ctx.target.v2.as_ref()?.user.clone()?;
    // The session's own identity, opened already: a sealed `--identity` file names none ahead.
    let me = s.identity.id();
    if s.repo.owner_id() != me {
        return None;
    }
    let LocalKey::Held(key) = user_sync::key::load(&ctx.network_label(), &me) else {
        return None;
    };
    let run = async {
        let mut maintainers = user_sync::repo::current_maintainers(&s.client, &s.repo).await?;
        // A read a block behind may still list the member just removed.
        if let Some(gone) = removed {
            maintainers.remove(gone);
        }
        Writer::new(&s.client, &s.bridge, &s.identity)
            .with_store(&contract, async |store| {
                Ok(UserSync::new(&key, store)
                    .reconcile_repo_by_rule(s.repo.id(), &maintainers)
                    .await?)
            })
            .await
    };
    match run.await {
        Ok(done) => Some(done),
        Err(e) => {
            if !ctx.json {
                eprintln!("note: this repository's shared storage was not updated ({e:#}); your next push updates it");
            }
            None
        }
    }
}

// ---------------------------------------------------------------------------------------
// The sync key: moving it, adding it (`dg storage sync move-key | add-key`)
// ---------------------------------------------------------------------------------------

/// The note a device that holds a key sync moved away from sees.
pub const ADD_KEY_NOTE: &str = user_sync::rotate::ADD_KEY_NOTE;

/// The line shown when the identity syncs under a key this computer doesn't hold (and, after a
/// wallet sign-in, the wallet didn't hand out; nothing says it moved).
pub const NOT_HELD_NOTE: &str =
    "settings sync is on for your identity: run `dg storage sync add-key` to add this computer";

/// Whether `key` is no longer the identity's current sync key (sync moved to a new key on
/// another device). One identity read; `false` when it can't tell.
pub async fn moved_away(client: &PlatformClient, contract: &str, key: &SyncKey) -> bool {
    let Ok(store) = PlatformUserStore::open(client, contract, None).await else {
        return false;
    };
    matches!(
        user_sync::rotate::standing(&store, key).await,
        Ok(user_sync::rotate::KeyStanding::Moved)
    )
}

/// `dg storage sync` subcommands.
pub async fn run_key_command(ctx: &Ctx, cmd: &crate::StorageSyncCommand) -> Result<()> {
    match cmd {
        crate::StorageSyncCommand::MoveKey { master } => move_key(ctx, master.as_deref()).await,
        crate::StorageSyncCommand::AddKey { master } => {
            add_key(ctx, master.as_deref()).await.map_err(add_key_error)
        }
    }
}

/// The recovery phrase: from the identity file given, else a hidden prompt (never argv or the
/// environment).
fn read_phrase(file: Option<&std::path::Path>) -> Result<forge_core::keystore::Secret> {
    let Some(file) = file else {
        return crate::auth::read_mnemonic();
    };
    let bridge = forge_core::keystore::BridgeIdentity::load_from_file(file).map_err(|e| {
        UserError::new(
            codes::IDENTITY_UNREADABLE,
            "the identity file could not be read",
        )
        .cause(e.to_string())
    })?;
    if bridge.mnemonic.expose().trim().is_empty() {
        return Err(
            UserError::new(codes::USAGE, "that identity file holds no recovery phrase")
                .fix("run the command without --master and type the phrase when asked")
                .into(),
        );
    }
    Ok(forge_core::platform::identity::normalize_mnemonic(
        bridge.mnemonic.expose(),
    )?)
}

struct KeyRun {
    contract: String,
    network: String,
    client: PlatformClient,
    bridge: forge_core::keystore::BridgeIdentity,
    identity: LoadedIdentity,
    words: forge_core::keystore::Secret,
    keys: user_sync::rotate::PhraseKeys,
    pending: Option<Vec<u8>>,
}

/// The identity this computer signs in as, and what the phrase makes of its sync keys; refuses,
/// before anything is written, a phrase that is not its, and (unless `first`) an identity that
/// doesn't sync yet.
async fn key_run(ctx: &Ctx, master: Option<&std::path::Path>, first: bool) -> Result<KeyRun> {
    use user_sync::rotate::{self, PhraseCheck};
    let Some(contract) = ctx.target.v2.as_ref().and_then(|f| f.user.clone()) else {
        return Err(
            UserError::new(codes::UNSUPPORTED, "sync isn't available on this network").into(),
        );
    };
    let (client, bridge, identity) = ctx.connect_with_identity().await?;
    let network = ctx.network_label();
    let pending = user_sync::local::pending_key(&network, &identity.id())
        .and_then(|p| hex::decode(p.public_key).ok());
    if first {
        let public_keys = identity.public_keys();
        let current = current_sync_key(&public_keys, &contract).map(|k| k.public_key.as_slice());
        check_add_key_prompt(ctx, current, pending.as_deref())?;
    }
    let words = read_phrase(master)?;
    let seed = rotate::SyncSeed::from_phrase(words.expose())?;
    let ledger = user_sync::platform::PlatformKeyLedger::new(&client, &contract, None);
    let check = rotate::phrase_keys(&ledger, &seed, &network, &identity.id(), &contract).await?;
    let keys = match check {
        PhraseCheck::Keys(k) => k,
        PhraseCheck::NotSyncing(k) if first => k,
        PhraseCheck::NotSyncing(_) => {
            return Err(UserError::new(codes::UNSUPPORTED, rotate::NOT_SYNCING)
                .fix("turn sync on first: `dg storage sync add-key`")
                .note("nothing was changed")
                .into())
        }
        PhraseCheck::NotThisPhrase => {
            return Err(UserError::new(codes::KEY_MISMATCH, rotate::NOT_THIS_PHRASE)
                .fix("check the phrase: it is the one of the wallet that holds this identity")
                .note("nothing was changed")
                .into())
        }
    };
    Ok(KeyRun {
        contract,
        network,
        client,
        bridge,
        identity,
        words,
        keys,
        pending,
    })
}

fn check_add_key_prompt(ctx: &Ctx, current: Option<&[u8]>, pending: Option<&[u8]>) -> Result<()> {
    if current.is_none() || current == pending {
        ctx.require_confirmable("dg storage sync add-key")?;
    }
    Ok(())
}

fn add_key_error(e: anyhow::Error) -> anyhow::Error {
    match e.downcast_ref::<UserError>() {
        Some(u) if matches!(u.code, codes::CONFIRMATION_REQUIRED | codes::CANCELLED) => u
            .clone()
            .note("nothing was written, and this run added no sync key to this computer")
            .into(),
        _ => e,
    }
}

/// Keep `key` as this computer's sync key (keychain first, else the sealed file).
fn keep(key: &SyncKey) -> Result<crate::auth::store::Stored> {
    crate::auth::store::Storer::new(false).store(
        &key.network,
        &key.identity_id,
        &key.to_text(),
        crate::auth::store::Slot::Sync,
    )
}

/// [`keep`], and beside the key in use as well when the sync key is the identity's only
/// encryption key, so private repositories open with it too. That part is best effort.
fn keep_here(ctx: &Ctx, run: &KeyRun, key: &SyncKey) -> Result<crate::auth::store::Stored> {
    let stored = keep(key)?;
    if let Err(e) =
        crate::auth::wallet::keep_sync_key_beside_login(ctx, &run.bridge, &run.identity, key)
    {
        if !ctx.json {
            eprintln!("note: private repositories open with the new key after `dg auth login --wallet` ({e:#})");
        }
    }
    Ok(stored)
}

fn held_key_id(network: &str, identity_id: &str) -> Option<u32> {
    match user_sync::key::load(network, identity_id) {
        LocalKey::Held(k) => Some(k.key_id),
        _ => None,
    }
}

/// What a failed move tells the user: "did not finish moving" (run it again) only once the
/// identity update was broadcast or an earlier move is being finished; any error before that
/// (the signing key, the store, the identity read, a refusal before sending) changed nothing.
fn move_failure(e: &anyhow::Error) -> UserError {
    if let Some(u) = e.downcast_ref::<UserError>() {
        return u.clone();
    }
    let started = e
        .downcast_ref::<user_sync::rotate::MoveError>()
        .is_some_and(|m| m.started);
    if started {
        UserError::new(codes::PARTIAL, "your synced settings did not finish moving")
            .cause(format!("{e:#}"))
            .fix("run `dg storage sync move-key` again: it picks up where this one stopped")
    } else {
        UserError::new(codes::UNEXPECTED, "your synced settings were not moved")
            .cause(format!("{e:#}"))
            .note("nothing was changed")
    }
}

/// The master key the phrase makes for `run`'s identity, which signs the update (`what`: what
/// needs it); refused, before anything is written, when the phrase doesn't make it.
fn master_of(ctx: &Ctx, run: &KeyRun, what: &str) -> Result<forge_core::keystore::Secret> {
    Ok(
        forge_core::platform::identity::master_wif_of(&run.words, ctx.network(), &run.identity)?
            .ok_or_else(|| {
                UserError::new(
                    codes::KEY_CANNOT_SIGN,
                    "this recovery phrase doesn't make this identity's master key",
                )
                .cause(format!(
                    "{what} needs the identity's master key, and this phrase doesn't make it"
                ))
                .fix("check the phrase: it is the one of the wallet that holds this identity")
                .note("nothing was changed")
            })?,
    )
}

/// The ledger that sends `run`'s update, signed by `master` (none: a run that sends no update),
/// recording the key it registers first.
fn ledger_of(
    run: &KeyRun,
    master: Option<forge_core::keystore::Secret>,
) -> Result<user_sync::platform::PlatformKeyLedger<'_>> {
    let (expected_id, _) = run.keys.next_key()?;
    let ledger = user_sync::platform::PlatformKeyLedger::new(&run.client, &run.contract, master)
        .marking_pending(expected_id);
    Ok(ledger)
}

/// Estimate the settings, repository shares and access records a full rotation can rewrite.
/// A retry can skip records that already use the new key.
async fn confirm_key_writes(ctx: &Ctx, run: &KeyRun, action: &str, register: bool) -> Result<()> {
    let store = PlatformUserStore::open(&run.client, &run.contract, None).await?;
    let me = run.identity.id();
    let states = store.states_of(&me).await?;
    let missing = user_sync::rotate::GUARDED_SLOTS
        .iter()
        .filter(|slot| !states.iter().any(|state| state.slot == **slot))
        .count();
    let shares = store.shares_of(&me).await?;
    let mut writes = states.len() + missing + shares.len();
    let mut bytes: usize = states.iter().flat_map(|s| &s.pieces).map(Vec::len).sum();
    for share in shares {
        bytes += share.pieces.iter().map(Vec::len).sum::<usize>();
        writes += store.grants_of_repo(&me, &share.repo_id).await?.len();
    }
    confirm_writes(ctx, action, writes, bytes, register)
}

pub(crate) fn confirm_writes(
    ctx: &Ctx,
    action: &str,
    writes: usize,
    bytes: usize,
    may_register: bool,
) -> Result<()> {
    let estimate = u64::from(may_register)
        * forge_core::platform::identity_keys::ADD_KEY_ESTIMATE_CREDITS
        + writes as u64 * user_sync::WRITE_ESTIMATE_CREDITS
        + bytes as u64 * forge_core::cost::STORAGE_CREDIT_PER_BYTE;
    if !ctx.json {
        eprintln!(
            "{action}: {} ({} for settings and access{}).",
            crate::fmt::cost_line(estimate, ctx.fiat_price()),
            crate::fmt::plural(writes, "possible write"),
            if may_register {
                ", plus a possible identity update"
            } else {
                ""
            }
        );
    }
    ctx.confirm_or_cancel("Proceed?")
}

/// `dg storage sync move-key`.
#[allow(clippy::too_many_lines)] // the steps of one move, and its two outcomes
async fn move_key(ctx: &Ctx, master: Option<&std::path::Path>) -> Result<()> {
    ctx.require_confirmable("dg storage sync move-key")?;
    let run = key_run(ctx, master, false)
        .await
        .map_err(|e| anyhow::Error::from(move_failure(&e)))?;
    let me = run.identity.id();
    let held = held_key_id(&run.network, &me);
    confirm_key_writes(ctx, &run, "Move the settings sync key", true).await?;
    let master_wif = master_of(ctx, &run, "moving sync")?;
    let ledger = ledger_of(&run, Some(master_wif))?;
    let (key, moved) = Writer::new(&run.client, &run.bridge, &run.identity)
        .with_store(&run.contract, async |store| {
            Ok(user_sync::rotate::move_key_with(
                store,
                &ledger,
                &run.keys,
                held,
                run.pending.as_deref(),
            )
            .await?)
        })
        .await
        .map_err(|e| move_failure(&e))?;
    let _ = user_sync::local::clear_pending_key(&run.network, &me);
    if moved.nothing_done() {
        let stale = held.is_some_and(|h| h != key.key_id);
        ctx.emit(
            json!({
                "status": "current",
                "identityId": me,
                "keyId": key.key_id,
                "disabledKeyIds": moved.disabled,
                "resealed": moved.states,
                "created": moved.created,
                "shares": moved.shares,
                "grantsRewritten": 0,
                "grantsDropped": 0,
                "storedAt": null,
            }),
            || {
                println!(
                    "Your synced settings are already under your newest key (key #{}).",
                    key.key_id
                );
                if stale {
                    println!("  This computer holds an older key: add the newest one with `dg storage sync add-key`.");
                }
            },
        );
        return Ok(());
    }
    let wallet_here = crate::auth::origin::recorded(&run.network, &me, None)
        == Some(crate::auth::origin::KeyOrigin::Wallet)
        || crate::auth::wallet::has_wallet_key(&run.network, &me);
    let stored = keep_here(ctx, &run, &key).map_err(|e| {
        UserError::new(
            codes::PARTIAL,
            format!(
                "your synced settings moved to key #{}, but this computer could not keep it",
                key.key_id
            ),
        )
        .cause(format!("{e:#}"))
        .fix("run `dg storage sync add-key` to add it here")
    })?;
    ctx.emit(
        json!({
            "status": "moved",
            "identityId": me,
            "keyId": key.key_id,
            "disabledKeyIds": moved.disabled,
            "resealed": moved.states,
            "created": moved.created,
            "shares": moved.shares,
            "grantsRewritten": moved.grants,
            "grantsDropped": moved.dropped,
            "storedAt": stored.describe(),
        }),
        || {
            for line in moved_lines(ctx.network(), key.key_id, &moved, wallet_here) {
                println!("{line}");
            }
        },
    );
    Ok(())
}

/// Where a browser adds the sync key: the network's Settings → Sync (the storage page's sync
/// note), or, on a devnet, which has no web app of its own, that place by name.
fn sync_settings_place(network: &Network) -> String {
    match network {
        Network::Devnet { .. } => "Settings → Sync".into(),
        _ => format!("{}/settings/storage/#sync", network.web_origin()),
    }
}

/// What a finished move prints: each line only where it applies (credentials the old key could
/// read; a wallet key left, on a computer that signs in with a wallet).
fn moved_lines(
    network: &Network,
    key_id: u32,
    moved: &user_sync::rotate::Moved,
    wallet_here: bool,
) -> Vec<String> {
    let mut lines = vec![format!(
        "✓ Your synced settings moved to a new key (key #{key_id})."
    )];
    if moved.credentials {
        lines.push(format!("  Rotate your storage credentials now: the old key could read them. The new ones sync under the new key ({ROTATE_GUIDE})."));
    }
    lines.push(format!(
        "  Your other devices need the new key once: run `dg storage sync add-key` on other computers; in a browser, open {} and press Add the sync key.",
        sync_settings_place(network)
    ));
    if moved.wallet_key_left && wallet_here {
        lines.push("  Wallet sign-ins no longer carry the sync key.".into());
    }
    lines
}

/// `dg storage sync add-key`: the identity's current sync key, or, when it has none, its first
/// one, registered from the phrase ([`turn_on`]).
async fn add_key(ctx: &Ctx, master: Option<&std::path::Path>) -> Result<()> {
    let run = key_run(ctx, master, true).await?;
    let me = run.identity.id();
    let key = match user_sync::rotate::add_key(&run.keys) {
        None => return turn_on(ctx, &run).await,
        // This computer registered the current key and did not finish: finish it, else (it
        // refused before writing anything) just add the key, as before.
        Some(key) if run.keys.current_registered_by(run.pending.as_deref()) => {
            match turn_on(ctx, &run).await {
                Err(e)
                    if e.downcast_ref::<UserError>()
                        .is_some_and(|u| u.code == codes::UNEXPECTED) =>
                {
                    if !ctx.json {
                        eprintln!("note: an earlier run's synced settings were not finished ({e:#}); adding the key only");
                    }
                    key
                }
                r => return r,
            }
        }
        Some(key) => key,
    };
    let already = held_key_id(&run.network, &me) == Some(key.key_id);
    let stored = if already {
        None
    } else {
        Some(keep_here(ctx, &run, &key)?)
    };
    let _ = user_sync::local::clear_pending_key(&run.network, &me);
    ctx.emit(
        json!({
            "status": if already { "current" } else { "added" },
            "identityId": me,
            "keyId": key.key_id,
            "storedAt": stored.as_ref().map(crate::auth::store::Stored::describe),
        }),
        || {
            if already {
                println!("This computer already holds your sync key (key #{}).", key.key_id);
            } else {
                println!("✓ This computer now holds your sync key (key #{}): your synced settings work here.", key.key_id);
            }
        },
    );
    Ok(())
}

/// What a failed turn-on tells the user, as [`move_failure`] does for a move.
fn turn_on_failure(e: &anyhow::Error) -> UserError {
    if let Some(u) = e.downcast_ref::<UserError>() {
        return u.clone();
    }
    let started = e
        .downcast_ref::<user_sync::rotate::MoveError>()
        .is_some_and(|m| m.started);
    if started {
        UserError::new(codes::PARTIAL, "settings sync did not finish turning on")
            .cause(format!("{e:#}"))
            .fix("run `dg storage sync add-key` again: it picks up where this one stopped")
    } else {
        UserError::new(codes::UNEXPECTED, "settings sync was not turned on")
            .cause(format!("{e:#}"))
            .note("nothing was changed")
    }
}

/// Turn sync on for `run`'s identity: one master-key update adds a sync key made from the
/// phrase, the synced settings start under it, and this computer keeps it. Finishes an earlier
/// run of this computer's whose update landed.
async fn turn_on(ctx: &Ctx, run: &KeyRun) -> Result<()> {
    let me = run.identity.id();
    confirm_key_writes(
        ctx,
        run,
        "Turn on settings sync",
        run.keys.current().is_none(),
    )
    .await?;
    // Only a first key needs the update; finishing one already registered sends none.
    let master_wif = if run.keys.current().is_none() {
        Some(master_of(ctx, run, "turning sync on")?)
    } else {
        None
    };
    let ledger = ledger_of(run, master_wif)?;
    let (key, done) = Writer::new(&run.client, &run.bridge, &run.identity)
        .with_store(&run.contract, async |store| {
            Ok(
                user_sync::rotate::turn_on(store, &ledger, &run.keys, run.pending.as_deref())
                    .await?,
            )
        })
        .await
        .map_err(|e| turn_on_failure(&e))?;
    let stored = keep_here(ctx, run, &key).map_err(|e| {
        UserError::new(
            codes::PARTIAL,
            format!(
                "settings sync is on with key #{}, but this computer could not keep it",
                key.key_id
            ),
        )
        .cause(format!("{e:#}"))
        .fix("run `dg storage sync add-key` again to add it here")
    })?;
    let _ = user_sync::local::clear_pending_key(&run.network, &me);
    ctx.emit(
        json!({
            "status": "on",
            "identityId": me,
            "keyId": key.key_id,
            "registered": done.registered,
            "resealed": done.states,
            "created": done.created,
            "storedAt": stored.describe(),
        }),
        || {
            println!(
                "✓ Settings sync is on: your identity has a sync key made from your recovery phrase (key #{}), and this computer holds it.",
                key.key_id
            );
            println!("  Your other devices add it once with `dg storage sync add-key`.");
        },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn moving_the_key_noninteractively_refuses_before_asking_for_a_phrase() {
        let ctx = Ctx::scripted(false, true, false, None);
        let e = move_key(&ctx, None).await.unwrap_err();
        assert_eq!(e.downcast_ref::<UserError>().unwrap().code, "E802");
    }

    #[test]
    fn add_key_only_requires_confirmation_to_start_or_resume_a_write() {
        let ctx = Ctx::scripted(false, false, false, None);
        let gate = |current, pending| check_add_key_prompt(&ctx, current, pending);
        assert!(gate(Some(b"live"), None).is_ok());
        assert!(gate(Some(b"live"), Some(b"stale")).is_ok());
        for error in [gate(None, None), gate(Some(b"live"), Some(b"live"))] {
            let e = add_key_error(error.unwrap_err());
            let u = e.downcast_ref::<UserError>().unwrap();
            assert_eq!(u.code, codes::CONFIRMATION_REQUIRED);
            assert!(u
                .cause
                .as_ref()
                .unwrap()
                .contains("dg storage sync add-key"));
            assert!(u.note.as_ref().unwrap().contains("added no sync key"));
        }
        let e = add_key_error(crate::errors::cancelled());
        let u = e.downcast_ref::<UserError>().unwrap();
        assert_eq!(u.code, codes::CANCELLED);
        assert!(u.note.as_ref().unwrap().contains("added no sync key"));
    }

    #[test]
    fn settings_sync_labels_the_write_estimate() {
        assert_eq!(
            sync_estimate_line(53_000_000),
            "Estimated settings sync cost: 0.00053 DASH."
        );
    }

    use forge_core::user_sync::rotate::{MoveError, Moved};

    #[test]
    fn a_move_prints_the_rotate_and_wallet_lines_only_where_they_apply() {
        let rotate = |l: &[String]| {
            l.iter()
                .any(|l| l.contains("Rotate your storage credentials"))
        };
        let wallet = |l: &[String]| l.iter().any(|l| l.contains("Wallet sign-ins"));
        let phrase_only = moved_lines(
            &Network::Testnet,
            4,
            &Moved {
                wallet_key_left: true,
                ..Moved::default()
            },
            false,
        );
        assert!(!rotate(&phrase_only) && !wallet(&phrase_only));
        assert_eq!(phrase_only.len(), 2);
        let all = Moved {
            credentials: true,
            wallet_key_left: true,
            ..Moved::default()
        };
        let lines = moved_lines(&Network::Testnet, 4, &all, true);
        assert!(rotate(&lines) && wallet(&lines));
        assert!(lines.iter().any(|l| l.contains("https://github.com/PastaPastaPasta/dash-forge/blob/master/docs/guides/rotate-storage-credentials.md")));
        // A wallet computer, but the key left was no wallet's (an earlier move's).
        assert!(!wallet(&moved_lines(
            &Network::Mainnet,
            4,
            &Moved {
                credentials: true,
                ..Moved::default()
            },
            true
        )));
    }

    #[test]
    fn a_move_tells_other_computers_and_browsers_how_to_add_the_key() {
        let lines = moved_lines(&Network::Testnet, 4, &Moved::default(), false);
        let other = lines.iter().find(|l| l.contains("other devices")).unwrap();
        assert!(other.contains("`dg storage sync add-key` on other computers"));
        assert!(other.contains(
            "in a browser, open https://testnet-forge.dashhq.org/settings/storage/#sync and press Add the sync key."
        ));
        let mainnet = moved_lines(&Network::Mainnet, 4, &Moved::default(), false);
        assert!(mainnet
            .iter()
            .any(|l| l.contains("open https://forge.dashhq.org/settings/storage/#sync")));
        let devnet = moved_lines(
            &Network::from_key("devnet-sakura"),
            4,
            &Moved::default(),
            false,
        );
        assert!(devnet
            .iter()
            .any(|l| l.contains("open Settings → Sync and press Add the sync key.")));
    }

    #[test]
    fn an_identity_that_syncs_elsewhere_is_told_to_add_the_key_not_to_sign_in_again() {
        let held = OffReason::HeldElsewhere.line();
        assert!(held.starts_with("settings sync is on for your identity"));
        assert!(held.contains("`dg storage sync add-key` to add this computer"));
        let off = OffReason::Off.line();
        assert!(off.contains("`dg storage sync add-key`") && !off.contains("login --wallet"));
        assert!(OffReason::NotSignedIn
            .line()
            .contains("`dg auth login --wallet`"));
    }

    #[test]
    fn a_sync_key_is_a_live_encryption_key_bound_to_forge_user() {
        let user = "User1111111111111111111111111111111111111111";
        let key = |purpose: &str, disabled: bool, bound: Option<&str>| IdentityKeyInfo {
            id: 3,
            purpose: purpose.into(),
            security_level: "MEDIUM".into(),
            key_type: "ECDSA_SECP256K1".into(),
            public_key: vec![2; 33],
            disabled,
            expires_at: None,
            bound_to: bound.map(str::to_string),
            bounds: bound.map(|id| forge_core::platform::KeyBounds::Contract {
                id: id.into(),
                document_type: None,
            }),
        };
        assert!(has_sync_key(&[key("ENCRYPTION", false, Some(user))], user));
        assert!(!has_sync_key(&[], user));
        assert!(!has_sync_key(&[key("ENCRYPTION", true, Some(user))], user));
        assert!(!has_sync_key(&[key("ENCRYPTION", false, None)], user));
        let other = key(
            "ENCRYPTION",
            false,
            Some("Other111111111111111111111111111111111111111"),
        );
        assert!(!has_sync_key(&[other], user));
        let auth = key("AUTHENTICATION", false, Some(user));
        assert!(!has_sync_key(&[auth], user));
        let mut bls = key("ENCRYPTION", false, Some(user));
        bls.key_type = "BLS12_381".into();
        let decryption = key("DECRYPTION", false, Some(user));
        assert!(!has_sync_key(&[decryption, bls], user));
    }

    #[test]
    fn a_move_says_run_again_only_once_the_update_was_sent() {
        let sent = anyhow::Error::from(MoveError {
            started: true,
            error: forge_core::Error::Platform("the answer was lost".into()),
        });
        let u = move_failure(&sent);
        assert_eq!(u.message, "your synced settings did not finish moving");
        assert!(u
            .fix
            .iter()
            .any(|f| f.contains("picks up where this one stopped")));

        // Before anything was sent: a refused update, the signing key, the store, a read.
        let refused = anyhow::Error::from(MoveError {
            started: false,
            error: forge_core::Error::Platform("refused".into()),
        });
        let no_key = anyhow::anyhow!("this identity file has no key that writes documents");
        for e in [refused, no_key] {
            let u = move_failure(&e);
            assert_eq!(u.message, "your synced settings were not moved");
            assert!(u.fix.iter().all(|f| !f.contains("picks up")));
            assert_eq!(u.note.as_deref(), Some("nothing was changed"));
        }

        // A refusal of its own (wrong phrase) keeps its own words.
        let own = anyhow::Error::from(
            UserError::new(codes::KEY_MISMATCH, user_sync::rotate::NOT_THIS_PHRASE)
                .note("nothing was changed"),
        );
        assert_eq!(
            move_failure(&own).message,
            user_sync::rotate::NOT_THIS_PHRASE
        );
    }
}
