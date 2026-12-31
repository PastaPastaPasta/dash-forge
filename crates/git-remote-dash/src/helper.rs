//! The stateful helper: resolves config, connects to Platform lazily, and implements the
//! `list` / `fetch` / `push` operations against `forge-core`'s [`RepoService`].
//!
//! Data flow (architecture §6):
//! - **resolve** → `dash://owner/name` is a forge-v2 `repo` by `($ownerId, name)`;
//!   `dash://<id>` a repo document id (`forge_core::resolve`).
//! - **list** → `read_refs` (proof-verified, folded by the ref rules) → `<oid> <ref>` lines
//!   + the `HEAD` symref from the repo's default branch.
//! - **fetch** → every kind-0 pack's copies → the first copy that verifies, in the
//!   `FORGE_RULES_V2` order (maintainers' copies first) → `git index-pack` into the local
//!   odb. A `--filter` partial clone re-packs the download through a scratch repo and
//!   writes the `.promisor` marker (S0.9).
//! - **push** → fast-forward check vs remote refs → `build_pack` (thin + `--fix-thin` =
//!   self-contained) → the repo's storage policy (`dash.storage` / `dash.replicas`, see
//!   [`crate::policy`]) → cost guard → replicate the pack to every target in parallel,
//!   each upload re-read and hash-verified, failing unless N confirm →
//!   `write_pack_manifest` (every confirmed URI + the SHA-256) → `write_ref_update`
//!   (prevOid recorded; non-FF refused without `+`) → post-push ref re-read for a
//!   lost-race late non-fast-forward. Refs are written ONLY after the storage policy is
//!   met and the manifest has landed.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use forge_core::backends::PackMeta;
use forge_core::cost::push_fees;
use forge_core::keystore::BridgeIdentity;
use forge_core::members::MemberReader;
use forge_core::network::{NetworkSettings, NetworkTarget};
use forge_core::pack::{build_pack, split, KIND_GIT_PACK};
use forge_core::platform::{LoadedIdentity, PlatformClient};
use forge_core::repo::{
    group_by_hash, HistoryCost, PackManifestInput, PlatformChunkTarget, PreparedHistory,
    RepackTarget, RepoService, StoredArtifact,
};
use forge_core::rules::RefState;
use forge_core::scope::RepoRef;
use forge_core::storage::supersede::{covered_packs, round_now, superseded_by};
use forge_core::storage::{
    human_bytes, replicate, ExternalTarget, Observed, PackReader, Replica, Replication,
    StorageTarget, StoreOutcome,
};
use forge_core::user_error::{codes, dash, UserError, NOTE_PLATFORM_CHUNKS_JOURNALED};

use futures::stream::{self, StreamExt, TryStreamExt};

use forge_core::members_git::plan::BatchRef;
use forge_core::members_git::Audience;

use crate::git::{names_missing_object, LocalRepo, ScratchRepo};
use crate::members;
use crate::options::OptionState;
use crate::policy::{self, PushPolicy};
use crate::progress::{self, Charge, PlanFacts, PlatformWrites, Progress};
use crate::secret_scan;
use crate::url::DashUrl;

/// Packs downloaded concurrently by a fetch — the same window the platform backend
/// pipelines chunk uploads with (spike S0.1).
const PACK_DOWNLOAD_WINDOW: usize = forge_core::backends::platform::PIPELINE_WINDOW;

/// A single want from a `fetch <oid> <name>` line.
#[derive(Debug, Clone)]
pub struct Want {
    /// The wanted object id (40-hex). For a lazy promisor fetch this is a bare blob/tree.
    pub oid: String,
}

/// A parsed `push [+]<src>:<dst>` refspec.
#[derive(Debug, Clone)]
pub struct PushSpec {
    /// The `+` force flag.
    pub force: bool,
    /// The local source ref/oid (empty for a deletion).
    pub src: String,
    /// The remote destination ref.
    pub dst: String,
}

/// The per-ref outcome of a push batch, emitted as `ok <dst>` / `error <dst> <reason>`.
#[derive(Debug, Clone)]
pub enum PushOutcome {
    /// The ref update landed.
    Ok(String),
    /// The ref update was refused.
    Error(String, String),
}

impl PushOutcome {
    /// The exact status line (no trailing newline).
    pub fn wire(&self) -> String {
        match self {
            PushOutcome::Ok(dst) => format!("ok {dst}"),
            PushOutcome::Error(dst, why) => format!("error {dst} {why}"),
        }
    }
}

/// The signing identity and its key material.
struct Signer {
    identity: LoadedIdentity,
    bridge: BridgeIdentity,
}

/// A live Platform connection plus the resolved repo handle.
struct Conn {
    client: PlatformClient,
    repo: RepoRef,
    /// A private repository's keys, read once when the helper connects and replaced by every
    /// write-time reload of any of its services.
    keyring: forge_core::repo::KeyringCache,
    /// The signing identity, loaded only when something needs it: a push, or opening a
    /// private repository. `list` and `fetch` of a public repository never load one, so
    /// anyone can clone without an identity (F-2).
    signer: Option<Signer>,
}

impl Conn {
    /// The data-plane service: signing as the loaded identity, with this invocation's
    /// keyring (a private repo's), or an anonymous reader when no identity is loaded.
    fn service(&self) -> RepoService<'_> {
        match &self.signer {
            Some(s) => RepoService::with_keyring(
                &self.client,
                &s.identity,
                &s.bridge,
                std::sync::Arc::clone(&self.keyring),
            ),
            None => RepoService::reader(&self.client),
        }
    }

    /// The signing identity. Only called on the push path, after [`Helper::ensure_signer`].
    fn identity(&self) -> &LoadedIdentity {
        &self
            .signer
            .as_ref()
            .expect("the push path loads the signer first")
            .identity
    }
}

/// The longest a push waits for its branch letters to runner bots (`Helper::letter_runner_bots`).
const CI_LETTERS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// The remote helper, holding parsed config and a lazily-established connection.
pub struct Helper {
    url: DashUrl,
    /// The git remote name (`origin`), when git invoked us for a named remote — selects
    /// the per-remote `remote.<name>.dash*` storage settings.
    remote: Option<String>,
    target: NetworkTarget,
    conn: Option<Conn>,
    /// A public repository's members key as this reader holds it, read once (members-only
    /// branches, DESIGN §4.3).
    members: Option<MembersKeys>,
    /// What the last `list` of a public repository found for the fetch that follows it: the
    /// members key, when members-only branches are fetched, and every members-only commit the
    /// reader decrypts (the ledger records them before the packs arrive).
    members_fetch: Option<MembersFetch>,
    /// What the last `list` of a public repository found shared with this reader, for the fetch
    /// that follows it: members-only branches someone gave it with `dg branch share` (`branch` key
    /// letters, `private-repos.md` §20.2), each at its shared head with its packs' file keys.
    shared_fetch: Option<SharedFetch>,
    /// The repository git runs this helper in is a clone of this dash remote
    /// ([`LocalRepo::is_clone_of`]): the only kind it keeps its pin, ledger, `pre-push` hook and
    /// fetch records in (a push from elsewhere keeps only what it needs to retry), and the only
    /// kind members-only branches are fetched into or pushed from.
    in_clone: bool,
    /// A `list` offered members-only (or shared) branches to a clone whose `pre-push` hook is not
    /// in place yet: what the `fetch` after it does first ([`FirstMembersFetch`]). A `list` alone
    /// may be `git ls-remote` (git sends both the same `list`), which leaves the repository as it
    /// was.
    first_members_fetch: Option<FirstMembersFetch>,
    /// Whether this push reconciles the repository's shared storage once it has landed
    /// (`identity-synced-state.md` §5).
    reconcile_after_push: bool,
}

/// What a clone's first fetch of members-only or shared branches does before anything else,
/// put off from the `list` before it: install the `pre-push` hook, remember the public tips (and
/// the branches shared with it), and read the members-only packs.
struct FirstMembersFetch {
    public_tips: Vec<String>,
    shared: Option<Vec<String>>,
}

/// What a `list` that found members-only (or shared) branches for this reader does with them.
#[derive(Debug)]
enum MembersGate {
    /// Not a clone of this remote: the public branches only.
    NotAClone,
    /// The `pre-push` hook is in place: offer them, reading their packs now.
    Now,
    /// Install it now, then as [`Self::Now`]: the clone is being made (no refs: a failed clone
    /// is deleted, hook and all, so its retry would meet the same `list`), holds members-only
    /// commits and lost its hook (a repair), or already holds an offered tip (git sends no
    /// `fetch` for objects it has).
    InstallNow,
    /// Offer them; the `fetch` after the `list` installs the hook and reads their packs.
    Defer,
    /// The hook can't be put in place: why ([`members::HookState::Blocked`]).
    Blocked(UserError),
}

/// [`MembersGate`] for a clone (`in_clone`) in `hook` state; `now`: the hook may not wait for a
/// `fetch` ([`MembersGate::InstallNow`]).
fn members_gate(in_clone: bool, hook: members::HookState, now: bool) -> MembersGate {
    match hook {
        _ if !in_clone => MembersGate::NotAClone,
        members::HookState::Ready => MembersGate::Now,
        members::HookState::Blocked(e) => MembersGate::Blocked(e),
        members::HookState::Installable { .. } if now => MembersGate::InstallNow,
        members::HookState::Installable { .. } => MembersGate::Defer,
    }
}

/// What a fetch of shared branches needs from the `list` before it.
#[derive(Clone)]
struct SharedFetch {
    /// The shared heads (the ledger records them before the packs arrive).
    heads: Vec<String>,
    /// The members-only packs to fetch, by `packHash`, with their file keys.
    keys: BTreeMap<[u8; 32], zeroize::Zeroizing<[u8; 32]>>,
}

/// A public repository's members key, as [`Helper::members_keys`] found it.
#[derive(Clone)]
enum MembersKeys {
    /// Held: members-only branches open.
    Held(std::sync::Arc<forge_core::keyring::Keyring>),
    /// The reader holds no members epoch key, but may hold explicit branch keys (bots too).
    WithoutMembers(std::sync::Arc<forge_core::keyring::Keyring>),
    /// An identity is set up, but its key does not open them: why.
    Locked(String),
    /// No identity is set up (an anonymous reader).
    Anonymous,
}

impl MembersKeys {
    fn from_keyring(kr: std::sync::Arc<forge_core::keyring::Keyring>) -> Self {
        if kr.resolution().keys.is_empty() {
            Self::WithoutMembers(kr)
        } else {
            Self::Held(kr)
        }
    }

    fn fetch_keyring(&self) -> Option<std::sync::Arc<forge_core::keyring::Keyring>> {
        match self {
            Self::Held(kr) | Self::WithoutMembers(kr) => Some(std::sync::Arc::clone(kr)),
            Self::Locked(_) | Self::Anonymous => None,
        }
    }

    fn unavailable_reason(&self) -> &str {
        match self {
            Self::WithoutMembers(kr) if kr.reader_role().is_none() => "you are not a member",
            Self::WithoutMembers(_) => "no members key has been shared with you",
            Self::Locked(why) => why,
            Self::Anonymous => "no identity is set up",
            Self::Held(_) => "a previously fetched branch no longer opens with your keys",
        }
    }
}

/// Missing members access and missing explicit branch access have different remedies. Never
/// suggest that a bot needs the members key to fetch a branch whose own key it was given.
fn missing_ref_key_hints(view: &forge_core::refs::MembersView, keys: &MembersKeys) -> Vec<String> {
    let mut hints = Vec::new();
    if view.unreadable_members > 0 {
        let why = if matches!(keys, MembersKeys::Held(_)) {
            "their updates couldn't be opened"
        } else {
            keys.unavailable_reason()
        };
        hints.push(format!(
            "dash: some members-only branches aren't fetched ({why})"
        ));
    }
    if !view.unreadable_narrower.is_empty() {
        hints.push("dash: a branch for fewer people isn't fetched (no key for this branch has been shared with you)".into());
    }
    hints
}

fn branch_keys_unavailable(
    keys: &MembersKeys,
    remote: Option<&str>,
    names: Option<&[String]>,
) -> UserError {
    let why = keys.unavailable_reason();
    let list = names
        .unwrap_or_default()
        .iter()
        .map(|n| members::short(n))
        .collect::<Vec<_>>()
        .join(", ");
    let mut error = UserError::new(
        codes::CANNOT_CHECK_MEMBERS_ONLY,
        if list.is_empty() {
            "can't fetch: no key for a previously fetched branch is available".into()
        } else {
            format!("can't fetch: no key for previously fetched branches is available ({list})")
        },
    )
    .cause(format!(
        "fetching without that branch would drop it from this clone ({why})"
    ));
    if let Some(remote) = remote {
        for name in names.unwrap_or_default() {
            error = error.fix(format!(
                "git branch -dr {remote}/{}     # forget it here, then fetch again",
                members::short(name)
            ));
        }
    }
    let fix = match keys {
        MembersKeys::Held(_) => "ask the branch's maintainer to share its branch key again",
        _ => "unlock your encryption key, or ask the branch's maintainer to share its branch key again",
    };
    error.fix(fix).note("nothing was fetched")
}

/// Choose a refusal without treating an unreadable or mixed ledger as narrower-only.
fn uncovered_refs_error(
    keys: &MembersKeys,
    ledger: &forge_core::members_git::ledger::State,
    dropped: Option<&[String]>,
    remote: Option<&str>,
    given: &BTreeSet<String>,
) -> UserError {
    use forge_core::members_git::ledger::{EntryAudience, State};
    if let (Some(names), Some(remote)) = (dropped, remote) {
        if names.iter().all(|n| given.contains(n)) {
            return members::shared_branches_gone(remote, names);
        }
    }
    if matches!(ledger, State::Present(l) if !l.is_empty() && l.commits.values().chain(l.packs.values()).all(|a| matches!(a, EntryAudience::Narrower(_))))
    {
        return branch_keys_unavailable(keys, remote, dropped);
    }
    members::cannot_check_fetch(keys.unavailable_reason())
}

/// Members-key readers must not silently lose a locally held narrower branch.
fn check_narrower_coverage(
    covered: &BTreeSet<String>,
    ledger: &forge_core::members_git::ledger::State,
    local: &[(String, String)],
    remote: Option<&str>,
    keys: &MembersKeys,
) -> Result<()> {
    use forge_core::members_git::ledger::{EntryAudience, State};
    let State::Present(ledger) = ledger else {
        return Ok(());
    };
    // The ledger has no names. Only a local remote-tracking tip associates its recorded
    // audience with a name; an unrelated narrower entry proves nothing about that name.
    let dropped: Vec<String> = local
        .iter()
        .filter(|(name, oid)| {
            !covered.contains(name)
                && matches!(ledger.commits.get(oid), Some(EntryAudience::Narrower(_)))
        })
        .map(|(name, _)| name.clone())
        .collect();
    if dropped.is_empty() {
        return Ok(());
    }
    Err(branch_keys_unavailable(keys, remote, Some(&dropped)).into())
}

/// The members-key caller's coverage decision, including whether local refs must be read.
fn check_members_fetch_coverage(
    check: bool,
    remote: Option<&str>,
    public: &[(String, RefState)],
    members: &forge_core::refs::MembersView,
    keys: &MembersKeys,
    ledger: &forge_core::members_git::ledger::State,
    read_local: impl FnOnce(&str) -> Option<Vec<(String, String)>>,
) -> Result<()> {
    if !check {
        return Ok(());
    }
    // URL fetches write no remote-tracking refs: there is nothing for prune to drop.
    let Some(remote) = remote.filter(|r| !r.is_empty() && !r.contains("://")) else {
        return Ok(());
    };
    let local =
        read_local(remote).context("reading this clone's remote-tracking branches before fetch")?;
    // An OID may have been recorded Narrower because a different branch reused a public
    // commit. Signed public names (including deletions) must not be mistaken for lost keys.
    // Keep the base behavior for deletions opened with the members key as well: this accepts
    // their deletion even if this ledger cannot prove which branch gave the tip its audience.
    let covered = public
        .iter()
        .chain(&members.refs)
        .map(|(name, _)| name.clone())
        .collect();
    check_narrower_coverage(&covered, ledger, &local, Some(remote), keys)
}

fn offered_shared_head(refs: &[(String, RefState)], name: &str, head: &str) -> bool {
    refs.iter()
        .any(|(n, state)| n == name && tip_oid(state).as_deref() == Some(head))
}

struct ReadableRefPlan {
    refs: Vec<(String, RefState)>,
    warnings: Vec<String>,
}

/// A missing pack is not a deletion: retain a held, servable tracking tip, otherwise
/// leave the unavailable name out without blocking the other branches.
fn readable_ref_plan(
    refs: Vec<(String, RefState)>,
    sealed: &BTreeSet<String>,
    shared: &BTreeSet<String>,
    local: &[(String, String)],
    object_exists: impl Fn(&str) -> bool,
) -> ReadableRefPlan {
    let mut plan = ReadableRefPlan {
        refs: Vec::new(),
        warnings: Vec::new(),
    };
    for (name, state) in refs {
        if !sealed.contains(&name) || tip_oid(&state).is_none_or(|tip| object_exists(&tip)) {
            plan.refs.push((name, state));
            continue;
        }
        let short = members::short(&name);
        if let Some((_, oid)) = local
            .iter()
            .find(|(n, _)| n == &name)
            .filter(|(_, oid)| object_exists(oid))
        {
            let remedy = if shared.contains(&name) {
                "ask whoever shared it to share it again"
            } else {
                "whoever pushed it can push it again"
            };
            plan.warnings.push(format!("dash: warning: branch {short}: its newer tip didn't arrive; keeping the version this clone has ({remedy})"));
            // Metadata is irrelevant to list_lines. Do not attach the new tip's author or
            // timestamp to this local snapshot, or use it as evidence of another generation.
            plan.refs.push((
                name,
                RefState::Resolved {
                    oid: oid.clone(),
                    author: String::new(),
                    created_at: 0,
                },
            ));
        } else if shared.contains(&name) {
            plan.warnings.push(format!("dash: warning: {short} was shared with you, but its commits didn't arrive; ask whoever shared it to share it again"));
        } else {
            plan.warnings.push(format!("dash: warning: members-only branch {short} isn't fetched: no stored pack holds its commits (whoever pushed it can push it again)"));
        }
    }
    plan
}

/// Read only this remote's local tracking tips, then apply the common availability policy.
fn readable_member_refs(
    refs: Vec<(String, RefState)>,
    sealed: &BTreeSet<String>,
    shared: &BTreeSet<String>,
    remote: Option<&str>,
) -> Vec<(String, RefState)> {
    let local = members::remote_tracking_tips(remote).unwrap_or_default();
    let plan = readable_ref_plan(refs, sealed, shared, &local, LocalRepo::object_exists);
    for warning in plan.warnings {
        eprintln!("{warning}");
    }
    plan.refs
}

/// Pure list policy for readers without a members key. Only the public fold's tips may be
/// remembered as public; explicit branch keys and per-tip shares contribute covered names.
struct SharedRefPlan {
    refs: Vec<(String, RefState)>,
    covered: BTreeSet<String>,
    public_tips: Vec<String>,
    shared_names: Vec<String>,
    branch_keys: bool,
}

fn shared_ref_plan(
    public: &[(String, RefState)],
    opened: Option<&forge_core::refs::MembersView>,
    keys: &MembersKeys,
    shared: &[forge_core::key_letters::SharedBranch],
) -> SharedRefPlan {
    let ring = match keys {
        MembersKeys::WithoutMembers(kr) => kr.branch_ring().filter(|r| !r.is_empty()),
        _ => None,
    };
    let opened = opened.filter(|_| ring.is_some());
    let mut refs = opened.map_or_else(|| public.to_vec(), |m| m.refs.clone());
    let mut covered = covered_ref_names(&refs, ring.as_deref());
    for b in shared {
        covered.insert(b.name.clone());
        refs.push((
            b.name.clone(),
            RefState::Resolved {
                oid: b.head.clone(),
                author: b.sender.clone(),
                created_at: b.as_of,
            },
        ));
    }
    SharedRefPlan {
        refs,
        covered,
        public_tips: live_tips(public),
        shared_names: shared.iter().map(|b| b.name.clone()).collect(),
        branch_keys: opened.is_some(),
    }
}

/// Match the branch-key-only coverage policy: live tips and deletions whose branch key
/// is held are covered; a key letter alone or an unopened public update is not.
fn covered_ref_names(
    refs: &[(String, RefState)],
    ring: Option<&forge_core::private::branch_key::BranchRing>,
) -> BTreeSet<String> {
    refs.iter()
        .filter(|(name, state)| {
            tip_oid(state).is_some() || ring.is_some_and(|r| r.get(name).is_some())
        })
        .map(|(name, _)| name.clone())
        .collect()
}

/// What a fetch of members-only branches needs from the `list` before it.
#[derive(Clone)]
struct MembersFetch {
    keyring: std::sync::Arc<forge_core::keyring::Keyring>,
    decryptable: Vec<String>,
    /// Narrower branches' commits the reader decrypts, by ledger token (phase 3F).
    narrower: Vec<(String, String)>,
}

impl Helper {
    pub fn network(&self) -> &forge_core::network::Network {
        &self.target.network
    }

    pub fn target(&self) -> &NetworkTarget {
        &self.target
    }

    /// Build a helper for `url`, reading the network config from the environment and git
    /// config ([`network_target`]). No identity is read here: see [`Self::ensure_signer`].
    pub fn new(url: DashUrl, remote: Option<String>, in_clone: bool) -> Result<Self> {
        let target = network_target()?;
        Ok(Self {
            url,
            remote,
            target,
            conn: None,
            members: None,
            members_fetch: None,
            shared_fetch: None,
            in_clone,
            first_members_fetch: None,
            reconcile_after_push: false,
        })
    }

    /// Whether the repository git runs this helper in is a clone of this remote
    /// ([`LocalRepo::is_clone_of`]).
    pub fn in_clone(&self) -> bool {
        self.in_clone
    }

    /// Establish (once) the Platform connection and resolve the repo. Anonymous for a public
    /// repository; a private one needs the reader's identity (its ENCRYPTION key opens the
    /// content), so that is loaded and checked here.
    async fn ensure_conn(&mut self) -> Result<&Conn> {
        if self.conn.is_none() {
            // No forge-v2 here: E702 now, not after connecting to a network with nothing on it.
            self.target.require_v2()?;
            let client = PlatformClient::connect(self.target.clone())
                .await
                .with_context(|| {
                    format!("connecting to Dash Platform ({})", self.target.network)
                })?;
            // The repository's append-only history lives with the clone
            // (`.git/dash/history`), so a fetch or push reads only what landed since the last.
            // Never in a repository that is not a clone of this remote.
            if let (true, Ok(git_dir)) = (self.in_clone, LocalRepo::git_dir()) {
                client
                    .history()
                    .set_dir(git_dir.join("dash").join("history"));
            }
            let repo = match &self.url {
                DashUrl::Named { owner, repo } => {
                    let viewer = match HANDED_KEY.get() {
                        Some(key) => BridgeIdentity::from_source_text(key.expose())
                            .ok()
                            .map(|b| b.identity_id),
                        None => forge_core::keystore::configured_default_identity_id(),
                    };
                    forge_core::resolve::resolve_named_for(&client, owner, viewer.as_deref(), repo)
                        .await
                        .with_context(|| format!("resolving repo {owner}/{repo}"))?
                }
                DashUrl::Id { id } => forge_core::resolve::resolve_id(&client, id)
                    .await
                    .with_context(|| format!("resolving repo {id}"))?,
            };
            // Before anything is read or a key opened: is this still the repository the
            // clone was made from (a DPNS name can change hands)? Checked only: the fetch or
            // push records it ([`Self::record_pin`]); a clone being made (no refs yet) here, as
            // a clone of an empty repository sends no fetch.
            self.check_pin(&repo, !LocalRepo::has_refs())?;
            let keyring = forge_core::repo::KeyringCache::default();
            let mut signer = None;
            if repo.visibility == forge_core::rules::v2::Visibility::Private {
                let why = format!(
                    "{} is a private repository: reading it needs a member's identity (its ENCRYPTION key opens the content)",
                    repo.display()
                );
                let s = load_signer(&self.url, &client, &repo, &why).await?;
                let kr = require_private_key(&client, &s.identity, &s.bridge, &repo).await?;
                *keyring
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(kr);
                signer = Some(s);
            }
            tracing::info!(
                repo = %repo.id(),
                owner = %repo.owner_id(),
                "resolved dash:// repo"
            );
            self.conn = Some(Conn {
                client,
                repo,
                keyring,
                signer,
            });
        }
        Ok(self.conn.as_ref().expect("conn populated"))
    }

    /// Refuse a named URL that now resolves elsewhere than the repository git runs us for
    /// pinned (E504; [`crate::pin`]), and (`record`) pin its resolution there. Only in a clone
    /// of this remote ([`LocalRepo::is_clone_of`]): `git ls-remote` outside one has nothing to
    /// pin, another repository's config is not written to, and neither is a directory git
    /// declined to use (safe.directory).
    fn check_pin(&self, repo: &RepoRef, record: bool) -> Result<()> {
        if !self.in_clone {
            return Ok(());
        }
        let git_dir = LocalRepo::git_dir()?;
        let now = crate::pin::Pin {
            repo_id: repo.id().to_string(),
            owner_id: repo.owner_id().to_string(),
            network: self.target.network.key(),
        };
        let (url, remote) = (&self.url, self.remote.as_deref());
        if !record {
            return crate::pin::check(url, &git_dir, remote, &now, crate::pin::allow_repin);
        }
        let outcome = crate::pin::guard(url, &git_dir, remote, &now, crate::pin::allow_repin)?;
        tracing::debug!(?outcome, "dash:// pin");
        Ok(())
    }

    /// Whether a fetch's `list` may offer members-only (or shared) branches now: `Ok(false)` with
    /// the `pre-push` hook in place (installed now when it may not wait,
    /// [`MembersGate::InstallNow`]), `Ok(true)` when the `fetch` after the `list` installs it
    /// ([`FirstMembersFetch`]), and why not otherwise. `holds`: the clone's ledger records
    /// members-only commits; `offered`: the tips of the branches offered.
    fn members_gate(
        &self,
        holds: bool,
        offered: &[String],
    ) -> std::result::Result<bool, Box<UserError>> {
        let now =
            holds || !LocalRepo::has_refs() || offered.iter().any(|t| LocalRepo::object_exists(t));
        match members_gate(self.in_clone, members::hook_state(), now) {
            // not reached by a fetch's `list`: outside a clone it returns the public view first
            MembersGate::NotAClone => Err(Box::new(members::not_a_clone(&self.url_shown()))),
            MembersGate::Now => Ok(false),
            MembersGate::Defer => Ok(true),
            MembersGate::InstallNow => {
                members::hook_blocked().map_or(Ok(false), |e| Err(Box::new(e)))
            }
            MembersGate::Blocked(e) => Err(Box::new(e)),
        }
    }

    /// The URL as a user writes it (`dash://…`).
    fn url_shown(&self) -> String {
        format!("{}://{}", crate::url::SCHEME, self.url)
    }

    /// Record the pin of the repository `list` resolved, now that a fetch or push writes to the
    /// clone ([`Self::check_pin`]).
    fn record_pin(&self) -> Result<()> {
        match &self.conn {
            Some(conn) => self.check_pin(&conn.repo, true),
            None => Ok(()),
        }
    }

    /// [`Self::ensure_conn`], plus the signing identity (loaded once, on first need): a push
    /// signs every document it writes.
    async fn ensure_signer(&mut self) -> Result<&Conn> {
        self.ensure_conn().await?;
        let conn = self.conn.as_ref().expect("conn populated");
        if conn.signer.is_none() {
            let why = "a push signs every document it writes";
            let s = load_signer(&self.url, &conn.client, &conn.repo, why).await?;
            self.conn.as_mut().expect("conn populated").signer = Some(s);
        }
        Ok(self.conn.as_ref().expect("conn populated"))
    }

    /// The members key of this PUBLIC repository as this reader holds it, read once: the
    /// identity is loaded only when one is set up (an anonymous clone stays anonymous), a key
    /// sealed with a passphrase only when `prompt` (a push, or a clone that already holds
    /// members-only commits), and a key that cannot be read is a reason, never an error.
    async fn members_keys(&mut self, prompt: bool) -> Result<MembersKeys> {
        if let Some(k) = &self.members {
            return Ok(k.clone());
        }
        self.ensure_conn().await?;
        let conn = self.conn.as_ref().expect("conn populated");
        let keys = if conn.signer.is_none()
            && !key_source_configured(&self.url, conn.repo.owner_id())
        {
            MembersKeys::Anonymous
        } else if conn.signer.is_none()
            && !prompt
            && key_source_needs_passphrase(&self.url, conn.repo.owner_id())
        {
            // a plain fetch asks nobody for a passphrase only to learn whether they are a member
            MembersKeys::Locked(
                "your key needs a passphrase. Set DASH_FORGE_PASSPHRASE for this fetch.".to_owned(),
            )
        } else {
            self.open_members_keyring().await
        };
        self.members = Some(keys.clone());
        Ok(keys)
    }

    /// The keyring of a reader whose key source is set up (loading the identity first when none
    /// is loaded yet). An epoch-empty keyring still carries the reader's identity and members,
    /// needed to load explicit branch keys independently of the members key.
    async fn open_members_keyring(&mut self) -> MembersKeys {
        let conn = self.conn.as_ref().expect("conn populated");
        if conn.signer.is_none() {
            let why = "reading members-only branches opens them with your encryption key";
            match load_signer(&self.url, &conn.client, &conn.repo, why).await {
                Ok(s) => self.conn.as_mut().expect("conn populated").signer = Some(s),
                Err(e) => return MembersKeys::Locked(brief(&format!("{e:#}"))),
            }
        }
        let conn = self.conn.as_ref().expect("conn populated");
        match conn.service().keyring(&conn.repo).await {
            Ok(kr) => MembersKeys::from_keyring(kr),
            Err(e) => MembersKeys::Locked(brief(&format!("{e:#}"))),
        }
    }

    /// Read the `branchKey` letters this reader holds (phase 3F) and attach them to `kr`, when the
    /// history has narrower branches' updates or `always` (a push, which may create one). Best
    /// effort: a failure leaves narrower branches unopened, with a warning.
    async fn attach_branch_ring(
        &self,
        kr: &std::sync::Arc<forge_core::keyring::Keyring>,
        state: &forge_core::refs::GitState,
        always: bool,
    ) -> Result<Option<std::sync::Arc<forge_core::private::branch_key::BranchRing>>> {
        let narrower = forge_core::refs::has_narrower_updates(state);
        if !always && !narrower {
            return Ok(None);
        }
        let conn = self.conn.as_ref().expect("conn populated");
        match forge_core::narrow::read_ring(&conn.service(), &conn.repo, kr.members()).await {
            Ok(ring) => {
                let ring = std::sync::Arc::new(ring);
                kr.set_branch_ring(std::sync::Arc::clone(&ring));
                Ok(Some(ring))
            }
            // fail closed (DESIGN §4.3 "Fetch (C2)"): a clone that holds commits of branches for
            // fewer people never gets a view without them, which `fetch.prune` would act on
            Err(e) if narrower && members::ledger_holds_narrower() => {
                Err(members::cannot_check_fetch(&brief(&format!("{e:#}"))).into())
            }
            Err(e) => {
                eprintln!(
                    "dash: warning: branches for fewer people couldn't be read: {}",
                    brief(&format!("{e:#}"))
                );
                Ok(None)
            }
        }
    }

    /// A PUBLIC repository's refs for `list` (DESIGN §4.3 "Fetch (C2)"): the member view when the
    /// reader holds the members key and the repository has members-only branches, else the
    /// public one. A fetch fails closed (E806) rather than serve the public view to a clone that
    /// holds members-only commits and cannot open them now, which would let git prune its
    /// members-only branches; and members-only branches are fetched only once the `pre-push`
    /// hook protects them and git runs this helper ([`members::members_fetch_blocked`]).
    // One pass over the fold: the public view, the members key, the hook gate, the members view.
    #[allow(clippy::too_many_lines)]
    async fn public_repo_refs(&mut self, for_push: bool) -> Result<Vec<(String, RefState)>> {
        self.members_fetch = None;
        self.shared_fetch = None;
        self.first_members_fetch = None;
        let conn = self.ensure_conn().await?;
        let state = conn.service().git_state(&conn.repo).await?;
        let public = forge_core::refs::refs_view(&state, None);
        if public.members_only_updates == 0 {
            return Ok(public.public);
        }
        // members-only and shared branches go only into a clone of this remote, whose
        // `pre-push` hook guards them: never into another repository a bare URL is fetched or
        // listed in, nor outside one
        if !for_push && !self.in_clone {
            eprintln!("dash: this repository also has members-only branches; only a clone of it fetches them");
            return Ok(public.public);
        }
        // the fetch trigger of E806 (§11): the clone holds members-only commits, and the public
        // view alone would drop branches it fetched before
        let holds = members::ledger_holds_members_only()
            && members::public_view_drops_branches(
                self.remote.as_deref(),
                &live_names(&public.public),
            );
        let keys = self.members_keys(for_push || holds).await?;
        let Some(kr) = keys.fetch_keyring() else {
            return self
                .shared_or_public(&state, public.public, None, &keys, holds, for_push)
                .await;
        };
        let ring = self.attach_branch_ring(&kr, &state, false).await?;
        let open = |k, d: &forge_core::platform::FetchedDocument| kr.open(k, d);
        let view = forge_core::refs::refs_view(&state, Some(&open));
        let m = view.members.expect("opened with a key");
        if !for_push {
            for hint in missing_ref_key_hints(&m, &keys) {
                eprintln!("{hint}");
            }
        }
        if matches!(keys, MembersKeys::WithoutMembers(_)) {
            // An explicit branch key and an older per-tip share may coexist. Keep both, with
            // one coverage check, hook gate, and pack fetch over their combined view.
            return self
                .shared_or_public(&state, view.public, Some(m), &keys, holds, for_push)
                .await;
        }
        check_members_fetch_coverage(
            holds && !for_push,
            self.remote.as_deref(),
            &view.public,
            &m,
            &keys,
            &members::read_ledger(),
            |remote| members::remote_tracking_tips(Some(remote)),
        )?;
        let defer = if for_push {
            false
        } else {
            let offered: Vec<String> = m
                .refs
                .iter()
                .filter(|(n, _)| m.members_only.contains(n))
                .filter_map(|(_, s)| tip_oid(s))
                .collect();
            match self.members_gate(holds, &offered) {
                Ok(defer) => defer,
                Err(blocked) if holds => return Err(anyhow::Error::from(*blocked)),
                Err(blocked) => {
                    blocked.eprint("dash: ");
                    eprintln!("dash: fetching the public branches only");
                    return Ok(public.public);
                }
            }
        };
        let repo_id = *kr.repo_id();
        let narrower = narrower_facts(ring.as_deref(), &repo_id, &m).decryptable;
        if !m.alerts.is_empty() {
            eprintln!(
                "dash: warning: {} members-only branch update(s) didn't check out and were left out or kept on their real values; `dg branch` shows them",
                m.alerts.len()
            );
        }
        if defer {
            self.first_members_fetch = Some(FirstMembersFetch {
                public_tips: live_tips(&view.public),
                shared: None,
            });
        } else if self.in_clone {
            members::remember_public_tips(&live_tips(&view.public));
        }
        if for_push {
            return Ok(m.refs);
        }
        self.members_fetch = Some(MembersFetch {
            keyring: kr,
            decryptable: m.decryptable,
            narrower,
        });
        // Read members-only packs before answering the list; a missing new tip keeps a
        // servable local tracking tip, so prune cannot mistake it for a deleted branch.
        // With defer, the first fetch fails on a pack-less branch; the next leaves it out if unheld.
        if defer {
            return Ok(m.refs);
        }
        self.fetch_packs(&[], &OptionState::default(), true, true)
            .await?;
        Ok(readable_member_refs(
            m.refs,
            &m.members_only,
            &BTreeSet::new(),
            self.remote.as_deref(),
        ))
    }

    /// The refs of a PUBLIC repository with members-only branches for a reader whose members key
    /// does not open them (`keys`): the public view, plus the members-only branches shared with
    /// this reader (`dg branch share`, `private-repos.md` §20.2) when its identity is loaded.
    /// `holds`: the clone holds members-only commits the public view would drop, so the fetch
    /// fails closed (E806) unless the shared branches still cover what it holds.
    // One pass: the shares, the fail-closed check, the hook gate, the packs, the refs.
    #[allow(clippy::too_many_lines)]
    async fn shared_or_public(
        &mut self,
        state: &forge_core::refs::GitState,
        public: Vec<(String, RefState)>,
        opened: Option<forge_core::refs::MembersView>,
        keys: &MembersKeys,
        holds: bool,
        for_push: bool,
    ) -> Result<Vec<(String, RefState)>> {
        let base = shared_ref_plan(&public, opened.as_ref(), keys, &[]);
        let shared = if for_push {
            Vec::new()
        } else {
            match self.shared_branches(state, &base.refs).await {
                Ok(shared) => shared,
                // fail closed: without the shares, the public view would drop what they gave
                Err(e) if holds => {
                    return Err(anyhow::Error::from(e)
                        .context("reading the branches shared with you (try the fetch again)"))
                }
                Err(e) => {
                    tracing::warn!(error = %e, "could not read the branches shared with you");
                    eprintln!("dash: warning: couldn't read the branches shared with you; fetching the public branches only");
                    Vec::new()
                }
            }
        };
        let mut plan = shared_ref_plan(&public, opened.as_ref(), keys, &shared);
        if holds && !for_push {
            let names = plan.covered.iter().map(String::as_str).collect();
            let dropped = members::dropped_branches(self.remote.as_deref(), &names);
            if dropped.as_ref().is_none_or(|d| !d.is_empty()) {
                return Err(uncovered_refs_error(
                    keys,
                    &members::read_ledger(),
                    dropped.as_deref(),
                    self.remote.as_deref(),
                    &members::shared_branches_given(),
                )
                .into());
            }
        }
        let opened = opened.filter(|_| plan.branch_keys);
        if shared.is_empty() && opened.is_none() {
            if let (MembersKeys::Locked(why), false) = (keys, for_push) {
                eprintln!("dash: this repository also has members-only branches; they aren't fetched ({why})");
            }
            return Ok(plan.refs);
        }
        if for_push {
            return Ok(plan.refs);
        }
        let heads: Vec<String> = shared.iter().map(|b| b.head.clone()).collect();
        let mut offered = heads.clone();
        if let Some(m) = &opened {
            offered.extend(
                m.refs
                    .iter()
                    .filter(|(n, _)| m.members_only.contains(n))
                    .filter_map(|(_, s)| tip_oid(s)),
            );
        }
        let defer = match self.members_gate(holds, &offered) {
            Ok(defer) => defer,
            Err(blocked) if holds => return Err(anyhow::Error::from(*blocked)),
            Err(blocked) => {
                blocked.eprint("dash: ");
                eprintln!("dash: fetching the public branches only");
                return Ok(public);
            }
        };
        if defer {
            self.first_members_fetch = Some(FirstMembersFetch {
                public_tips: plan.public_tips,
                shared: (!plan.shared_names.is_empty()).then_some(plan.shared_names),
            });
        } else {
            members::remember_public_tips(&plan.public_tips);
        }
        if let Some(m) = &opened {
            let kr = keys.fetch_keyring().expect("opened with a key");
            let narrower = narrower_facts(kr.branch_ring().as_deref(), kr.repo_id(), m).decryptable;
            if !m.alerts.is_empty() {
                eprintln!("dash: warning: {} members-only branch update(s) didn't check out and were left out or kept on their real values; `dg branch` shows them", m.alerts.len());
            }
            self.members_fetch = Some(MembersFetch {
                keyring: kr,
                decryptable: m.decryptable.clone(),
                narrower,
            });
        }
        if !shared.is_empty() {
            self.shared_fetch = Some(SharedFetch {
                heads,
                keys: shared
                    .iter()
                    .flat_map(|b| b.packs.iter().map(|(h, k)| (*h, k.clone())))
                    .collect(),
            });
        }
        // Both kinds of access are prepared before the one pack fetch. A first fetch defers it
        // until its hook is installed; every key remains bound to its branch or ciphertext hash.
        let read_now = !defer;
        if read_now {
            if let Err(e) = self
                .fetch_packs(&[], &OptionState::default(), true, true)
                .await
            {
                if holds || opened.is_some() {
                    return Err(e);
                }
                tracing::warn!(error = %e, "the shared branches' packs could not be fetched");
                eprintln!("dash: warning: the branches shared with you couldn't be fetched ({}); fetching the public branches only", brief(&format!("{e:#}")));
                self.shared_fetch = None;
                return Ok(public);
            }
        }
        if read_now {
            let mut sealed = opened
                .as_ref()
                .map(|m| m.members_only.clone())
                .unwrap_or_default();
            let shared_names: BTreeSet<String> = shared.iter().map(|b| b.name.clone()).collect();
            sealed.extend(shared_names.iter().cloned());
            plan.refs =
                readable_member_refs(plan.refs, &sealed, &shared_names, self.remote.as_deref());
        }
        let mut given = Vec::new();
        for b in shared {
            // The availability policy already warned about an omitted or retained old tip.
            if read_now && !offered_shared_head(&plan.refs, &b.name, &b.head) {
                continue;
            }
            eprintln!(
                "dash: {} was shared with you as of {}; later pushes to it aren't shared",
                members::short(&b.name),
                forge_core::env::service::utc(b.as_of)
            );
            given.push(b.name);
        }
        if read_now {
            members::remember_shared_branches(&given);
        }
        Ok(plan.refs)
    }

    /// The members-only branches shared with this reader (`branch` key letters from a current
    /// maintainer or Write member, checked against `state`; `private-repos.md` §20.2), when its
    /// identity is loaded (none otherwise). Letters this reader already found are not its own are
    /// remembered and never fetched again (`<common dir>/dash/letters-not-for-<id>`).
    async fn shared_branches(
        &mut self,
        state: &forge_core::refs::GitState,
        public: &[(String, RefState)],
    ) -> forge_core::Result<Vec<forge_core::key_letters::SharedBranch>> {
        let Some(conn) = self.conn.as_ref() else {
            return Ok(Vec::new());
        };
        let Some(signer) = conn.signer.as_ref() else {
            return Ok(Vec::new());
        };
        let ps = forge_core::keyring::PrivateSigner {
            client: &conn.client,
            identity: &signer.identity,
            bridge: &signer.bridge,
        };
        let (id, keys) = forge_core::key_letters::signer_reader_keys(&ps, &conn.repo)?;
        let svc = conn.service();
        let (manifests, roles) = futures::try_join!(
            svc.read_pack_manifests(&conn.repo),
            svc.copy_roles(&conn.repo)
        )?;
        let not_mine_path = LocalRepo::common_dir().ok().map(|c| {
            c.join("dash")
                .join(format!("letters-not-for-{}", &hex::encode(id)[..16]))
        });
        let skip: BTreeSet<[u8; 32]> = not_mine_path
            .as_deref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .map(|t| {
                t.lines()
                    .filter_map(|l| hex::decode(l.trim()).ok()?.try_into().ok())
                    .collect()
            })
            .unwrap_or_default();
        let reader = forge_core::key_letters::LetterReader {
            identity_id: id,
            keys: &keys,
        };
        let inbox = forge_core::key_letters::received(
            &svc,
            &conn.client,
            &conn.repo,
            &manifests,
            &roles,
            &reader,
            &skip,
        )
        .await?;
        if let (Some(p), false) = (&not_mine_path, inbox.not_mine.is_empty()) {
            let mut all: BTreeSet<String> = skip.iter().map(hex::encode).collect();
            all.extend(inbox.not_mine.iter().map(hex::encode));
            let body: String = all.into_iter().map(|h| h + "\n").collect();
            forge_core::cache::write(p, body.as_bytes());
        }
        let live: BTreeSet<String> = live_names(public).into_iter().map(str::to_owned).collect();
        let (shared, ignored) = forge_core::key_letters::shared_branches(
            &inbox.letters,
            state,
            &live,
            &manifests,
            &roles,
        );
        for (letter, why) in ignored {
            tracing::info!(%letter, ?why, "a shared branch did not check out against the repository; left out");
        }
        Ok(shared)
    }

    /// What a push compares against and checks with (after [`Self::ensure_signer`]): a private
    /// repository's refs; a public one's public refs (P), and, when it has a members key, the
    /// pusher's member view and every members-only commit they decrypt.
    async fn push_view(&mut self) -> Result<PushView> {
        let conn = self.ensure_conn().await?;
        let svc = conn.service();
        if conn.repo.visibility == forge_core::rules::v2::Visibility::Private {
            let refs = svc.read_refs(&conn.repo).await?;
            return Ok(PushView {
                remote_refs: refs,
                ..PushView::default()
            });
        }
        let state = svc.git_state(&conn.repo).await?;
        let public = forge_core::refs::refs_view(&state, None);
        // A bogus high epoch can only shrink this added withheld set; accepting it here
        // cannot weaken the pre-existing members-only guard.
        let conversion = forge_core::private::convert::Conversion::of(
            true,
            &forge_core::keyring::config_stamps(&state.configs),
            |_| true,
        );
        let mut out = PushView {
            remote_refs: public.public.clone(),
            public: public.public,
            members_key: public.members_key,
            has_members_branch: public.members_only_updates > 0,
            withheld: forge_core::refs::withheld_new_oids(&state, conversion.as_ref()),
            owner: conn.repo.owner_id().to_owned(),
            ..PushView::default()
        };
        if !out.members_key {
            return Ok(out);
        }
        out.default_branch = svc
            .read_default_branch(&conn.repo)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| "main".to_owned());
        out.roles = svc.copy_roles(&conn.repo).await.ok();
        out.remote.clone_from(&self.remote);
        if let MembersKeys::Held(kr) = self.members_keys(true).await? {
            let ring = self.attach_branch_ring(&kr, &state, true).await?;
            let open = |k, d: &forge_core::platform::FetchedDocument| kr.open(k, d);
            let m = forge_core::refs::refs_view(&state, Some(&open))
                .members
                .expect("opened with a key");
            out.adopt_members(kr, ring, m);
            if self.in_clone {
                members::remember_public_tips(&out.public_tips());
            }
        } else if forge_core::refs::has_narrower_updates(&state) {
            // no members key, but branches with keys of their own may be shared with this signer
            // (a bot's members-only push access, phase 4E): those branches open and push
            let conn = self.conn.as_ref().expect("conn populated");
            if let Ok(kr) = conn.service().keyring(&conn.repo).await {
                if let Some(ring) = self
                    .attach_branch_ring(&kr, &state, false)
                    .await?
                    .filter(|r| !r.is_empty())
                {
                    let open = |k, d: &forge_core::platform::FetchedDocument| kr.open(k, d);
                    if let Some(m) = forge_core::refs::refs_view(&state, Some(&open)).members {
                        out.adopt_members(kr, Some(ring), m);
                    }
                }
            }
        }
        Ok(out)
    }

    /// The `list` / `list for-push` response lines: `<oid> <refname>` per resolved ref and,
    /// for a fetch, an `@refs/heads/<default> HEAD` symref.
    pub async fn list(&mut self, for_push: bool) -> Result<Vec<String>> {
        let public_repo =
            self.ensure_conn().await?.repo.visibility == forge_core::rules::v2::Visibility::Public;
        let refs = if public_repo {
            self.public_repo_refs(for_push).await?
        } else {
            let conn = self.conn.as_ref().expect("conn populated");
            conn.service().read_refs(&conn.repo).await?
        };
        let conn = self.conn.as_ref().expect("conn populated");
        let svc = conn.service();
        let default_branch = svc
            .read_default_branch(&conn.repo)
            .await?
            .unwrap_or_else(|| "main".to_string());
        // A fetch or clone of a public repository a maintainer marked as moved says where it
        // went (best effort, one small read); nothing is redirected.
        if !for_push {
            if let Ok(Some(id)) = svc.moved_to(&conn.repo).await {
                // A new repository that does not resolve is still a dash:// address (by id).
                let to = forge_core::resolve::resolve_id(&conn.client, &id)
                    .await
                    .map_or_else(|_| format!("dash://{id}"), |r| r.remote_url());
                eprintln!(
                    "{}",
                    moved_hint(&conn.repo.remote_url(), &to, self.remote.as_deref())
                );
            }
        }
        Ok(list_lines(&refs, &default_branch, for_push))
    }

    /// Serve a `fetch` batch: download the packs covering the wanted objects and index them
    /// into the local odb. Full clone indexes the self-contained packs directly; a
    /// `--filter` partial clone re-packs through a scratch repo and writes `.promisor`.
    pub async fn fetch(&mut self, wants: &[Want], options: &OptionState) -> Result<()> {
        // A clone's state is written by what writes refs into it, never by a `list` alone (it
        // may be `git ls-remote`): the pin, and the sealed-object ledger, created empty on a
        // clone or a fetch into a repository with no refs ([`crate::ledger`]).
        if self.in_clone {
            self.record_pin()?;
            crate::ledger::ensure_for_new_clone(options.cloning);
        }
        // a clone's first fetch of members-only or shared branches: the hook first, then what
        // its `list` put off (the members-only packs come before the rest, as in a later `list`)
        if let Some(first) = self.first_members_fetch.take() {
            if let Some(blocked) = members::hook_blocked() {
                return Err(blocked.into());
            }
            members::remember_public_tips(&first.public_tips);
            if let Some(given) = &first.shared {
                members::remember_shared_branches(given);
            }
            self.fetch_packs(&[], &OptionState::default(), true, true)
                .await?;
        }
        // every members-only commit the reader decrypts goes into the ledger even when nothing is
        // downloaded (the wanted commits may have arrived some other way)
        if let Some(m) = &self.members_fetch {
            members::record(&m.decryptable, &[])?;
            record_narrower(&m.narrower)?;
        }
        if let Some(sh) = &self.shared_fetch {
            members::record(&sh.heads, &[])?;
        }
        // The local git odb is the cache — never re-download objects git already has
        // (architecture §6). For a plain (non-filter) fetch, if every wanted object is
        // already present locally there is nothing to transfer. (A promisor fetch still
        // runs, since a present commit may need its filtered blobs materialized.) A members
        // fetch's `list` indexed the members-only packs already, and those hold a branch's own
        // objects only (their bases are the public tips, D22): a wanted members-only tip being
        // here says nothing of the public history under it, so the whole wanted history must be.
        let want_oids: Vec<String> = wants.iter().map(|w| w.oid.clone()).collect();
        if wants_already_local(wants, options)
            && (self.members_fetch.is_none() || !LocalRepo::history_has_gaps(&want_oids))
        {
            tracing::info!(
                wants = wants.len(),
                "all wanted objects already local; skipping fetch"
            );
            return Ok(());
        }
        // The record of packs already held is advisory: if the wanted history is still
        // incomplete after an incremental fetch (a gc pruned objects of a recorded pack, or
        // the record came from another clone), or the incremental pass failed, fetch every
        // pack.
        let incremental = self.fetch_packs(wants, options, true, false).await;
        let complete = incremental_fetch_complete(incremental.is_ok(), options, &want_oids, || {
            LocalRepo::history_has_gaps(&want_oids)
        });
        let report = if complete {
            incremental?
        } else {
            tracing::info!(
                error = ?incremental.err(),
                "the wanted history is incomplete after an incremental fetch; fetching every pack"
            );
            let full = self.fetch_packs(wants, options, false, false).await?;
            if full.members_packs
                && options.filter.is_none()
                && LocalRepo::history_has_gaps(&want_oids)
            {
                self.graft_unreadable_parents(&want_oids, &full.indexed);
            }
            full
        };
        // S4: the publication guard walks this history on every push; a fresh clone has no
        // commit-graph (`index-pack` writes none), so it gets one now.
        if options.cloning && options.filter.is_none() && report.members_packs {
            members::write_commit_graph(&want_oids);
        }
        Ok(())
    }

    /// The wanted history still has gaps after every pack was fetched, and the repository has
    /// members-only packs: a merge whose members-only parent this reader cannot open (a modified
    /// client merged a members-only branch into a public one; a conforming one never does,
    /// DESIGN §4.3). Graft each such commit to the parents this clone holds, inside `fetch` so
    /// git's connectivity check passes, and say so. Best effort: without it git's own check fails
    /// as before.
    fn graft_unreadable_parents(&self, want_oids: &[String], indexed: &[String]) {
        match members::graft_missing_parents(None, want_oids, indexed, self.remote.as_deref()) {
            Ok(grafted) if !grafted.is_empty() => {
                for m in &grafted {
                    eprintln!(
                        "dash: warning: commit {} merges a members-only branch this clone can't read; its history is cut there (history incomplete). A git server mirror or bundle can't serve it.",
                        progress::abbrev(m, 12)
                    );
                }
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, "could not graft over unreadable parents"),
        }
    }

    /// [`Self::fetch`]'s download: every stored git pack, or (`incremental`) only those not
    /// recorded as already held; `only_members`: the members-only packs alone (the `list` of a
    /// members-only fetch reads them first).
    // One pass, in order: choose, download, record, index; each step is its own function.
    #[allow(clippy::too_many_lines)]
    async fn fetch_packs(
        &mut self,
        wants: &[Want],
        options: &OptionState,
        incremental: bool,
        only_members: bool,
    ) -> Result<FetchReport> {
        let members_fetch = self.members_fetch.clone();
        let shared_fetch = self.shared_fetch.clone();
        let in_clone = self.in_clone;
        let shared_keys = shared_fetch.as_ref().map(|f| &f.keys);
        let conn = self.ensure_conn().await?;
        let svc = conn.service();

        let manifests = svc.read_pack_manifests(&conn.repo).await?;
        // what this clone holds is recorded only in a clone of this remote
        let git_dir = LocalRepo::git_dir().ok().filter(|_| in_clone);
        let have = git_dir
            .as_deref()
            .map(|d| crate::fetched::FetchedPacks::load(d, conn.repo.id()))
            .unwrap_or_default();
        let skip_held = incremental && options.filter.is_none();
        let members_kr = members_fetch.as_ref().map(|m| &m.keyring);
        let mut git_packs = packs_to_fetch(
            &manifests,
            skip_held.then_some(&have),
            members_kr.is_some(),
            shared_keys,
        );
        if only_members {
            git_packs.retain(|m| m.kind == u64::from(forge_core::pack::KIND_MEMBERS_GIT_PACK));
        }
        let want_oids: Vec<String> = wants.iter().map(|w| w.oid.clone()).collect();
        // A partial clone's lazy fetch of blobs the catalog places: only the packs that hold
        // them, and exactly those blobs (crate::catalog). Anything else reads every pack.
        let lazy = lazy_blob_packs(
            git_dir.as_deref(),
            conn.repo.id(),
            options,
            incremental,
            &git_packs,
            &want_oids,
        );
        if let Some(holding) = &lazy {
            tracing::info!(
                wants = want_oids.len(),
                packs = holding.len(),
                "lazy fetch: reading only the packs that hold the wanted blobs"
            );
            git_packs.retain(|m| holding.contains(&m.pack_hash));
        }
        let members_packs = manifests
            .iter()
            .any(|m| m.kind == u64::from(forge_core::pack::KIND_MEMBERS_GIT_PACK));
        if git_packs.is_empty() {
            return Ok(FetchReport {
                indexed: Vec::new(),
                members_packs,
            });
        }

        // Download + verify every pack (M1: whole-repo packs; the want-set is served by the
        // union of stored packs, and git dedups objects it already has). Every push adds a
        // pack, so this grows with the repo's push count; downloading them one at a time
        // took ~50 s for the nightly's 56-pack test repo, per fetch. (A partial clone's lazy
        // blob fetches read only the packs the catalog says hold them, `lazy` above.)
        // `buffered` keeps a bounded window in flight and preserves order.
        // Each pack comes from the first of its recorded copies that hash-verifies —
        // external URIs raced with the configured IPFS gateways — with Platform chunks as
        // the last resort.
        //
        // forge-v2: each uploader may hold its own copy of a pack. A pack is read from the
        // first copy that verifies, maintainers' copies first (FORGE_RULES_V2 reader rule).
        let svc = &svc;
        let repo = &conn.repo;
        // Membership only ranks copies (and picks whose recorded gateways are trusted); if it
        // cannot be read, fall back to time order rather than failing the clone (every copy
        // is still hash-verified).
        let (contract, roles) = futures::join!(svc.repo_contract(repo), svc.copy_roles(repo));
        let contract = &contract?;
        let roles = &roles.unwrap_or_else(|e| {
            tracing::warn!(error = %e, "could not read the member list; trying pack copies in time order");
            forge_core::repo::RoleMap::new()
        });
        let mut reader = svc.repo_reader(repo, &git_packs, roles).await;
        if let Some(cap) = crate::git::max_pack_input()? {
            reader = reader.with_max_body_bytes(cap);
        }
        let reader = &reader;
        // A repository made public (private-repos.md §18.2): its packs from the private era are
        // sealed, and only the keys its owner published open them. Such a pack is checked by
        // its first bytes and skipped without downloading it when none does. Any other public
        // repository reads as before.
        let converted = match svc.conversion(repo).await {
            Ok(Some(c)) => Some((c, svc.public_keys(repo).await)),
            Ok(None) => None,
            Err(e) => {
                tracing::warn!(error = %e, "could not read the repository's settings history; every pack is downloaded and judged whole");
                None
            }
        };
        let converted = converted.as_ref();
        let packs = group_by_hash(&git_packs);
        // QW4-014: a terminal sees the packs and bytes come in, as git's own progress does. One
        // line over every pack; a pack the rounds below skip leaves its total, so it ends at 100%.
        let meter = &fetch_meter(options, &packs);
        let pass = Pass {
            svc,
            repo,
            contract,
            roles,
            reader,
            converted,
            members: members_kr,
            shared: shared_keys,
            meter,
        };
        let claims = claims_for(incremental, &manifests, roles);
        let rounds = pass
            .download_rounds(&packs, &claims, |h| skip_held && have.contains(h))
            .await;
        // A failed download ends the line too, so the error starts on its own.
        meter.finish(rounds.is_ok());
        let fetched = rounds?;
        if fetched.len() < packs.len() {
            tracing::info!(
                skipped = packs.len() - fetched.len(),
                "not downloading packs a repack superseded: the superseding pack is here"
            );
        }
        // Packs a fallback copy served: say which recorded copy is down, and why, while the
        // others still hold the history (the survivability drill asserts these lines). A
        // warning, so `-q` does not hide it (git keeps warnings under -q too).
        let progress = Progress {
            enabled: true,
            ..Progress::new(options.verbosity)
        };
        for line in
            forge_core::storage::read::fallback_lines(&reader.take_fallbacks(), &repo.display())
        {
            progress.note(&line);
        }
        let indexed: Vec<[u8; 32]> = fetched
            .iter()
            .filter(|(_, g)| matches!(g, Got::Bytes { .. }))
            .map(|(h, _)| *h)
            .collect();
        let parent = parent_holding(&conn.client, svc, repo, &fetched).await;
        // members-only objects are recorded in the clone's ledger before they arrive
        if let Some(m) = &members_fetch {
            record_members_fetch(m, &git_packs, &fetched)?;
        }
        if let Some(sh) = &shared_fetch {
            let packs: Vec<[u8; 32]> = indexed
                .iter()
                .copied()
                .filter(|h| sh.keys.contains_key(h))
                .collect();
            members::record(&sh.heads, &packs)?;
        }
        let into = Indexing {
            want_oids: &want_oids,
            options,
            repo_ref: repo,
            total: packs.len(),
            parent: parent.as_deref(),
            exact: lazy.is_some(),
        };
        let done = index_fetched(fetched, &into)?;
        match (&options.filter, git_dir.as_deref()) {
            // Record the packs indexed whole (not a partial clone's filtered subset), so the
            // next fetch downloads only what is new.
            (None, Some(d)) => {
                let mut have = have;
                for h in indexed {
                    have.insert(h);
                }
                have.save(d, conn.repo.id());
            }
            // A partial clone records which blobs each pack it read holds, so a lazy fetch of
            // them reads only those packs.
            (Some(_), Some(d)) => {
                for (h, blobs) in &done.catalog {
                    crate::catalog::record(d, conn.repo.id(), *h, blobs);
                }
            }
            (_, None) => {}
        }
        Ok(FetchReport {
            indexed: done.shas,
            members_packs,
        })
    }

    /// Serve a `push` batch: fast-forward-check each refspec against the current remote
    /// state, upload one self-contained pack covering the accepted updates, write the
    /// `packManifest`, then a `refUpdate` per ref, and finally re-read refs to surface a
    /// lost concurrent race as a late non-fast-forward.
    pub async fn push(
        &mut self,
        specs: &[PushSpec],
        options: &OptionState,
    ) -> Result<Vec<PushOutcome>> {
        // `HEAD` is derived from the default branch, never stored: a push that names it
        // (`:HEAD`, `HEAD:HEAD`) writes nothing and is never charged.
        let (head, refs): (Vec<PushSpec>, Vec<PushSpec>) =
            specs.iter().cloned().partition(|s| is_head(&s.dst));
        let mut outcomes: Vec<PushOutcome> = head.into_iter().map(head_outcome).collect();
        let mut landed = false;
        if !refs.is_empty() {
            let pushed = Box::pin(self.push_refs(&refs, options)).await?;
            landed = pushed.iter().any(|o| matches!(o, PushOutcome::Ok(_)));
            outcomes.extend(pushed);
        }
        if std::mem::take(&mut self.reconcile_after_push) && !options.dry_run && landed {
            self.reconcile_share().await;
        }
        Ok(outcomes)
    }

    /// The pusher's synced storage for this push (`identity-synced-state.md` §7): `None` unless
    /// forge-user is registered here and this computer holds the identity's forge-user key. A
    /// read that fails leaves the push to this computer's settings, with a note.
    async fn synced_storage(&mut self) -> Option<forge_core::user_sync::repo::PushStorage> {
        use forge_core::user_sync::{key, platform::PlatformUserStore, repo, UserSync};
        let contract = self.target.v2.as_ref()?.user.clone()?;
        let network = self.target.network.key();
        self.ensure_signer().await.ok()?;
        let conn = self.conn.as_ref()?;
        let me = conn.identity().id();
        let key::LocalKey::Held(key) = key::load(&network, &me) else {
            return None;
        };
        let local = forge_core::storage::StorageProfiles::load().ok()?;
        let read = async {
            let store = PlatformUserStore::open(&conn.client, &contract, None).await?;
            let is_maintainer = conn.repo.owner_id() != me
                && repo::current_maintainers(&conn.client, &conn.repo)
                    .await?
                    .contains(&me);
            repo::push_storage(
                &UserSync::new(&key, &store),
                conn.repo.id(),
                conn.repo.owner_id(),
                is_maintainer,
                &local,
            )
            .await
        };
        match read.await {
            Ok(view) => {
                if let (Some(owner), true) = (&view.shared_by, view.policy_from_share) {
                    eprintln!(
                        "dash: using the storage {owner} shares with this repository's maintainers"
                    );
                }
                if let Some(why) = &view.share_skipped {
                    eprintln!(
                        "dash: note: the storage this repository's owner shares is not used: {why}"
                    );
                }
                if view.share_missing.as_deref().is_some_and(|state| {
                    forge_core::user_sync::local::note_once(&format!(
                        "{network}/no-share/{}/{state}",
                        conn.repo.id()
                    ))
                }) {
                    let shown = conn.repo.display();
                    let owner = shown.split('/').next().unwrap_or(conn.repo.owner_id());
                    eprintln!(
                        "dash: {}",
                        forge_core::user_sync::maintainer_no_share_line(owner, &shown)
                    );
                }
                Some(view)
            }
            Err(e) => {
                if Self::sync_moved(&conn.client, &contract, &key).await {
                    eprintln!(
                        "dash: note: using this computer's storage settings; {}",
                        forge_core::user_sync::rotate::ADD_KEY_NOTE
                    );
                } else {
                    eprintln!("dash: note: your synced storage settings were not read ({e}); using this computer's");
                }
                None
            }
        }
    }

    /// As the repository's owner, after a push: lend the storage the owner's synced policy for
    /// the repository names ([`forge_core::user_sync::ShareRule`]: never this clone's git config)
    /// to the current maintainers who have a forge-user key, and revoke anyone else
    /// (`identity-synced-state.md` §5). Writes only what changed; a failure is a note, never a
    /// failed push.
    async fn reconcile_share(&mut self) {
        use forge_core::user_sync::{key, platform::PlatformUserStore, repo, UserSync};
        let Some(contract) = self.target.v2.as_ref().and_then(|f| f.user.clone()) else {
            return;
        };
        let network = self.target.network.key();
        let Some(conn) = self.conn.as_ref() else {
            return;
        };
        let Some(signer) = conn.signer.as_ref() else {
            return;
        };
        let me = signer.identity.id();
        if conn.repo.owner_id() != me {
            return;
        }
        let key::LocalKey::Held(key) = key::load(&network, &me) else {
            return;
        };
        let run = async {
            let maintainers = repo::current_maintainers(&conn.client, &conn.repo).await?;
            let engine = forge_core::platform::WriteEngine::new(
                &conn.client,
                &signer.identity,
                signer.bridge.doc_op_key()?,
            )?;
            let store = PlatformUserStore::open(&conn.client, &contract, Some(&engine)).await?;
            UserSync::new(&key, &store)
                .reconcile_repo_by_rule(conn.repo.id(), &maintainers)
                .await
        };
        match run.await {
            Ok(done) => {
                let stop_line = forge_core::user_sync::stopped_line(&conn.repo.display(), &done);
                if let Some(line) = &stop_line {
                    eprintln!("dash: {line}");
                }
                let writes =
                    usize::from(done.share_written) + done.granted.len() + done.revoked.len();
                if writes > 0 {
                    let estimate = writes as u64 * forge_core::user_sync::WRITE_ESTIMATE_CREDITS;
                    eprintln!(
                        "dash: updated shared storage for maintainers (epoch {}, {writes} more Platform {}, estimated {} DASH{})",
                        done.epoch, members::plural(writes, "write", "writes"),
                        dash(estimate), forge_core::fiat::note_credits(estimate)
                    );
                }
                // The stop line already points to the rotation guide.
                for m in done.revoked.iter().filter(|_| stop_line.is_none()) {
                    eprintln!(
                        "dash: {m} lost access to this repository's shared storage; rotate the credentials they saw: {}",
                        forge_core::user_sync::ROTATE_GUIDE
                    );
                }
            }
            Err(e) => {
                if Self::sync_moved(&conn.client, &contract, &key).await {
                    eprintln!(
                        "dash: note: this repository's shared storage was not updated; {}",
                        forge_core::user_sync::rotate::ADD_KEY_NOTE
                    );
                } else {
                    eprintln!("dash: note: this repository's shared storage was not updated ({e})");
                }
            }
        }
    }

    /// Whether sync moved away from `key` to a new key (one identity read; `false` when it
    /// can't tell).
    async fn sync_moved(
        client: &forge_core::platform::PlatformClient,
        contract: &str,
        key: &forge_core::user_sync::SyncKey,
    ) -> bool {
        use forge_core::user_sync::{platform::PlatformUserStore, rotate};
        let Ok(store) = PlatformUserStore::open(client, contract, None).await else {
            return false;
        };
        matches!(
            rotate::standing(&store, key).await,
            Ok(rotate::KeyStanding::Moved)
        )
    }

    /// [`Self::push`] of real refs (no `HEAD`).
    // One push, in order: plan, store, refs, indexes, read-back; each step is its own function.
    #[allow(clippy::too_many_lines)]
    async fn push_refs(
        &mut self,
        specs: &[PushSpec],
        options: &OptionState,
    ) -> Result<Vec<PushOutcome>> {
        let git_dir = LocalRepo::git_dir()?;
        let dry_run = options.dry_run;
        // Resolve the storage policy before touching the network when this push stores
        // objects: a typo in dash.storage or a missing profile must fail the push before
        // anything is built or paid for. A delete-only push stores nothing, so a broken
        // storage.toml must not block it; its ref updates are paid for, so the cost guard's
        // settings still apply.
        let push_policy = if specs.iter().any(|s| !s.src.is_empty()) {
            let local = PushPolicy::load_for_push(self.remote.as_deref(), options);
            let has_user = self.target.v2.as_ref().is_some_and(|f| f.user.is_some());
            let sync_may_help = has_user && local.as_ref().map_or(true, |p| !p.storage_configured);
            let synced = if sync_may_help {
                self.synced_storage().await
            } else {
                None
            };
            let policy = match &synced {
                Some(view) => {
                    PushPolicy::load_for_push_with(self.remote.as_deref(), options, Some(view))
                }
                None => local,
            }
            .context("reading the storage policy (dash.storage / dash.replicas)")?;
            // Its writes are not part of the push's approved estimate: a push whose threshold is a
            // hard cap (`dash.confirm = refuse`) leaves shared storage to `dg collab` and to
            // pushes from a terminal.
            self.reconcile_after_push =
                has_user && policy.confirm != crate::policy::ConfirmMode::Refuse;
            policy
        } else {
            PushPolicy::guard_only(self.remote.as_deref()).context(
                "reading the cost guard's settings (dash.costWarnThreshold / dash.confirm)",
            )?
        };
        self.ensure_signer().await?;
        if !dry_run {
            self.record_pin()?;
        }
        let view = self.push_view().await?;
        let conn = self.conn.as_ref().expect("conn populated");
        // How the repo is named in fixes the user may paste into `dg`: `owner/name`.
        let repo_label = conn.repo.display();
        let svc = conn.service();
        let public_repo = conn.repo.visibility == forge_core::rules::v2::Visibility::Public;
        let remote_refs = view.remote_refs.clone();

        // Fail fast when this identity is not a member. Consensus is the authority —
        // `refUpdate`, `chunk` and `packManifest` are all `ownerRefersTo`-gated on a
        // `maintainer`/`writer` document, so a non-member's push cannot land regardless
        // (40120). But without this check the helper builds a pack and broadcasts chunk
        // transitions that consensus rejects, surfacing a raw platform error. That error is
        // the first thing a would-be contributor sees, and it teaches them nothing; this is
        // the moment to point them at `dg collab` or a fork instead.
        //
        // `DASH_FORGE_SKIP_WRITE_PRECHECK=1` skips the check, so a caller that needs to see
        // what consensus itself does with an unauthorized push (the e2e ACL scenarios) can.
        let mut refused = Vec::new();
        let kept;
        let specs = if !dry_run && !specs.is_empty() && !skip_write_precheck() {
            (refused, kept) = precheck(conn, &svc, specs, options).await;
            if kept.is_empty() {
                return Ok(refused);
            }
            &kept[..]
        } else {
            specs
        };
        // A bot pushes only under its push grants (phase 4E): the grant each ref is written
        // under, and the refs none covers refused (E814), before anything is built.
        let bot_kept;
        let (svc, specs, bot) = match bot_plan(conn, &svc, &view, specs).await? {
            None => (svc, specs, false),
            Some(plan) => {
                if let Some(e) = &plan.error {
                    e.eprint("dash: ");
                    let mut event = e.to_json();
                    event["event"] = serde_json::json!("error");
                    progress::report(&event);
                }
                bot_kept = specs
                    .iter()
                    .filter(|s| !plan.refused.iter().any(|(d, _)| *d == s.dst))
                    .cloned()
                    .collect::<Vec<_>>();
                refused.extend(
                    plan.refused
                        .into_iter()
                        .map(|(dst, wire)| PushOutcome::Error(dst, wire)),
                );
                if bot_kept.is_empty() {
                    return Ok(refused);
                }
                (
                    svc.as_bot(std::sync::Arc::new(plan.push)),
                    &bot_kept[..],
                    true,
                )
            }
        };

        let mut planned = plan_pushes(specs, &remote_refs, options);
        let mut new_branches = BTreeMap::new();
        // Members-only branches (DESIGN §4.3): each ref's audience (D12), then the publication
        // guard over the whole batch (D21), before anything is built, signed or stored.
        if public_repo {
            new_branches = decide_audiences(&mut planned, &view, &repo_label, options)?;
            guard_push(&mut planned, &view, &new_branches, options)?;
            // the first members-only branch a clone holds needs the pre-push hook, as a fetch
            // of one does; and only a clone of this remote pushes one
            if !dry_run && planned.iter().any(|p| p.reject.is_none() && p.sealed()) {
                let (blocked, why) = if self.in_clone {
                    (
                        members::hook_blocked(),
                        "members-only branch: the pre-push hook isn't in place",
                    )
                } else {
                    (
                        Some(members::not_a_clone(&self.url_shown())),
                        "members-only branch: push it from a clone of this repository",
                    )
                };
                if let Some(e) = blocked {
                    say_refusal(&e);
                    for p in planned
                        .iter_mut()
                        .filter(|p| p.reject.is_none() && p.sealed())
                    {
                        p.reject = Some(why.into());
                    }
                }
            }
        } else {
            // a private repository has other members: members-only commits of a public one are
            // not copied into it unpublished
            guard_private_push(&mut planned, &remote_refs, options)?;
        }
        if planned.iter().all(|p| p.reject.is_some()) {
            refused.extend(finalize_outcomes(planned, &remote_refs, dry_run));
            return Ok(refused);
        }
        // Narrower branches (phase 3F): their letters first (a new branch's key, an audience that
        // changed since the last letter), then the keys this push seals under, read again. The
        // letters are paid for before the cost guard weighs the rest (its refusal says so).
        let mut letters_written = false;
        let ring = if public_repo
            && !dry_run
            && planned.iter().any(|p| p.reject.is_none() && p.narrower())
        {
            prepare_narrower(
                conn,
                &svc,
                &mut planned,
                &view,
                &new_branches,
                &mut letters_written,
            )
            .await
        } else {
            view.ring.clone()
        };
        // The members key members-only refs are sealed under, read now (§5.3).
        let (lane, fresh_keys) = if public_repo && !dry_run && planned.iter().any(Planned::members)
        {
            match svc.members_lane(&conn.repo).await {
                Ok((lane, kr)) => {
                    // the reload replaced the cached keyring: it opens narrower branches too
                    if let Some(r) = &ring {
                        kr.set_branch_ring(std::sync::Arc::clone(r));
                    }
                    (Some(lane), Some(kr))
                }
                Err(e) => {
                    match &e {
                        forge_core::Error::User(u) => u.eprint("dash: "),
                        other => eprintln!("dash: error: {other}"),
                    }
                    for p in planned
                        .iter_mut()
                        .filter(|p| p.members() && p.reject.is_none())
                    {
                        p.reject =
                            Some("members-only branch: the members key isn't available".into());
                    }
                    (None, None)
                }
            }
        } else {
            (None, None)
        };
        // Before anything is built, signed or stored: a public push publishes for good.
        if public_repo {
            check_secrets(conn, &mut planned, &view.public, options).await;
        }
        let progress = Progress::new(options.verbosity);
        let balance_before = conn.identity().balance();
        // A merge that settles a diverged ref writes one update per head it contains.
        let ref_updates: usize = planned
            .iter()
            .filter(|p| p.reject.is_none())
            .map(Planned::writes)
            .sum();
        let mut est_credits = push_fees::estimate_ref_updates(ref_updates as u64);
        let accepted = planned.iter().any(|p| p.reject.is_none());

        // Build + upload the packs covering all accepted, non-delete updates: one public pack
        // whose delta bases are public tips only, then one members-only pack per members-only
        // branch (D22).
        let want_tips: Vec<String> = planned
            .iter()
            .filter(|p| p.reject.is_none())
            .filter_map(|p| p.new_oid.clone())
            .collect();
        let public_want: Vec<String> = planned
            .iter()
            .filter(|p| p.reject.is_none() && !p.sealed())
            .filter_map(|p| p.new_oid.clone())
            .collect();
        // A public pack's bases are P, the public tips this clone holds (S4: a members-only base
        // can leak into a public pack); a private repository's are every remote tip.
        let have_bases: Vec<String> = view
            .public
            .iter()
            .chain(if public_repo {
                &[][..]
            } else {
                &remote_refs[..]
            })
            .filter_map(|(_, s)| tip_oid(s))
            .filter(|oid| LocalRepo::object_exists(oid))
            .collect();
        let members_jobs = members_pack_jobs(&planned, &have_bases);
        let mut sealed_cache = None;
        let mut pending_index = None;
        let mut history_paid = HistoryTarget::None;
        let mut stored: Option<StoredWith> = None;
        // Computed before anything is priced, so the push's estimate and cost guard include it.
        // a bot writes no history index (kinds 3 and 5 are not among a bot's pack kinds)
        let history = if !want_tips.is_empty() && !bot && (dry_run || publishes_browse_index()) {
            prepare_push_history(&svc, &conn.repo, &planned, &git_dir, progress).await
        } else {
            None
        };
        // Every push that writes a ref has a context: its ref updates are paid for and guarded
        // with the rest of it, deletes and ref-only pushes too.
        let ctx = accepted.then(|| PushContext {
            svc: &svc,
            repo: &conn.repo,
            repo_label,
            refs: planned
                .iter()
                .filter(|p| p.reject.is_none())
                .map(|p| progress::short_ref(&p.spec.dst))
                .collect(),
            ref_updates,
            git_dir: &git_dir,
            policy: &push_policy,
            progress,
            dry_run,
            identity: conn.identity().id(),
            sealed: std::cell::RefCell::default(),
            members_sealed: std::cell::RefCell::default(),
            history_cost: std::cell::Cell::new(history.as_ref().map(|h| h.prepared.cost())),
            history_fallback: history
                .as_ref()
                .and_then(|h| h.prepared.fallback())
                .map(PreparedHistory::cost),
            history_on_fallback: std::cell::Cell::new(false),
            approved: std::cell::Cell::new(0),
            letters_written,
            stored_a_pack: std::cell::Cell::new(false),
            funds: Funds::new(
                &conn.client,
                conn.signer
                    .as_ref()
                    .expect("the push path loads the signer first"),
                &self.target.network,
            ),
        });
        if let Some(ctx) = &ctx {
            // Every pack is built and priced first, then the cost guard weighs the whole push
            // (packs, ref updates, indexes) once, then the packs are stored. Any error here —
            // the guard refusing, the policy's N not met, a manifest write failing — returns
            // before a single ref update is written, so no ref can point at history the policy
            // did not store. A dry run builds the packs and prints the plan, then stops.
            let public = if public_want.is_empty() {
                PublicPack::None
            } else {
                prepare_push_pack(ctx, &public_want, &have_bases).await?
            };
            let mut members = Vec::new();
            for job in &members_jobs {
                let audience = planned
                    .iter()
                    .find(|p| p.reject.is_none() && p.spec.dst == job.ref_name)
                    .map(|p| p.audience.clone());
                let pack_key = match &audience {
                    Some(Audience::Narrower(_)) => PackSealer::Branch(
                        ring.as_deref().and_then(|r| r.write_keys(&job.ref_name)),
                    ),
                    _ => PackSealer::Members(lane.as_ref()),
                };
                if let Some(m) = prepare_members_pack(ctx, pack_key, job).await? {
                    members.push((m, audience));
                }
            }
            let mut members_packs = Vec::new();
            let mut narrower_packs: BTreeMap<String, Vec<[u8; 32]>> = BTreeMap::new();
            if !dry_run {
                let packs: Vec<&MembersPack<'_>> = members.iter().map(|(m, _)| m).collect();
                let approved = approve_push(ctx, &public, &packs).await?;
                if let Some(up) = store_push_pack(ctx, public, &approved).await? {
                    pending_index = up.index;
                    history_paid = up.history;
                }
                for (m, audience) in members {
                    let hash = store_members_pack(ctx, m).await?;
                    match audience {
                        Some(Audience::Narrower(token)) => {
                            narrower_packs.entry(token).or_default().push(hash);
                        }
                        _ => members_packs.push(hash),
                    }
                }
                est_credits = ctx.approved.get();
            }
            sealed_cache = ctx.sealed.take();
            // The members-only tips this push publishes to members, recorded before any ref
            // names them (D21: the clone's ledger lists every members-only commit it pushed);
            // a narrower branch's under its own ledger token.
            let members_tips: Vec<String> = planned
                .iter()
                .filter(|p| p.reject.is_none() && p.members())
                .filter_map(|p| p.new_oid.clone())
                .collect();
            if !dry_run {
                members::record(&members_tips, &members_packs)?;
                for p in planned.iter().filter(|p| p.reject.is_none()) {
                    if let Audience::Narrower(token) = &p.audience {
                        let audience = ledger_audience(token)?;
                        let packs = narrower_packs.remove(token).unwrap_or_default();
                        members::record_as(&audience, p.new_oid.as_slice(), &packs)?;
                    }
                }
            }
            // Test affordance, compiled only with `--features test-hooks`: stop after the
            // manifest landed and before any ref is written — the state a push interrupted
            // between the two leaves behind. e2e/cli/storage-byo.sh uses it to exercise
            // the re-push-of-an-already-recorded-pack path.
            #[cfg(feature = "test-hooks")]
            if !dry_run && std::env::var_os("DASH_FORGE_FAIL_BEFORE_REFS").is_some() {
                if pending_index.is_some() {
                    index_skipped(ctx, &reindex_skip("the push stopped before its refs"));
                }
                bail!("simulated interruption after the manifest, before the refs (DASH_FORGE_FAIL_BEFORE_REFS)");
            }
        }

        // Apply ref updates for accepted specs, then publish the browse index.
        if !dry_run {
            let refs = write_ref_updates(
                &svc,
                &conn.repo,
                &mut planned,
                progress,
                lane.as_ref(),
                ring.as_deref(),
            )
            .await;
            if refs.is_ok() {
                forget_sealed(sealed_cache.as_deref());
                for p in ctx.iter().flat_map(|c| c.members_sealed.take()) {
                    forget_sealed(Some(&p));
                }
            }
            stored = publish_index_after_refs(ctx.as_ref(), pending_index).await;
            refs?;
        }

        let first_branch = !remote_refs
            .iter()
            .any(|(n, st)| n.starts_with("refs/heads/") && tip_oid(st).is_some());
        // Post-push re-read: a same-prevOid race lost to a concurrent pusher surfaces here
        // as a divergence → report a late non-fast-forward rather than a silent orphan.
        // Platform reads are eventually consistent, so a re-read *immediately* after the
        // write can lag (not yet reflect our update). Poll until every accepted ref shows
        // its pushed tip (convergence) or the retries are exhausted — the write itself has
        // already landed idempotently; this only decides what status we report to git.
        let final_refs = if dry_run {
            remote_refs
        } else {
            // the keys read for the push (`members_lane` left the ones it sealed under cached)
            let members = fresh_keys.is_some() || view.keyring.is_some();
            read_refs_until_converged(conn, &planned, members).await?
        };
        if let (Some(ctx), Some(history)) = (ctx.as_ref(), history) {
            // The guard took the fallback delta over a due full index: publish what was paid for.
            let history = if ctx.history_on_fallback.get() {
                let branch = history.branch;
                history
                    .prepared
                    .into_fallback()
                    .map(|prepared| PushHistory { prepared, branch })
            } else {
                Some(history)
            };
            if let Some(history) = history {
                publish_history_after_refs(ctx, history, history_paid, stored, &final_refs).await;
            }
        }
        // The branches that moved: the PRs following them get a head update (review-parity
        // R14), a members-only branch's members-only PRs a sealed one (`pr_sync`, which never
        // gives a public PR a members-only commit). Read before `finalize_outcomes` consumes the
        // plan. A members-only branch's move is also where runner bots will get its key letter.
        let moved = moved_branches(&planned, &final_refs);
        let members_moved: Vec<(String, String)> = moved
            .iter()
            .filter(|m| {
                planned
                    .iter()
                    .any(|p| p.spec.dst == m.ref_name && p.members())
            })
            .map(|m| (m.ref_name.clone(), m.oid.clone()))
            .collect();
        let public_moved = public_branches(&planned, &moved);
        if !dry_run && !members_moved.is_empty() {
            if let Some(kr) = fresh_keys.as_ref().or(view.keyring.as_ref()) {
                self.letter_runner_bots(kr, &members_moved, progress).await;
            }
        }
        let outcomes = finalize_outcomes(planned, &final_refs, dry_run);
        if !dry_run && !moved.is_empty() {
            self.sync_prs(&moved, progress).await;
        }
        let reporting = progress.enabled || progress::reporting();
        if reporting && !dry_run && outcomes.iter().any(|o| matches!(o, PushOutcome::Ok(_))) {
            self.report_done(progress, balance_before, est_credits)
                .await;
            if first_branch && !moved.is_empty() {
                self.note_unborn_default(progress, &public_moved, &moved)
                    .await;
            }
        }
        refused.extend(outcomes);
        Ok(refused)
    }

    /// Hand each members-only branch this push moved (`moved`: full name, new tip) to every
    /// runner bot whose access says it runs checks on members-only branches (DESIGN §4.9,
    /// `private-repos.md` §22.4): a `branch` key letter of the branch as it is now, written by
    /// [`forge_core::collab::v2::Collab::letter_ci_bots`]. A branch whose push the repository does
    /// not show yet is tried once more a few seconds later. Never fails the push (its refs already
    /// landed; `dg branch share` hands a branch on by hand) and never holds it up for more than
    /// [`CI_LETTERS_TIMEOUT`].
    async fn letter_runner_bots(
        &self,
        kr: &std::sync::Arc<forge_core::keyring::Keyring>,
        moved: &[(String, String)],
        progress: Progress,
    ) {
        let conn = self.conn.as_ref().expect("connected");
        let Some(s) = &conn.signer else {
            return;
        };
        let Ok(cwd) = std::env::current_dir() else {
            return;
        };
        let collab = forge_core::collab::v2::Collab::new(&conn.client, &s.identity, &s.bridge);
        let say = |line: &str| eprintln!("dash: {line}");
        let work = async {
            let mut done = collab
                .letter_ci_bots(&conn.repo, kr, &cwd, moved, &say)
                .await;
            if !done.lagging.is_empty() {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                let again = collab
                    .letter_ci_bots(&conn.repo, kr, &cwd, &done.lagging, &say)
                    .await;
                done.written.extend(again.written);
                done.failed.extend(again.failed);
                done.failed.extend(again.lagging.into_iter().map(|(b, _)| {
                    (
                        Some(b),
                        None,
                        "the repository didn't show this push yet".to_owned(),
                    )
                }));
            }
            done
        };
        let Ok(done) = tokio::time::timeout(CI_LETTERS_TIMEOUT, work).await else {
            eprintln!(
                "dash: warning: sharing the pushed members-only branches with the runner bots took too long and was stopped; `dg branch share` hands a branch on by hand"
            );
            return;
        };
        for l in &done.written {
            let line = format!(
                "dash: {} shared with runner bot {} for its checks, as of this push",
                members::short(&l.branch),
                l.bot
            );
            if progress.enabled {
                progress.emit(
                    &line,
                    &serde_json::json!({ "event": "ciLetter", "ref": l.branch, "bot": l.bot, "letter": l.letter, "head": l.head }),
                );
            } else {
                eprintln!("{line}");
            }
        }
        for (branch, bot, why) in &done.failed {
            let what = branch.as_deref().map_or_else(
                || "the pushed members-only branches".to_owned(),
                |b| members::short(b).to_owned(),
            );
            let to = bot.as_deref().map_or_else(
                || "the runner bots".to_owned(),
                |b| format!("runner bot {b}"),
            );
            eprintln!(
                "dash: warning: {what} couldn't be shared with {to} for its checks ({why}); `dg branch share` hands a branch on by hand"
            );
        }
    }

    /// Post the head updates of the PRs following `moved` ([`crate::pr_sync`]). Never fails
    /// the push: its refs already landed.
    async fn sync_prs(&self, moved: &[crate::pr_sync::Moved], progress: Progress) {
        let conn = self.conn.as_ref().expect("connected");
        let Some(s) = &conn.signer else {
            return;
        };
        let enabled = match crate::pr_sync::auto_sync_enabled(self.remote.as_deref()) {
            Ok(e) => e,
            Err(e) => {
                progress.note(&format!("{e}; not updating pull requests"));
                return;
            }
        };
        let collab = forge_core::collab::v2::Collab::new(&conn.client, &s.identity, &s.bridge);
        // A private repository's PRs are sealed and found by keyed hashes, not the plain
        // `sourceRef` index this lookup uses: `dg pr sync` moves their heads.
        if conn.repo.visibility == forge_core::rules::v2::Visibility::Private {
            return;
        }
        let outcomes =
            crate::pr_sync::sync_after_push(&collab, &conn.repo, moved, enabled, progress).await;
        for o in &outcomes {
            if let crate::pr_sync::Outcome::Synced {
                repo,
                number,
                event,
            } = o
            {
                progress.emit(
                    &format!("dash: PR #{number} in {repo} now follows this push ({event})"),
                    &serde_json::json!({ "event": "prSync", "repo": repo, "pr": number, "eventId": event }),
                );
                progress::report(
                    &serde_json::json!({ "event": "prSync", "repo": repo, "pr": number, "eventId": event }),
                );
            }
        }
    }

    /// The first push of a repository went to another branch than its default one (`git init`
    /// starts on `master`, a repository on `main`): say so while it is easy to change.
    async fn note_unborn_default(
        &self,
        progress: Progress,
        pushed: &[(String, String)],
        moved: &[crate::pr_sync::Moved],
    ) {
        let conn = self.conn.as_ref().expect("connected");
        let Ok(Some(default)) = conn.service().read_default_branch(&conn.repo).await else {
            return;
        };
        // pushed, though for members only
        let full = format!("refs/heads/{default}");
        if moved.iter().any(|m| m.ref_name == full) {
            return;
        }
        if let Some(note) =
            unborn_default_note(&default, pushed, &conn.repo, self.remote.as_deref())
        {
            progress.note(&note);
        }
    }

    /// The summary line with actuals: the balance change is what this push cost (≈: other
    /// spends by the same identity in the same seconds would be counted too). A balance
    /// that has not moved yet (read-after-write lag) is reported as the estimate, not as a
    /// free push. Only called when progress is shown or a report file is set, so a quiet
    /// push skips the read.
    async fn report_done(&self, progress: Progress, balance_before: u64, est_credits: u64) {
        let conn = self.conn.as_ref().expect("connected");
        let after = conn.client.get_balance(&conn.identity().id()).await.ok();
        let charge = match after.map(|a| balance_before.saturating_sub(a)) {
            Some(c) if c > 0 => Charge::Measured(c),
            _ => Charge::Estimated(est_credits),
        };
        let (text, event) = progress::done_line(
            charge,
            after,
            self.network(),
            conn.repo.owner_id(),
            conn.repo.name(),
            conn.repo.visibility,
        );
        progress.emit(&text, &event);
        progress::report(&event);
    }
}

/// What was pushed (source, destination) to the refs of `moved` that everyone can see: a
/// members-only branch's name is told to no one.
fn public_branches(planned: &[Planned], moved: &[crate::pr_sync::Moved]) -> Vec<(String, String)> {
    planned
        .iter()
        .filter(|p| !p.sealed() && moved.iter().any(|m| m.ref_name == p.spec.dst))
        .map(|p| (p.spec.src.clone(), p.spec.dst.clone()))
        .collect()
}

/// The note of a first push whose branches (`pushed`, as (source, destination) full names) leave
/// the default branch without a commit; `None` when it got one, or no branch was pushed.
fn unborn_default_note(
    default: &str,
    pushed: &[(String, String)],
    repo: &forge_core::scope::RepoRef,
    remote: Option<&str>,
) -> Option<String> {
    let mut branches = pushed
        .iter()
        .filter_map(|(src, dst)| Some((src, dst.strip_prefix("refs/heads/")?)));
    if branches.clone().any(|(_, b)| b == default) {
        return None;
    }
    let (from, first) = branches.next()?;
    let quoted = crate::secret_scan::shell_word;
    // full names: a tag may share the branch's, and a source that is no branch says no kind
    let refspec = format!("{}:refs/heads/{}", quoted(from), quoted(default));
    let to = remote
        .filter(|r| !r.is_empty() && !r.contains("://"))
        .map_or_else(|| repo.remote_url(), quoted);
    let repo = repo.display();
    let first = &crate::secret_scan::shell_word(first);
    let default = &crate::secret_scan::shell_word(default);
    Some(format!(
        "you pushed {first}, but this repository's default branch is {default}, which has no commits yet: make {first} the default with `dg repo edit {repo} --default-branch {first}`, or push to {default} with `git push {to} {refspec}`"
    ))
}

/// Re-read refs, retrying briefly until every accepted non-delete spec resolves to its pushed
/// tip (tolerating read-after-write lag), or the retry budget is spent.
async fn read_refs_until_converged(
    conn: &Conn,
    planned: &[Planned],
    members: bool,
) -> Result<Vec<(String, RefState)>> {
    const MAX_ATTEMPTS: usize = 6;
    let svc = conn.service();
    // with the members key, refs are read back through the member view (members-only branches
    // included), with the keys this push read
    let read = || async {
        let view = if members {
            svc.read_members_refs(&conn.repo).await?
        } else {
            None
        };
        Ok::<_, anyhow::Error>(match view {
            Some(m) => m.refs.into_iter().map(|r| (r.name, r.state)).collect(),
            None => svc.read_refs(&conn.repo).await?,
        })
    };
    // `None` = a delete, converged once the ref reads as gone. Deletes wait too: a node
    // that has not applied the delete yet would otherwise make a landed delete read as
    // "did not take effect" (the nightly's 03 scenario hit exactly that).
    let expected: Vec<(&str, Option<&str>)> = planned
        .iter()
        .filter(|p| p.reject.is_none())
        .map(|p| (p.spec.dst.as_str(), p.new_oid.as_deref()))
        .collect();

    let mut last = read().await?;
    for attempt in 1..=MAX_ATTEMPTS {
        let converged = expected.iter().all(|(dst, want)| {
            let state = last.iter().find(|(n, _)| n == dst).map(|(_, s)| s);
            match want {
                Some(oid) => {
                    matches!(state, Some(RefState::Resolved { oid: got, .. }) if got == oid)
                }
                None => matches!(state, None | Some(RefState::Unborn)),
            }
        });
        if converged || expected.is_empty() {
            break;
        }
        if attempt < MAX_ATTEMPTS {
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            last = read().await?;
        }
    }
    Ok(last)
}

/// The accepted, non-delete updates of `planned` that `final_refs` shows landed.
fn moved_branches(
    planned: &[Planned],
    final_refs: &[(String, RefState)],
) -> Vec<crate::pr_sync::Moved> {
    planned
        .iter()
        .filter(|p| p.reject.is_none())
        .filter_map(|p| {
            let oid = p.new_oid.clone()?;
            let landed = final_refs.iter().any(|(n, st)| {
                n == &p.spec.dst && matches!(st, RefState::Resolved { oid: got, .. } if *got == oid)
            });
            landed.then(|| crate::pr_sync::Moved {
                ref_name: p.spec.dst.clone(),
                oid,
            })
        })
        .collect()
}

/// Record, before they are indexed, what a members-only fetch brings: every members-only commit
/// the reader decrypts and the members-only packs among `fetched`, each under the audience whose
/// key opened it (DESIGN D21; a crash after this leaves a record of more, never less).
fn record_members_fetch(
    m: &MembersFetch,
    git_packs: &[forge_core::repo::PackManifestInfo],
    fetched: &[([u8; 32], Got)],
) -> Result<()> {
    let members_kind = u64::from(forge_core::pack::KIND_MEMBERS_GIT_PACK);
    let mut sealed = Vec::new();
    let mut narrower: BTreeMap<&str, Vec<[u8; 32]>> = BTreeMap::new();
    for (hash, got) in fetched {
        let Got::Bytes {
            narrower: token, ..
        } = got
        else {
            continue;
        };
        if !git_packs
            .iter()
            .any(|g| g.pack_hash == *hash && g.kind == members_kind)
        {
            continue;
        }
        match token {
            Some(token) => narrower.entry(token).or_default().push(*hash),
            None => sealed.push(*hash),
        }
    }
    members::record(&m.decryptable, &sealed)?;
    for (token, packs) in narrower {
        members::record_as(&ledger_audience(token)?, &[], &packs)?;
    }
    Ok(())
}

/// What one fetch pass did ([`Helper::fetch_packs`]).
struct FetchReport {
    /// The packs it indexed into the local odb, by git's pack name.
    indexed: Vec<String>,
    /// The repository has members-only packs (kind 64), whether or not this reader opens them.
    members_packs: bool,
}

/// The packs of one fetch, grouped by hash ([`group_by_hash`]).
type PackGroups<'a> = [&'a ([u8; 32], Vec<&'a forge_core::repo::PackManifestInfo>)];

/// What every download of one fetch shares ([`Helper::fetch_packs`]).
struct Pass<'a> {
    svc: &'a RepoService<'a>,
    repo: &'a RepoRef,
    contract: &'a forge_core::platform::LoadedContract,
    roles: &'a forge_core::repo::RoleMap,
    reader: &'a forge_core::storage::read::PackReader,
    converted: Option<&'a Converted>,
    /// The reader's members key, when members-only packs (kind 64) are fetched.
    members: Option<&'a std::sync::Arc<forge_core::keyring::Keyring>>,
    /// The file keys of the members-only packs shared with a reader without the members key.
    shared: Option<&'a BTreeMap<[u8; 32], zeroize::Zeroizing<[u8; 32]>>>,
    /// The fetch's one progress line, over every round.
    meter: &'a progress::FetchMeter,
}

/// A repository made public: its conversion and the published keys this reader holds
/// ([`fetch_one`]).
type Converted = (
    forge_core::private::convert::Conversion,
    Option<std::sync::Arc<forge_core::keyring::Keyring>>,
);

impl Pass<'_> {
    /// Q5-B15: download `packs` in rounds. A pack a current member's repack superseded is
    /// downloaded only when no superseding pack arrived or is `held`. Its objects are in that
    /// pack, so reading it too only costs bytes, and warnings about copies nobody needs. Each
    /// round downloads the packs no pack still to download supersedes (the newest repack
    /// first), then drops what the arrivals cover, and takes them off the progress line. With
    /// no `claims` (the full pass, [`claims_for`]) that is one round of every pack.
    async fn download_rounds(
        &self,
        packs: &[([u8; 32], Vec<&forge_core::repo::PackManifestInfo>)],
        claims: &BTreeMap<[u8; 32], BTreeSet<[u8; 32]>>,
        held: impl Fn(&[u8; 32]) -> bool,
    ) -> Result<Vec<([u8; 32], Got)>> {
        let mut fetched: Vec<([u8; 32], Got)> = Vec::new();
        let mut pending: Vec<_> = packs.iter().collect();
        loop {
            let arrived: BTreeSet<[u8; 32]> = fetched
                .iter()
                .filter(|(_, g)| matches!(g, Got::Bytes { .. }))
                .map(|(h, _)| *h)
                .collect();
            let covered = covered_packs(claims, |h| arrived.contains(h) || held(h));
            let (skipped, left): (Vec<_>, Vec<_>) =
                pending.into_iter().partition(|(h, _)| covered.contains(h));
            for (_, copies) in skipped {
                self.meter.skip(copies.first().map_or(0, |m| m.size_bytes));
            }
            if left.is_empty() {
                return Ok(fetched);
            }
            let hashes: Vec<[u8; 32]> = left.iter().map(|(h, _)| *h).collect();
            let now = round_now(&hashes, claims);
            let (round, rest): (Vec<_>, Vec<_>) =
                left.into_iter().partition(|(h, _)| now.contains(h));
            fetched.extend(self.download(&round).await?);
            pending = rest;
        }
    }

    /// Download `packs` ([`fetch_one`] each, a bounded window in flight, in order), advancing
    /// the fetch's progress line ([`Self::meter`]; the caller finishes it).
    async fn download(&self, packs: &PackGroups<'_>) -> Result<Vec<([u8; 32], Got)>> {
        if packs.is_empty() {
            return Ok(Vec::new());
        }
        let Self {
            svc,
            repo,
            contract,
            roles,
            reader,
            converted,
            members,
            shared,
            meter,
        } = *self;
        let fetched = stream::iter(packs.iter().map(|(h, copies)| async move {
            let key = shared.and_then(|k| k.get(h)).map(|k| &**k);
            let got = fetch_one(
                svc, repo, contract, copies, roles, reader, h, converted, members, key,
            )
            .await;
            // Only a pack that arrived adds bytes; one set aside counts as done.
            let arrived = matches!(&got, Ok((_, Got::Bytes { .. })));
            meter.advance(if arrived {
                copies.first().map_or(0, |m| m.size_bytes)
            } else {
                0
            });
            got
        }))
        .buffered(PACK_DOWNLOAD_WINDOW)
        .try_collect();
        with_ticks(meter, fetched).await
    }
}

/// The supersede claims a fetch pass honours ([`superseded_by`]; the rounds use
/// [`covered_packs`] and [`round_now`]): none on the full pass, which reads every pack (the
/// fallback when a consolidation turned out incomplete).
fn claims_for(
    incremental: bool,
    manifests: &[forge_core::repo::PackManifestInfo],
    roles: &forge_core::repo::RoleMap,
) -> BTreeMap<[u8; 32], BTreeSet<[u8; 32]>> {
    if incremental {
        superseded_by(manifests, roles)
    } else {
        BTreeMap::new()
    }
}

/// A members-only pack `h` (hex `hash`) opened with the file key it was shared with: its bytes,
/// or, when the key does not open it, the pack set aside as without a key.
fn open_shared_pack(
    sealed: &[u8],
    size_bytes: u64,
    key: &[u8; 32],
    h: &[u8; 32],
    hash: &str,
) -> forge_core::repo::ArtifactRead {
    match forge_core::private::pack::open_with_file_key(sealed, size_bytes, key) {
        Ok(b) => forge_core::repo::ArtifactRead::Bytes(b),
        Err(e) => {
            tracing::warn!(pack = %hash, error = %e, "a shared pack did not open with the key it was shared with");
            let epoch = match forge_core::private::sniff(sealed) {
                forge_core::private::Head::Sealed { epoch } => epoch,
                _ => 0,
            };
            forge_core::repo::ArtifactRead::Skipped(forge_core::repo::Skipped {
                pack: *h,
                why: forge_core::private::convert::SkipReason::NoKey { epoch },
            })
        }
    }
}

/// Decide from a kind-64 pack's header whether this reader has its key. The header is only an
/// exclusion hint: a selected pack still passes its ciphertext hash and the existing authenticated
/// opener. Plaintext and unknown formats never become git data through this path.
fn unreadable_members_pack(
    head: &[u8],
    kr: &forge_core::keyring::Keyring,
) -> Option<forge_core::repo::SkipReason> {
    use forge_core::private::{branch_key, Head};
    use forge_core::repo::SkipReason;
    match forge_core::private::sniff(head) {
        Head::OtherVersion(branch_key::PACK_VERSION) => {
            let has_key = branch_key::sniff_kcv(head)
                .zip(kr.branch_ring())
                .is_some_and(|(kcv, r)| r.branch_of_kcv(kcv).is_some());
            (!has_key).then_some(SkipReason::OtherFormat {
                version: branch_key::PACK_VERSION,
            })
        }
        Head::Sealed { epoch } => kr
            .epoch_keys(epoch)
            .is_none()
            .then_some(SkipReason::NoKey { epoch }),
        Head::OtherVersion(version) => Some(SkipReason::OtherFormat { version }),
        Head::Plain | Head::Short => Some(SkipReason::OtherFormat { version: 0 }),
    }
}

/// One pack of a fetch ([`Helper::fetch_packs`]): the bytes of the first of its `copies` that
/// verifies (opened, when sealed), or why it was set aside. `converted`: the facts of a
/// repository made public and the keys this reader holds for it, which can skip a sealed pack
/// before it is downloaded. `shared_key`: the file key of a members-only pack shared with a
/// reader who does not hold the members key (`private-repos.md` §20.2).
#[allow(clippy::too_many_arguments)]
async fn fetch_one(
    svc: &RepoService<'_>,
    repo: &RepoRef,
    contract: &forge_core::platform::LoadedContract,
    copies: &[&forge_core::repo::PackManifestInfo],
    roles: &forge_core::repo::RoleMap,
    reader: &forge_core::storage::read::PackReader,
    h: &[u8; 32],
    converted: Option<&Converted>,
    members: Option<&std::sync::Arc<forge_core::keyring::Keyring>>,
    shared_key: Option<&[u8; 32]>,
) -> Result<([u8; 32], Got)> {
    let hash = hex::encode(h);
    // a members-only pack (kind 64) opens with the reader's own members key; every other pack of
    // a public repository only with keys its owner published (`open_or_skip`)
    let all_members = copies
        .iter()
        .all(|m| m.kind == u64::from(forge_core::pack::KIND_MEMBERS_GIT_PACK));
    // A per-tip share is bound to this exact ciphertext hash. Use that key alone for its pack,
    // even when the reader also has an unrelated branch ring; never try a different key on failure.
    let shared_key = shared_key.filter(|_| all_members);
    let members_kr = members.filter(|_| all_members && shared_key.is_none());
    if let Some(kr) = members_kr.filter(|kr| kr.resolution().keys.is_empty()) {
        if let Some(why) = svc
            .pack_head(repo, contract, copies, reader)
            .await
            .and_then(|head| unreadable_members_pack(&head, kr))
        {
            return Ok((
                *h,
                Got::Skipped(forge_core::repo::Skipped { pack: *h, why }),
            ));
        }
    }
    if let Some((conversion, keys)) = converted {
        if let Some(s) = svc
            .skip_before_download(repo, contract, copies, reader, conversion, keys.as_deref())
            .await
        {
            tracing::info!(pack = %hash, why = ?s.why, "a sealed pack this reader holds no key for; not downloaded");
            return Ok((*h, Got::Skipped(s)));
        }
    }
    let got = match svc
        .fetch_best_copy_or_mirror(repo, contract, copies, roles, reader)
        .await
    {
        // A private repository's copy verified by its (ciphertext) hash; open it.
        // A key error is not a dead mirror: the bytes are here and verified, and no
        // other copy of the same hash would open differently. It fails the fetch with
        // its own code (E307/E309/E509). Only content hidden by the late-content rule
        // (E510, a removed member's upload) is skipped like an unreachable pack.
        Ok((sealed, m)) => {
            let got = PackMeta::for_bytes(&sealed).pack_hash;
            if !got.eq_ignore_ascii_case(&hash) {
                bail!(
                    "pack integrity check failed: expected {}…, got {}…",
                    progress::abbrev(&hash, 16),
                    progress::abbrev(&got, 16)
                );
            }
            let opened = match (members_kr, shared_key) {
                (Some(kr), _) => {
                    svc.open_members_pack_with_audience(repo, kr, copies, m.size_bytes, sealed)
                        .await
                }
                // a shared pack opens with its own file key alone; a key that does not open it
                // (a bad share) sets the pack aside, and the branch is left out with a warning
                (None, Some(key)) => {
                    Ok((open_shared_pack(&sealed, m.size_bytes, key, h, &hash), None))
                }
                (None, None) => svc
                    .open_or_skip(repo, copies, m.size_bytes, sealed)
                    .await
                    .map(|read| (read, None)),
            };
            match opened {
                Ok((forge_core::repo::ArtifactRead::Bytes(b), narrower)) => Ok((b, narrower)),
                // sealed under a key this reader does not hold (a repository made public), or a
                // header this client does not open: set aside, never fatal by itself
                Ok((forge_core::repo::ArtifactRead::Skipped(s), _)) => {
                    tracing::info!(pack = %hash, why = ?s.why, "a sealed pack this reader cannot open; continuing without it");
                    return Ok((*h, Got::Skipped(s)));
                }
                Err(forge_core::Error::User(u)) if u.code == codes::LATE_CONTENT => {
                    tracing::info!(pack = %hash, "{u}; continuing without it");
                    return Ok((*h, Got::Hidden(*u)));
                }
                Err(e) => {
                    return Err(anyhow::Error::from(e)
                        .context(format!("opening pack {}…", progress::abbrev(&hash, 12))));
                }
            }
        }
        Err(e) => Err(e),
    };
    // A pack is required when a CURRENT MEMBER recorded it on Platform: on forge-v2
    // anyone who was a writer can post a manifest, so a stranger's chunkless
    // `storage = 0` copy must not turn an unreadable pack into a failed clone (it is
    // set aside below, and fails the fetch with E503 only if the history needs it). A
    // bot's copy counts as a stranger's (review-rev41 M-4).
    let on_chain = copies
        .iter()
        .any(|m| m.storage == 0 && forge_core::repo::trusted_member(roles, &m.owner_id));
    let (bytes, narrower) = match got {
        Ok(opened) => opened,
        Err(e) if on_chain => {
            return Err(anyhow::Error::from(e)
                .context(format!("downloading pack {}…", progress::abbrev(&hash, 12))));
        }
        // An external-only pack whose copies are down, rate-limited or absent is set
        // aside rather than failing the fetch at once: it may not be needed (it only
        // holds a deleted branch, or a repack superseded it and the consolidated
        // pack arrived, forge-v2 §4). Once the rest is indexed the wanted history is
        // checked, and a gap fails the fetch with E503 naming these packs
        // ([`packs_unreadable`]) instead of git's "did not send all necessary
        // objects". Every candidate is bounded (size-scaled deadline + idle
        // timeout), so this cannot hang.
        Err(e) => {
            tracing::info!(pack = %hash, copies = copies.len(), error = %e, "external pack unobtainable; continuing without it");
            return Ok((
                *h,
                Got::Unreadable(Unreadable {
                    hash,
                    error: e.to_string(),
                }),
            ));
        }
    };
    Ok((*h, Got::Bytes { bytes, narrower }))
}

/// `work`, redrawing `meter` every [`progress::FETCH_REDRAW`] while it runs (a single large
/// pack read from Platform finishes no pack for minutes).
async fn with_ticks<T>(
    meter: &progress::FetchMeter,
    work: impl std::future::Future<Output = T>,
) -> T {
    if !meter.enabled() {
        return work.await;
    }
    let ticks = async {
        loop {
            tokio::time::sleep(progress::FETCH_REDRAW).await;
            meter.tick();
        }
    };
    tokio::select! {
        out = work => out,
        () = ticks => unreachable!("the ticker never ends"),
    }
}

/// The fetch's progress meter ([`progress::FetchMeter`]) over `packs`: drawn when git asked for
/// progress (a terminal), not under `-q` or in JSON mode.
fn fetch_meter(
    options: &OptionState,
    packs: &[([u8; 32], Vec<&forge_core::repo::PackManifestInfo>)],
) -> progress::FetchMeter {
    let shown = Progress::new(options.verbosity);
    progress::FetchMeter::new(
        options.progress && shown.enabled && !shown.json,
        packs.len(),
        packs
            .iter()
            .map(|(_, c)| c.first().map_or(0, |m| m.size_bytes))
            .sum(),
    )
}

/// When some of `fetched` were unreadable, `repo` is a fork, and every unreadable pack is one of
/// its parent's too: the parent, as `owner/name` (its maintainers are the ones who can restore
/// them, QW4-062). `None` otherwise, or on any read failure: the plain E503 advice stands.
async fn parent_holding(
    client: &PlatformClient,
    svc: &RepoService<'_>,
    repo: &RepoRef,
    fetched: &[([u8; 32], Got)],
) -> Option<String> {
    let hashes: Vec<[u8; 32]> = fetched
        .iter()
        .filter(|(_, g)| matches!(g, Got::Unreadable(_)))
        .map(|(h, _)| *h)
        .collect();
    if hashes.is_empty() {
        return None;
    }
    let parent_id = forge_core::resolve::fork_parent(client, repo)
        .await
        .ok()??;
    let parent = forge_core::resolve::resolve_id(client, &parent_id)
        .await
        .ok()?;
    let theirs: BTreeSet<[u8; 32]> = svc
        .read_pack_manifests(&parent)
        .await
        .ok()?
        .iter()
        .map(|m| m.pack_hash)
        .collect();
    hashes
        .iter()
        .all(|h| theirs.contains(h))
        .then(|| parent.display())
}

/// One pack's outcome in a fetch.
enum Got {
    /// Downloaded, verified and (for a private repo) opened.
    Bytes {
        bytes: Vec<u8>,
        /// The narrower branch whose key authenticated this pack, when applicable.
        narrower: Option<String>,
    },
    /// No copy could be read.
    Unreadable(Unreadable),
    /// Hidden by the late-content rule (E510), with the reason. Normally no ref needs it; if
    /// one does, the fetch fails with [`hidden_packs_needed`].
    Hidden(UserError),
    /// Sealed under a key this reader does not hold, or in a format it does not open
    /// (`private-repos.md` §3.2, §18.2). Normally no ref needs it; if one does, the fetch fails
    /// with that pack's E307.
    Skipped(forge_core::repo::Skipped),
}

/// A pack none of whose external copies could be read.
struct Unreadable {
    hash: String,
    error: String,
}

/// What [`index_fetched`] needs besides the packs.
struct Indexing<'a> {
    want_oids: &'a [String],
    options: &'a OptionState,
    repo_ref: &'a RepoRef,
    /// How many packs the fetch chose (for E503's wording).
    total: usize,
    /// The repository a fork's missing packs may be in (E503's hint).
    parent: Option<&'a str>,
    /// A partial clone's lazy fetch of catalogued blobs ([`crate::catalog::cover`]): pack
    /// exactly the wants, no walk.
    exact: bool,
}

/// What [`index_fetched`] did.
struct IndexReport {
    /// The packs it indexed into the local odb, by git's pack name.
    shas: Vec<String>,
    /// A partial clone's: the blobs of each downloaded pack, by stored hash ([`crate::catalog`]).
    catalog: Vec<([u8; 32], Vec<String>)>,
}

/// Index a fetch's downloaded packs into the local odb (for a `--filter` partial clone:
/// through a scratch repo that applies the filter, then as a promisor pack). When packs were
/// set aside and the wanted history is incomplete without them, fail before git's own
/// connectivity check says only "did not send all necessary objects": E503
/// ([`packs_unreadable`]) when any was unreadable, else E510 ([`hidden_packs_needed`]) when
/// only packs the late-content rule hides are missing.
fn index_fetched(fetched: Vec<([u8; 32], Got)>, into: &Indexing<'_>) -> Result<IndexReport> {
    let Indexing {
        want_oids,
        options,
        repo_ref,
        total,
        parent,
        exact,
    } = *into;
    let display = repo_ref.display();
    let repo = display.as_str();
    let mut downloaded = Vec::new();
    let mut unreadable = Vec::new();
    let mut hidden = Vec::new();
    let mut skipped = Vec::new();
    for (hash, got) in fetched {
        match got {
            Got::Bytes { bytes, .. } => downloaded.push((hash, bytes)),
            Got::Unreadable(u) => unreadable.push(u),
            Got::Hidden(u) => hidden.push(u),
            Got::Skipped(s) => skipped.push(s),
        }
    }
    let set_aside = !unreadable.is_empty() || !hidden.is_empty() || !skipped.is_empty();
    // A gap with unreadable packs is E503 (restoring a copy may fix it); with only hidden
    // ones it is E510: the history needs content the late-content rule withholds; with only
    // skipped ones, E307: it needs a key this reader does not hold.
    let incomplete = || -> anyhow::Error {
        if unreadable.is_empty() && hidden.is_empty() {
            return skipped_packs_needed(repo_ref, options.cloning, &skipped).into();
        }
        if unreadable.is_empty() {
            return hidden_packs_needed(repo, options.cloning, &hidden).into();
        }
        let e503 = packs_unreadable(repo, options.cloning, &unreadable, total, parent);
        match hidden.len() {
            0 => e503.into(),
            n => e503
                .note(format!(
                    "{n} more {} hidden by the late-content rule (E510); restoring copies will not bring those back",
                    if n == 1 { "pack is" } else { "packs are" }
                ))
                .into(),
        }
    };
    // `.gitmodules` blobs a pack's trees name but a later pack holds: checked once all are in.
    let mut unchecked = Vec::new();
    if let Some(filter) = options.filter.as_deref() {
        let scratch = ScratchRepo::init()?;
        let mut catalog = Vec::with_capacity(downloaded.len());
        for (hash, bytes) in &downloaded {
            let indexed = scratch.index_pack(bytes)?;
            unchecked.extend(indexed.unchecked);
            // Without a catalog entry a later lazy fetch only reads more packs.
            match scratch.blobs_of(&indexed.sha) {
                Ok(blobs) => catalog.push((*hash, blobs)),
                Err(e) => tracing::warn!(error = %e, "could not list a pack's blobs"),
            }
        }
        scratch.check_blobs(&unchecked)?;
        if want_oids.is_empty() {
            return Ok(IndexReport {
                shas: Vec::new(),
                catalog,
            });
        }
        let filtered = if exact {
            scratch.pack_exact(want_oids)
        } else {
            scratch.pack_filtered(want_oids, Some(filter))
        };
        let filtered = match filtered {
            Ok(f) => f,
            Err(e) if blames_set_aside_packs(set_aside, &e) => {
                tracing::debug!(error = %e, "filtered repack failed");
                return Err(incomplete());
            }
            Err(e) => return Err(e),
        };
        let sha = LocalRepo::index_pack(&filtered)?.sha;
        LocalRepo::write_promisor_marker(&sha)?;
        tracing::info!(filter, pack = %sha, "indexed filtered promisor pack");
        return Ok(IndexReport {
            shas: vec![sha],
            catalog,
        });
    }
    let mut shas = Vec::with_capacity(downloaded.len());
    for (_, bytes) in &downloaded {
        let indexed = LocalRepo::index_pack(bytes)?;
        tracing::info!(pack = %indexed.sha, "indexed pack into local odb");
        unchecked.extend(indexed.unchecked);
        shas.push(indexed.sha);
    }
    LocalRepo::check_blobs(&unchecked)?;
    if set_aside && !want_oids.is_empty() && LocalRepo::history_has_gaps(want_oids) {
        return Err(incomplete());
    }
    Ok(IndexReport {
        shas,
        catalog: Vec::new(),
    })
}

/// Whether a failed filtered repack is explained by the packs this fetch set aside: only when
/// some were (`set_aside`) and git says the walk hit a missing object. Any other failure
/// keeps its own error rather than being reported as E503/E510.
fn blames_set_aside_packs(set_aside: bool, e: &anyhow::Error) -> bool {
    set_aside && names_missing_object(&format!("{e:#}"))
}

/// E510: the wanted history needs objects only packs hidden by the late-content rule hold
/// (a removed member's upload under an old key, or a pack sealed under an earlier use of an
/// epoch number). No copy would help: the rule withholds them from every reader.
fn hidden_packs_needed(repo: &str, cloning: bool, hidden: &[UserError]) -> UserError {
    let what = if cloning { "clone" } else { "fetch" };
    let n = hidden.len();
    // `message: cause`, as UserError displays itself.
    let first = hidden.first().map_or_else(String::new, ToString::to_string);
    let cause = match n {
        0 | 1 => first,
        2 => format!("{first}; and 1 more such pack"),
        n => format!("{first}; and {} more such packs", n - 1),
    };
    // Two kinds (private-repos.md §8.2, §8.1 step 7). A removed member's late upload opens
    // again as soon as its uploader is a current member (the member exception). A pack
    // sealed under an earlier use of an epoch number opens for nobody: its key is gone.
    let earlier_use = hidden
        .iter()
        .all(|u| u.message.contains("earlier use of key epoch"));
    let err = UserError::new(
        codes::LATE_CONTENT,
        format!(
            "{what} incomplete: {n} {} hidden by the late-content rule",
            if n == 1 { "pack" } else { "packs" }
        ),
    )
    .cause(cause);
    let err = if earlier_use {
        err.fix("a member whose clone has these commits can push the branch again: it is stored under the current key")
    } else {
        err.fix(format!(
            "a maintainer can re-add the uploader (`dg collab add {repo} <identity id> --role writer`): a current member's uploads are readable again"
        ))
        .fix("a member whose clone has these commits can push the branch again")
    };
    err.fix(format!(
        "a maintainer can move the ref back to history every member can read; `dg repo keys status {repo}` shows the epochs"
    ))
    .note("the content is hidden from every reader, not deleted; no other copy would open it")
}

/// E307: the wanted history needs objects only `skipped` packs hold, sealed under keys this
/// reader does not hold (a repository made public, `private-repos.md` §18.2) or in a format it
/// does not open.
fn skipped_packs_needed(
    repo: &RepoRef,
    cloning: bool,
    skipped: &[forge_core::repo::Skipped],
) -> UserError {
    let what = if cloning { "clone" } else { "fetch" };
    let Some(first) = skipped.first().map(|s| match s.why {
        forge_core::repo::SkipReason::OtherFormat {
            version: forge_core::private::branch_key::PACK_VERSION,
        } => UserError::new(
            codes::NOT_A_KEY_HOLDER,
            "no key for this branch has been shared with you",
        )
        .fix("ask the branch's maintainer to share its branch key with your identity"),
        _ => s.error(repo),
    }) else {
        return UserError::new(codes::NOT_A_KEY_HOLDER, format!("{what} incomplete"));
    };
    let n = skipped.len();
    UserError::new(
        codes::NOT_A_KEY_HOLDER,
        format!("{what} incomplete: the history you asked for needs packs your keys don't open"),
    )
    .cause(first.to_string())
    .fix(first.fix.first().cloned().unwrap_or_default())
    .note(format!(
        "{n} {} left out; every other pack was read",
        if n == 1 { "pack was" } else { "packs were" }
    ))
}

/// E503: the wanted history needs objects from `unreadable` packs (of `total`), which a clone
/// or fetch could not read from any copy.
///
/// `parent`: the repository is a fork and these are its parent's packs (`owner/name`): its
/// maintainers restore them, from a clone of the parent, rather than "the pusher" of the fork
/// (QW4-062).
fn packs_unreadable(
    repo: &str,
    cloning: bool,
    unreadable: &[Unreadable],
    total: usize,
    parent: Option<&str>,
) -> UserError {
    const SHOWN: usize = 3;
    let what = if cloning { "clone" } else { "fetch" };
    let mut cause: Vec<String> = unreadable
        .iter()
        .take(SHOWN)
        .map(|u| {
            format!(
                "pack {}…: {}",
                progress::abbrev(&u.hash, 12),
                brief(&u.error)
            )
        })
        .collect();
    if unreadable.len() > SHOWN {
        cause.push(format!("and {} more", unreadable.len() - SHOWN));
    }
    // The catalogue's wording (docs/design/ux-dx-spec.md §7.3 example 6): "clone
    // incomplete: 2 packs unreadable". The pack total goes in the cause.
    let n = unreadable.len();
    let err = UserError::new(
        codes::PACKS_UNREADABLE,
        format!(
            "{what} incomplete: {n} {} unreadable",
            if n == 1 { "pack" } else { "packs" }
        ),
    );
    // Every copy the pusher recorded is one no reader follows (plain http, this machine, a
    // private network, a bucket without a profile here): no gateway or retry helps, the copy
    // has to be put somewhere readable (QW2-078). The places are said once for all the packs.
    if let Some(places) = unfollowed_places(unreadable) {
        let mut recorded = if places.is_empty() {
            "their manifests record no address".to_string()
        } else {
            format!("they are recorded only at {}", places.join("; "))
        };
        if let Some(mirrors) = mirrors_tried(unreadable) {
            recorded = format!("{recorded} ({mirrors})");
        }
        // `dg reseed --from-local` re-uploads only to addresses already recorded, so it cannot
        // help here: a repack records a new copy (docs/errors.md#e503).
        let fix = match parent {
            Some(p) => {
                let fork_name = repo.rsplit('/').next().unwrap_or(repo);
                format!(
                    "{repo} is a fork, and these packs came from its parent {p}, whose pusher recorded them only at an address other computers do not read from. A fork keeps the copies its parent had when it was made: ask {p}'s maintainers to record them at a public https address (`dg repack {p} --profile <profile>`), then clone {p}, or fork it again (`dg repo fork {p} --name <new name>`; `--name {fork_name}` again records a repack's new pack in this fork)"
                )
            }
            None => format!(
                "the pusher recorded their packs only at an address other computers do not read from: a member whose computer reads them can record them again at a public https address, `dg repack {repo} --profile <profile>` (`dg storage add <name> … --public-url https://…` adds one)"
            ),
        };
        return err
            .cause(format!(
                "{n} of the repository's {total} packs: {}: {recorded}",
                forge_core::storage::read::NO_FOLLOWED_COPY
            ))
            .fix(fix)
            .fix("if that host or bucket is your own storage, add a storage profile for it (`dg storage add`, with its public_url) and run it again");
    }
    err.cause(format!(
        "{n} of the repository's {total} packs: {}",
        cause.join("; ")
    ))
    .fix(format!(
        "ask a member who has the objects to run `dg reseed {repo} --from-local` inside their clone"
    ))
    .fix("if you know another IPFS gateway with the pack, add it to `[read] ipfs_gateways` in storage.toml and retry")
    .fix(format!("`dg storage status {repo}` shows which recorded copies answer"))
}

/// What the unreadable packs' reads say of the pack mirrors (`pack mirrors tried: host (why), …`
/// or `pack mirrors not checked: why`), each clause once; `None` when no read got as far as the
/// mirrors. A clause holds no `; ` or ` — ` (`with_mirror_clause` removes them), so it ends at
/// the next one.
fn mirrors_tried(unreadable: &[Unreadable]) -> Option<String> {
    use forge_core::storage::read::MIRRORS_CLAUSE;
    let marker = format!("; {MIRRORS_CLAUSE}");
    let mut clauses: Vec<String> = Vec::new();
    for u in unreadable {
        let Some((_, rest)) = u.error.split_once(&marker) else {
            continue;
        };
        let clause = format!("{MIRRORS_CLAUSE}{rest}");
        let end = [clause.find("; "), clause.find(" — ")]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or(clause.len());
        let clause = clause[..end].to_string();
        if !clauses.contains(&clause) {
            clauses.push(clause);
        }
    }
    (!clauses.is_empty()).then(|| clauses.join("; "))
}

/// When no pack had a copy this computer follows, the places their manifests record (each
/// once, in order); `None` when any pack failed some other way.
fn unfollowed_places(unreadable: &[Unreadable]) -> Option<Vec<String>> {
    const ONLY: &str = "its manifest records only ";
    let mut places: Vec<String> = Vec::new();
    for u in unreadable {
        if !u
            .error
            .contains(forge_core::storage::read::NO_FOLLOWED_COPY)
        {
            return None;
        }
        let listed = u.error.split_once(ONLY).map_or("", |(_, rest)| rest);
        for place in listed
            .split("; ")
            // The mirrors clause a read adds is not a place the manifest records.
            .filter(|p| !p.is_empty() && !p.starts_with(forge_core::storage::read::MIRRORS_CLAUSE))
        {
            if !places.iter().any(|p| p == place) {
                places.push(place.to_string());
            }
        }
    }
    (!unreadable.is_empty()).then_some(places)
}

/// The reader's "no external copy verified" text, short enough for one cause line: each
/// copy's URL cut to its host (the full URLs are in `dg storage status`), without the
/// generic `io error:` / `GET request failed:` layers or the gateway hint (a fix line says
/// it).
fn brief(error: &str) -> String {
    // The mirrors clause a read appends (`; pack mirrors …`) is kept whole: only the reasons
    // before it, and its own tail, are cut at a ` — ` hint, so a reason that holds one (an S3
    // credential hint) does not take the clause with it.
    let marker = format!("; {}", forge_core::storage::read::MIRRORS_CLAUSE);
    let (head, clause) = match error.split_once(&marker) {
        Some((head, rest)) => (head, Some(rest)),
        None => (error, None),
    };
    let cut = |t: &str| t.split(" — ").next().unwrap_or(t).to_string();
    let mut text = cut(head);
    if let Some(rest) = clause {
        text = format!("{text}{marker}{}", cut(rest));
    }
    let text = text
        .replace("io error: ", "")
        .replace("GET request failed: ", "");
    text.split(' ')
        .map(|word| match word.split_once("://") {
            // `https://host/path…:` → `host:`
            Some((_, rest)) => {
                let colon = if word.ends_with(':') { ":" } else { "" };
                let host = rest.split(['/', '?', '#']).next().unwrap_or(rest);
                format!("{}{colon}", host.trim_end_matches(':'))
            }
            None => word.to_string(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Whether an incremental fetch left the local odb holding the whole wanted history. Checking
/// only that the wanted TIPS exist is not enough: a gc may have pruned objects of a pack the
/// record says is held, and a newer pack deltas against them (review M-4). So a plain fetch
/// with wants runs git's connectivity walk (`has_gaps`); a failed pass is never complete.
fn incremental_fetch_complete(
    ok: bool,
    options: &OptionState,
    want_oids: &[String],
    has_gaps: impl FnOnce() -> bool,
) -> bool {
    ok && (options.filter.is_some() || want_oids.is_empty() || !has_gaps())
}

/// Whether a plain (unfiltered) fetch has nothing to do: every wanted object is already in
/// the local odb. A promisor fetch always runs (a present commit may need its filtered blobs).
fn wants_already_local(wants: &[Want], options: &OptionState) -> bool {
    options.filter.is_none()
        && !wants.is_empty()
        && wants.iter().all(|w| LocalRepo::object_exists(&w.oid))
}

/// A partial clone's lazy fetch of blobs [`crate::catalog`] places: the packs, of `git_packs`,
/// that hold them, so only those are downloaded and exactly the wants packed. `None`, read every
/// pack, for any other fetch: outside a clone, unfiltered, the full pass, nothing wanted (the
/// members-only pass of a `list`), or a want no catalogued pack holds (a commit or tree, or a
/// blob of a pack no filtered fetch read yet).
fn lazy_blob_packs(
    git_dir: Option<&std::path::Path>,
    repo_id: &str,
    options: &OptionState,
    incremental: bool,
    git_packs: &[forge_core::repo::PackManifestInfo],
    want_oids: &[String],
) -> Option<Vec<[u8; 32]>> {
    let git_dir =
        git_dir.filter(|_| incremental && options.filter.is_some() && !want_oids.is_empty())?;
    let catalog = crate::catalog::load(git_dir, repo_id, git_packs.iter().map(|m| m.pack_hash));
    crate::catalog::cover(&catalog, want_oids)
}

/// The git packs a fetch downloads: every stored kind-0 pack (and, for a reader holding the
/// members key, every members-only kind-64 pack), less those `held` records.
///
/// Incremental fetch: a pack this clone already indexed whole (an earlier full fetch) or
/// pushed itself is not downloaded again; its objects are in the local odb. Every push stores
/// a new pack, so this turns "download every pack" into "download the new ones". A partial
/// clone (`--filter`) indexes a filtered subset, never a whole pack, so it passes no `held`.
fn packs_to_fetch(
    manifests: &[forge_core::repo::PackManifestInfo],
    held: Option<&crate::fetched::FetchedPacks>,
    members: bool,
    shared: Option<&BTreeMap<[u8; 32], zeroize::Zeroizing<[u8; 32]>>>,
) -> Vec<forge_core::repo::PackManifestInfo> {
    let members_kind = u64::from(forge_core::pack::KIND_MEMBERS_GIT_PACK);
    let git_packs: Vec<_> = manifests
        .iter()
        .filter(|m| {
            m.kind == u64::from(KIND_GIT_PACK)
                || (m.kind == members_kind
                    && (members || shared.is_some_and(|k| k.contains_key(&m.pack_hash))))
        })
        .cloned()
        .collect();
    if git_packs.is_empty() {
        // Nothing stored: an empty repo. git tolerates a fetch that delivers no objects as
        // long as the wants were not real (they cannot be, with no packs).
        tracing::warn!("no git packs stored for repo; delivering nothing");
        return git_packs;
    }
    let total = group_by_hash(&git_packs).len();
    let wanted: Vec<_> = git_packs
        .into_iter()
        .filter(|m| held.is_none_or(|h| !h.contains(&m.pack_hash)))
        .collect();
    tracing::info!(
        new = group_by_hash(&wanted).len(),
        total,
        "downloading the packs not already local"
    );
    wanted
}

/// Write the `refUpdate` of every accepted spec. Each one is reported (`dash: updated …` / a
/// `refUpdate` event) the moment it lands, even when another fails: a failure (a ref's
/// write, the read-back) must not hide what is already on chain (D-601). When some refs
/// landed and others did not, the ones that did not are rejected in `planned`, so the push
/// goes on to its read-back, reports each ref to git and syncs the PRs of the refs that
/// moved; when none landed, the first failure is the push's error.
///
/// A new ref that only fits because this push deletes a ref it collides with (`feature`
/// deleted, `feature/x` created) is written after that deletion landed, and refused when it
/// did not: written together, a failed deletion would leave both refs live. So when a push
/// has such a ref, its deletions are written first, on their own.
async fn write_ref_updates(
    svc: &RepoService<'_>,
    repo: &RepoRef,
    planned: &mut [Planned],
    progress: Progress,
    lane: Option<&forge_core::private::Lane>,
    ring: Option<&forge_core::private::branch_key::BranchRing>,
) -> Result<()> {
    let accepted: Vec<usize> = (0..planned.len())
        .filter(|&i| planned[i].reject.is_none())
        .collect();
    let gated = gated_creations(planned, &accepted);
    let w = Writer {
        svc,
        repo,
        progress,
        lane,
        ring,
    };
    if gated.is_empty() {
        return w.batch(planned, &accepted, false).await;
    }
    let (deletions, rest): (Vec<usize>, Vec<usize>) = accepted
        .iter()
        .partition(|&&i| planned[i].new_oid.is_none());
    // Deletions that all failed reject the new refs that waited on them; the push's other
    // refs are still written, and it fails as a whole only when none of them lands either.
    let mut failed = None;
    if let Err(e) = w.batch(planned, &deletions, false).await {
        for &d in &deletions {
            planned[d].reject = Some(format!("ref update failed: {e:#}"));
        }
        failed = Some(e);
    }
    for (i, needs) in gated {
        if let Some(&d) = needs.iter().find(|&&d| planned[d].reject.is_some()) {
            planned[i].reject = Some(format!(
                "not written: deleting {} failed, and git cannot hold both names",
                planned[d].spec.dst
            ));
        }
    }
    let rest: Vec<usize> = rest
        .into_iter()
        .filter(|&i| planned[i].reject.is_none())
        .collect();
    match (rest.is_empty(), failed) {
        (true, None) => Ok(()),
        (true, Some(e)) => Err(e),
        (false, failed) => w.batch(planned, &rest, failed.is_none()).await,
    }
}

/// Each accepted new ref (`planned[i]`) that collides with refs this push deletes, with those
/// deletions: it may be written only once they all landed.
fn gated_creations(planned: &[Planned], accepted: &[usize]) -> Vec<(usize, Vec<usize>)> {
    use forge_core::rules::ref_collision::ref_collision;
    let deletions: Vec<usize> = accepted
        .iter()
        .copied()
        .filter(|&d| planned[d].new_oid.is_none())
        .collect();
    accepted
        .iter()
        .copied()
        .filter(|&i| planned[i].new_oid.is_some() && planned[i].prev_oid.is_none())
        .filter_map(|i| {
            let dst = planned[i].spec.dst.as_str();
            let needs: Vec<usize> = deletions
                .iter()
                .copied()
                .filter(|&d| ref_collision([planned[d].spec.dst.as_str()], dst).is_some())
                .collect();
            (!needs.is_empty()).then_some((i, needs))
        })
        .collect()
}

/// What writing a push's ref updates needs: the service, the repository, the progress line and,
/// for members-only refs, the members key to seal them under.
#[derive(Clone, Copy)]
struct Writer<'a> {
    svc: &'a RepoService<'a>,
    repo: &'a RepoRef,
    progress: Progress,
    lane: Option<&'a forge_core::private::Lane>,
    ring: Option<&'a forge_core::private::branch_key::BranchRing>,
}

impl Writer<'_> {
    /// Write `planned[accepted[..]]` in one batch and settle it ([`settle_ref_writes`]): the
    /// public refs as plaintext updates, the members-only ones sealed ([`Self::members_batch`]).
    async fn batch(
        &self,
        planned: &mut [Planned],
        accepted: &[usize],
        landed_before: bool,
    ) -> Result<()> {
        let (members, public): (Vec<usize>, Vec<usize>) =
            accepted.iter().partition(|&&i| planned[i].sealed());
        if members.is_empty() {
            return write_batch(
                self.svc,
                self.repo,
                planned,
                &public,
                self.progress,
                landed_before,
            )
            .await;
        }
        let members_results = self.members_batch(planned, &members).await;
        let landed = landed_before || members_results.landed;
        if public.is_empty() {
            return settle_ref_writes(planned, &members, members_results.results, landed);
        }
        settle_ref_writes(planned, &members, members_results.results, true)?;
        write_batch(self.svc, self.repo, planned, &public, self.progress, landed).await
    }

    /// Write the sealed refs `planned[sealed[..]]`: the members-only ones under the writer's
    /// members key, the narrower ones under their branch keys (phase 3F). One result per ref, in
    /// order.
    async fn members_batch(&self, planned: &[Planned], sealed: &[usize]) -> PerRef {
        let (narrower, members): (Vec<usize>, Vec<usize>) =
            sealed.iter().partition(|&&i| planned[i].narrower());
        let mut by_index: BTreeMap<usize, forge_core::Result<String>> = BTreeMap::new();
        let mut landed = false;
        if !members.is_empty() {
            let lane = self.lane_batch(planned, &members).await;
            landed |= lane.landed;
            by_index.extend(members.iter().copied().zip(lane.results));
        }
        if !narrower.is_empty() {
            let branch = self.branch_batch(planned, &narrower).await;
            landed |= branch.landed;
            by_index.extend(narrower.iter().copied().zip(branch.results));
        }
        PerRef {
            results: sealed
                .iter()
                .map(|i| by_index.remove(i).expect("one result per ref"))
                .collect(),
            landed,
        }
    }

    /// Write narrower refs `planned[narrower[..]]` under their branches' current generations.
    async fn branch_batch(&self, planned: &[Planned], narrower: &[usize]) -> PerRef {
        let fail_all = |why: String| PerRef {
            results: narrower
                .iter()
                .map(|_| Err(forge_core::Error::Config(why.clone())))
                .collect(),
            landed: false,
        };
        let Some(ring) = self.ring else {
            return fail_all("the branch key isn't available".into());
        };
        let writes = match ref_writes(planned, narrower) {
            Ok(writes) => writes,
            Err(e) => return fail_all(format!("{e:#}")),
        };
        let result = self
            .svc
            .write_branch_ref_updates(self.repo, ring, &writes.writes, |k| {
                if writes.is_own(k) {
                    let p = &planned[narrower[writes.of[k]]];
                    let (text, event) =
                        progress::ref_update_line(&p.spec.dst, p.new_oid.as_deref());
                    self.progress.emit(&text, &event);
                }
            })
            .await;
        match result {
            Ok(results) => writes.per_ref(results),
            Err(e) => fail_all(e.to_string()),
        }
    }

    /// Write members-only refs `planned[members[..]]` under the members key.
    async fn lane_batch(&self, planned: &[Planned], members: &[usize]) -> PerRef {
        let fail_all = |why: String| PerRef {
            results: members
                .iter()
                .map(|_| Err(forge_core::Error::Config(why.clone())))
                .collect(),
            landed: false,
        };
        let Some(lane) = self.lane else {
            return fail_all("the members key isn't available".into());
        };
        let writes = match ref_writes(planned, members) {
            Ok(writes) => writes,
            Err(e) => return fail_all(format!("{e:#}")),
        };
        let result = self
            .svc
            .write_members_ref_updates(self.repo, lane, &writes.writes, |k| {
                if writes.is_own(k) {
                    let p = &planned[members[writes.of[k]]];
                    let (text, event) =
                        progress::ref_update_line(&p.spec.dst, p.new_oid.as_deref());
                    self.progress.emit(&text, &event);
                }
            })
            .await;
        match result {
            Ok(results) => writes.per_ref(results),
            Err(e) => fail_all(e.to_string()),
        }
    }
}

/// The ref updates of a batch ([`ref_writes`]): each ref's own, then one more per head it
/// settles ([`Planned::settles`]); `of[k]` is the position in the batch of the ref `writes[k]`
/// is for.
struct RefWrites {
    writes: Vec<forge_core::repo::RefWrite>,
    of: Vec<usize>,
}

impl RefWrites {
    /// Whether `writes[k]` is its ref's own update (the one progress reports as it lands).
    fn is_own(&self, k: usize) -> bool {
        k == 0 || self.of[k - 1] != self.of[k]
    }

    /// One result per ref from the writes' (in order; shorter when a sequential write stopped
    /// at its failure): its own update's id when every one of its updates landed, else the
    /// first failure. A ref none of whose updates was attempted has none.
    ///
    /// A ref whose own update landed but one of whose settling updates failed is partly
    /// written: Platform reads it at the new commit and still diverged, and git, seeing the
    /// remote at that commit, then has nothing to push. Its failure says which head is still
    /// live and how to settle it, and `landed` counts it, so the push reads its refs back.
    fn per_ref(&self, results: Vec<forge_core::Result<String>>) -> PerRef {
        let mut out = PerRef {
            results: Vec::with_capacity(results.len()),
            landed: false,
        };
        for (k, r) in results.into_iter().enumerate() {
            out.landed |= r.is_ok();
            match out.results.last_mut() {
                Some(last) if !self.is_own(k) => {
                    if let (Ok(_), Err(e)) = (&*last, r) {
                        let head = self.writes[k]
                            .prev_oid
                            .as_deref()
                            .map(hex::encode)
                            .unwrap_or_default();
                        *last = Err(forge_core::Error::Platform(format!(
                            "the push landed, but the update settling the concurrent head {} failed ({e}); \
                             the branch still reads as diverged. Any new commit on top of this one, \
                             pushed as usual, settles it",
                            &head[..head.len().min(12)]
                        )));
                    }
                }
                _ => out.results.push(r),
            }
        }
        out
    }
}

/// [`RefWrites::per_ref`]: one result per ref, and whether any write of the batch landed (a ref
/// can be partly written and still fail).
struct PerRef {
    results: Vec<forge_core::Result<String>>,
    landed: bool,
}

/// The ref writes of `planned[accepted[..]]`.
fn ref_writes(planned: &[Planned], accepted: &[usize]) -> Result<RefWrites> {
    let mut out = RefWrites {
        writes: Vec::new(),
        of: Vec::new(),
    };
    for (at, &i) in accepted.iter().enumerate() {
        let p = &planned[i];
        let new_oid = match &p.new_oid {
            Some(oid) => oid_to_bytes(oid)?,
            None => vec![0u8; 20], // delete = zero oid
        };
        let prevs = std::iter::once(p.prev_oid.as_deref())
            .chain(p.settles.iter().map(|h| Some(h.as_str())));
        for prev in prevs {
            out.writes.push(forge_core::repo::RefWrite {
                ref_name: p.spec.dst.clone(),
                new_oid: new_oid.clone(),
                prev_oid: prev.map(oid_to_bytes).transpose()?,
                force: p.spec.force,
            });
            out.of.push(at);
        }
    }
    Ok(out)
}

/// Write the public refs `planned[accepted[..]]` in one batch and settle it
/// ([`settle_ref_writes`]).
async fn write_batch(
    svc: &RepoService<'_>,
    repo: &RepoRef,
    planned: &mut [Planned],
    accepted: &[usize],
    progress: Progress,
    landed_before: bool,
) -> Result<()> {
    if accepted.is_empty() {
        return Ok(());
    }
    let writes = ref_writes(planned, accepted)?;
    // Test affordance, compiled only with `--features test-hooks`: fail after `n` ref updates of
    // a batch landed, the state a push that dies part-way leaves behind (e2e scenario 32).
    #[cfg(feature = "test-hooks")]
    let fail_after = std::env::var("DASH_FORGE_FAIL_AFTER_REFS")
        .ok()
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|n| *n < writes.writes.len());
    #[cfg(feature = "test-hooks")]
    let batch = &writes.writes[..fail_after.unwrap_or(writes.writes.len())];
    #[cfg(not(feature = "test-hooks"))]
    let batch = &writes.writes[..];
    // One config read for the whole push; a public repository's updates go in parallel
    // (P-6). Each ref is reported as its own update lands.
    let results = {
        let planned = &*planned;
        svc.write_ref_updates(repo, batch, |k| {
            if writes.is_own(k) {
                let p = &planned[accepted[writes.of[k]]];
                let (text, event) = progress::ref_update_line(&p.spec.dst, p.new_oid.as_deref());
                progress.emit(&text, &event);
            }
        })
        .await
    };
    // After an earlier batch landed, a batch that fails before writing (a config read) must not
    // hide what is on chain: its refs are rejected and the push goes on to its read-back.
    let results = match results {
        Ok(results) => results,
        Err(e) if landed_before => {
            for &i in accepted {
                planned[i].reject = Some(format!("ref update failed: {e}"));
            }
            return Ok(());
        }
        Err(e) => return Err(e.into()),
    };
    #[cfg(feature = "test-hooks")]
    if let Some(written) = fail_after {
        bail!("simulated failure after {written} ref update(s) (DASH_FORGE_FAIL_AFTER_REFS)");
    }
    let per = writes.per_ref(results);
    settle_ref_writes(planned, accepted, per.results, landed_before || per.landed)
}

/// Fold a batch's per-ref `results` (for `planned[accepted[i]]`, in order; shorter when a
/// sequential write stopped at its failure) into the plan. Nothing landed, in this batch or an
/// earlier one of the push (`landed_before`): the first failure is the error (a whole-push
/// failure, classified for the user as before). Some landed: each ref that failed, or was not
/// attempted after a failure, is rejected with its reason, and the push goes on for the rest.
fn settle_ref_writes(
    planned: &mut [Planned],
    accepted: &[usize],
    results: Vec<forge_core::Result<String>>,
    landed_before: bool,
) -> Result<()> {
    if !landed_before && !results.iter().any(Result::is_ok) {
        let failed = accepted
            .iter()
            .zip(results)
            .find_map(|(&i, r)| r.err().map(|e| (i, e)));
        return match failed {
            Some((i, e)) => Err(anyhow::Error::new(e)
                .context(format!("writing ref update for {}", planned[i].spec.dst))),
            None => Ok(()),
        };
    }
    let mut results = results.into_iter();
    for &i in accepted {
        match results.next() {
            Some(Ok(_)) => {}
            Some(Err(e)) => planned[i].reject = Some(format!("ref update failed: {e}")),
            None => {
                planned[i].reject =
                    Some("not written: an earlier ref update of this push failed".into());
            }
        }
    }
    Ok(())
}

/// The provisional tip oid of a resolved (or diverged, newest-head) ref; `None` for an
/// unborn ref. The single mapping every ref-state read goes through.
fn tip_oid(state: &RefState) -> Option<String> {
    match state {
        RefState::Resolved { oid, .. } => Some(oid.clone()),
        RefState::Diverged { heads } => heads.first().map(|h| h.oid.clone()),
        RefState::Unborn => None,
    }
}

/// The names of the refs of `refs` that have a tip.
fn live_names(refs: &[(String, RefState)]) -> BTreeSet<&str> {
    refs.iter()
        .filter(|(_, s)| tip_oid(s).is_some())
        .map(|(n, _)| n.as_str())
        .collect()
}

/// The tips of `refs`.
fn live_tips(refs: &[(String, RefState)]) -> Vec<String> {
    refs.iter().filter_map(|(_, s)| tip_oid(s)).collect()
}

/// The current remote tip of `name` within a resolved ref list.
fn remote_tip(refs: &[(String, RefState)], name: &str) -> Option<String> {
    refs.iter()
        .find(|(n, _)| n == name)
        .and_then(|(_, s)| tip_oid(s))
}

/// Every live head of `name` within a resolved ref list, newest first: one for a resolved ref,
/// several for a diverged one, none for an unborn or absent one.
fn remote_heads(refs: &[(String, RefState)], name: &str) -> Vec<String> {
    match refs.iter().find(|(n, _)| n == name).map(|(_, s)| s) {
        Some(RefState::Resolved { oid, .. }) => vec![oid.clone()],
        Some(RefState::Diverged { heads }) => heads.iter().map(|h| h.oid.clone()).collect(),
        Some(RefState::Unborn) | None => Vec::new(),
    }
}

/// The `list` answer for `refs`: `<oid> <refname>` per resolved ref, then (for a fetch
/// only) the `HEAD` symref at the default branch.
///
/// `HEAD` is not a ref of the repository: the helper derives it from the default branch
/// on every read, and no `refUpdate` can move it. So a `list for-push` does not advertise
/// it. Otherwise `git push --mirror`, finding a remote `HEAD` with no local ref of that
/// name, asks to delete it on every run, and each of those deletes was a paid write that
/// changed nothing.
fn list_lines(refs: &[(String, RefState)], default_branch: &str, for_push: bool) -> Vec<String> {
    let mut lines = Vec::new();
    let mut names: Vec<&str> = Vec::new();
    for (name, state) in refs {
        // Emission guard (defense-in-depth with rules::is_update_valid): never advertise
        // a ref name carrying control chars/whitespace — it could inject a spoofed
        // advertisement line into git's parse of this output (S0.9 wire protocol). The git
        // grammar is used, not just the contract's: a name git cannot hold (a `.lock`
        // component the contract lets through) would otherwise be pruned by every
        // `--prune` / `--mirror` push.
        if !forge_core::rules::is_git_ref_name(name) {
            tracing::warn!(ref_name = %name.escape_debug(), "skipping illegal ref name in list");
            continue;
        }
        if let Some(oid) = tip_oid(state) {
            lines.push(format!("{oid} {name}"));
            names.push(name);
        }
    }
    if for_push {
        return lines;
    }
    // Emit the HEAD symref when the default branch exists (a fresh/empty repo has no head
    // yet — git handles the absence).
    let default_ref = format!("refs/heads/{default_branch}");
    if names.contains(&default_ref.as_str()) {
        lines.push(format!("@{default_ref} HEAD"));
    } else if let Some(first_head) = names.iter().find(|n| n.starts_with("refs/heads/")) {
        // No default branch present but some head is — point HEAD at it so clone can
        // check something out rather than warning about a dangling HEAD.
        lines.push(format!("@{first_head} HEAD"));
    }
    lines
}

/// Whether `dst` is the symbolic `HEAD`, which a push never writes (see [`list_lines`]).
fn is_head(dst: &str) -> bool {
    dst == "HEAD"
}

/// The answer to a push to `HEAD`, which writes nothing: a delete (what `git push --mirror`
/// would send, were `HEAD` advertised to it; [`list_lines`] no longer does) is `ok`, since
/// `HEAD` is not a stored ref; any update is refused, since only the repository's default
/// branch moves it.
fn head_outcome(spec: PushSpec) -> PushOutcome {
    if spec.src.is_empty() {
        PushOutcome::Ok(spec.dst)
    } else {
        PushOutcome::Error(
            spec.dst,
            "HEAD follows the default branch and is not pushed".to_string(),
        )
    }
}

/// A push refspec resolved to its intended write, with any pre-write rejection.
struct Planned {
    spec: PushSpec,
    /// New tip oid (`None` = delete).
    new_oid: Option<String>,
    /// Recorded previous tip (`None` = ref did not exist remotely).
    prev_oid: Option<String>,
    /// The diverged ref's other live heads this update merged: each is written as one more
    /// update of the same tip naming it as `prevOid`, so the race settles for every reader
    /// (`forge_core::rules::settling_prev_oids`).
    settles: Vec<String>,
    /// Set when the spec is rejected before any write (e.g. non-fast-forward).
    reject: Option<String>,
    /// Who the ref is for (DESIGN D12): public unless a public repository's push decided it is
    /// members-only ([`decide_audiences`]).
    audience: Audience,
}

impl Planned {
    /// How many ref updates writing it takes.
    fn writes(&self) -> usize {
        1 + self.settles.len()
    }

    /// A members-only ref of a public repository (sealed under the members key).
    fn members(&self) -> bool {
        self.audience == Audience::Members
    }

    /// A members-only or narrower ref: sealed, with a pack of its own.
    fn sealed(&self) -> bool {
        self.audience.is_sealed()
    }

    /// A narrower branch (phase 3F): sealed under its own branch key.
    fn narrower(&self) -> bool {
        matches!(self.audience, Audience::Narrower(_))
    }
}

/// Decide accept/reject for every refspec up front (no writes): deletions and new refs are
/// accepted; an update is accepted iff forced, a no-op, or a fast-forward — otherwise
/// rejected as `non-fast-forward` (§2.3 / PRD 02). On a diverged ref a fast-forward contains
/// every live head (a merge of the race), and settles it with one more update per head beyond
/// the tip ([`Planned::settles`]). A `--force-with-lease` expectation
/// ([`OptionState::lease`]) accepts any update while the ref still points where the lease
/// says, and rejects it as `stale info` (git's words) otherwise. A new ref that git clients could
/// not hold next to an existing one (`feature` and `feature/x`, or `Foo` and `foo`) is refused
/// (`forge_core::rules::ref_collision`).
fn plan_pushes(
    specs: &[PushSpec],
    remote_refs: &[(String, RefState)],
    options: &OptionState,
) -> Vec<Planned> {
    let mut planned = Vec::with_capacity(specs.len());
    for spec in specs {
        let prev = remote_tip(remote_refs, &spec.dst);
        let lease = options.lease(&spec.dst);
        // A lease that holds is written as a plain update naming the leased tip as its
        // `prevOid`, which supersedes that tip without `force` (`resolve_ref`). Platform has no
        // compare-and-swap, so an update that lands from elsewhere before this one is not
        // overwritten: the ref reads as diverged and the read-back reports the push as lost. A
        // ref that is already diverged takes a forced write: the lease names one head, and only
        // a force settles the others whatever the new tip contains.
        let diverged = remote_refs
            .iter()
            .any(|(n, s)| n == &spec.dst && matches!(s, RefState::Diverged { .. }));
        let spec = PushSpec {
            force: if lease.is_some() {
                diverged
            } else {
                spec.force
            },
            ..spec.clone()
        };
        if let Some(reject) = lease.and_then(|want| lease_reject(want, prev.as_deref())) {
            planned.push(Planned {
                spec,
                new_oid: None,
                prev_oid: prev,
                settles: Vec::new(),
                reject: Some(reject),
                audience: Audience::Public,
            });
            continue;
        }
        if spec.src.is_empty() {
            // Deletion.
            planned.push(Planned {
                spec,
                new_oid: None,
                prev_oid: prev,
                settles: Vec::new(),
                reject: None,
                audience: Audience::Public,
            });
            continue;
        }
        let Some(new_oid) = LocalRepo::rev_parse(&spec.src) else {
            let reject = Some(format!("cannot resolve local source {:?}", spec.src));
            planned.push(Planned {
                spec,
                new_oid: None,
                prev_oid: prev,
                settles: Vec::new(),
                reject,
                audience: Audience::Public,
            });
            continue;
        };
        // An update moves off every live head it contains: the tip (`prevOid`), and on a
        // diverged ref each other head too, one update apiece. One that leaves out a head would
        // only add another, so it is refused before anything is paid for.
        let (settles, reject) = if spec.force || lease.is_some() {
            (Vec::new(), None)
        } else {
            let heads = remote_heads(remote_refs, &spec.dst);
            match fast_forward(&spec.dst, &heads, &new_oid, LocalRepo::is_ancestor) {
                Ok(settles) => (settles, None),
                Err(reject) => (Vec::new(), Some(reject)),
            }
        };
        planned.push(Planned {
            spec,
            new_oid: Some(new_oid),
            prev_oid: prev,
            settles,
            reject,
            audience: Audience::Public,
        });
    }
    reject_collisions(&mut planned, remote_refs);
    planned
}

/// [`plan_pushes`]'s check of a non-forced update of `dst` to `new_oid` against the ref's live
/// `heads` (newest first; the first is the tip it records as `prevOid`), with the clone's commit
/// graph: the further heads it settles ([`Planned::settles`]), or why it is refused.
fn fast_forward(
    dst: &str,
    heads: &[String],
    new_oid: &str,
    is_ancestor: impl Fn(&str, &str) -> bool,
) -> std::result::Result<Vec<String>, String> {
    let contains = |a: &str, b: &str| a == b || is_ancestor(a, b);
    match forge_core::rules::settling_prev_oids(heads, new_oid, contains) {
        Ok(prevs) => Ok(prevs
            .into_iter()
            .filter(|h| Some(*h) != heads.first().map(String::as_str))
            .map(str::to_owned)
            .collect()),
        Err(_) if heads.len() < 2 => Err("non-fast-forward".to_string()),
        Err(head) => Err(diverged_reject(dst, head)),
    }
}

/// The refusal of a push to a diverged ref whose tip does not contain `head`, one of its live
/// heads: writing it would leave the ref diverged. `list` advertises only the newest head, so
/// the refusal names the head by oid, which a fetch of that oid brings into the clone.
fn diverged_reject(dst: &str, head: &str) -> String {
    format!(
        "non-fast-forward: {} has diverged and this push does not contain its other head {head}; fetch it (git fetch <remote> {head}), merge it and push again",
        progress::short_ref(dst),
    )
}

/// What a member view says about narrower branches, by ledger token ([`narrower_facts`]).
#[derive(Default)]
struct NarrowerFacts {
    /// Live narrower branches the reader holds keys for, with their tokens.
    names: BTreeMap<String, String>,
    /// Who each held branch is for, by token.
    audiences: forge_core::members_git::guard::NarrowAudiences,
    /// `(newOid, token)` of every narrower branch's update the reader opened.
    decryptable: Vec<(String, String)>,
}

fn narrower_facts(
    ring: Option<&forge_core::private::branch_key::BranchRing>,
    repo_id: &[u8; 32],
    m: &forge_core::refs::MembersView,
) -> NarrowerFacts {
    let Some(ring) = ring else {
        return NarrowerFacts::default();
    };
    let token = |name: &str| ring.get(name).map(|b| b.ledger_token(repo_id));
    NarrowerFacts {
        names: m
            .narrower
            .iter()
            .filter_map(|n| token(n).map(|t| (n.clone(), t)))
            .collect(),
        audiences: ring
            .branches()
            .values()
            .map(|b| (b.ledger_token(repo_id), narrow_audience(&b.audience)))
            .collect(),
        decryptable: m
            .decryptable_narrower
            .iter()
            .filter_map(|(oid, name)| token(name).map(|t| (oid.clone(), t)))
            .collect(),
    }
}

/// A narrower branch's audience as the guard compares it.
fn narrow_audience(
    a: &forge_core::env::Audience,
) -> forge_core::members_git::guard::NarrowAudience {
    forge_core::members_git::guard::NarrowAudience {
        group: a.group,
        people: a.also.iter().cloned().collect(),
    }
}

/// The ledger audience of a narrower branch's token.
fn ledger_audience(token: &str) -> Result<forge_core::members_git::ledger::EntryAudience> {
    forge_core::members_git::ledger::EntryAudience::parse(token)
        .ok_or_else(|| anyhow!("a narrower branch's ledger token is malformed"))
}

/// Record narrower branches' commits in the ledger under their tokens (phase 3F).
fn record_narrower(commits: &[(String, String)]) -> Result<()> {
    let mut by_token: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for (oid, token) in commits {
        by_token.entry(token).or_default().push(oid.clone());
    }
    for (token, oids) in by_token {
        members::record_as(&ledger_audience(token)?, &oids, &[])?;
    }
    Ok(())
}

/// Narrower branches of this push (phase 3F, DESIGN §4.3, D34), before anything is stored: a new
/// branch's first letter (generation 0, to its audience's people with an encryption key), and for
/// a branch whose audience changed since its last letter, a letter to the joiners or a new
/// generation to everyone left (the branch's next pusher completes a change its maker could not).
/// Then the letters are read again, so the packs and ref updates seal under the current
/// generation. A ref whose key cannot be settled is refused; the ring the push seals with is
/// returned.
#[allow(clippy::too_many_lines)] // new branches, then audience changes, then the read-back
async fn prepare_narrower(
    conn: &Conn,
    svc: &RepoService<'_>,
    planned: &mut [Planned],
    view: &PushView,
    new_branches: &BTreeMap<String, NewBranch>,
    wrote: &mut bool,
) -> Option<std::sync::Arc<forge_core::private::branch_key::BranchRing>> {
    let reject_narrower = |planned: &mut [Planned], why: &str| {
        for p in planned
            .iter_mut()
            .filter(|p| p.reject.is_none() && p.narrower())
        {
            p.reject = Some(why.to_owned());
        }
    };
    let Some(kr) = view.keyring.as_ref() else {
        reject_narrower(
            planned,
            "the key that reads members-only branches isn't available",
        );
        return None;
    };
    let repo = &conn.repo;
    let owner = repo.owner_id();
    let me = conn.identity().id();
    let members = kr.members();
    let accepted = |planned: &[Planned], dst: &str| {
        planned
            .iter()
            .any(|p| p.reject.is_none() && p.narrower() && p.spec.dst == dst)
    };
    // the generation each branch must be on once the letters are read back
    let mut expect: BTreeMap<String, [u8; 4]> = BTreeMap::new();
    for (dst, nb) in new_branches {
        if !accepted(planned, dst) {
            continue;
        }
        // a bot writes no key letters (DESIGN §4.9): it pushes to branches shared with it only
        if svc.is_bot() {
            reject_ref(planned, dst, "a bot never starts a branch for fewer people");
            continue;
        }
        let audience = forge_core::narrow::with_me(&nb.audience, &me, owner, members);
        let people = forge_core::narrow::resolve_now(&audience, owner, members);
        let held = view.ring.as_ref().and_then(|r| r.get(dst));
        match first_letter(svc, repo, dst, nb, held, &audience, &people).await {
            Ok(Some(w)) => {
                *wrote = true;
                expect.insert(dst.clone(), w.top_kcv);
                say_letter(dst, &audience, &w);
            }
            Ok(None) => {}
            Err(e) => {
                eprintln!(
                    "dash: error: {} couldn't be started for {}: {}",
                    members::short(dst),
                    forge_core::narrow::label(&audience),
                    brief(&format!("{e:#}"))
                );
                reject_ref(planned, dst, "its key couldn't be sent");
            }
        }
    }
    if let Some(ring) = view.ring.as_ref() {
        let names: Vec<String> = planned
            .iter()
            .filter(|p| {
                p.reject.is_none() && p.narrower() && !new_branches.contains_key(&p.spec.dst)
            })
            .map(|p| p.spec.dst.clone())
            .collect();
        for dst in names {
            let Some(b) = ring.get(&dst) else { continue };
            let people = forge_core::narrow::resolve_now(&b.audience, owner, members);
            if !people.contains(&me) {
                eprintln!(
                    "dash: error: you are no longer one of the people {} is for",
                    members::short(&dst)
                );
                reject_ref(planned, &dst, "not one of the people this branch is for");
                continue;
            }
            if svc.is_bot() {
                // its key goes out with a member's next push of it, never a bot's
                continue;
            }
            let done = match forge_core::narrow::with_keys(svc, repo, &people).await {
                Ok((with, _)) => {
                    forge_core::narrow::reletter(svc, repo, b, &b.audience, &with).await
                }
                Err(e) => Err(e),
            };
            match done {
                Ok(Some(w)) => {
                    *wrote = true;
                    expect.insert(dst.clone(), w.top_kcv);
                    say_letter(&dst, &b.audience, &w);
                }
                Ok(None) => {}
                Err(e) => eprintln!(
                    "dash: warning: {}'s audience changed and its key couldn't be updated: {}",
                    members::short(&dst),
                    brief(&format!("{e:#}"))
                ),
            }
        }
    }
    if !*wrote {
        return view.ring.clone();
    }
    let ring = match forge_core::narrow::read_ring(svc, repo, members).await {
        Ok(r) => std::sync::Arc::new(r),
        Err(e) => {
            eprintln!(
                "dash: error: the branch keys just sent couldn't be read back: {}",
                brief(&format!("{e:#}"))
            );
            reject_narrower(planned, "branch key not readable yet");
            return None;
        }
    };
    kr.set_branch_ring(std::sync::Arc::clone(&ring));
    refuse_unsettled(planned, &ring, new_branches, &expect);
    Some(ring)
}

/// Refuse the narrower refs whose key is not what was just sent, once the letters are read back:
/// a new branch's chain starts with our key, and every branch written to is on the generation its
/// letter carried (a letter that does not count, or a chain someone else started, refuses the ref
/// instead of sealing under it).
fn refuse_unsettled(
    planned: &mut [Planned],
    ring: &forge_core::private::branch_key::BranchRing,
    new_branches: &BTreeMap<String, NewBranch>,
    expect: &BTreeMap<String, [u8; 4]>,
) {
    for p in planned
        .iter_mut()
        .filter(|p| p.reject.is_none() && p.narrower())
    {
        let dst = p.spec.dst.clone();
        let started_by_us = match new_branches.get(&dst).and_then(|nb| nb.key.as_ref()) {
            Some(key) => ring
                .get(&dst)
                .is_some_and(|b| b.keys().first() == Some(key)),
            None => true,
        };
        let on_expected = expect
            .get(&dst)
            .is_none_or(|kcv| ring.write_keys(&dst).is_some_and(|k| k.kcv4() == *kcv));
        if !started_by_us {
            let (e, wire) = members::narrow_taken(&dst);
            say_refusal(&e);
            p.reject = Some(wire.to_owned());
        } else if !on_expected {
            eprintln!(
                "dash: error: {}'s new key isn't the one readers use yet; push again in a minute",
                members::short(&dst)
            );
            p.reject = Some("its key isn't settled yet".into());
        }
    }
}

/// Refuse the planned ref `dst`, if any.
fn reject_ref(planned: &mut [Planned], dst: &str, why: &str) {
    if let Some(p) = planned.iter_mut().find(|p| p.spec.dst == dst) {
        p.reject = Some(why.to_owned());
    }
}

/// The letter that starts a narrower branch of this push, to `people` with an encryption key; for
/// a branch made again under its old key (`held`), a re-lettering for the audience asked for now.
/// `Ok(None)`: nothing to send.
async fn first_letter(
    svc: &RepoService<'_>,
    repo: &RepoRef,
    dst: &str,
    nb: &NewBranch,
    held: Option<&forge_core::private::branch_key::Branch>,
    audience: &forge_core::env::Audience,
    people: &BTreeSet<String>,
) -> forge_core::Result<Option<forge_core::narrow::Written>> {
    let (with, _) = forge_core::narrow::with_keys(svc, repo, people).await?;
    match (&nb.key, held) {
        (Some(key), _) => forge_core::narrow::write_letter(
            svc,
            repo,
            dst,
            vec![key.clone()],
            audience.clone(),
            &with,
        )
        .await
        .map(Some),
        // re-letter it for the audience asked for now (a new key when anyone who held it is no
        // longer in it)
        (None, Some(b)) if b.audience == *audience => {
            forge_core::narrow::reletter(svc, repo, b, audience, &with).await
        }
        (None, Some(b)) => {
            match forge_core::narrow::reletter(svc, repo, b, audience, &with).await {
                Ok(None) => forge_core::narrow::write_letter(
                    svc,
                    repo,
                    dst,
                    b.keys().to_vec(),
                    audience.clone(),
                    &with,
                )
                .await
                .map(Some),
                other => other,
            }
        }
        (None, None) => Ok(None),
    }
}

/// One line per letter a push sent (phase 3F): who the branch is for and how many got its key.
fn say_letter(dst: &str, audience: &forge_core::env::Audience, w: &forge_core::narrow::Written) {
    let n = w.to.len();
    eprintln!(
        "dash: {} is for {}: its key went to {n} {} (generation {})",
        members::short(dst),
        forge_core::narrow::label(audience),
        members::plural(n, "person", "people"),
        w.gen
    );
    for s in &w.skipped {
        eprintln!(
            "dash: warning: {s} has no encryption key, so can't read {} yet",
            members::short(dst)
        );
    }
}

/// A narrower branch this push starts (phase 3F): its generation-0 key and audience; or, for a
/// name this pusher already holds a branch key for (deleted and pushed again), no new key and
/// the audience asked for now.
struct NewBranch {
    key: Option<forge_core::private::branch_key::BranchKey>,
    audience: forge_core::env::Audience,
}

/// What a push of a public repository knows about members-only branches
/// ([`Helper::push_view`]).
#[derive(Default)]
struct PushView {
    /// What `plan_pushes` compares against: the member view when the pusher holds the key, else
    /// the public refs (a private repository's refs, for a private one).
    remote_refs: Vec<(String, RefState)>,
    /// The public refs (P's source).
    public: Vec<(String, RefState)>,
    /// Members-only content is on.
    members_key: bool,
    /// A members-only ref update exists.
    has_members_branch: bool,
    /// Private-era commits at or above the stated conversion epoch, known without keys.
    withheld: Vec<String>,
    /// The names live only as members-only branches (with the key).
    members_only: BTreeSet<String>,
    /// Every members-only commit the pusher decrypts (with the key).
    decryptable: Option<Vec<String>>,
    /// The pusher's members key.
    keyring: Option<std::sync::Arc<forge_core::keyring::Keyring>>,
    /// The narrower branches the pusher holds keys for (phase 3F).
    ring: Option<std::sync::Arc<forge_core::private::branch_key::BranchRing>>,
    /// Live narrower branches the pusher holds keys for, with their ledger tokens.
    narrower_names: BTreeMap<String, String>,
    /// What the guard knows about narrower branches.
    narrower: members::Narrower,
    /// The repository's owner.
    owner: String,
    /// Its current members (unread: unknown).
    roles: Option<forge_core::repo::RoleMap>,
    /// Its default branch (short name).
    default_branch: String,
    /// The git remote pushed to (`origin`), when git named one.
    remote: Option<String>,
}

impl PushView {
    /// Take the member view `m`, opened with `kr` and the narrower branches' `ring`.
    fn adopt_members(
        &mut self,
        kr: std::sync::Arc<forge_core::keyring::Keyring>,
        ring: Option<std::sync::Arc<forge_core::private::branch_key::BranchRing>>,
        m: forge_core::refs::MembersView,
    ) {
        let facts = narrower_facts(ring.as_deref(), kr.repo_id(), &m);
        self.narrower_names = facts.names;
        self.narrower = members::Narrower {
            audiences: facts.audiences,
            decryptable: facts.decryptable,
        };
        self.ring = ring;
        self.remote_refs = m.refs;
        self.members_only = m.members_only;
        self.decryptable = Some(m.decryptable);
        self.keyring = Some(kr);
    }

    /// P: the live public tips.
    fn public_tips(&self) -> Vec<String> {
        live_tips(&self.public)
    }

    /// Each members-only branch's tip, as the pusher reads it.
    fn members_tips(&self) -> BTreeMap<String, String> {
        self.remote_refs
            .iter()
            .filter(|(n, _)| self.members_only.contains(n))
            .filter_map(|(n, s)| tip_oid(s).map(|t| (n.clone(), t)))
            .collect()
    }

    /// S as far as this clone knows it: decryptable, keyless withheld and ledger commits.
    fn known_members_only(&self) -> Vec<String> {
        let mut s: BTreeSet<String> = self.decryptable.iter().flatten().cloned().collect();
        s.extend(self.withheld.iter().cloned());
        if let forge_core::members_git::ledger::State::Present(l) = members::read_ledger() {
            s.extend(l.commits.into_keys());
        }
        s.into_iter().collect()
    }
}

/// Print a refusal the helper makes before anything is signed, and report it.
fn say_refusal(e: &UserError) {
    e.eprint("dash: ");
    let mut event = e.to_json();
    event["event"] = serde_json::json!("error");
    progress::report(&event);
}

/// Reject every ref of `planned` not rejected yet, for `reason`.
fn reject_accepted(planned: &mut [Planned], reason: &str) {
    for p in planned.iter_mut().filter(|p| p.reject.is_none()) {
        p.reject = Some(reason.to_owned());
    }
}

/// The refs of `planned` not rejected yet, as the guard and the pack planner read them; `audience`
/// says who each one is for.
fn accepted_batch(planned: &[Planned], audience: impl Fn(&Planned) -> Audience) -> Vec<BatchRef> {
    planned
        .iter()
        .filter(|p| p.reject.is_none())
        .map(|p| BatchRef {
            dst: p.spec.dst.clone(),
            new: p.new_oid.clone(),
            audience: audience(p),
        })
        .collect()
}

/// The `-o publish-private=<oid>` of this push ([`members::publish_private`]).
fn publish_override(options: &OptionState) -> Vec<String> {
    let values: Vec<String> = options
        .push_option_values(members::OPTION_PUBLISH_PRIVATE)
        .map(str::to_owned)
        .collect();
    members::publish_private(&values)
}

/// Print `lines` to stderr, one each.
fn eprint_lines(lines: impl IntoIterator<Item = String>) {
    for line in lines {
        eprintln!("{line}");
    }
}

/// `-o members` / `-o public` (`None` when neither is given); `Err` when both are, which refuses
/// the push.
fn audience_option(
    planned: &mut [Planned],
    options: &OptionState,
) -> std::result::Result<Option<Audience>, ()> {
    match (
        options.has_push_option(members::OPTION_MEMBERS),
        options.has_push_option(members::OPTION_PUBLIC),
    ) {
        (true, true) => {
            let e = UserError::new(codes::USAGE, "-o members and -o public in one push")
                .cause("a new branch is either public or members-only")
                .fix("push the members-only branches and the public ones separately");
            say_refusal(&e);
            reject_accepted(planned, "-o members and -o public together");
            Err(())
        }
        (true, false) => Ok(Some(Audience::Members)),
        (false, true) => Ok(Some(Audience::Public)),
        (false, false) => Ok(None),
    }
}

/// Decide each accepted ref's audience (DESIGN D12, [`members::decide`]) and refuse, before
/// anything is signed, the refs whose audience cannot be: E809, E811 (once per clone), a members-
/// only branch in a repository without members-only content, or `-o public` on a members-only
/// branch.
fn decide_audiences(
    planned: &mut [Planned],
    view: &PushView,
    repo_label: &str,
    options: &OptionState,
) -> Result<BTreeMap<String, NewBranch>> {
    use forge_core::members_git::guard::ObjectGraph as _;
    let mut new_branches = BTreeMap::new();
    let Ok(option) = audience_option(planned, options) else {
        return Ok(new_branches);
    };
    let public_live = live_names(&view.public);
    let facts = members::RepoFacts {
        members_key: view.members_key,
        has_members_branch: view.has_members_branch,
        owner_only: view
            .roles
            .as_ref()
            .is_some_and(|r| r.keys().all(|id| *id == view.owner)),
        empty: public_live.is_empty(),
        default_ref: format!("refs/heads/{}", view.default_branch),
    };
    let p_tips = view.public_tips();
    let s_all = view.known_members_only();
    let g = members::GitGraph::here();
    let clone_default = members::clone_default();
    let asked_before = members::asked_before();
    let mut asked = false;
    // Without the key, a members-only branch is invisible here: a delete or a new branch of its
    // name would be written for everyone. Its name is known to this clone from an earlier fetch.
    let keyless = view.has_members_branch && view.decryptable.is_none();
    let tracked_members_only = |dst: &str| -> bool {
        let (Some(remote), Some(b)) = (view.remote.as_deref(), dst.strip_prefix("refs/heads/"))
        else {
            return false;
        };
        !public_live.contains(dst)
            && LocalRepo::rev_parse(&format!("refs/remotes/{remote}/{b}")).is_some()
    };
    for p in planned.iter_mut().filter(|p| p.reject.is_none()) {
        let dst = p.spec.dst.clone();
        if keyless && tracked_members_only(&dst) {
            let (e, wire) = members::members_branch_locked(&dst);
            say_refusal(&e);
            p.reject = Some(wire.to_owned());
            continue;
        }
        // narrower branches (phase 3F): one this pusher holds the key of keeps its audience; a
        // new one asked for with `dg branch new --to` gets its generation-0 key here
        match decide_narrower(p, &dst, view, option.as_ref(), &facts, repo_label) {
            Narrow::Not => {}
            Narrow::Decided => continue,
            Narrow::New(nb) => {
                new_branches.insert(dst, nb);
                continue;
            }
        }
        let existing = if view.members_only.contains(&dst) {
            Some(Audience::Members)
        } else if public_live.contains(dst.as_str()) {
            Some(Audience::Public)
        } else {
            None
        };
        let Some(new) = p.new_oid.clone() else {
            // a delete keeps the ref's own audience
            p.audience = existing.unwrap_or(Audience::Public);
            continue;
        };
        let signals = members::Signals {
            existing,
            intent: members::branch_intent(&p.spec.src, &dst),
            option: option.clone(),
            clone_default: clone_default.clone(),
            asked_before,
        };
        // inheritance: the new commits build on members-only ones
        let inherits = || -> Result<bool> {
            if s_all.is_empty() {
                return Ok(false);
            }
            let t = [new];
            let adds = g.commits(&t, &p_tips)?;
            let public_only = g.commits(&t, &[p_tips.as_slice(), s_all.as_slice()].concat())?;
            Ok(adds != public_only)
        };
        match members::decide(&dst, &signals, &facts, inherits)? {
            Ok(a) => p.audience = a,
            Err(r) => {
                let (e, wire) = members::refusal_error(&r, &dst, repo_label);
                say_refusal(&e);
                asked |= r == members::Refusal::Ask;
                p.reject = Some(wire.to_owned());
            }
        }
    }
    if asked && !options.dry_run {
        members::mark_asked();
    }
    Ok(new_branches)
}

/// What [`decide_narrower`] made of a ref.
enum Narrow {
    /// Not a narrower branch: the members-only rules decide.
    Not,
    /// Decided (a narrower audience, or refused).
    Decided,
    /// A new narrower branch: its audience is set, its key made.
    New(NewBranch),
}

/// The narrower part of D12 (phase 3F): an existing narrower branch the pusher holds keeps its
/// audience (`-o public` on it is publishing it, E805); a branch asked for narrower
/// (`branch.<b>.dashAudience`, which `dg branch new --to` sets) that exists already, is the
/// default branch or a tag, or in a repository without members-only content, is refused; a new
/// one gets a fresh key.
fn decide_narrower(
    p: &mut Planned,
    dst: &str,
    view: &PushView,
    option: Option<&Audience>,
    facts: &members::RepoFacts,
    repo_label: &str,
) -> Narrow {
    if let Some(token) = view.narrower_names.get(dst) {
        if p.new_oid.is_some() && option == Some(&Audience::Public) {
            let (e, wire) =
                members::refusal_error(&members::Refusal::MembersBranchPublic, dst, repo_label);
            say_refusal(&e);
            p.reject = Some(wire.to_owned());
        } else {
            p.audience = Audience::Narrower(token.clone());
        }
        return Narrow::Decided;
    }
    let Some(audience) = p
        .new_oid
        .as_ref()
        .and(members::narrow_intent(&p.spec.src, dst))
    else {
        return Narrow::Not;
    };
    let refusal = if view.members_only.contains(dst) || live_names(&view.public).contains(dst) {
        Some(members::Refusal::AlreadyPublic)
    } else if dst == facts.default_ref || !dst.starts_with("refs/heads/") {
        Some(members::Refusal::DefaultBranch)
    } else if !facts.members_key {
        Some(members::Refusal::MembersOff)
    } else {
        None
    };
    if let Some(r) = refusal {
        let (e, wire) = members::narrow_refusal(&r, dst, repo_label);
        say_refusal(&e);
        p.reject = Some(wire.to_owned());
        return Narrow::Decided;
    }
    let Some(kr) = view.keyring.as_ref() else {
        let (e, wire) = members::narrow_refusal(&members::Refusal::MembersOff, dst, repo_label);
        say_refusal(&e);
        p.reject = Some(wire.to_owned());
        return Narrow::Decided;
    };
    // a branch of this name this pusher already holds a key for (deleted and pushed again): it
    // keeps that key, under the audience asked for now, when the pusher may change it; a key of
    // this name from anyone else is never written under
    if let Some(b) = view.ring.as_ref().and_then(|r| r.get(dst)) {
        let me = forge_core::platform::encode_identifier(*kr.reader());
        if !forge_core::narrow::resolve_now(&b.audience, &view.owner, kr.members()).contains(&me) {
            let (e, wire) = members::narrow_taken(dst);
            say_refusal(&e);
            p.reject = Some(wire.to_owned());
            return Narrow::Decided;
        }
        p.audience = Audience::Narrower(b.ledger_token(kr.repo_id()));
        return Narrow::New(NewBranch {
            key: None,
            audience,
        });
    }
    let Ok(key) = forge_core::private::branch_key::BranchKey::generate() else {
        p.reject = Some("no randomness for a new branch key".into());
        return Narrow::Decided;
    };
    p.audience = Audience::Narrower(forge_core::private::branch_key::ledger_token(
        kr.repo_id(),
        &key,
    ));
    Narrow::New(NewBranch {
        key: Some(key),
        audience,
    })
}

/// The publication guard over the accepted refs (DESIGN D21, [`members::run_guard`]), before
/// anything is signed: E806 when it cannot tell, E805 when the batch would publish members-only
/// objects (the whole batch is refused), and the list of what `-o publish-private` publishes.
fn guard_push(
    planned: &mut [Planned],
    view: &PushView,
    new_branches: &BTreeMap<String, NewBranch>,
    options: &OptionState,
) -> Result<()> {
    use forge_core::members_git::guard::{Note, Verdict};
    refuse_written_grafts(planned);
    let batch = accepted_batch(planned, |p| p.audience.clone());
    if batch.is_empty() {
        return Ok(());
    }
    let publish = publish_override(options);
    let p_tips = view.public_tips();
    // No members-only ref update means no members-only commit of this repository exists, and a
    // clone that ever fetched one from another dash remote has a ledger: nothing to be unable to
    // check, so no E806 for a repository that only has members-only content turned on (D43 turns
    // it on at creation).
    let members_only_exists = view.members_key && view.has_members_branch;
    let known = view.known_members_only();
    // Withheld ids are known even without keys. They do not make an otherwise unknown
    // members-only history complete; keep the existing E806 and empty-ledger behavior.
    let decryptable = if !view.withheld.is_empty()
        && (view.decryptable.is_some()
            || !members_only_exists
            || matches!(
                members::read_ledger(),
                forge_core::members_git::ledger::State::Present(_)
            )) {
        Some(known.as_slice())
    } else {
        view.decryptable.as_deref()
    };
    let mut narrower = view.narrower.clone();
    for (dst, nb) in new_branches {
        if let Some(Audience::Narrower(token)) = planned
            .iter()
            .find(|p| &p.spec.dst == dst)
            .map(|p| &p.audience)
        {
            narrower
                .audiences
                .insert(token.clone(), narrow_audience(&nb.audience));
        }
    }
    let outcome = members::run_guard(
        members_only_exists,
        decryptable,
        &p_tips,
        &batch,
        &publish,
        &narrower,
    )?;
    let g = members::GitGraph::here();
    match outcome.verdict {
        Verdict::Unavailable => {
            let e = if members::read_ledger() == forge_core::members_git::ledger::State::Unknown {
                members::ledger_unreadable()
            } else {
                members::cannot_check_push()
            };
            say_refusal(&e);
            reject_accepted(planned, "can't check for members-only commits");
        }
        Verdict::Refuse => {
            // public tips (distinct commits) this clone does not hold; unknown counts as none
            let distinct: BTreeSet<&String> = p_tips.iter().collect();
            let missing = g
                .present(&p_tips)
                .map_or(0, |held| distinct.len().saturating_sub(held.len()));
            let (e, lines) =
                members::publish_refusal(&g, &outcome, &batch, &view.members_tips(), missing);
            eprint_lines(lines);
            say_refusal(&e);
            let named: BTreeSet<&str> = outcome.findings.iter().map(|f| f.dst.as_str()).collect();
            for p in planned.iter_mut().filter(|p| p.reject.is_none()) {
                p.reject = Some(if named.contains(p.spec.dst.as_str()) && p.sealed() {
                    "would show commits to people who can't read them now".into()
                } else if named.contains(p.spec.dst.as_str()) {
                    "would publish members-only commits".into()
                } else {
                    "not pushed: another ref of this push would publish members-only commits".into()
                });
            }
        }
        Verdict::Pass => {
            eprint_lines(members::publication_lines(&g, &outcome.published));
            eprint_lines(members::gitlink_lines(&outcome.gitlinks));
            eprint_lines(members::remade_lines(&g, &outcome.remade));
            if members_only_exists && outcome.notes.contains(&Note::NoKeyEmptyLedger) {
                eprintln!(
                    "dash: note: your encryption key isn't available; this clone's record says it never held members-only commits, so the push was checked against that"
                );
            }
        }
    }
    Ok(())
}

/// Refuse `refs/replace/<M>` for every graft this helper wrote over an unreadable members-only
/// parent ([`members::graft_missing_parents`]): a push never sends them (DESIGN §4.3).
fn refuse_written_grafts(planned: &mut [Planned]) {
    let grafts = members::written_grafts();
    if grafts.is_empty() {
        return;
    }
    for p in planned.iter_mut().filter(|p| p.reject.is_none()) {
        let written = p
            .spec
            .dst
            .strip_prefix("refs/replace/")
            .is_some_and(|x| grafts.contains(x));
        if written && p.new_oid.is_some() {
            let (e, wire) = members::graft_refusal(&p.spec.dst);
            say_refusal(&e);
            p.reject = Some(wire.to_owned());
        }
    }
}

/// The guard over a push to a PRIVATE repository from a clone whose ledger records members-only
/// commits of a public one (DESIGN D21 rev 4: a ref update is refused when its audience is wider
/// than a members-only commit it adds; a private repository's members are another audience):
/// every ref is checked as public against the repository's refs and the public tips this clone
/// knows. Nothing to check for a clone that never held members-only commits.
fn guard_private_push(
    planned: &mut [Planned],
    remote_refs: &[(String, RefState)],
    options: &OptionState,
) -> Result<()> {
    use forge_core::members_git::guard::Verdict;
    if !members::ledger_holds_members_only() {
        return Ok(());
    }
    refuse_written_grafts(planned);
    let batch = accepted_batch(planned, |_| Audience::Public);
    if batch.is_empty() {
        return Ok(());
    }
    let mut known = live_tips(remote_refs);
    known.extend(members::known_public_tips());
    let publish = publish_override(options);
    let outcome = members::run_guard(
        false,
        None,
        &known,
        &batch,
        &publish,
        &members::Narrower::default(),
    )?;
    let g = members::GitGraph::here();
    match outcome.verdict {
        Verdict::Pass => {
            eprint_lines(members::publication_lines(&g, &outcome.published));
            eprint_lines(members::gitlink_lines(&outcome.gitlinks));
            eprint_lines(members::remade_lines(&g, &outcome.remade));
        }
        Verdict::Unavailable => {
            say_refusal(&members::ledger_unreadable());
            reject_accepted(planned, "can't check for members-only commits");
        }
        Verdict::Refuse => {
            let (e, lines) = members::publish_refusal(&g, &outcome, &batch, &BTreeMap::new(), 0);
            eprint_lines(lines);
            say_refusal(&e);
            reject_accepted(planned, "would publish members-only commits");
        }
    }
    Ok(())
}

/// The members-only packs a push uploads, one per members-only branch (D22,
/// [`forge_core::members_git::plan`]): its tip, against P, the push's new public tips and that
/// branch's previous tip, never another members-only branch's objects.
fn members_pack_jobs(
    planned: &[Planned],
    public_tips: &[String],
) -> Vec<forge_core::members_git::plan::MembersPackJob> {
    let batch = accepted_batch(planned, |p| p.audience.clone());
    let prev: BTreeMap<String, String> = planned
        .iter()
        .filter(|p| p.reject.is_none() && p.sealed())
        .filter_map(|p| {
            p.prev_oid
                .clone()
                .filter(|o| LocalRepo::object_exists(o))
                .map(|o| (p.spec.dst.clone(), o))
        })
        .collect();
    forge_core::members_git::plan::plan(public_tips, &prev, &batch).members
}

/// A members-only branch's pack, built, sealed and priced ([`prepare_members_pack`]): nothing
/// stored or paid for until the push is approved ([`approve_push`], [`store_members_pack`]).
struct MembersPack<'l> {
    built: BuiltPack,
    /// The members key's lane its browse index is sealed under: none for a narrower branch's
    /// pack (a members-key index would show every member its object ids).
    index_lane: Option<&'l forge_core::private::Lane>,
    /// An earlier push recorded this exact pack: it is not stored again.
    reused: bool,
    /// The push journal of its Platform chunks.
    jpath: std::path::PathBuf,
    /// What an interrupted push already stored of it.
    resumed: Resumed,
}

impl MembersPack<'_> {
    /// What storing it adds to the push (sealed, with its browse index; no refs), credits, and
    /// the bytes it still uploads: nothing for a pack an earlier push recorded.
    fn quote(&self, ctx: &PushContext<'_>) -> (u64, u64) {
        if self.reused {
            return (0, 0);
        }
        let est = self.estimate(ctx, ctx.policy.resolved.platform);
        (
            est.total().saturating_sub(self.resumed.credits),
            (self.built.stored.len() as u64).saturating_sub(self.resumed.bytes),
        )
    }

    fn estimate(&self, ctx: &PushContext<'_>, platform_bytes: bool) -> push_fees::PushEstimate {
        members_pack_estimate(
            ctx,
            self.built.plain_len,
            self.built.objects(),
            platform_bytes,
        )
    }
}

/// Build and seal (under the members key's write epoch, or a narrower branch's key) one
/// members-only pack (DESIGN §4.3 "Packs"), as [`prepare_push_pack`] builds a public one, and
/// price it. `None` when it adds no objects, or in a dry run (which prints its price).
async fn prepare_members_pack<'l>(
    ctx: &PushContext<'_>,
    pack_key: PackSealer<'l>,
    job: &forge_core::members_git::plan::MembersPackJob,
) -> Result<Option<MembersPack<'l>>> {
    let want: Vec<&str> = job.want.iter().map(String::as_str).collect();
    let have: Vec<&str> = job.have.iter().map(String::as_str).collect();
    let mut pack =
        build_pack(ctx.git_dir, &want, &have).context("building the members-only branch's pack")?;
    let objects = pack.parsed.object_count() as u64;
    let plain_bytes = pack.bytes.len() as u64;
    let resolved = &ctx.policy.resolved;
    let progress = Progress {
        enabled: ctx.progress.enabled || ctx.dry_run,
        ..ctx.progress
    };
    let refs = [progress::short_ref(&job.ref_name)];
    let (text, event) = progress::plan_line(&PlanFacts {
        repo: &ctx.repo_label,
        refs: &refs,
        tip: job.want.first().map_or("", String::as_str),
        objects,
        bytes: plain_bytes,
    });
    progress.emit(&format!("{text} (members-only)"), &event);
    if objects == 0 {
        return Ok(None);
    }
    if ctx.dry_run {
        let est = members_pack_estimate(ctx, plain_bytes, objects, resolved.platform);
        progress.priced_note(est.total(), |note| {
            format!(
                "members-only pack for {}: est. {} DASH{note} (dry run: nothing stored)",
                refs[0],
                dash(est.total())
            )
        });
        return Ok(None);
    }
    // the browse index is sealed as its pack is: under the members key only. A narrower branch's
    // pack gets none; browsers read it whole, with that branch's key
    let index_lane = match &pack_key {
        PackSealer::Members(lane) => *lane,
        PackSealer::Branch(_) => None,
    };
    let stored = seal_members_pack(ctx, pack_key, &pack.bytes)?;
    // only its sealed bytes are stored; the plaintext's index is all the browse index needs
    pack.bytes = Vec::new();
    let built = BuiltPack {
        pack,
        plain_len: plain_bytes,
        stored,
        index_objects: 0,
    };
    let job = built.job()?;
    let reused = already_recorded(ctx, &job).await?;
    let jpath = crate::journal::journal_path(
        ctx.git_dir,
        ctx.repo.id(),
        &ctx.identity,
        &job.meta.pack_hash,
    );
    let resumed = if reused {
        Resumed::default()
    } else {
        resumed_chunks(ctx, &job, &jpath)
    };
    resumed.say(ctx, job.chunk_count);
    Ok(Some(MembersPack {
        built,
        index_lane,
        reused,
        jpath,
        resumed,
    }))
}

/// Store and record (kind 64) a members-only pack the push approved, as [`store_push_pack`]
/// stores a public one: stored per the policy, its manifest written before any ref names it. A
/// members-key pack's browse index (kind 65, [`publish_members_index`]) follows it to the same
/// places. Its `packHash`, whether it was stored now or an earlier push's is reused.
async fn store_members_pack(ctx: &PushContext<'_>, m: MembersPack<'_>) -> Result<[u8; 32]> {
    let job = m.built.job()?;
    if m.reused {
        return Ok(job.pack_hash);
    }
    let externals = external_targets(ctx)?;
    let on_platform = |platform| m.estimate(ctx, platform).total();
    let fallback_extra = on_platform(true).saturating_sub(on_platform(false));
    let replication = store_pack(ctx, &job, &externals, &m.jpath, fallback_extra).await?;
    ctx.stored_a_pack.set(true);
    record_pack_kind(
        ctx,
        &job,
        &replication,
        forge_core::pack::KIND_MEMBERS_GIT_PACK,
    )
    .await?;
    crate::fetched::FetchedPacks::record(ctx.git_dir, ctx.repo.id(), job.pack_hash);
    retire_journal(ctx, &m.jpath, &replication);
    let stored = StoredWith {
        replication,
        externals,
    };
    if let Some(lane) = m.index_lane {
        publish_members_index(ctx, lane, &m.built.pack.parsed, job.pack_hash, &stored).await;
    }
    Ok(job.pack_hash)
}

/// Publish the browse index of the members-only pack `pack_hash` just stored (kind 65,
/// [`forge_core::pack::members_index`]): its locator at `packRef` 0 under a header naming the
/// pack, sealed under the members key's write epoch, to the places the pack went. A member's
/// browser then reads the pack's objects by range instead of downloading and indexing it whole.
/// Best-effort: the pack is stored and readable without it (the web indexes it in the browser),
/// so a failure is a warning.
async fn publish_members_index(
    ctx: &PushContext<'_>,
    lane: &forge_core::private::Lane,
    pack: &forge_core::pack::ParsedPack,
    pack_hash: [u8; 32],
    stored: &StoredWith,
) {
    if !publishes_browse_index() {
        return;
    }
    if let Err(e) = try_publish_members_index(ctx, lane, pack, pack_hash, stored).await {
        eprintln!(
            "dash: warning: the members-only branch's browse index was not published ({e:#}); members' browsers read its pack whole instead"
        );
    }
}

async fn try_publish_members_index(
    ctx: &PushContext<'_>,
    lane: &forge_core::private::Lane,
    pack: &forge_core::pack::ParsedPack,
    pack_hash: [u8; 32],
    stored: &StoredWith,
) -> Result<()> {
    let locator = forge_core::pack::ObjectLocator::build(pack, 0).map_err(|e| anyhow!("{e}"))?;
    let plain =
        forge_core::pack::members_index::encode(pack_hash, &locator).map_err(|e| anyhow!("{e}"))?;
    let sealed = lane
        .seal_artifact(&plain)
        .map_err(|_| anyhow!("it could not be encrypted"))?;
    let chain = stored.platform_target(ctx);
    let targets = stored.targets(chain.as_ref());
    let required = ctx.policy.resolved.replicas.min(targets.len()).max(1);
    ctx.svc
        .store_members_index(
            ctx.repo,
            sealed,
            locator.object_count() as u64,
            &targets,
            required,
        )
        .await
        .map_err(|e| anyhow!("{e}"))?;
    Ok(())
}

/// The on-chain cost of storing one members-only pack (sealed, with its browse index; no refs).
fn members_pack_estimate(
    ctx: &PushContext<'_>,
    plain_bytes: u64,
    objects: u64,
    platform_bytes: bool,
) -> push_fees::PushEstimate {
    push_fees::estimate_push(&push_fees::PushShape {
        pack_bytes: plain_bytes,
        objects,
        index_objects: if publishes_browse_index() { objects } else { 0 },
        refs: 0,
        external_targets: ctx.policy.resolved.external.len() as u64,
        platform_bytes,
        sealed: true,
    })
}

/// The key a sealed branch's pack is encrypted under: the members key's write epoch, or a narrower
/// branch's current generation (DFPK 0x03, phase 3F). `None` inside: the key is not available.
#[derive(Clone, Copy)]
enum PackSealer<'a> {
    Members(Option<&'a forge_core::private::Lane>),
    Branch(Option<&'a forge_core::private::branch_key::BranchKeys>),
}

/// The members-only pack `plain` sealed under `pack_key`, kept beside a private push's sealed packs
/// (`.git/dash/sealed/<repo>-members-<sha256>.pack`, or `-branch-<kcv>-` for a narrower branch) so
/// an interrupted push stores the same bytes again (the same hash: found recorded, not paid
/// twice), reused only while it opens under the current write epoch or generation and hashes back
/// to `plain`.
fn seal_members_pack(
    ctx: &PushContext<'_>,
    pack_key: PackSealer<'_>,
    plain: &[u8],
) -> Result<Vec<u8>> {
    let label = match pack_key {
        PackSealer::Members(_) => "members".to_owned(),
        PackSealer::Branch(k) => format!(
            "branch-{}",
            k.map(|k| hex::encode(k.kcv4())).unwrap_or_default()
        ),
    };
    let path = ctx.git_dir.join("dash").join("sealed").join(format!(
        "{}-{label}-{}.pack",
        ctx.repo.id(),
        hex::encode(forge_core::private::keys::sha256(plain))
    ));
    ctx.members_sealed.borrow_mut().push(path.clone());
    if let Ok(cached) = std::fs::read(&path) {
        let reusable = match pack_key {
            PackSealer::Members(Some(lane)) => {
                let epoch = forge_core::private::PackHeader::parse(
                    cached
                        .get(..forge_core::private::pack::HEADER_LEN)
                        .unwrap_or_default(),
                    cached.len() as u64,
                )
                .map(|h| h.epoch());
                epoch == Ok(lane.write_epoch())
                    && lane
                        .open_artifact(&cached, cached.len() as u64)
                        .is_ok_and(|o| o == plain)
            }
            PackSealer::Branch(Some(keys)) => {
                forge_core::private::branch_key::sniff_kcv(&cached) == Some(keys.kcv4())
                    && forge_core::private::branch_key::open_pack(
                        &cached,
                        cached.len() as u64,
                        [keys],
                    )
                    .is_ok_and(|o| o == plain)
            }
            _ => false,
        };
        if reusable {
            return Ok(cached);
        }
    }
    let sealed = match pack_key {
        PackSealer::Members(Some(lane)) => lane.seal_artifact(plain),
        PackSealer::Branch(Some(keys)) => forge_core::private::branch_key::seal_pack(keys, plain),
        PackSealer::Members(None) => return Err(anyhow!("the members key isn't available")),
        PackSealer::Branch(None) => return Err(anyhow!("the branch key isn't available")),
    }
    .map_err(|_| anyhow!("the members-only pack could not be encrypted"))?;
    let tmp = path.with_extension("pack.tmp");
    if std::fs::create_dir_all(path.parent().unwrap_or(ctx.git_dir))
        .and_then(|()| std::fs::write(&tmp, &sealed))
        .and_then(|()| std::fs::rename(&tmp, &path))
        .is_err()
    {
        tracing::warn!("could not keep the encrypted members-only pack; an interrupted push would encrypt it again");
    }
    Ok(sealed)
}

/// The secret scan of a public push ([`secret_scan`]): prints its warnings, and refuses (E807)
/// each ref whose new commits add a likely secret nothing allows. When the full scan cannot run
/// (git failed), the name-only check still refuses a new `.env`; when that fails too, the push
/// goes ahead with a warning: the scan is a safety net, and a broken one must not block every
/// push.
async fn check_secrets(
    conn: &Conn,
    planned: &mut [Planned],
    remote_refs: &[(String, RefState)],
    options: &OptionState,
) {
    let tips: Vec<secret_scan::Tip> = planned
        .iter()
        .enumerate()
        .filter(|(_, p)| p.reject.is_none() && !p.members())
        .filter_map(|(index, p)| {
            p.new_oid.clone().map(|oid| secret_scan::Tip {
                index,
                oid,
                name: p.spec.dst.clone(),
            })
        })
        .collect();
    if tips.is_empty() {
        return;
    }
    // Already public: only the remote's tips as Forge lists them. A remote-tracking ref is
    // what this clone once fetched, not proof that it is still public.
    let known: Vec<String> = remote_refs.iter().filter_map(|(_, s)| tip_oid(s)).collect();
    let created_at_ms = forge_core::resolve::repo_created_at(&conn.client, &conn.repo)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "could not read when the repo was created; every new commit counts as new");
            None
        });
    let request = secret_scan::Request {
        repo: None,
        tips,
        known,
        created_at_ms,
        mirror: secret_scan::spawned_by_import(),
        allow: secret_scan::allow_from_options(options),
    };
    let progress = Progress {
        enabled: true,
        ..Progress::new(options.verbosity)
    };
    let scan = match secret_scan::scan(&request) {
        Ok(scan) => scan,
        Err(e) => {
            let names_only = secret_scan::scan_names_only(&request);
            let (text, outcome) = match &names_only {
                Ok(_) => (
                    "couldn't check this push's file contents for secrets; checked its .env files by name only",
                    "names-only",
                ),
                Err(_) => (
                    "couldn't check this push for secrets, pushing anyway",
                    "skipped",
                ),
            };
            progress.emit(
                &format!("dash: warning: {text}: {e:#}"),
                &serde_json::json!({
                    "event": "secretScanFailed",
                    "outcome": outcome,
                    "message": forge_core::user_error::redact(&format!("{e:#}")),
                }),
            );
            match names_only {
                Ok(scan) => scan,
                Err(_) => return,
            }
        }
    };
    scan.print_warnings(progress.json);
    let refs: Vec<String> = scan
        .refused
        .iter()
        .map(|&i| planned[i].spec.dst.clone())
        .collect();
    let Some(error) = scan.refusal(&refs) else {
        return;
    };
    if !progress.json {
        scan.print_refusals();
    }
    error.eprint("dash: ");
    let mut event = error.to_json();
    event["event"] = serde_json::json!("error");
    progress::report(&event);
    for &i in &scan.refused {
        planned[i].reject = Some(secret_scan::WIRE.to_string());
    }
}

/// A `--force-with-lease` that no longer holds: the ref is not where the lease expects (`want`,
/// `""` for "must not exist"). git reports it as `stale info`.
fn lease_reject(want: &str, prev: Option<&str>) -> Option<String> {
    let holds = match prev {
        None => want.is_empty(),
        Some(p) => want.eq_ignore_ascii_case(p),
    };
    (!holds).then(|| "stale info".to_string())
}

/// Refuse each accepted new ref that git clients could not hold next to the refs there will be
/// (`forge_core::rules::ref_collision`): the remote's live refs, less the ones this push deletes
/// (an accepted deletion), plus the new refs accepted before it in this push.
fn reject_collisions(planned: &mut [Planned], remote_refs: &[(String, RefState)]) {
    use forge_core::rules::ref_collision::{collision_reason, ref_collision};
    let deleted: std::collections::HashSet<&str> = planned
        .iter()
        .filter(|p| p.reject.is_none() && p.new_oid.is_none() && p.spec.src.is_empty())
        .map(|p| p.spec.dst.as_str())
        .collect();
    let mut live: Vec<String> = remote_refs
        .iter()
        .filter(|(name, state)| tip_oid(state).is_some() && !deleted.contains(name.as_str()))
        .map(|(name, _)| name.clone())
        .collect();
    for p in planned.iter_mut() {
        let creates = p.reject.is_none() && p.new_oid.is_some() && p.prev_oid.is_none();
        if !creates {
            continue;
        }
        let dst = p.spec.dst.clone();
        match ref_collision(live.iter().map(String::as_str), &dst) {
            Some(existing) => p.reject = Some(collision_reason(&dst, &existing)),
            None => live.push(dst),
        }
    }
}

/// What storing a push needs from it ([`prepare_push_pack`], [`approve_push`]).
struct PushContext<'a> {
    svc: &'a RepoService<'a>,
    repo: &'a RepoRef,
    /// The repo as the user addressed it (`owner/name`), for the plan line.
    repo_label: String,
    /// Short names of the refs this push updates.
    refs: Vec<String>,
    /// How many ref updates it writes: one per ref, and one more per diverged head a ref
    /// settles ([`Planned::writes`]).
    ref_updates: usize,
    git_dir: &'a std::path::Path,
    policy: &'a PushPolicy,
    progress: Progress,
    /// `--dry-run`: build the pack and print the plan, store nothing.
    dry_run: bool,
    /// The pushing identity (base58).
    identity: String,
    /// The sealed-pack cache path this push used ([`sealed_cache_path`]); dropped once the
    /// push's refs land ([`forget_sealed`]).
    sealed: std::cell::RefCell<Option<std::path::PathBuf>>,
    /// The kept members-only packs of this push ([`seal_members_pack`]), dropped likewise.
    members_sealed: std::cell::RefCell<Vec<std::path::PathBuf>>,
    /// What the history index this push publishes costs, if any (both of its artifacts, each
    /// priced as its own manifest): priced with the push. Becomes the fallback delta's when the
    /// cost guard declines a due full index.
    history_cost: std::cell::Cell<Option<HistoryCost>>,
    /// The cost of the delta a due full index carries as its fallback
    /// ([`PreparedHistory::fallback`]), if any.
    history_fallback: Option<HistoryCost>,
    /// The cost guard declined the full index and the fallback delta is priced instead: the
    /// push publishes the delta.
    history_on_fallback: std::cell::Cell<bool>,
    /// What the cost guard approved for the whole push, credits ([`approve_push`]); a Platform
    /// fallback that is approved later adds its price.
    approved: std::cell::Cell<u64>,
    /// The push sent branch key letters (a new branch for fewer people, an audience that
    /// changed) before its cost guard: those are paid for whatever the guard decides.
    letters_written: bool,
    /// A pack of this push is stored (and paid for): a later Platform fallback's refusal must
    /// not say nothing was paid.
    stored_a_pack: std::cell::Cell<bool>,
    /// What the pre-flight affordability check reads ([`PushContext::require_funds`]).
    funds: Funds<'a>,
}

/// What the pre-flight affordability check needs: where to read the identity's balance and
/// the signing key's remaining budget.
struct Funds<'a> {
    client: &'a PlatformClient,
    /// The signing identity (base58).
    identity: String,
    /// The signing key's id, when it has a total budget (a key without one has nothing to read).
    budgeted_key: Option<u32>,
    network: forge_core::network::Network,
}

impl<'a> Funds<'a> {
    fn new(
        client: &'a PlatformClient,
        signer: &Signer,
        network: &forge_core::network::Network,
    ) -> Self {
        let identity = &signer.identity;
        Self {
            client,
            identity: identity.id(),
            budgeted_key: identity
                .signing_key_id(&signer.bridge, network)
                .filter(|id| {
                    identity
                        .key_limits(*id)
                        .is_some_and(|l| l.total_budget.is_some())
                }),
            network: network.clone(),
        }
    }
}

/// After the cost guard declined a push priced with a due full history index: price the
/// cheaper delta it carries instead (still readable, at most half the full index), so the
/// web does not fall behind until someone pays for the full one. False when there is none.
fn take_history_fallback(ctx: &PushContext<'_>) -> bool {
    let Some(delta) = ctx.history_fallback else {
        return false;
    };
    if ctx.history_on_fallback.replace(true) {
        return false;
    }
    ctx.history_cost.set(Some(delta));
    ctx.progress.note(&format!(
        "a full history index is due (its deltas have cost as much as one); publishing the \
         {}-byte delta instead. `dg repo reindex {}` publishes the full one",
        delta.plain_len(),
        ctx.repo_label
    ));
    true
}

/// The on-chain price of the history index a push publishes (`ctx.history_cost`: each of its
/// artifacts), stored where its pack goes: 0 when it publishes none.
fn history_credits(ctx: &PushContext<'_>, platform_bytes: bool) -> u64 {
    history_price(
        ctx,
        ctx.policy.resolved.external.len() as u64,
        platform_bytes,
    )
}

/// [`HistoryCost::credits`] of the history this push publishes, 0 when none.
fn history_price(ctx: &PushContext<'_>, external: u64, platform: bool) -> u64 {
    let sealed = ctx.repo.visibility == forge_core::rules::v2::Visibility::Private;
    ctx.history_cost
        .get()
        .map_or(0, |c| c.credits(sealed, external, platform))
}

/// The history index published on its own (a push with no pack of its own), to `replication`'s
/// places and priced for them.
fn history_alone_price(ctx: &PushContext<'_>, replication: &Replication) -> u64 {
    let external = replication.replicas.iter().filter(|r| !r.platform).count() as u64;
    history_price(ctx, external, replication.has_platform())
}

impl PushContext<'_> {
    /// A status line for the user (git shows the helper's stderr, `dash: `-prefixed).
    fn say(&self, line: &str) {
        self.progress.note(line);
    }

    /// The note of a refusal before anything of the push is stored: nothing paid, unless the
    /// push sent branch key letters first.
    fn refusal_note(&self) -> &'static str {
        if self.letters_written {
            policy::NOTE_ONLY_LETTERS_PAID
        } else {
            policy::NOTE_NOTHING_STORED
        }
    }

    /// Refuse, before anything is uploaded, a push the identity or its signing key cannot
    /// pay for (E401 / E402): one proved balance read, plus one budget read for a key that
    /// has a budget. A figure that cannot be read does not block the push.
    async fn require_funds(&self, est_credits: u64) -> Result<()> {
        if est_credits == 0 {
            return Ok(());
        }
        let f = &self.funds;
        let balance = f
            .client
            .get_balance(&f.identity)
            .await
            .inspect_err(|e| {
                tracing::debug!(error = %e, "could not read the balance for the affordability check");
            })
            .ok();
        let budget_left = match f.budgeted_key {
            Some(id) => f
                .client
                .key_remaining_budget(&f.identity, id)
                .await
                .inspect_err(|e| {
                    tracing::debug!(error = %e, "could not read the key budget for the affordability check");
                })
                .ok()
                .flatten(),
            None => None,
        };
        policy::check_affordable(
            est_credits,
            balance,
            budget_left,
            &f.network,
            self.refusal_note(),
        )?;
        Ok(())
    }
}

/// A pack built and sealed for this push: nothing stored or paid for yet.
struct BuiltPack {
    /// The plaintext pack (its parsed index feeds the browse index). A members-only pack keeps
    /// no plaintext bytes once sealed: a push holds every one of them until it is approved.
    pack: forge_core::pack::Pack,
    /// The plaintext pack's size.
    plain_len: u64,
    /// The bytes stored: sealed in a private repository and for a members-only branch.
    stored: Vec<u8>,
    /// Objects the browse index published with it covers ([`folded_index_objects`]).
    index_objects: u64,
}

impl BuiltPack {
    fn objects(&self) -> u64 {
        self.pack.parsed.object_count() as u64
    }

    fn job(&self) -> Result<PackJob<'_>> {
        PackJob::new(&self.stored, self.objects())
    }

    /// The on-chain cost of a push storing it, with its ref updates and the history index
    /// published with it, with (or without) Platform storing the bytes. The plaintext size is
    /// what the estimate seals itself, so a dry run (which seals nothing) and a push price the same.
    fn estimate(&self, ctx: &PushContext<'_>, platform_bytes: bool) -> push_fees::PushEstimate {
        let mut est = push_fees::estimate_push(&push_fees::PushShape {
            pack_bytes: self.plain_len,
            objects: self.objects(),
            index_objects: self.index_objects,
            refs: ctx.ref_updates as u64,
            external_targets: ctx.policy.resolved.external.len() as u64,
            platform_bytes,
            sealed: ctx.repo.visibility == forge_core::rules::v2::Visibility::Private,
        });
        // The history index this push publishes with the pack (its manifest and chunks).
        est.metadata_credits += history_credits(ctx, platform_bytes);
        est
    }
}

/// What a push does with its public pack, decided before anything is paid for
/// ([`prepare_push_pack`]); stored once the whole push is approved ([`store_push_pack`]).
enum PublicPack {
    /// No pack: the push has no public ref to store objects for, or it is a dry run (which
    /// printed its plan).
    None,
    /// No new objects (a ref at a commit already stored): only the refs, and the history index
    /// on its own when the default branch moves.
    Empty,
    /// An earlier push recorded this exact pack (a retry after a push that stored it, then
    /// failed at its refs): it is not stored again, nor paid for (D-601).
    Reused {
        built: BuiltPack,
        pack_hash: [u8; 32],
        /// Where its recorded copies are: the history index goes there.
        replication: Replication,
        externals: Vec<ExternalTarget>,
        /// Its browse index, when no fragment covers it yet (that push died before its index).
        index: Option<MissingIndex>,
    },
    /// Store it.
    Store {
        built: BuiltPack,
        externals: Vec<ExternalTarget>,
        jpath: std::path::PathBuf,
        resumed: Resumed,
    },
}

impl PublicPack {
    /// What it adds to the push ([`policy::PushQuote`]; the refs are counted by the caller):
    /// `(required, optional, pack bytes still to upload, Platform stores bytes)`. A stored pack's
    /// price includes the history index published with it, read from `ctx` each time (a declined
    /// due full index is replaced by its delta, [`take_history_fallback`]).
    fn quote(&self, ctx: &PushContext<'_>) -> (u64, u64, u64, bool) {
        let resolved = &ctx.policy.resolved;
        match self {
            Self::None => (0, 0, 0, false),
            Self::Empty => {
                let history = history_alone_price(ctx, &policy_replication(ctx));
                (0, history, 0, history > 0 && resolved.platform)
            }
            Self::Reused {
                replication, index, ..
            } => {
                let optional =
                    history_alone_price(ctx, replication) + index.as_ref().map_or(0, |i| i.credits);
                (0, optional, 0, optional > 0 && replication.has_platform())
            }
            Self::Store { built, resumed, .. } => {
                let refs = push_fees::estimate_ref_updates(ctx.ref_updates as u64);
                let est = built.estimate(ctx, resolved.platform);
                (
                    est.total()
                        .saturating_sub(refs)
                        .saturating_sub(resumed.credits),
                    0,
                    (built.stored.len() as u64).saturating_sub(resumed.bytes),
                    resolved.platform,
                )
            }
        }
    }
}

/// Build one self-contained pack for `want_tips` (excluding remote tips already local as
/// thin-pack bases), print the plan and what it costs, and decide what the push does with it:
/// store it, reuse an earlier push's record of it, or nothing. Nothing is stored or paid for here.
// Build, plan, price and look up, in that order; the steps are their own functions.
#[allow(clippy::too_many_lines)]
async fn prepare_push_pack(
    ctx: &PushContext<'_>,
    want_tips: &[String],
    have_bases: &[String],
) -> Result<PublicPack> {
    let want_refs: Vec<&str> = want_tips.iter().map(String::as_str).collect();
    let base_refs: Vec<&str> = have_bases.iter().map(String::as_str).collect();
    let pack = build_pack(ctx.git_dir, &want_refs, &base_refs)
        .context("building self-contained push pack")?;

    // `have_bases` is every remote tip we already hold, so pushing a ref at an
    // already-stored commit — a new branch or tag at the current tip — packs zero objects.
    // Storing that pack would charge for 32 bytes of nothing AND permanently occupy a
    // packRef no index row can ever reference: browse coverage is proved from rows, so the
    // repo would read as index-behind until someone paid for a repack. The `refUpdate` the
    // caller actually wanted still lands (priced and guarded with the push); only the empty
    // pack is skipped.
    // Plan: what is pushed. A dry run always shows it (seeing it is the point of asking).
    let progress = Progress {
        enabled: ctx.progress.enabled || ctx.dry_run,
        ..ctx.progress
    };
    let (text, event) = progress::plan_line(&PlanFacts {
        repo: &ctx.repo_label,
        refs: &ctx.refs,
        tip: want_tips.first().map_or("", String::as_str),
        objects: pack.parsed.object_count() as u64,
        bytes: pack.bytes.len() as u64,
    });
    progress.emit(&text, &event);

    if pack.parsed.object_count() == 0 {
        tracing::info!("push adds no new objects; skipping pack upload and browse index");
        // A fast-forward to a commit already stored still moves the default branch: its history
        // index goes where the policy stores (priced on top of the refs). A dry run prices the
        // two, as a pack's dry run does (`dg pr merge` quotes the push from it).
        if !ctx.dry_run {
            return Ok(PublicPack::Empty);
        }
        let history = ctx.history_cost.get();
        let (text, event) = progress::platform_line(&PlatformWrites {
            chunks: 0,
            manifests: history.map_or(0, |c| c.manifests()),
            ref_updates: ctx.ref_updates,
            est_credits: push_fees::estimate_ref_updates(ctx.ref_updates as u64)
                + history_alone_price(ctx, &policy_replication(ctx)),
            history_bytes: history.map_or(0, |c| c.plain_len()),
        });
        progress.emit(&format!("{text} (dry run: nothing stored)"), &event);
        return Ok(PublicPack::None);
    }

    // A private repository stores the pack sealed under the current write epoch, resolved
    // now (§5.3: anchors re-read before every write). Every artifact is sealed (§3); the
    // browse index still indexes the plaintext pack (its offsets are plaintext offsets).
    let stored = seal_for_push(ctx, &pack.bytes).await?;
    let index_objects = folded_index_objects(ctx, pack.parsed.object_count() as u64).await;
    let built = BuiltPack {
        plain_len: pack.bytes.len() as u64,
        pack,
        stored,
        index_objects,
    };
    let job = built.job()?;
    let resolved = &ctx.policy.resolved;
    tracing::info!(
        pack_hash = %job.meta.pack_hash,
        bytes = job.bytes.len(),
        objects = job.object_count,
        targets = ?resolved.target_names(),
        replicas = resolved.replicas,
        "storing push pack"
    );

    // What goes where, and what it costs, BEFORE anything is paid for.
    let estimate = built.estimate(ctx, resolved.platform);
    let jpath = crate::journal::journal_path(
        ctx.git_dir,
        ctx.repo.id(),
        &ctx.identity,
        &job.meta.pack_hash,
    );
    // A resumed push quotes (and guards, and checks funds for) only the chunks still to upload.
    let resumed = resumed_chunks(ctx, &job, &jpath);
    let (text, event) =
        progress::targets_line(resolved, estimate.total().saturating_sub(resumed.credits));
    progress.emit(&text, &event);
    if ctx.dry_run {
        let full = platform_writes(ctx, &job, &estimate, resolved.platform);
        let (text, event) = dry_run_writes(ctx, &job, &built.pack.bytes, progress, full).await;
        progress.emit(&format!("{text} (dry run: nothing stored)"), &event);
        return Ok(PublicPack::None);
    }
    // Resolve every secret BEFORE asking the user to pay: a missing env var must fail
    // here, not after a "y" at the cost prompt.
    let externals = external_targets(ctx)?;
    // Decided BEFORE the cost guard, so the guard weighs what this push actually pays: a retry
    // capped below the pack's price is not refused for it (D-601). The kept sealed bytes stay
    // until the refs land ([`forget_sealed`]): this push may still fail at its refs.
    if already_recorded(ctx, &job).await? {
        let replication = recorded_replication(ctx, &job).await;
        let index = missing_index(ctx, &job).await;
        let pack_hash = job.pack_hash;
        return Ok(PublicPack::Reused {
            built,
            pack_hash,
            replication,
            externals,
            index,
        });
    }
    resumed.say(ctx, job.chunk_count);
    Ok(PublicPack::Store {
        built,
        externals,
        jpath,
        resumed,
    })
}

/// The push's `platform` line: what it writes on Platform and its estimate.
fn platform_writes(
    ctx: &PushContext<'_>,
    job: &PackJob<'_>,
    est: &push_fees::PushEstimate,
    stores_pack: bool,
) -> (String, serde_json::Value) {
    progress::platform_line(&PlatformWrites {
        chunks: if stores_pack { job.chunk_count } else { 0 },
        manifests: 2 + ctx.history_cost.get().map_or(0, |c| c.manifests()),
        ref_updates: ctx.ref_updates,
        est_credits: est.total(),
        history_bytes: ctx.history_cost.get().map_or(0, |c| c.plain_len()),
    })
}

/// Weigh the whole push before its first paid write: its ref updates (deletes too), the public
/// pack and every members-only pack it stores, and the indexes it publishes, in one question
/// (under `dash.confirm=always`, one prompt), then check the identity and its key can pay for
/// all of it (E401 / E402). A push whose packs each pass but together do not is refused before
/// any of them is stored. What the guard approved is kept in `ctx.approved`.
async fn approve_push(
    ctx: &PushContext<'_>,
    public: &PublicPack,
    members: &[&MembersPack<'_>],
) -> Result<policy::Approved> {
    let refs = push_fees::estimate_ref_updates(ctx.ref_updates as u64);
    let (members_credits, members_bytes) = members
        .iter()
        .map(|m| m.quote(ctx))
        .fold((0, 0), |(c, b), (mc, mb)| (c + mc, b + mb));
    if members.iter().any(|m| !m.reused) || matches!(public, PublicPack::Store { .. }) {
        // a missing secret fails here, before the question, not after a "y"
        external_targets(ctx)?;
    }
    let quote = || {
        let (required, optional, bytes, platform) = public.quote(ctx);
        policy::PushQuote {
            required: refs + required + members_credits,
            optional,
            pack_bytes: bytes + members_bytes,
            platform: platform || (members_bytes > 0 && ctx.policy.resolved.platform),
        }
    };
    let approved = policy::enforce_push(ctx.policy, ctx.refusal_note(), quote, || {
        take_history_fallback(ctx)
    })?;
    ctx.require_funds(approved.credits).await?;
    ctx.approved.set(approved.credits);
    Ok(approved)
}

/// Store the public pack of an approved push, and record its `packManifest`. Returns only once
/// the policy's N copies are confirmed and the manifest has landed; every failure before that is
/// an error, and the caller writes no refs. `None` when there is no public pack.
async fn store_push_pack(
    ctx: &PushContext<'_>,
    public: PublicPack,
    approved: &policy::Approved,
) -> Result<Option<Uploaded>> {
    let (built, externals, jpath) = match public {
        PublicPack::None => return Ok(None),
        PublicPack::Empty => {
            return Ok(Some(Uploaded {
                index: None,
                history: history_alone(ctx, approved, policy_replication(ctx)),
            }))
        }
        PublicPack::Reused {
            built,
            pack_hash,
            replication,
            externals,
            index,
        } => {
            let index = match (index, &approved.declined) {
                (Some(i), None) => Some(PendingIndex {
                    pack_hash,
                    parsed: built.pack.parsed,
                    replication: i.replication,
                    externals,
                }),
                (Some(_), Some(why)) => {
                    index_skipped(
                        ctx,
                        &reindex_skip(format!("the cost guard declined it: {why}")),
                    );
                    None
                }
                (None, _) => None,
            };
            return Ok(Some(Uploaded {
                index,
                history: history_alone(ctx, approved, replication),
            }));
        }
        PublicPack::Store {
            built,
            externals,
            jpath,
            resumed: _,
        } => (built, externals, jpath),
    };
    let job = built.job()?;
    let on_platform = |platform| built.estimate(ctx, platform).total();
    let fallback_extra = on_platform(true).saturating_sub(on_platform(false));
    let replication = store_pack(ctx, &job, &externals, &jpath, fallback_extra).await?;
    ctx.stored_a_pack.set(true);
    let stored_on_platform = replication.has_platform();
    let actual_estimate = built.estimate(ctx, stored_on_platform);
    let (text, event) = platform_writes(ctx, &job, &actual_estimate, stored_on_platform);
    ctx.progress.emit(&text, &event);
    // Keep this clone's copy of an externally stored pack (.git/dash/packs/<sha256>.pack)
    // BEFORE the manifest names it: if every external copy is later lost — or this push
    // dies between the manifest and the refs — `dg reseed --from-local` can restore the
    // exact bytes. A Platform copy needs no local backup (chunks are on-chain).
    if !replication.has_platform() {
        if let Err(e) = forge_core::storage::local::keep_pushed_pack(
            ctx.git_dir,
            &job.meta.pack_hash,
            job.bytes,
        ) {
            tracing::warn!(error = %e, "could not keep a local copy of the pushed pack");
        }
    }
    record_pack(ctx, &job, &replication).await?;
    // This clone holds the pack's objects: a later fetch need not download it.
    crate::fetched::FetchedPacks::record(ctx.git_dir, ctx.repo.id(), job.pack_hash);

    retire_journal(ctx, &jpath, &replication);
    let pack_hash = job.pack_hash;
    Ok(Some(Uploaded {
        index: Some(PendingIndex {
            pack_hash,
            parsed: built.pack.parsed,
            replication,
            externals,
        }),
        history: HistoryTarget::WithPack,
    }))
}

/// Push fully landed (copies + manifest). The chunk journal is the only record of chunks an
/// interrupted Platform upload wrote; retire it only when this manifest references those
/// chunks. Otherwise keep it and say so — those chunks are paid for, referenced by nothing,
/// and reclaimable only while the journal names them. The kept sealed bytes stay until the
/// refs land ([`forget_sealed`]): a push that fails at its refs is retried with the same
/// sealed pack, found recorded, and not paid twice.
fn retire_journal(ctx: &PushContext<'_>, jpath: &std::path::Path, replication: &Replication) {
    if replication.has_platform() {
        let _ = std::fs::remove_file(jpath);
    } else if jpath.exists() {
        ctx.say(&format!(
            "note: an earlier interrupted push left Platform chunks for this pack that \
             this push did not use (journal kept at {}); Platform chunks are permanent, so \
             re-push with dash.storage including platform to put them to use",
            jpath.display()
        ));
    }
}

/// The browse index an earlier push's recorded pack still lacks.
struct MissingIndex {
    /// Where the pack's recorded copies are: the index goes there.
    replication: Replication,
    /// What publishing it costs, credits: an optional part of the push's price.
    credits: u64,
}

/// The browse index still owed for a pack an earlier push recorded: that push may have died
/// between its manifest and its index (D-920). This clone holds the same pack, so it is
/// published with this push if no fragment covers it, to where the recorded copies are, priced
/// with the push ([`approve_push`]).
async fn missing_index(ctx: &PushContext<'_>, job: &PackJob<'_>) -> Option<MissingIndex> {
    match ctx.svc.is_pack_indexed(ctx.repo, job.pack_hash).await {
        Ok(true) => None,
        Ok(false) => {
            let replication = recorded_replication(ctx, job).await;
            if replication.replicas.is_empty() {
                // The pack's copy is on storage this clone's policy does not name: nowhere to
                // put its index that readers would find with it.
                index_skipped(
                    ctx,
                    &reindex_skip(
                        "the recorded pack is stored where this clone's storage policy does \
                         not point",
                    ),
                );
                return None;
            }
            // The index is a write this push adds: the cost guard weighs it before any ref is
            // written, as it weighs a new pack's index.
            let index_cost = push_fees::estimate_push(&push_fees::PushShape {
                index_objects: job.object_count,
                external_targets: ctx.policy.resolved.external.len() as u64,
                platform_bytes: replication.has_platform(),
                sealed: ctx.repo.visibility == forge_core::rules::v2::Visibility::Private,
                ..push_fees::PushShape::default()
            });
            // One manifest (the index's), not the push's two; no pack bytes.
            let credits = index_cost.chunk_credits + index_cost.metadata_credits / 2;
            Some(MissingIndex {
                replication,
                credits,
            })
        }
        // Unknown whether it is indexed: say so with the fix (`dg repo reindex` checks again and
        // publishes only what is missing) rather than let the retry pass in silence.
        Err(e) => {
            index_skipped(
                ctx,
                &reindex_skip(format!("could not check the recorded pack's index: {e:#}")),
            );
            None
        }
    }
}

/// Where this identity's recorded copy of the pack lives, as a [`Replication`]: Platform when
/// its manifest is chunk-stored, else the external targets it names (the index goes to the same
/// places as the pack). Empty on a read failure: the index then goes to Platform only if the
/// policy includes it.
async fn recorded_replication(ctx: &PushContext<'_>, job: &PackJob<'_>) -> Replication {
    let mine = ctx
        .svc
        .read_pack_copies(ctx.repo, job.pack_hash)
        .await
        .unwrap_or_default()
        .into_iter()
        .find(|m| m.owner_id == ctx.identity);
    let on_platform = mine
        .as_ref()
        .map_or(ctx.policy.resolved.platform, |m| m.storage == 0);
    let mut replicas: Vec<forge_core::storage::Replica> = ctx
        .policy
        .resolved
        .external
        .iter()
        .map(|(name, _)| forge_core::storage::Replica {
            target: name.clone(),
            uris: Vec::new(),
            platform: false,
        })
        .collect();
    if on_platform {
        replicas.push(forge_core::storage::Replica {
            target: forge_core::storage::PLATFORM_PROFILE.into(),
            uris: Vec::new(),
            platform: true,
        });
    }
    Replication {
        replicas,
        failures: Vec::new(),
    }
}

/// What [`store_push_pack`] stored.
struct Uploaded {
    /// The browse index to publish once the refs have landed (none when the pack was already
    /// recorded by an earlier push).
    index: Option<PendingIndex>,
    /// The push paid (its estimate and guard included) for the history index.
    history: HistoryTarget,
}

/// Where a push's history index goes, when the push priced it in.
enum HistoryTarget {
    /// Not published (none computed, or the cost guard declined it).
    None,
    /// With the pack this push stored.
    WithPack,
    /// The push stored no pack (a recorded one reused, or no new objects): to these copies'
    /// places, as priced.
    Alone(Replication),
}

/// A stored pack whose browse index is still to be published ([`publish_browse_index`]).
struct PendingIndex {
    parsed: forge_core::pack::ParsedPack,
    pack_hash: [u8; 32],
    replication: Replication,
    externals: Vec<ExternalTarget>,
}

/// The bytes a push stores for `plain`: itself in a public repository; in a private one the
/// pack sealed under the write epoch resolved now.
///
/// Sealing draws a fresh file id, so the same pack sealed twice has two hashes, and an
/// interrupted push could never resume its journaled chunks or find its recorded manifest.
/// So the sealed bytes (ciphertext only) are kept at `.git/dash/sealed/<repo>-<sha256 of the
/// plaintext>.pack` and reused only while they open under the current write key and hash back
/// to the plaintext.
async fn seal_for_push(ctx: &PushContext<'_>, plain: &[u8]) -> Result<Vec<u8>> {
    // A dry run stores nothing, so it seals nothing (and needs no write epoch): it prices the
    // plaintext pack, which differs from the sealed one by 36 + 16 bytes per 16 KiB.
    if ctx.dry_run {
        return Ok(plain.to_vec());
    }
    let codec = ctx
        .svc
        .pack_codec(ctx.repo)
        .await
        .context("resolving the repository's key")?;
    let forge_core::repo::PackCodec::Private(private) = &codec else {
        return Ok(plain.to_vec());
    };
    let path = sealed_cache_path(ctx, plain);
    *ctx.sealed.borrow_mut() = Some(path.clone());
    if let Ok(cached) = std::fs::read(&path) {
        if cached_seal_is_current(private, &cached, plain) {
            return Ok(cached);
        }
        tracing::info!("the kept sealed pack is not under the current key; sealing afresh");
    }
    let sealed = codec.seal(plain.to_vec())?;
    let tmp = path.with_extension("pack.tmp");
    if std::fs::create_dir_all(path.parent().unwrap_or(ctx.git_dir))
        .and_then(|()| std::fs::write(&tmp, &sealed))
        .and_then(|()| std::fs::rename(&tmp, &path))
        .is_err()
    {
        tracing::warn!("could not keep the sealed pack; an interrupted push would re-seal it");
    }
    Ok(sealed)
}

/// Whether kept sealed bytes can be stored for `plain` now: they must open, tags and all,
/// under the CURRENT write epoch's key (a number alone is not enough: the key behind an epoch
/// number changes if its anchor's author stops being a maintainer) and hash back to `plain`
/// (a bit-flipped file would otherwise be stored under a self-consistent hash, unreadable
/// for good).
fn cached_seal_is_current(
    private: &forge_core::private::Private,
    cached: &[u8],
    plain: &[u8],
) -> bool {
    let header_epoch = forge_core::private::PackHeader::parse(
        cached
            .get(..forge_core::private::pack::HEADER_LEN)
            .unwrap_or_default(),
        cached.len() as u64,
    )
    .map(|h| h.epoch());
    header_epoch == Ok(private.write_epoch())
        && private
            .open_pack(cached, cached.len() as u64)
            .is_ok_and(|opened| opened == plain)
}

/// Where [`seal_for_push`] keeps the sealed bytes of `plain` for this repository.
fn sealed_cache_path(ctx: &PushContext<'_>, plain: &[u8]) -> std::path::PathBuf {
    ctx.git_dir.join("dash").join("sealed").join(format!(
        "{}-{}.pack",
        ctx.repo.id(),
        hex::encode(forge_core::private::keys::sha256(plain))
    ))
}

/// Drop the sealed pack this push kept ([`sealed_cache_path`]) once its refs landed: a retry
/// no longer needs it. Kept until then, so a push that stored its pack and failed at the refs
/// is retried with the same sealed bytes (the same hash: found recorded, not stored and paid
/// for again, D-601). Only this push's own file: another pack's pending retry keeps its own.
fn forget_sealed(path: Option<&std::path::Path>) {
    if let Some(p) = path {
        let _ = std::fs::remove_file(p);
    }
}

/// The pack being pushed, with the facts every storage step needs.
struct PackJob<'a> {
    bytes: &'a [u8],
    meta: PackMeta,
    pack_hash: [u8; 32],
    object_count: u64,
    chunk_count: u32,
}

impl<'a> PackJob<'a> {
    fn new(bytes: &'a [u8], object_count: u64) -> Result<Self> {
        let meta = PackMeta::for_bytes(bytes);
        let pack_hash = meta.pack_hash_bytes()?;
        let chunks = split(bytes).len();
        let chunk_count = u32::try_from(chunks)
            .map_err(|_| anyhow!("pack has too many chunks ({chunks}) for a u32 journal"))?;
        Ok(Self {
            bytes,
            meta,
            pack_hash,
            object_count,
            chunk_count,
        })
    }
}

/// What an interrupted push already stored of this pack on Platform (its journal), when this
/// push stores the pack there: the part of the quote and of the bytes a resume does not pay
/// again (ECON-12).
#[derive(Debug, Default, PartialEq, Eq)]
struct Resumed {
    /// Chunks the journal confirms.
    chunks: u32,
    /// What those chunks cost.
    credits: u64,
    /// Their bytes.
    bytes: u64,
}

impl Resumed {
    /// "resuming: N of M chunks already stored", when there are any.
    fn say(&self, ctx: &PushContext<'_>, total_chunks: u32) {
        if self.chunks > 0 {
            ctx.say(&format!(
                "resuming: {} of {total_chunks} chunks already stored",
                self.chunks
            ));
        }
    }
}

fn resumed_chunks(ctx: &PushContext<'_>, job: &PackJob<'_>, jpath: &std::path::Path) -> Resumed {
    if !ctx.policy.resolved.platform {
        return Resumed::default();
    }
    let journal = crate::journal::load_or_new(jpath, &job.meta.pack_hash, job.chunk_count);
    stored_chunks(job.bytes.len() as u64, &journal)
}

/// Which of a `pack_len`-byte pack's chunks `journal` records as stored, what they cost and
/// their bytes (every chunk is full except the last, as [`split`] cuts them).
fn stored_chunks(pack_len: u64, journal: &forge_core::platform::PushJournal) -> Resumed {
    let payload = forge_core::pack::DOC_PAYLOAD_MAX as u64;
    let seqs: BTreeSet<u32> = journal
        .uploaded
        .iter()
        .map(|e| e.seq)
        .filter(|seq| u64::from(*seq) * payload < pack_len)
        .collect();
    let lens: Vec<u64> = seqs
        .iter()
        .map(|seq| payload.min(pack_len - u64::from(*seq) * payload))
        .collect();
    Resumed {
        chunks: u32::try_from(lens.len()).unwrap_or(u32::MAX),
        credits: lens.iter().map(|l| push_fees::chunks(*l)).sum(),
        bytes: lens.iter().sum(),
    }
}

/// The objects the browse index this push publishes will cover: the pack's own, or, when
/// the push folds the live fragments into one index (every 16th push,
/// `RepoService::publish_push_locator`), theirs too, which a Platform-stored index pays
/// for in chunks. A policy that stores nothing on Platform (and cannot fall back to it)
/// pays nothing for the index's size, so it is not read. When the manifests or the members
/// cannot be read, the pack's own objects (a fold then goes unpriced; the push's own manifest
/// read, which follows, fails it in that case).
async fn folded_index_objects(ctx: &PushContext<'_>, objects: u64) -> u64 {
    let resolved = &ctx.policy.resolved;
    if !(resolved.platform || resolved.platform_fallback) {
        return objects;
    }
    let (manifests, roles) = futures::join!(
        ctx.svc.read_pack_manifests(ctx.repo),
        ctx.svc.copy_roles(ctx.repo)
    );
    let (Ok(manifests), Ok(roles)) = (manifests, roles) else {
        return objects;
    };
    forge_core::repo::push_index_objects(&manifests, &roles, objects)
}

/// The policy's external targets, built from the user's profiles (secrets resolved here,
/// never logged).
fn external_targets(ctx: &PushContext<'_>) -> Result<Vec<ExternalTarget>> {
    let http = forge_core::storage::http_client();
    ctx.policy
        .resolved
        .external
        .iter()
        .map(|(name, profile)| {
            let target = if ctx.policy.shared_targets.contains(name) {
                ExternalTarget::from_shared_profile(name, profile)
            } else {
                ExternalTarget::from_profile(name, profile, &http)
            };
            target.with_context(|| format!("storage profile {name:?}"))
        })
        .collect()
}

/// Replicate the pack to the policy's targets (plus the Platform fallback when armed and
/// needed). Platform chunks upload resumably through the push journal at `jpath`, so an
/// interrupted push resumes without re-paying (PRD 02 §A).
async fn store_pack(
    ctx: &PushContext<'_>,
    job: &PackJob<'_>,
    externals: &[ExternalTarget],
    jpath: &std::path::Path,
    fallback_extra: u64,
) -> Result<Replication> {
    let resolved = &ctx.policy.resolved;
    let journal_store = crate::journal::FileJournalStore::new(jpath.to_path_buf());
    let platform_target = || {
        let journal = crate::journal::load_or_new(jpath, &job.meta.pack_hash, job.chunk_count);
        if !journal.uploaded.is_empty() {
            tracing::info!(
                resumed_chunks = journal.uploaded.len(),
                total = job.chunk_count,
                "resuming interrupted push from journal"
            );
        }
        PlatformChunkTarget::resumable(
            ctx.svc,
            ctx.repo,
            forge_core::storage::PLATFORM_PROFILE,
            journal,
            &journal_store,
        )
    };
    let chain = resolved.platform.then(platform_target);
    // One progress line per target, printed the moment it is stored and verified.
    let progress = ctx.progress;
    let bytes_len = job.bytes.len() as u64;
    let report = move |o: &StoreOutcome<'_>| {
        let (text, event) = progress::target_line(o, bytes_len);
        progress.emit(&text, &event);
    };
    let observed: Vec<Observed<'_>> = externals
        .iter()
        .map(|t| t as &dyn StorageTarget)
        .chain(chain.iter().map(|c| c as &dyn StorageTarget))
        .map(|t| Observed::new(t, &report))
        .collect();
    let targets: Vec<&dyn StorageTarget> =
        observed.iter().map(|t| t as &dyn StorageTarget).collect();

    // No policy (Platform only): keep the pre-policy behaviour exactly — the chunk
    // upload's own typed error (NotAMember, InsufficientCredits, …) under
    // the familiar context, with no policy/fallback advice that cannot apply.
    if let (true, 1, Some(chain)) = (resolved.external.is_empty(), resolved.total(), &chain) {
        let uris = Observed::new(chain, &report)
            .store(job.bytes, &job.meta)
            .await
            .context("uploading pack chunks")?;
        return Ok(Replication {
            replicas: vec![Replica {
                target: forge_core::storage::PLATFORM_PROFILE.into(),
                uris,
                platform: true,
            }],
            failures: Vec::new(),
        });
    }

    let err = match replicate(&targets, job.bytes, &job.meta, resolved.replicas).await {
        Ok(rep) => return Ok(rep),
        Err(err) => err,
    };
    if !resolved.platform_fallback {
        return Err(UserError::storage_policy_not_met(&err, "push failed", false).into());
    }

    // The external copies could not meet N: keep what did confirm, and add the on-chain
    // copy the user opted into as the fallback (costed and guarded like any paid write: the
    // whole push again, with what storing this pack on Platform adds, `fallback_extra`).
    ctx.say(&err.to_string());
    ctx.progress.priced_note(fallback_extra, |note| {
        format!(
            "dash.platformFallback: storing the pack on Platform instead adds est. {} DASH{note}",
            dash(fallback_extra)
        )
    });
    let total = ctx.approved.get().saturating_add(fallback_extra);
    let note = if ctx.stored_a_pack.get() {
        policy::NOTE_FALLBACK_AFTER_A_PACK
    } else {
        policy::NOTE_NOTHING_PAID_ON_PLATFORM
    };
    policy::enforce(total, ctx.policy, true, note)?;
    ctx.require_funds(fallback_extra).await?;
    ctx.approved.set(total);
    let fallback = platform_target();
    let fallback = Observed::new(&fallback, &report);
    let chain_rep = replicate(&[&fallback as &dyn StorageTarget], job.bytes, &job.meta, 1)
        .await
        .map_err(|e| {
            let mut u = UserError::storage_policy_not_met(&err, "push failed", true)
                .note(NOTE_PLATFORM_CHUNKS_JOURNALED);
            u.cause = Some(format!(
                "{}; platform (dash.platformFallback): {}",
                u.cause.unwrap_or_default(),
                e.failures
                    .iter()
                    .map(|f| f.reason.as_str())
                    .collect::<Vec<_>>()
                    .join("; ")
            ));
            anyhow::Error::from(u)
        })?;
    let mut replicas = err.confirmed;
    replicas.extend(chain_rep.replicas);
    Ok(Replication {
        replicas,
        failures: err.failures,
    })
}

/// Write the pack's `packManifest` recording every confirmed copy.
async fn record_pack(
    ctx: &PushContext<'_>,
    job: &PackJob<'_>,
    replication: &Replication,
) -> Result<()> {
    record_pack_kind(ctx, job, replication, KIND_GIT_PACK).await
}

/// [`record_pack`] of a pack of `kind` (0, or 64 for a members-only pack).
async fn record_pack_kind(
    ctx: &PushContext<'_>,
    job: &PackJob<'_>,
    replication: &Replication,
    kind: u8,
) -> Result<()> {
    for f in &replication.failures {
        ctx.say(&format!(
            "warning: {} did not confirm: {}",
            f.target, f.reason
        ));
    }
    let stored = StoredArtifact::from_replication(replication, job.bytes)
        .context("recording the confirmed copies")?;
    ctx.svc
        .write_pack_manifest(
            ctx.repo,
            &PackManifestInput {
                pack_hash: job.pack_hash,
                kind: u64::from(kind),
                size_bytes: job.bytes.len() as u64,
                object_count: job.object_count,
                chunk_count: stored.chunk_count,
                storage: stored.storage,
                uris: stored.uris,
                // An incremental push supersedes nothing and carries no flatIndex tips.
                supersedes: Vec::new(),
                tips: Vec::new(),
            },
        )
        .await
        .context("writing pack manifest")?;
    // Paid for and recorded: say so now (a `stored` event), so a push that then fails at its
    // refs still reports it (D-601).
    let (text, event) = progress::stored_line(
        &job.meta.pack_hash,
        job.bytes.len() as u64,
        job.object_count,
    );
    ctx.progress.emit(&text, &event);
    let confirmed: Vec<&str> = replication
        .replicas
        .iter()
        .map(|r| r.target.as_str())
        .collect();
    ctx.say(&format!(
        "pack {} ({}) stored on {} ({} verified)",
        progress::abbrev(&job.meta.pack_hash, 12),
        human_bytes(job.bytes.len() as u64),
        confirmed.join(", "),
        confirmed.len()
    ));
    Ok(())
}

/// A dry run's price when this identity already recorded the pack (a retry of a push that
/// stored it, then failed at its refs): the real push never stores it again (its own manifest
/// is accepted, or the push refuses, E507), so only the refs are priced, and a retry is
/// neither charged for the pack again nor refused by a spend cap for it (D-601). Says so
/// (`recorded`) and returns the `platform` line.
/// Otherwise `full`, the pack's price.
async fn dry_run_writes(
    ctx: &PushContext<'_>,
    job: &PackJob<'_>,
    plain: &[u8],
    progress: Progress,
    full: (String, serde_json::Value),
) -> (String, serde_json::Value) {
    if !recorded_by_me(ctx, job, plain).await {
        return full;
    }
    let (text, event) = progress::recorded_line(&job.meta.pack_hash);
    progress.emit(&text, &event);
    // A recorded pack: the refs, and the history index a real push would add to them.
    let history = history_credits(ctx, ctx.policy.resolved.platform);
    progress::platform_line(&PlatformWrites {
        chunks: 0,
        manifests: ctx.history_cost.get().map_or(0, |c| c.manifests()),
        ref_updates: ctx.ref_updates,
        est_credits: push_fees::estimate_ref_updates(ctx.ref_updates as u64) + history,
        history_bytes: ctx.history_cost.get().map_or(0, |c| c.plain_len()),
    })
}

/// Whether this identity already wrote a `packManifest` for this pack (one indexed read, no
/// download). Unreadable counts as no: the dry run then prices the pack in full.
///
/// A dry run prices the plaintext pack (it seals nothing), while a private repository records
/// the SEALED pack's hash. The sealed bytes an earlier push kept for this plaintext
/// ([`sealed_cache_path`]) are what a real push would store again, so their hash is the one
/// looked up when they are there.
async fn recorded_by_me(ctx: &PushContext<'_>, job: &PackJob<'_>, plain: &[u8]) -> bool {
    let sealed = std::fs::read(sealed_cache_path(ctx, plain))
        .ok()
        .and_then(|b| PackMeta::for_bytes(&b).pack_hash_bytes().ok());
    let hash = sealed.unwrap_or(job.pack_hash);
    ctx.svc
        .read_pack_copies(ctx.repo, hash)
        .await
        .is_ok_and(|copies| copies.iter().any(|m| m.owner_id == ctx.identity))
}

/// Whether this pack is already recorded and readable, so the push stores nothing. `false`
/// when no manifest names it, or when none is readable and none is this identity's: forge-v2
/// gives every uploader its own manifest slot (the pack indexes include `$ownerId`) so that
/// nobody's dead or hostile copy can block an honest upload, and this push stores its own.
/// This identity's own unreadable copy cannot be replaced (its slot is taken), so that case
/// refuses, pointing at `dg reseed --from-local`.
async fn already_recorded(ctx: &PushContext<'_>, job: &PackJob<'_>) -> Result<bool> {
    let copies = ctx
        .svc
        .read_pack_copies(ctx.repo, job.pack_hash)
        .await
        .context("checking for an existing manifest of this pack")?;
    if copies.is_empty() {
        return Ok(false);
    }
    match confirm_existing_manifest(ctx, job, &copies).await {
        Ok(()) => Ok(true),
        Err(e) if !copies.iter().any(|m| m.owner_id == ctx.identity) => {
            ctx.say(&format!(
                "no recorded copy of pack {} is readable ({e:#}); storing this push's own copy",
                progress::abbrev(&job.meta.pack_hash, 12)
            ));
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

/// This pack already has a manifest (an earlier push recorded it). Accept it only if at
/// least one recorded copy is readable and hash-matches; otherwise refuse — before this
/// push pays for anything — naming the dead copies and the way back.
///
/// A Platform-tier (`storage = 0`) manifest written by THIS identity for a pack of the
/// same size is accepted without a download: its chunks were confirmed at consensus when
/// it was written, and a plain Platform re-push (the common "interrupted after the
/// manifest" resume) must not re-download the whole pack to find that out. On forge-v2 a
/// manifest from someone else is never taken on trust: it is read and verified, since a
/// hostile member could post a manifest with the right hash and no bytes behind it.
async fn confirm_existing_manifest(
    ctx: &PushContext<'_>,
    job: &PackJob<'_>,
    copies: &[forge_core::repo::PackManifestInfo],
) -> Result<()> {
    let short = progress::abbrev(&job.meta.pack_hash, 12);
    let mine_on_chain = copies.iter().any(|m| {
        m.storage == 0
            && m.owner_id == ctx.identity
            && m.chunk_count == u64::from(job.chunk_count)
            && m.size_bytes == job.bytes.len() as u64
    });
    if mine_on_chain {
        ctx.say(&format!(
            "pack {short} is already stored on Platform by an earlier push; not storing it again"
        ));
        return Ok(());
    }
    let mut reader = PackReader::from_user_config();
    if let Some(cap) = crate::git::max_pack_input()? {
        reader = reader.with_max_body_bytes(cap);
    }
    let contract = ctx.svc.repo_contract(ctx.repo).await?;
    let roles = ctx.svc.copy_roles(ctx.repo).await?;
    let refs: Vec<&forge_core::repo::PackManifestInfo> = copies.iter().collect();
    match ctx
        .svc
        .fetch_best_copy(ctx.repo, &contract, &refs, &roles, &reader)
        .await
    {
        Ok((bytes, _)) if PackMeta::for_bytes(&bytes).pack_hash == job.meta.pack_hash => {
            ctx.say(&format!(
                "pack {short} was already recorded by an earlier push and is still \
                 readable; not storing it again"
            ));
            Ok(())
        }
        other => {
            let why = match other {
                Ok(_) => "bytes did not match".to_string(),
                Err(e) => e.to_string(),
            };
            let recorded = copies
                .iter()
                .map(|m| {
                    if m.uris.is_empty() {
                        format!("Platform chunks of {}", m.owner_id)
                    } else {
                        m.uris.join(", ")
                    }
                })
                .collect::<Vec<_>>()
                .join("; ");
            Err(UserError::new(
                codes::RECORDED_COPY_LOST,
                format!("push refused: pack {short} is already recorded, and no recorded copy is readable"),
            )
            .cause(format!("pack {short}… already recorded at {recorded}: {why}"))
            .fix(format!(
                "re-upload it from this clone: `dg reseed {} --from-local` (run inside this repository; a private repo's sealed copy is only kept by the clone that pushed it), then push again",
                ctx.repo_label
            ))
            .fix("restore that storage, then push again")
            .note("nothing was stored and no ref was updated")
            .into())
        }
    }
}

/// Publish the browse-index fragment over the pack just stored, to the same targets that
/// confirmed the pack, so the repo is browsable without waiting for a repack.
///
/// Best-effort and reported, never fatal: the push is already stored and paid for by this
/// point, and a repo whose index is behind still clones, fetches and pushes — it just falls
/// back to the whole-pack path until the next push or repack refreshes the index.
async fn publish_browse_index(ctx: &PushContext<'_>, index: PendingIndex) -> StoredWith {
    let PendingIndex {
        parsed,
        pack_hash,
        replication,
        externals,
    } = index;
    let stored = StoredWith {
        replication,
        externals,
    };
    if !publishes_browse_index() {
        tracing::info!("DASH_FORGE_NO_BROWSE_INDEX set; not publishing a browse-index fragment");
        return stored;
    }
    let chain = stored.platform_target(ctx);
    let targets = stored.targets(chain.as_ref());
    let required = ctx.policy.resolved.replicas.min(targets.len()).max(1);
    let target = RepackTarget::Replicated {
        targets: &targets,
        required,
    };
    match ctx
        .svc
        .publish_push_locator(ctx.repo, &parsed, pack_hash, target)
        .await
    {
        Ok(forge_core::repo::PushIndexOutcome::Fragment { pack_ref, .. }) => {
            tracing::info!(pack_ref, "published browse-index fragment");
        }
        Ok(forge_core::repo::PushIndexOutcome::Consolidated { folded, .. }) => {
            tracing::info!(folded, "folded browse-index fragments into one locator");
        }
        Ok(forge_core::repo::PushIndexOutcome::Skipped(skip)) => index_skipped(ctx, &skip),
        // The pack is stored and fine: only its index is missing.
        Err(e) => index_skipped(ctx, &reindex_skip(format!("{e:#}"))),
    }
    stored
}

/// The browse index goes last: waiting for a lagging node to list the pack's manifest (D-920)
/// must never hold the refs back, and a push is complete without its index. It is published
/// even when the refs failed: the pack is stored, and a retry finds it recorded and stores
/// (and indexes) nothing again.
async fn publish_index_after_refs(
    ctx: Option<&PushContext<'_>>,
    index: Option<PendingIndex>,
) -> Option<StoredWith> {
    match (ctx, index) {
        (Some(ctx), Some(index)) => Some(publish_browse_index(ctx, index).await),
        _ => None,
    }
}

/// Where a push's pack went: its browse artifacts go to the same places.
struct StoredWith {
    replication: Replication,
    externals: Vec<ExternalTarget>,
}

impl StoredWith {
    /// The Platform chunk target, when the pack is on Platform.
    fn platform_target<'c>(&self, ctx: &'c PushContext<'c>) -> Option<PlatformChunkTarget<'c>> {
        self.replication.has_platform().then(|| {
            PlatformChunkTarget::new(ctx.svc, ctx.repo, forge_core::storage::PLATFORM_PROFILE)
        })
    }

    /// The external targets that confirmed the pack, plus `chain` (the Platform target).
    fn targets<'t>(
        &'t self,
        chain: Option<&'t PlatformChunkTarget<'_>>,
    ) -> Vec<&'t dyn StorageTarget> {
        let mut targets: Vec<&dyn StorageTarget> = self
            .externals
            .iter()
            .filter(|t| {
                self.replication
                    .replicas
                    .iter()
                    .any(|r| r.target == StorageTarget::name(*t))
            })
            .map(|t| t as &dyn StorageTarget)
            .collect();
        if let Some(c) = chain {
            targets.push(c);
        }
        targets
    }
}

/// Whether this push publishes browse artifacts. `DASH_FORGE_NO_BROWSE_INDEX=1` skips them on
/// purpose, for a test repo that must stay unindexed so the web app's in-browser fallback clone
/// (and its history walk) is what gets exercised.
fn publishes_browse_index() -> bool {
    !matches!(
        std::env::var("DASH_FORGE_NO_BROWSE_INDEX").as_deref(),
        Ok("1" | "true")
    )
}

/// Compute the history index of the default branch's new tip, when this push moves the default
/// branch (`None` otherwise, or when it cannot be computed: the push never fails for it). Local
/// work plus the manifest list the push reads anyway.
async fn prepare_push_history(
    svc: &RepoService<'_>,
    repo: &RepoRef,
    planned: &[Planned],
    git_dir: &Path,
    progress: Progress,
) -> Option<PushHistory> {
    // The repository's config names the default branch. A config that cannot be read skips the
    // index (a guess could index the wrong branch). A repository with no default branch in its
    // config (a lagging node that does not list a just-created repo's config yet) uses the one
    // forge-import names when it spawned this push, else `main`.
    let default = match svc.read_default_branch(repo).await {
        Ok(Some(b)) => b,
        Ok(None) => {
            default_branch_hint().unwrap_or_else(|| forge_core::repo::DEFAULT_BRANCH.to_string())
        }
        Err(e) => {
            progress.note(&format!(
                "the default branch could not be read ({e}); no history index this push"
            ));
            return None;
        }
    };
    let want = format!("refs/heads/{default}");
    let tip_hex = planned
        .iter()
        .filter(|p| p.reject.is_none() && p.spec.dst == want)
        .find_map(|p| p.new_oid.clone())?;
    let tip = forge_core::pack::historyindex::parse_hex_oid(tip_hex.as_bytes()).ok()?;
    let prepared = async {
        let plan = svc.plan_history_publish(repo, tip).await?;
        let dir = git_dir.to_path_buf();
        tokio::task::spawn_blocking(move || {
            forge_core::repo::prepare_history_index(&dir, tip, &plan)
        })
        .await
        .map_err(|e| forge_core::error::Error::Io(e.to_string()))?
    }
    .await;
    match prepared {
        Ok(p) => p.map(|prepared| PushHistory {
            prepared,
            branch: want,
        }),
        Err(e) => {
            progress.note(&format!(
                "the history index was not computed ({e}); the web walks history for this tip"
            ));
            None
        }
    }
}

/// The history index a push computed, with the ref (`refs/heads/<default>`) it describes.
struct PushHistory {
    prepared: PreparedHistory,
    branch: String,
}

/// Say, on every push's output and in the report file, that the history index was not published
/// and how to publish it (the `historySkipped` event; forge-import turns it into a warning).
fn history_skipped(ctx: &PushContext<'_>, why: &str) {
    let fix = format!("dg repo reindex {}", ctx.repo_label);
    let message = format!(
        "the history index was not published ({why}); the web walks history for this tip until \
         `{fix}` publishes it"
    );
    let event = serde_json::json!({
        "event": "historySkipped",
        "message": forge_core::user_error::redact(&message),
        "fix": fix,
    });
    Progress {
        enabled: true,
        ..ctx.progress
    }
    .emit(&format!("dash: warning: {message}"), &event);
    progress::report(&event);
}

/// The default branch forge-import names for a repository it created a moment ago
/// (`DASH_FORGE_DEFAULT_BRANCH`), honoured only in a push forge-import spawned
/// (`DASH_FORGE_SPAWNED_BY=forge-import`): a stray variable in a user's shell never picks the
/// branch an index describes.
fn default_branch_hint() -> Option<String> {
    let spawned = secret_scan::spawned_by_import();
    spawned
        .then(|| std::env::var("DASH_FORGE_DEFAULT_BRANCH").ok())
        .flatten()
        .filter(|b| !b.is_empty())
}

/// Where the history index of a push that stores no pack of its own goes: to `replication`'s
/// places, as [`PublicPack::quote`] priced it, when the cost guard approved it with the push.
/// A guard that declined the push with it approved the refs alone: then the index is skipped with
/// a `historySkipped` event and left to `dg repo reindex`, and the refs still land.
fn history_alone(
    ctx: &PushContext<'_>,
    approved: &policy::Approved,
    replication: Replication,
) -> HistoryTarget {
    if ctx.history_cost.get().is_none() {
        return HistoryTarget::None;
    }
    match &approved.declined {
        None => HistoryTarget::Alone(replication),
        Some(why) => {
            history_skipped(ctx, &format!("the cost guard declined it: {why}"));
            HistoryTarget::None
        }
    }
}

/// Where the policy stores a new artifact: its external targets, and Platform when it
/// includes Platform.
fn policy_replication(ctx: &PushContext<'_>) -> Replication {
    let resolved = &ctx.policy.resolved;
    let replicas = resolved
        .external
        .iter()
        .map(|(name, _)| forge_core::storage::Replica {
            target: name.clone(),
            uris: Vec::new(),
            platform: false,
        })
        .chain(resolved.platform.then(|| forge_core::storage::Replica {
            target: forge_core::storage::PLATFORM_PROFILE.into(),
            uris: Vec::new(),
            platform: true,
        }))
        .collect();
    Replication {
        replicas,
        failures: Vec::new(),
    }
}

/// The history index names the tip the default branch has now: published once the refs
/// converged and only when the default branch reads at the tip it was computed for (a rejected
/// or raced default ref gets none), to where the push's pack went (or its recorded copies).
async fn publish_history_after_refs(
    ctx: &PushContext<'_>,
    history: PushHistory,
    target: HistoryTarget,
    stored: Option<StoredWith>,
    final_refs: &[(String, RefState)],
) {
    if matches!(target, HistoryTarget::None) {
        return;
    }
    if !history_tip_landed(&history, final_refs) {
        history_skipped(ctx, "the default branch did not land at the pushed tip");
        return;
    }
    match (target, stored) {
        (HistoryTarget::WithPack, Some(stored)) => {
            publish_history(ctx, history.prepared, stored).await;
        }
        (HistoryTarget::Alone(replication), _) => {
            publish_history_alone(ctx, history.prepared, replication).await;
        }
        // Priced with a pack whose browse index was not handed back: nowhere known to put it.
        (HistoryTarget::WithPack | HistoryTarget::None, _) => {
            history_skipped(ctx, "the pack's storage targets were not available");
        }
    }
}

/// Whether the refs read after the push show the index's branch at the index's tip.
fn history_tip_landed(history: &PushHistory, final_refs: &[(String, RefState)]) -> bool {
    let want = hex::encode(history.prepared.index().tip);
    final_refs.iter().any(|(name, state)| {
        *name == history.branch && matches!(state, RefState::Resolved { oid, .. } if *oid == want)
    })
}

/// Publish the history index of a push that stored no pack of its own, to `replication`'s
/// places (the ones it was priced for).
async fn publish_history_alone(
    ctx: &PushContext<'_>,
    history: PreparedHistory,
    replication: Replication,
) {
    let externals = match external_targets(ctx) {
        Ok(t) => t,
        Err(e) => {
            history_skipped(ctx, &format!("{e:#}"));
            return;
        }
    };
    publish_history(
        ctx,
        history,
        StoredWith {
            replication,
            externals,
        },
    )
    .await;
}

/// Publish the history index this push computed, to where its pack went. Best-effort and
/// reported, never fatal: the refs have landed.
async fn publish_history(ctx: &PushContext<'_>, history: PreparedHistory, stored: StoredWith) {
    let chain = stored.platform_target(ctx);
    let targets = stored.targets(chain.as_ref());
    let required = ctx.policy.resolved.replicas.min(targets.len()).max(1);
    let target = RepackTarget::Replicated {
        targets: &targets,
        required,
    };
    match ctx.svc.store_history_index(ctx.repo, history, target).await {
        Ok(p) => {
            let kind = if p.delta { "delta" } else { "full" };
            tracing::info!(rows = p.rows, kind, "published the history index");
            ctx.progress.emit(
                &format!(
                    "dash: history index published ({kind}, {} {}, {} {})",
                    p.rows,
                    members::plural(p.rows, "path", "paths"),
                    p.commit_count,
                    members::plural(p.commit_count, "commit", "commits")
                ),
                &serde_json::json!({
                    "event": "historyIndex",
                    "delta": p.delta,
                    "paths": p.rows,
                    "commits": p.commit_count,
                }),
            );
        }
        Err(e) => history_skipped(ctx, &format!("{e:#}")),
    }
}

/// A skip whose repair is `dg repo reindex` (the pack is stored; only its index is missing).
fn reindex_skip(reason: impl Into<String>) -> forge_core::repo::IndexSkip {
    forge_core::repo::IndexSkip {
        reason: reason.into(),
        remedy: forge_core::repo::IndexRemedy::Reindex,
    }
}

/// Say that the push left its browse index unpublished (D-920), on the push's output in every
/// mode (a `-q` push too) and in the report file: the dashpay/dash import only ever logged it,
/// so an 18,452-chunk repository landed unbrowsable and nobody knew. forge-import turns the
/// event into a summary warning; `dg init` prints it.
fn index_skipped(ctx: &PushContext<'_>, skip: &forge_core::repo::IndexSkip) {
    let fix = skip.fix(&ctx.repo_label);
    let (text, event) = progress::index_skipped_line(&skip.reason, fix.as_deref());
    Progress {
        enabled: true,
        ..ctx.progress
    }
    .emit(&text, &event);
    progress::report(&event);
}

/// Turn the plan + post-push ref state into per-ref outcomes. A rejected spec keeps its
/// pre-write reason; an accepted one is confirmed only if the ref converged to the pushed
/// tip (or vanished, for a delete) — a lingering divergence is a late non-fast-forward.
fn finalize_outcomes(
    planned: Vec<Planned>,
    final_refs: &[(String, RefState)],
    dry_run: bool,
) -> Vec<PushOutcome> {
    let mut outcomes = Vec::with_capacity(planned.len());
    for p in planned {
        if let Some(why) = p.reject {
            outcomes.push(PushOutcome::Error(p.spec.dst, why));
            continue;
        }
        if dry_run {
            outcomes.push(PushOutcome::Ok(p.spec.dst));
            continue;
        }
        let state = final_refs
            .iter()
            .find(|(n, _)| *n == p.spec.dst)
            .map(|(_, s)| s);
        let outcome = match &p.new_oid {
            None => match state {
                None | Some(RefState::Unborn) => PushOutcome::Ok(p.spec.dst),
                _ => PushOutcome::Error(p.spec.dst, "delete did not take effect".to_string()),
            },
            Some(expected) => match state {
                Some(RefState::Resolved { oid, .. }) if oid == expected => {
                    PushOutcome::Ok(p.spec.dst)
                }
                Some(RefState::Diverged { .. }) => PushOutcome::Error(
                    p.spec.dst,
                    "non-fast-forward (lost concurrent race)".to_string(),
                ),
                _ => {
                    PushOutcome::Error(p.spec.dst, "ref did not converge to pushed tip".to_string())
                }
            },
        };
        outcomes.push(outcome);
    }
    outcomes
}

/// Decode a 40-hex git oid to its 20 raw bytes.
fn oid_to_bytes(oid: &str) -> Result<Vec<u8>> {
    let raw = hex::decode(oid).map_err(|e| anyhow!("oid {oid:?} is not hex: {e}"))?;
    if raw.len() != 20 {
        bail!("oid {oid:?} is not 20 bytes (sha1)");
    }
    Ok(raw)
}

/// Resolve the network and its forge-v2 contracts. Precedence, field by field: the
/// environment (`DASH_FORGE_NETWORK`, `DASH_FORGE_DEVNET_NAME`, `DASH_FORGE_DAPI_ADDRESSES`,
/// `DASH_FORGE_QUORUM_URL` — what `dg` and forge-import set per invocation) > git config
/// (`dash.network`, `dash.devnetName`, `dash.dapiAddresses`, `dash.quorumUrl`) > the network
/// `dg auth new` / `dg auth login` saved in `config.toml` > the embedded deployment > mainnet
/// (`NetworkSettings::for_git_helper`).
pub(crate) fn network_target() -> Result<NetworkTarget> {
    resolve_network(NetworkSettings::for_git_helper(crate::git::config_get)?)
}

fn resolve_network(settings: NetworkSettings) -> Result<NetworkTarget> {
    settings.resolve().context(
        "resolving the network (DASH_FORGE_NETWORK / git config dash.network / dg's config.toml)",
    )
}

/// Whether `DASH_FORGE_SKIP_WRITE_PRECHECK` asks to bypass [`write_access_denied`].
fn skip_write_precheck() -> bool {
    matches!(
        std::env::var("DASH_FORGE_SKIP_WRITE_PRECHECK").as_deref(),
        Ok("1" | "true")
    )
}

/// A bot's push plan ([`crate::bot_push::plan`]): `None` when the signer is not a Bot member of
/// the repository. A private repository refuses every ref (a bot never holds the members key).
/// The role read is advisory, as [`write_access_denied`]'s: when it fails, the push goes on as a
/// person's and consensus decides.
async fn bot_plan(
    conn: &Conn,
    svc: &RepoService<'_>,
    view: &PushView,
    specs: &[PushSpec],
) -> Result<Option<crate::bot_push::BotPlan>> {
    let me = conn.identity().id();
    let Ok(Some(forge_core::rules::v2::Role::Bot)) = MemberReader::new(&conn.client)
        .best_role(&conn.repo, &me)
        .await
    else {
        return Ok(None);
    };
    let label = conn.repo.display();
    let enforce = !skip_write_precheck();
    if conn.repo.visibility == forge_core::rules::v2::Visibility::Private {
        let mut plan = crate::bot_push::BotPlan::default();
        if enforce {
            plan.refused = specs
                .iter()
                .map(|s| {
                    (
                        s.dst.clone(),
                        "bots can't push to a private repository".to_owned(),
                    )
                })
                .collect();
            plan.error = Some(
                UserError::new(
                    codes::BOT_PUSH_NOT_ALLOWED,
                    format!("push rejected: bots can't push to {label}, a private repository"),
                )
                .cause("a bot never holds a private repository's key")
                .note(NOTE_PRECHECK),
            );
        }
        return Ok(Some(plan));
    }
    let s = conn.signer.as_ref().expect("signer loaded for a push");
    let collab = forge_core::collab::v2::Collab::new(&conn.client, &s.identity, &s.bridge);
    let access = collab.bot_push_access(&conn.repo, &me).await?;
    let patterns = svc.protected_patterns(&conn.repo).await.unwrap_or_default();
    let ring = view.ring.as_deref();
    // who pushed each ref's tip now: a bot deletes only the branches it pushed (`deleteOwnOnly`)
    let tip_by = |dst: &str| {
        view.remote_refs
            .iter()
            .find(|(n, _)| n == dst)
            .and_then(|(_, st)| match st {
                RefState::Resolved { author, .. } => Some(author.clone()),
                RefState::Diverged { heads } => heads.first().map(|h| h.author.clone()),
                RefState::Unborn => None,
            })
    };
    Ok(Some(crate::bot_push::plan(
        &access,
        specs,
        &label,
        |dst| {
            ring.and_then(|r| r.write_keys(dst))
                .map(|k| hex::encode(k.ref_name_hash(dst)))
        },
        |dst| forge_core::rules::matches_protected(dst, &patterns),
        |dst| tip_by(dst).is_some_and(|a| a == me),
        enforce,
    )))
}

/// The advisory write pre-check (see [`write_access_denied`]): the refused refs' outcomes
/// and the specs still to push. A non-member is refused everything; so is every push to an
/// archived repo unless pushed with `-o allow-archived`; a writer is refused
/// the protected refs.
async fn precheck(
    conn: &Conn,
    svc: &RepoService<'_>,
    specs: &[PushSpec],
    options: &OptionState,
) -> (Vec<PushOutcome>, Vec<PushSpec>) {
    let access = write_access_denied(conn, svc, specs).await;
    let everything = access.as_ref().is_some_and(|d| d.refs.is_empty());
    let archived = if everything || options.has_push_option(ALLOW_ARCHIVED_PUSH_OPTION) {
        None
    } else {
        archived_denied(conn, svc).await
    };
    let Some(denied) = archived.or(access) else {
        return (Vec::new(), specs.to_vec());
    };
    // The block says why and what to do; git's own `! [remote rejected]` lines (from the
    // per-ref reason) make the push fail.
    denied.error.eprint("dash: ");
    let mut event = denied.error.to_json();
    event["event"] = serde_json::json!("error");
    progress::report(&event);
    let (refused, allowed): (Vec<PushSpec>, Vec<PushSpec>) = specs
        .iter()
        .cloned()
        .partition(|s| denied.refs.is_empty() || denied.refs.contains(&s.dst));
    let refused = refused
        .into_iter()
        .map(|s| PushOutcome::Error(s.dst, denied.wire.to_string()))
        .collect();
    (refused, allowed)
}

/// The note on a push the helper refused before doing anything.
const NOTE_PRECHECK: &str = "checked before building or paying for anything: nothing was stored";

/// The push option that overrides the archived refusal ([`archived_denied`]).
pub const ALLOW_ARCHIVED_PUSH_OPTION: &str = "allow-archived";

/// `Some(refusal)` when the repo's current config is `archived`. Archiving is a client rule
/// (consensus still admits a member's writes, `forge-v2.md` §5), so the helper enforces it;
/// an unreadable config proceeds, like the membership check.
async fn archived_denied(conn: &Conn, svc: &RepoService<'_>) -> Option<Denied> {
    let config = svc.current_config(&conn.repo).await.ok()?;
    config
        .archived
        .then(|| archived_refusal(&conn.repo.display()))
}

/// The push refusal for an archived repo (E606).
fn archived_refusal(repo: &str) -> Denied {
    Denied {
        error: UserError::new(
            codes::ARCHIVED,
            format!("push rejected: {repo} is archived"),
        )
        .cause("a maintainer marked the repository archived (read-only by agreement)")
        .fix(format!(
            "ask a maintainer to run `dg repo unarchive {repo}`"
        ))
        .fix(format!(
            "push anyway: `git push -o {ALLOW_ARCHIVED_PUSH_OPTION} …` (Forge apps enforce archiving, not Platform)"
        ))
        .note(NOTE_PRECHECK),
        wire: "repository archived",
        refs: Vec::new(),
    }
}

/// A private repository needs the identity file's `ENCRYPTION` key (E306) and an accepted
/// wrap to it (E307/E308/E309): checked when the helper connects, so a clone by a non-member
/// fails with the reason and the fix rather than an empty repository.
async fn require_private_key(
    client: &PlatformClient,
    identity: &LoadedIdentity,
    bridge: &BridgeIdentity,
    repo: &RepoRef,
) -> Result<std::sync::Arc<forge_core::keyring::Keyring>> {
    let signer = forge_core::keyring::PrivateSigner {
        client,
        identity,
        bridge,
    };
    if !signer.can_open_private(repo)? {
        return Err(forge_core::keyring::no_encryption_key_held(&format!(
            "private repo {}",
            repo.display()
        ))
        .into());
    }
    let kr = signer.keyring(repo).await?;
    kr.require_key(repo)?;
    // The repair check (§5.6) on every visit by a maintainer: git cannot prompt to spend, so
    // the helper says what is wrong and the command that fixes it.
    let maintainer = kr.reader_role() == Some(forge_core::rules::v2::Role::Maintainer);
    if let (true, Some(r)) = (maintainer, kr.resolution().repair.as_ref()) {
        if r.rotate || !r.missing_wraps.is_empty() {
            eprintln!(
                "dash: the key of {} needs a repair ({}); run `dg repo keys repair {}`",
                repo.display(),
                if r.rotate {
                    "a non-member still holds the current key"
                } else {
                    "a member has no wrap for the current key"
                },
                repo.display()
            );
        }
    }
    Ok(std::sync::Arc::new(kr))
}

/// E301 — no identity file to sign with.
fn no_identity(why: impl Into<String>) -> anyhow::Error {
    UserError::new(codes::NO_IDENTITY, "no identity configured")
        .cause(why)
        .fix("`dg auth login` (your DashPay wallet) records a default key that git uses too; `dg auth login <file>`, `--mnemonic` or `dg auth new` do the same without a wallet")
        .fix("export DASH_FORGE_KEY=<identity file | keychain:… | dfk1:…> in the shell you run git in")
        .into()
}

/// The helper's own refusal of a push it can prove would be rejected: the block printed to
/// stderr, and the short per-ref reason git shows in `! [remote rejected] … (<reason>)`.
struct Denied {
    error: UserError,
    wire: &'static str,
    /// The refs refused; empty means the whole push.
    refs: Vec<String>,
}

/// `Some(refusal)` when the connected identity provably is not a member (no `writer` or
/// `maintainer` document) of the repo, and so cannot land any push.
///
/// Returns `None` — i.e. proceed — when membership cannot be determined. The read is
/// advisory: consensus (`ownerRefersTo`, 40120) is the authority, and a transient read
/// failure must not block a push a member is entitled to make.
async fn write_access_denied(
    conn: &Conn,
    svc: &RepoService<'_>,
    specs: &[PushSpec],
) -> Option<Denied> {
    let me = conn.identity().id();
    let role = MemberReader::new(&conn.client)
        .best_role(&conn.repo, &me)
        .await
        .ok()?;
    match role {
        None => {
            return Some(write_denied(
                &conn.repo.display(),
                &me,
                forkable(&conn.repo),
            ))
        }
        // a bot pushes under its grants: `bot_plan` judges each ref
        Some(forge_core::rules::v2::Role::Bot) => return None,
        // RC2 member roles: a triage member or reader cannot push (every push document claims
        // `r` 1, and their writer document's role is 2 or 3).
        Some(role) if !role.is_approver() => return Some(role_denied(&conn.repo, &me, role)),
        // A maintainer may update any ref.
        Some(forge_core::rules::v2::Role::Maintainer) => return None,
        // A writer (not a maintainer) cannot update a protected ref: its
        // `protectedRefUpdate` is maintainer-only at consensus. Refuse before the pack is
        // stored and paid for.
        Some(_) => {}
    }
    let patterns = svc.protected_patterns(&conn.repo).await.ok()?;
    // Deletes too: a delete of a protected ref is a `protectedRefUpdate`.
    let protected: Vec<&str> = specs
        .iter()
        .map(|s| s.dst.as_str())
        .filter(|d| forge_core::rules::matches_protected(d, &patterns))
        .collect();
    if protected.is_empty() {
        return None;
    }
    Some(protected_denied(&conn.repo.display(), &me, &protected))
}

/// The push refusal for a writer updating a protected ref.
fn protected_denied(repo: &str, me: &str, refs: &[&str]) -> Denied {
    Denied {
        error: UserError::new(
            codes::NOT_A_WRITER,
            format!(
                "push rejected: only maintainers of {repo} can update {}",
                refs.join(", ")
            ),
        )
        .cause("the ref matches the repo's protected patterns, and you are a writer")
        .fix(format!(
            "ask the owner to run `dg collab add {repo} {me} --role maintainer`"
        ))
        .fix("push to a branch that is not protected")
        .note(NOTE_PRECHECK),
        wire: "protected ref: maintainers only",
        refs: refs.iter().map(|r| (*r).to_string()).collect(),
    }
}

/// The push refusal for a triage member or reader: what their role allows.
fn role_denied(
    repo: &forge_core::scope::RepoRef,
    me: &str,
    role: forge_core::rules::v2::Role,
) -> Denied {
    let display = repo.display();
    let who = role.noun();
    let mut error = UserError::new(
        codes::NOT_A_WRITER,
        format!("push rejected: you are {who} of {display}, not a writer"),
    )
    .cause(forge_core::members::role_limits(role, repo).unwrap_or_default())
    .fix(format!(
        "ask the owner to run `dg collab add {display} {me} --role writer`"
    ));
    if forkable(repo) {
        error = error.fix(forge_core::user_error::fork_fix(&display));
    }
    Denied {
        error: error.note(NOTE_PRECHECK),
        wire: if role == forge_core::rules::v2::Role::Triage {
            "triage members cannot push"
        } else {
            "readers cannot push"
        },
        refs: Vec::new(),
    }
}

/// The push refusal for an identity that is not a member.
///
/// Worded unlike the consensus error (`40120`, "consensus refused"), so a caller (the e2e
/// suite) can tell this local refusal from a network verdict.
fn write_denied(repo: &str, me: &str, forkable: bool) -> Denied {
    let mut error = UserError::new(
        codes::NOT_A_WRITER,
        format!("push rejected: you are not a writer of {repo}"),
    )
    .cause("your identity has no writer or maintainer document for this repo");
    if forkable {
        error = error.fix(forge_core::user_error::fork_fix(repo));
    }
    Denied {
        error: error
            .fix(forge_core::user_error::join_fix(repo, me, "writer"))
            .note(NOTE_PRECHECK),
        wire: "not a writer of this repo",
        refs: Vec::new(),
    }
}

/// Whether someone who can't push to `repo` can propose a change from a fork: a private one has none.
fn forkable(repo: &forge_core::scope::RepoRef) -> bool {
    repo.visibility == forge_core::rules::v2::Visibility::Public
}

/// The key `dg` handed over ([`forge_core::key_handoff`]), read once at startup.
static HANDED_KEY: std::sync::OnceLock<forge_core::keystore::Secret> = std::sync::OnceLock::new();

/// Record the key [`forge_core::key_handoff::take`] read (`main` does, before anything else).
pub fn set_handed_key(key: forge_core::keystore::Secret) {
    let _ = HANDED_KEY.set(key);
}

/// The identity `dg` handed over, else the one at the key source `resolve` names (called
/// only when nothing was handed over).
fn handed_or_load(resolve: impl FnOnce() -> Result<PathBuf>) -> Result<BridgeIdentity> {
    match HANDED_KEY.get() {
        Some(key) => BridgeIdentity::from_source_text(key.expose())
            .context("loading the identity dg handed over"),
        None => load_identity(&resolve()?),
    }
}

/// Load the identity at `key_path`. A sealed key file with no way to get its passphrase (no
/// terminal, no DASH_FORGE_PASSPHRASE) is refused with the ways out, instead of the generic
/// "this command does not prompt".
pub fn load_identity(key_path: &Path) -> Result<BridgeIdentity> {
    let shown = forge_core::keystore::describe_key_source(key_path);
    // Only when no passphrase could be had does the file's kind matter.
    if !forge_core::sealed::passphrase_available()
        && forge_core::keystore::is_sealed_file(key_path)
        && !forge_core::unlock_cache::is_unlocked(key_path)
    {
        return Err(sealed_key_needs_passphrase(&shown).into());
    }
    BridgeIdentity::unlock_source_kept(key_path)
        .and_then(|key| BridgeIdentity::from_source_text(key.expose()))
        .with_context(|| format!("loading identity from {shown}"))
}

/// E303: a sealed key file, and no terminal to ask for its passphrase on.
fn sealed_key_needs_passphrase(shown: &str) -> UserError {
    UserError::new(
        codes::IDENTITY_UNREADABLE,
        "your key is sealed with a passphrase, and there is no terminal to ask for it on",
    )
    .cause(format!(
        "{shown} is passphrase-sealed; git-remote-dash asks for the passphrase on the terminal \
         (/dev/tty), and this git has none (or GIT_TERMINAL_PROMPT=0)"
    ))
    .fix("run the same git command in a terminal: it asks for the passphrase once")
    .fix("keep the key in the OS keychain, which needs no passphrase: `dg auth login` where a keychain is available (without DASH_FORGE_NO_KEYCHAIN)")
    .fix("push through dg, which asks once and hands the key to git: `dg init` pushes the current branch to this repository's remote (an existing repository is not paid for again)")
    .fix("scripts and CI: set DASH_FORGE_PASSPHRASE, or DASH_FORGE_KEY to a `dg auth export --format dfk1` key")
    .note("nothing was written")
}

/// `git-remote-dash --check-key`: load the signing key the way a push would (the handed key,
/// else `DASH_FORGE_KEY`, else the recorded default) and print `{"identityId": …}`. `dg` runs
/// it before it pays for a repository, so a push that could not sign is refused first.
pub fn check_key() -> Result<()> {
    // Without a handoff this has no repository, so no owner: it skips the per-owner
    // `identities/<owner>.identity.json` that `resolve_key_path` would try for a named URL.
    // `dg` always hands the key over, so its pre-flight never reaches this fallback.
    let bridge = handed_or_load(|| {
        std::env::var_os("DASH_FORGE_KEY")
            .map(PathBuf::from)
            .or(forge_core::keystore::configured_default_source()?.map(PathBuf::from))
            .ok_or_else(|| no_identity("neither DASH_FORGE_KEY nor a default identity is set"))
    })?;
    bridge.doc_op_key()?;
    println!(
        "{}",
        serde_json::json!({ "identityId": bridge.identity_id })
    );
    Ok(())
}

/// Load the signing identity for `repo` (the key `dg` handed over, else [`resolve_key_path`])
/// and fetch it: E301 naming `why` an identity is needed when no key source is configured.
async fn load_signer(
    url: &DashUrl,
    client: &PlatformClient,
    repo: &RepoRef,
    why: &str,
) -> Result<Signer> {
    let bridge = handed_or_load(|| {
        let key_path =
            resolve_key_path(url, repo.owner_id()).map_err(|e| e.context(why.to_string()))?;
        if std::env::var_os("DASH_FORGE_KEY").is_none()
            && forge_core::keystore::is_file_source(&key_path)
            && !key_path.exists()
        {
            // A recorded default whose file is gone is named. The per-owner file this falls
            // back to without one is not: it is named after the repository's owner, and reads
            // as if the owner's key were wanted (QW-040).
            let recorded = forge_core::keystore::configured_default_source()
                .ok()
                .flatten()
                .is_some_and(|d| std::path::Path::new(&d) == key_path);
            let why = if recorded {
                format!(
                    "{why}; DASH_FORGE_KEY is not set and the default identity file dg recorded, {}, does not exist",
                    key_path.display()
                )
            } else {
                tracing::debug!(path = %key_path.display(), "no per-owner identity file");
                format!("{why}; DASH_FORGE_KEY is not set and no default identity is recorded")
            };
            if repo.visibility == forge_core::rules::v2::Visibility::Private {
                // Only a key source with the encryption key opens it (`dg auth login`).
                return Err(UserError::new(codes::NO_IDENTITY, "no identity configured")
                    .cause(why)
                    .fix(format!(
                        "sign in with a key source that holds your ENCRYPTION key: {}",
                        forge_core::user_error::FIX_FULL_KEY_LOGIN
                    ))
                    .fix("export DASH_FORGE_KEY=<identity file> in the shell you run git in")
                    .into());
            }
            return Err(no_identity(why));
        }
        Ok(key_path)
    })?;
    let identity = client
        .fetch_signer(&bridge)
        .await
        .with_context(|| format!("fetching identity {}", bridge.identity_id))?;
    Ok(Signer { identity, bridge })
}

/// Whether any key source is set up, without loading it: a key `dg` handed over,
/// `DASH_FORGE_KEY`, the per-owner identity file, or a default `dg` recorded. A public
/// repository's members-only branches are opened only then: an anonymous clone stays anonymous.
fn key_source_configured(url: &DashUrl, owner_id: &str) -> bool {
    if HANDED_KEY.get().is_some() || std::env::var_os("DASH_FORGE_KEY").is_some() {
        return true;
    }
    if matches!(
        forge_core::keystore::configured_default_source(),
        Ok(Some(_))
    ) {
        return true;
    }
    matches!(url, DashUrl::Named { .. })
        && resolve_key_path(url, owner_id).is_ok_and(|p| p.exists())
}

/// Whether the key source a push would load is a file sealed with a passphrase, not unlocked
/// here, and no `DASH_FORGE_PASSPHRASE` is set: loading it would ask on the terminal.
fn key_source_needs_passphrase(url: &DashUrl, owner_id: &str) -> bool {
    if HANDED_KEY.get().is_some()
        || std::env::var_os("DASH_FORGE_PASSPHRASE").is_some_and(|v| !v.is_empty())
    {
        return false;
    }
    resolve_key_path(url, owner_id).is_ok_and(|p| {
        forge_core::keystore::is_sealed_file(&p) && !forge_core::unlock_cache::is_unlocked(&p)
    })
}

/// Resolve the identity key source: `DASH_FORGE_KEY` if set, else (for `dash://<owner>/…`)
/// `~/.config/dash-forge/identities/<owner id>.identity.json` when it exists, else the
/// default `dg` recorded in `~/.config/dash-forge/config.toml`. `owner_id` is the resolved
/// owner, so a DPNS-named owner finds its per-owner file too.
fn resolve_key_path(url: &DashUrl, owner_id: &str) -> Result<PathBuf> {
    if let Some(p) = std::env::var_os("DASH_FORGE_KEY") {
        return Ok(PathBuf::from(p));
    }
    // Then a per-owner file (below) when one exists, else the identity `dg auth new` /
    // `dg auth login` recorded as the default (a keychain entry or a key file), so a plain
    // `git push` signs as `dg` does.
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| no_identity("neither DASH_FORGE_KEY nor HOME is set"))?;
    // The per-owner default only makes sense for the named form. A repo-id URL is reached
    // from `dg` (a pull request's head), not typed by hand, so it uses the recorded default.
    // A config.toml that does not parse fails here (E204 naming its line), as it does in `dg`.
    if let DashUrl::Id { .. } = url {
        return forge_core::keystore::configured_default_source()?
            .map(PathBuf::from)
            .ok_or_else(|| {
                no_identity("an id-addressed dash:// URL has no owner to pick a default key for")
            });
    }
    let per_owner = forge_core::keystore::forge_config_dir()
        .unwrap_or_else(|| home.join(".config/dash-forge"))
        .join("identities")
        .join(format!("{owner_id}.identity.json"));
    if per_owner.exists() {
        return Ok(per_owner);
    }
    Ok(forge_core::keystore::configured_default_source()?.map_or(per_owner, PathBuf::from))
}

/// The `hint:` a fetch of a repository marked as moved prints: where it went, and, for a named
/// remote (not a URL fetched directly), the `git remote set-url` that follows it.
fn moved_hint(from: &str, to: &str, remote: Option<&str>) -> String {
    match remote.filter(|r| !r.is_empty() && !r.contains("://")) {
        Some(r) => format!(
            "hint: {from} has moved to {to}; to follow it, run `git remote set-url {r} {to}`"
        ),
        None => format!("hint: {from} has moved to {to}"),
    }
}

#[cfg(test)]
#[path = "helper/branch_keys_tests.rs"]
mod branch_keys_tests;

#[cfg(test)]
mod tests {
    use super::{
        archived_refusal, blames_set_aside_packs, forget_sealed, head_outcome, hidden_packs_needed,
        is_head, list_lines, oid_to_bytes, packs_unreadable, protected_denied, resolve_network,
        settle_ref_writes, skipped_packs_needed, write_denied, Planned, PushOutcome, PushSpec,
        Unreadable,
    };
    use super::{
        default_branch_hint, history_tip_landed, lazy_blob_packs, role_denied, PushHistory,
    };
    use super::{fast_forward, finalize_outcomes, ref_writes, remote_heads, PerRef, RefWrites};
    use forge_core::members_git::Audience;

    /// The first push says when it left the default branch without a commit, and only then.
    #[test]
    fn a_first_push_beside_the_default_branch_says_so() {
        let repo = forge_core::scope::RepoRef {
            forge: forge_core::network::ForgeIds::test_forge(),
            repo_id: "R".into(),
            owner_id: "o".into(),
            name: "r".into(),
            visibility: forge_core::rules::v2::Visibility::Public,
        };
        let of = |pushed: &[&str], remote| {
            let pushed: Vec<_> = pushed
                .iter()
                .map(|r| r.split_once(':').unwrap_or((r, r)))
                .map(|(src, dst)| (src.to_string(), dst.to_string()))
                .collect();
            super::unborn_default_note("main", &pushed, &repo, Some(remote))
        };
        let note = of(&["refs/heads/master"], "origin").unwrap();
        assert!(
            note.contains("`dg repo edit o/r --default-branch master`"),
            "{note}"
        );
        assert!(
            note.contains("`git push origin refs/heads/master:refs/heads/main`"),
            "{note}"
        );
        let renamed = of(&["refs/heads/topic:refs/heads/review"], "origin").unwrap();
        assert!(
            renamed.contains("`git push origin refs/heads/topic:refs/heads/main`")
                && renamed.contains("--default-branch review"),
            "{renamed}"
        );
        let detached = of(&["HEAD:refs/heads/dev"], "origin").unwrap();
        assert!(
            detached.contains("`git push origin HEAD:refs/heads/main`"),
            "{detached}"
        );
        let odd = of(&["refs/heads/master"], "team&work").unwrap();
        assert!(odd.contains("git push 'team&work' refs/"), "{odd}");
        // a members-only branch's name goes in no command that would publish it
        let planned = |dst: &str, audience| Planned {
            spec: PushSpec {
                force: false,
                src: dst.into(),
                dst: dst.into(),
            },
            new_oid: Some("a".repeat(40)),
            prev_oid: None,
            settles: Vec::new(),
            reject: None,
            audience,
        };
        let plan = [
            planned("refs/heads/sec/fix", super::Audience::Members),
            planned("refs/heads/dev", super::Audience::Public),
        ];
        let moved: Vec<crate::pr_sync::Moved> = plan
            .iter()
            .map(|p| crate::pr_sync::Moved {
                ref_name: p.spec.dst.clone(),
                oid: "a".repeat(40),
            })
            .collect();
        let dev = "refs/heads/dev".to_string();
        assert_eq!(super::public_branches(&plan, &moved), [(dev.clone(), dev)]);
        assert!(super::public_branches(&plan[..1], &moved[..1]).is_empty());
        // pushed to an address rather than a named remote
        let note = of(&["refs/heads/master"], "dash://o/r").unwrap();
        assert!(
            note.contains("`git push dash://o/r refs/heads/master:refs/heads/main`"),
            "{note}"
        );
        for pushed in [
            &["refs/heads/main"][..],
            &["refs/heads/dev", "refs/heads/main"][..],
            &["refs/tags/v1"][..],
        ] {
            assert_eq!(of(pushed, "origin"), None);
        }
    }

    #[test]
    fn withheld_commits_are_known_before_any_members_branch_exists() {
        let view = super::PushView {
            withheld: vec!["a".repeat(40)],
            ..super::PushView::default()
        };
        assert!(!view.has_members_branch);
        assert!(view.known_members_only().contains(&"a".repeat(40)));
    }

    #[test]
    fn a_moved_hint_names_the_remote_to_update() {
        assert_eq!(
            super::moved_hint("dash://a/x", "dash://b/y", Some("upstream")),
            "hint: dash://a/x has moved to dash://b/y; to follow it, run `git remote set-url upstream dash://b/y`"
        );
        assert_eq!(
            super::moved_hint("dash://a/x", "dash://b/y", Some("dash://a/x")),
            "hint: dash://a/x has moved to dash://b/y"
        );
    }

    #[test]
    fn a_lease_holds_only_where_the_ref_still_points() {
        use super::lease_reject;
        let a = "a".repeat(40);
        let b = "b".repeat(40);
        assert_eq!(lease_reject(&a, Some(&a)), None);
        assert_eq!(lease_reject(&a, Some(&b)).as_deref(), Some("stale info"));
        assert_eq!(lease_reject(&a, None).as_deref(), Some("stale info"));
        assert_eq!(lease_reject("", None), None);
        assert_eq!(lease_reject("", Some(&a)).as_deref(), Some("stale info"));
    }

    #[test]
    fn a_new_ref_that_collides_is_refused_unless_this_push_deletes_the_other() {
        use super::reject_collisions;
        use forge_core::rules::RefState;
        let live = RefState::Resolved {
            oid: "a".repeat(40),
            author: String::new(),
            created_at: 0,
        };
        let refs = vec![("refs/heads/feature".to_string(), live)];
        let delete = |dst: &str| Planned {
            spec: PushSpec {
                force: false,
                src: String::new(),
                dst: dst.into(),
            },
            new_oid: None,
            prev_oid: Some("a".repeat(40)),
            settles: Vec::new(),
            reject: None,
            audience: Audience::Public,
        };
        let rejects = |mut p: Vec<Planned>| {
            reject_collisions(&mut p, &refs);
            p.into_iter().map(|p| p.reject).collect::<Vec<_>>()
        };
        assert_eq!(
            rejects(vec![planned("refs/heads/feature/x")]),
            vec![Some(
                "refs/heads/feature exists, so refs/heads/feature/x cannot be created under it"
                    .to_string()
            )]
        );
        assert_eq!(
            rejects(vec![
                delete("refs/heads/feature"),
                planned("refs/heads/feature/x")
            ]),
            vec![None, None]
        );
        // A deletion the plan refused (a stale lease) does not clear the way.
        let mut stale = delete("refs/heads/feature");
        stale.reject = Some("stale info".into());
        assert!(rejects(vec![stale, planned("refs/heads/feature/x")])[1].is_some());
        // Two new refs of the same push collide with each other: the second is refused.
        let r = rejects(vec![planned("refs/heads/a"), planned("refs/heads/A/b")]);
        assert_eq!(r[0], None);
        assert!(
            r[1].as_deref()
                .is_some_and(|w| w.contains("refs/heads/a exists")),
            "{r:?}"
        );
    }

    fn planned(dst: &str) -> Planned {
        Planned {
            spec: PushSpec {
                force: false,
                src: "refs/heads/x".into(),
                dst: dst.into(),
            },
            new_oid: Some("1".repeat(40)),
            prev_oid: None,
            settles: Vec::new(),
            reject: None,
            audience: Audience::Public,
        }
    }

    /// The ref updates `writes` would land as, by `author` in one block at `at`.
    fn landed_as(writes: &RefWrites, author: &str, at: u64) -> Vec<forge_core::rules::RefUpdate> {
        writes
            .writes
            .iter()
            .enumerate()
            .map(|(k, w)| forge_core::rules::RefUpdate {
                id: format!("{author}{k}"),
                ref_name_hash: "H".into(),
                ref_name: w.ref_name.clone(),
                prev_oid: w.prev_oid.as_deref().map(hex::encode).unwrap_or_default(),
                new_oid: hex::encode(&w.new_oid),
                force: w.force,
                protected: false,
                author: author.into(),
                created_at: at,
            })
            .collect()
    }

    /// The stuck race: alice and bob pushed off X at once (heads Y, Z), carol fetched, merged
    /// both into M and pushed without `--force`. The push names both heads, one update each, so
    /// every reader's fold (identity ancestry: no commits needed) resolves `main` to M and the
    /// push reports ok. The single update an older helper wrote leaves Z live: a lost race.
    #[test]
    fn a_merge_of_every_diverged_head_settles_the_race_for_every_reader() {
        use forge_core::rules::{resolve_ref, RefState, RefUpdate};
        let (x, z, y, m) = (
            "a".repeat(40),
            "b".repeat(40),
            "c".repeat(40),
            "d".repeat(40),
        );
        let dst = "refs/heads/main";
        let update = |id: &str, prev: &str, new: &str, at: u64| RefUpdate {
            id: id.into(),
            ref_name_hash: "H".into(),
            ref_name: dst.into(),
            prev_oid: prev.into(),
            new_oid: new.into(),
            force: false,
            protected: false,
            author: id.into(),
            created_at: at,
        };
        let race = vec![
            update("owner", "", &x, 50),
            update("alice", &x, &z, 100),
            update("bob", &x, &y, 200),
        ];
        let same = |a: &str, b: &str| a == b;
        let heads = remote_heads(&[(dst.into(), resolve_ref(&race, &[], "H", same))], dst);
        assert_eq!(heads, [y.clone(), z.clone()]);
        let graph = |a: &str, d: &str| d == m && [&x, &y, &z].iter().any(|h| *h == a);

        let mut merge = planned(dst);
        merge.new_oid = Some(m.clone());
        merge.prev_oid = Some(heads[0].clone());
        merge.settles = fast_forward(dst, &heads, &m, graph).expect("M merges both heads");
        assert_eq!(merge.settles, std::slice::from_ref(&z));
        assert_eq!(merge.writes(), 2);
        let writes = ref_writes(std::slice::from_ref(&merge), &[0]).unwrap();
        let prevs: Vec<String> = writes
            .writes
            .iter()
            .map(|w| hex::encode(w.prev_oid.as_ref().unwrap()))
            .collect();
        assert_eq!(prevs, [y.clone(), z.clone()]);
        assert!(writes
            .writes
            .iter()
            .all(|w| !w.force && hex::encode(&w.new_oid) == m));

        let landed: Vec<RefUpdate> = race
            .iter()
            .cloned()
            .chain(landed_as(&writes, "carol", 300))
            .collect();
        let state = resolve_ref(&landed, &[], "H", same);
        assert!(
            matches!(&state, RefState::Resolved { oid, .. } if *oid == m),
            "{state:?}"
        );
        let outcome = finalize_outcomes(vec![merge], &[(dst.into(), state)], false);
        assert_eq!(outcome[0].wire(), format!("ok {dst}"));

        // Before: the merge's one update named only the tip it saw.
        let mut old = planned(dst);
        old.new_oid = Some(m.clone());
        old.prev_oid = Some(y.clone());
        let one = ref_writes(std::slice::from_ref(&old), &[0]).unwrap();
        let landed: Vec<RefUpdate> = race
            .iter()
            .cloned()
            .chain(landed_as(&one, "carol", 300))
            .collect();
        let state = resolve_ref(&landed, &[], "H", same);
        assert!(matches!(&state, RefState::Diverged { heads } if heads.len() == 2));
        let outcome = finalize_outcomes(vec![old], &[(dst.into(), state)], false);
        assert!(
            outcome[0].wire().contains("lost concurrent race"),
            "{}",
            outcome[0].wire()
        );
    }

    /// A push that contains only one side of a race would add a head and settle nothing: it is
    /// refused before anything is written, naming the head to merge. On a resolved ref the
    /// check is git's plain fast-forward.
    #[test]
    fn a_push_containing_one_side_of_a_race_is_refused_before_it_is_paid_for() {
        let (z, y, n) = ("b".repeat(40), "c".repeat(40), "e".repeat(40));
        let dst = "refs/heads/main";
        let only_y = |a: &str, d: &str| a == y && d == n;
        let heads = [y.clone(), z.clone()];
        let why = fast_forward(dst, &heads, &n, only_y).unwrap_err();
        assert!(
            why.starts_with("non-fast-forward: main has diverged"),
            "{why}"
        );
        assert!(why.contains(&format!("git fetch <remote> {z}")), "{why}");
        // The other side alone is refused the same way, naming the newest head.
        let only_z = |a: &str, d: &str| a == z && d == n;
        assert!(fast_forward(dst, &heads, &n, only_z)
            .unwrap_err()
            .contains(&y));
        // A resolved ref: a fast-forward records its tip and settles nothing more.
        assert_eq!(
            fast_forward(dst, std::slice::from_ref(&y), &n, only_y),
            Ok(vec![])
        );
        assert_eq!(
            fast_forward(dst, std::slice::from_ref(&z), &n, only_y),
            Err("non-fast-forward".to_string())
        );
        assert_eq!(fast_forward(dst, &[], &n, only_y), Ok(vec![]));
    }

    /// A ref that settles a race writes several updates; the batch's results fold back to one
    /// per ref: its own update's id when all landed, else its first failure, and none for a ref
    /// a sequential write never reached.
    #[test]
    fn a_settling_refs_updates_report_as_one_result() {
        let fail = |w: &str| forge_core::Error::Config(w.into());
        let write = |prev: u8| forge_core::repo::RefWrite {
            ref_name: "refs/heads/main".into(),
            new_oid: vec![0xcc; 20],
            prev_oid: Some(vec![prev; 20]),
            force: false,
        };
        let writes = RefWrites {
            writes: vec![write(0xaa), write(0xbb), write(0x11)],
            of: vec![0, 0, 1],
        };
        let ids = |r: PerRef| -> (Vec<std::result::Result<String, String>>, bool) {
            (
                r.results
                    .into_iter()
                    .map(|r| r.map_err(|e| e.to_string()))
                    .collect(),
                r.landed,
            )
        };
        assert_eq!(
            ids(writes.per_ref(vec![Ok("a".into()), Ok("a2".into()), Ok("b".into())])),
            (vec![Ok("a".to_string()), Ok("b".to_string())], true)
        );
        // the ref's own update landed and its settling one failed: partly written, the failure
        // names the head still live and how to settle it, and the batch counts as landed
        let (got, landed) =
            ids(writes.per_ref(vec![Ok("a".into()), Err(fail("lost")), Ok("b".into())]));
        let e = got[0].as_ref().unwrap_err();
        assert!(e.contains("lost") && e.contains("bbbbbbbbbbbb"), "{e}");
        assert!(
            e.contains("still reads as diverged") && e.contains("Any new commit on top"),
            "{e}"
        );
        assert_eq!(got[1], Ok("b".to_string()));
        assert!(landed);
        // sequential: stopped at the settling update's failure, ref 1 never attempted; the own
        // update still landed
        let (got, landed) = ids(writes.per_ref(vec![Ok("a".into()), Err(fail("lost"))]));
        assert_eq!(got.len(), 1);
        assert!(got[0].is_err());
        assert!(landed);
        // nothing landed
        let (_, landed) = ids(writes.per_ref(vec![Err(fail("refused"))]));
        assert!(!landed);
        assert!(writes.is_own(0) && !writes.is_own(1) && writes.is_own(2));
    }

    /// A one-ref push whose own update landed but whose settling update failed is not a
    /// whole-push failure (nothing written): the ref is rejected with the settling advice and
    /// the push reads its refs back.
    #[test]
    fn a_partly_written_settlement_is_rejected_not_reported_as_nothing_written() {
        let mut p = vec![planned("refs/heads/main")];
        let partly = Err(forge_core::Error::Platform(
            "the push landed, but the update settling the concurrent head bbbbbbbbbbbb failed"
                .into(),
        ));
        // landed_before false, but the batch's own update landed (PerRef::landed)
        settle_ref_writes(&mut p, &[0], vec![partly], true).unwrap();
        assert!(p[0]
            .reject
            .as_deref()
            .is_some_and(|r| r.contains("settling the concurrent head")));
    }

    /// CodeRabbit (PR #127): a batch where some refs landed and one failed rejects only the
    /// failed ref (and any not attempted after a sequential failure), so the push still reads
    /// back, reports and syncs the refs that landed; a batch where nothing landed is the
    /// push's error, as before (D-601).
    #[test]
    fn a_partly_landed_batch_rejects_only_the_refs_that_did_not_land() {
        let fail = || Err(forge_core::Error::Platform("refused".into()));
        let three = || {
            vec![
                planned("refs/heads/a"),
                planned("refs/heads/b"),
                planned("refs/heads/c"),
            ]
        };
        let rejects = |p: &[Planned]| p.iter().map(|p| p.reject.clone()).collect::<Vec<_>>();

        // Parallel (public): b failed, a and c landed.
        let mut p = three();
        settle_ref_writes(
            &mut p,
            &[0, 1, 2],
            vec![Ok("1".into()), fail(), Ok("3".into())],
            false,
        )
        .unwrap();
        let r = rejects(&p);
        assert!(r[0].is_none() && r[2].is_none(), "{r:?}");
        assert!(
            r[1].as_deref().is_some_and(|w| w.contains("refused")),
            "{r:?}"
        );

        // Sequential (private): a landed, b failed, c never attempted.
        let mut p = three();
        settle_ref_writes(&mut p, &[0, 1, 2], vec![Ok("1".into()), fail()], false).unwrap();
        let r = rejects(&p);
        assert!(r[0].is_none(), "{r:?}");
        assert!(r[1].as_deref().is_some_and(|w| w.contains("refused")));
        assert!(r[2]
            .as_deref()
            .is_some_and(|w| w.contains("earlier ref update")));

        // Nothing landed: the first failure is the push's error, naming its ref.
        let mut p = three();
        let err = settle_ref_writes(&mut p, &[0, 1, 2], vec![fail()], false).unwrap_err();
        assert!(
            format!("{err:#}").contains("writing ref update for refs/heads/a"),
            "{err:#}"
        );

        // Nothing landed in a batch written after one that did: each ref is rejected instead.
        let mut p = three();
        settle_ref_writes(&mut p, &[1, 2], vec![fail()], true).unwrap();
        let r = rejects(&p);
        assert!(r[0].is_none(), "{r:?}");
        assert!(r[1].as_deref().is_some_and(|w| w.contains("refused")));
        assert!(r[2]
            .as_deref()
            .is_some_and(|w| w.contains("earlier ref update")));

        // An already-rejected spec is not in `accepted` and keeps its own reason.
        let mut p = three();
        p[0].reject = Some("non-fast-forward".into());
        settle_ref_writes(&mut p, &[1, 2], vec![Ok("2".into()), fail()], false).unwrap();
        assert_eq!(p[0].reject.as_deref(), Some("non-fast-forward"));
        assert!(p[1].reject.is_none() && p[2].reject.is_some());

        // Everything landed: nothing rejected.
        let mut p = three();
        settle_ref_writes(
            &mut p,
            &[0, 1, 2],
            vec![Ok("1".into()), Ok("2".into()), Ok("3".into())],
            false,
        )
        .unwrap();
        assert!(rejects(&p).iter().all(Option::is_none));
    }

    /// CodeRabbit (PR #377): a new ref that only fits because the push deletes a ref it
    /// collides with waits for that deletion; other refs, and a new ref with no such
    /// collision, do not.
    #[test]
    fn a_new_ref_waits_for_the_deletion_that_makes_room_for_it() {
        use super::gated_creations;
        let deletion = |dst: &str| Planned {
            spec: PushSpec {
                force: false,
                src: String::new(),
                dst: dst.into(),
            },
            new_oid: None,
            prev_oid: Some("2".repeat(40)),
            settles: Vec::new(),
            reject: None,
            audience: Audience::Public,
        };
        let p = vec![
            deletion("refs/heads/feature"),
            planned("refs/heads/feature/x"),
            planned("refs/heads/other"),
            deletion("refs/heads/old"),
            planned("refs/heads/FEATURE"),
        ];
        assert_eq!(
            gated_creations(&p, &[0, 1, 2, 3, 4]),
            vec![(1, vec![0]), (4, vec![0])]
        );
        // A deletion the plan refused is not accepted, so nothing waits on it.
        assert!(gated_creations(&p, &[1, 2, 3, 4]).is_empty());
    }
    use forge_core::network::NetworkSettings;
    use forge_core::user_error::{codes, UserError};

    /// Review M-4: an incremental fetch whose wanted tips exist but whose history has a gap (a
    /// pruned object of a pack the record says is held) is NOT complete; the helper then
    /// fetches every pack. The connectivity walk runs for a plain fetch with wants.
    #[test]
    fn an_incremental_fetch_with_a_history_gap_refetches_everything() {
        use super::incremental_fetch_complete;
        let plain = crate::options::OptionState::default();
        let wants = vec!["a".repeat(40)];
        assert!(
            !incremental_fetch_complete(true, &plain, &wants, || true),
            "a gap"
        );
        assert!(incremental_fetch_complete(true, &plain, &wants, || false));
        assert!(
            !incremental_fetch_complete(false, &plain, &wants, || false),
            "a failed pass"
        );
        // No wants, or a filtered fetch (gaps are by design): no walk, complete.
        let walked = std::cell::Cell::new(false);
        assert!(incremental_fetch_complete(true, &plain, &[], || {
            walked.set(true);
            true
        }));
        assert!(!walked.get());
        let filtered = crate::options::OptionState {
            filter: Some("blob:none".into()),
            ..Default::default()
        };
        assert!(incremental_fetch_complete(true, &filtered, &wants, || true));
    }

    #[test]
    fn a_partial_clones_lazy_blob_fetch_reads_only_the_packs_that_hold_the_blobs() {
        let git_dir = tempfile::tempdir().unwrap();
        let d = Some(git_dir.path());
        let packs: Vec<_> = (1..=3).map(|h| manifest(h, "o", &[])).collect();
        let (b1, b2, tree) = ("1".repeat(40), "2".repeat(40), "3".repeat(40));
        crate::catalog::record(git_dir.path(), "r", [1; 32], std::slice::from_ref(&b1));
        crate::catalog::record(git_dir.path(), "r", [2; 32], std::slice::from_ref(&b2));
        // pack 3 was pushed after the clone: not catalogued
        let filtered = crate::options::OptionState {
            filter: Some("blob:none".into()),
            ..Default::default()
        };
        let lazy = |o: &crate::options::OptionState, incremental: bool, wants: &[String]| {
            lazy_blob_packs(d, "r", o, incremental, &packs, wants)
        };
        assert_eq!(
            lazy(&filtered, true, std::slice::from_ref(&b2)),
            Some(vec![[2; 32]])
        );
        assert_eq!(
            lazy(&filtered, true, &[b1.clone(), b2.clone()]),
            Some(vec![[1; 32], [2; 32]])
        );
        // Every pack is read for a want no catalogued pack holds, on the full pass, for an
        // unfiltered fetch, for nothing wanted, and outside a clone.
        assert_eq!(lazy(&filtered, true, &[b1.clone(), tree]), None);
        assert_eq!(lazy(&filtered, false, std::slice::from_ref(&b2)), None);
        assert_eq!(
            lazy(
                &crate::options::OptionState::default(),
                true,
                std::slice::from_ref(&b2)
            ),
            None
        );
        assert_eq!(lazy(&filtered, true, &[]), None);
        assert_eq!(
            lazy_blob_packs(None, "r", &filtered, true, &packs, &[b2]),
            None
        );
        // Only the packs the repository still lists: a catalogued pack no longer stored is not chosen.
        assert_eq!(
            lazy_blob_packs(d, "r", &filtered, true, &packs[1..], &[b1]),
            None
        );
    }

    #[test]
    fn packs_recorded_only_where_no_reader_follows_get_the_move_them_fix() {
        // QW2-078: reseed from the members, IPFS gateways and storage status cannot help a
        // pack recorded only at a loopback address.
        let private = |h: &str| Unreadable {
            hash: h.repeat(64),
            error: format!(
                "io error: {}: its manifest records only 127.0.0.1:9000 (this machine or a \
                 private network: never followed from a manifest); S3 bucket byo (read only \
                 through a storage profile of yours for it)",
                forge_core::storage::read::NO_FOLLOWED_COPY
            ),
        };
        let u = packs_unreadable("OWNER/repo", true, &[private("a"), private("b")], 3, None);
        assert_eq!(u.code, "E503");
        assert_eq!(u.message, "clone incomplete: 2 packs unreadable");
        let cause = u.cause.clone().unwrap();
        // Each place once, for all the packs.
        assert_eq!(
            cause,
            format!(
                "2 of the repository's 3 packs: {}: they are recorded only at 127.0.0.1:9000 \
                 (this machine or a private network: never followed from a manifest); S3 bucket \
                 byo (read only through a storage profile of yours for it)",
                forge_core::storage::read::NO_FOLLOWED_COPY
            )
        );
        assert!(
            u.fix[0].contains("dg repack OWNER/repo --profile"),
            "{:?}",
            u.fix
        );
        assert!(u.fix[1].contains("your own storage"), "{:?}", u.fix);
        assert!(
            !u.fix.iter().any(|f| f.contains("ipfs_gateways")),
            "{:?}",
            u.fix
        );
        // QW4-062: a fork's parent's packs: the parent's maintainers reseed the parent.
        let u = packs_unreadable("FORKER/repo", true, &[private("a")], 2, Some("OWNER/repo"));
        assert!(
            u.fix[0]
                .contains("FORKER/repo is a fork, and these packs came from its parent OWNER/repo"),
            "{:?}",
            u.fix
        );
        assert!(
            u.fix[0].contains("`dg repack OWNER/repo --profile <profile>`"),
            "{:?}",
            u.fix
        );
        assert!(
            u.fix[0].contains("`dg repo fork OWNER/repo --name <new name>`"),
            "{:?}",
            u.fix
        );
        assert!(!u.fix[0].contains("FORKER/repo --"), "{:?}", u.fix);
    }

    #[test]
    fn an_e503_cause_names_the_pack_mirrors_that_were_tried_and_refused() {
        // Q5: only the recorded copy was named; the mirrors that failed too were not.
        let dead = |h: &str| {
            Unreadable {
            hash: h.repeat(64),
            error: "io error: no external copy verified (1 candidate(s)): GET https://primary.example/p.pack failed with status 404; pack mirrors tried: dead.example (HTTP 404), junk.example (hash mismatch) — add a gateway".into(),
        }
        };
        let u = packs_unreadable("OWNER/repo", true, &[dead("a")], 1, None);
        let cause = u.cause.unwrap();
        assert!(cause.contains("primary.example"), "{cause}");
        assert!(
            cause.contains(
                "pack mirrors tried: dead.example (HTTP 404), junk.example (hash mismatch)"
            ),
            "{cause}"
        );
        assert!(!cause.contains("add a gateway"), "{cause}");
        // A recorded copy's reason with a ` — ` of its own (an S3 credential hint) is cut there,
        // and the mirrors clause after it stays.
        let s3 = Unreadable {
            hash: "f".repeat(64),
            error: "io error: no external copy verified (1 candidate(s)): S3 profile b (HTTP 403 — check the credentials); pack mirrors tried: m.example (HTTP 404)".into(),
        };
        let cause = packs_unreadable("OWNER/repo", true, &[s3], 1, None)
            .cause
            .unwrap();
        assert!(!cause.contains("check the credentials"), "{cause}");
        assert!(
            cause.contains("pack mirrors tried: m.example (HTTP 404)"),
            "{cause}"
        );
        // Recorded only where no reader follows, and mirrors refused: both are said, and the
        // clause is not read as one more recorded place.
        let private = Unreadable {
            hash: "c".repeat(64),
            error: format!(
                "io error: {}: its manifest records only 127.0.0.1:9000 (this machine); pack mirrors tried: dead.example (HTTP 404)",
                forge_core::storage::read::NO_FOLLOWED_COPY
            ),
        };
        let cause = packs_unreadable("OWNER/repo", true, &[private], 1, None)
            .cause
            .unwrap();
        assert!(
            cause.ends_with("they are recorded only at 127.0.0.1:9000 (this machine) (pack mirrors tried: dead.example (HTTP 404))"),
            "{cause}"
        );
        // The mirrors could not be read at all: that is said, in both branches, and is no place.
        let unchecked = format!(
            "{}: its manifest records only 127.0.0.1:9000 (this machine); pack mirrors not checked: could not reach Dash Platform",
            forge_core::storage::read::NO_FOLLOWED_COPY
        );
        let private = Unreadable {
            hash: "d".repeat(64),
            error: format!("io error: {unchecked}"),
        };
        let cause = packs_unreadable("OWNER/repo", true, &[private], 1, None)
            .cause
            .unwrap();
        assert!(
            cause.ends_with("they are recorded only at 127.0.0.1:9000 (this machine) (pack mirrors not checked: could not reach Dash Platform)"),
            "{cause}"
        );
        let failed = Unreadable {
            hash: "e".repeat(64),
            error: "io error: no external copy verified (1 candidate(s)): primary.example (HTTP 404); pack mirrors not checked: could not reach Dash Platform".into(),
        };
        let cause = packs_unreadable("OWNER/repo", true, &[failed], 1, None)
            .cause
            .unwrap();
        assert!(
            cause.contains("pack mirrors not checked: could not reach Dash Platform"),
            "{cause}"
        );
    }

    #[test]
    fn unreadable_packs_the_history_needs_are_e503_with_the_reseed_fix() {
        // D-403: git's "remote did not send all necessary objects" was all a user saw.
        let gone = |h: &str| Unreadable {
            hash: h.repeat(64),
            error:
                "io error: no external copy verified (1 candidate(s)): https://m.example/p.pack: \
                    could not connect: Connection refused — every candidate was an IPFS gateway: …"
                    .into(),
        };
        let u = packs_unreadable("OWNER/repo", true, &[gone("a"), gone("b")], 6, None);
        assert_eq!(u.code, "E503");
        assert_eq!(u.exit_code(), 5);
        // The catalogue's wording (ux-dx-spec §7.3 example 6).
        assert_eq!(u.message, "clone incomplete: 2 packs unreadable");
        let cause = u.cause.clone().unwrap();
        assert!(
            cause.starts_with(
                "2 of the repository's 6 packs: pack aaaaaaaaaaaa…: no external copy verified"
            ),
            "{cause}"
        );
        assert!(
            cause.contains("m.example: could not connect: Connection refused"),
            "{cause}"
        );
        assert!(
            !cause.contains("/p.pack") && !cause.contains("io error"),
            "{cause}"
        );
        assert!(
            !cause.contains("every candidate"),
            "hint moved to the fix: {cause}"
        );
        assert!(
            u.fix[0].contains("dg reseed OWNER/repo --from-local"),
            "{:?}",
            u.fix
        );
        assert!(u.fix[1].contains("[read] ipfs_gateways"), "{:?}", u.fix);
        let many: Vec<_> = ["a", "b", "c", "d", "e"].iter().map(|h| gone(h)).collect();
        let u = packs_unreadable("OWNER/repo", false, &many, 5, None);
        assert_eq!(u.message, "fetch incomplete: 5 packs unreadable");
        assert!(u.cause.unwrap().ends_with("; and 2 more"));
        let u = packs_unreadable("OWNER/repo", true, &many[..1], 5, None);
        assert_eq!(u.message, "clone incomplete: 1 pack unreadable");
    }

    #[test]
    fn a_filtered_repack_failure_is_blamed_on_set_aside_packs_only_when_an_object_is_missing() {
        let missing = anyhow::anyhow!(
            "git pack-objects failed: fatal: bad tree object 08585692ce06452da6f82ae66b90d98b55536fca"
        );
        let other = anyhow::anyhow!(
            "git pack-objects failed: fatal: unable to create temporary file: No space left on device"
        );
        assert!(blames_set_aside_packs(true, &missing));
        // L4: an unrelated git failure keeps its own error, even with packs set aside.
        assert!(!blames_set_aside_packs(true, &other));
        // Nothing set aside: never blamed on packs.
        assert!(!blames_set_aside_packs(false, &missing));
    }

    /// A repository made public (private-repos.md §18.2): a pack its keys do not open is left
    /// out, and only a history that needs it fails, with E307 naming the pack.
    #[test]
    fn a_needed_pack_this_reader_cannot_open_is_e307() {
        use forge_core::repo::{SkipReason, Skipped};
        let repo = forge_core::scope::RepoRef {
            forge: forge_core::network::ForgeIds::test_forge(),
            repo_id: "R".into(),
            owner_id: "owner".into(),
            name: "repo".into(),
            visibility: forge_core::rules::v2::Visibility::Public,
        };
        let skipped = [
            Skipped {
                pack: [0xab; 32],
                why: SkipReason::NoKey { epoch: 0 },
            },
            Skipped {
                pack: [0xcd; 32],
                why: SkipReason::OtherFormat { version: 3 },
            },
        ];
        let u = skipped_packs_needed(&repo, true, &skipped);
        assert_eq!(u.code, "E307");
        assert_eq!(
            u.message,
            "clone incomplete: the history you asked for needs packs your keys don't open"
        );
        let cause = u.cause.clone().unwrap();
        assert!(
            cause.contains("pack abababababab of owner/repo is members-only"),
            "{cause}"
        );
        assert_eq!(
            u.note.as_deref(),
            Some("2 packs were left out; every other pack was read")
        );
        let later = skipped[1].error(&repo);
        assert!(
            later
                .message
                .contains("can't be opened by this version of Forge"),
            "{later}"
        );
    }

    #[test]
    fn a_needed_pack_hidden_by_the_late_content_rule_is_e510_with_a_fix() {
        let late = UserError::new(
            codes::LATE_CONTENT,
            "pack 0123456789ab was uploaded under an old key after the key was rotated",
        )
        .cause("its sealed header names epoch 1 and its uploader Xyz is no longer a member");
        let u = hidden_packs_needed("OWNER/repo", true, &[late.clone(), late]);
        assert_eq!(u.code, "E510");
        assert_eq!(u.exit_code(), 5);
        assert_eq!(
            u.message,
            "clone incomplete: 2 packs hidden by the late-content rule"
        );
        let cause = u.cause.clone().unwrap();
        assert!(cause.contains("uploaded under an old key"), "{cause}");
        assert!(cause.contains("no longer a member"), "{cause}");
        assert!(cause.ends_with("; and 1 more such pack"), "{cause}");
        // A removed uploader's pack opens again once they are a member (§8.2).
        assert!(u.fix[0].contains("dg collab add OWNER/repo"), "{:?}", u.fix);
        assert!(
            u.fix
                .last()
                .unwrap()
                .contains("dg repo keys status OWNER/repo"),
            "{:?}",
            u.fix
        );

        // Sealed under an earlier use of an epoch number: nobody can open it again.
        let earlier = UserError::new(
            codes::LATE_CONTENT,
            "pack 0123456789ab was sealed under an earlier use of key epoch 2",
        );
        let u = hidden_packs_needed("OWNER/repo", false, &[earlier]);
        assert_eq!(
            u.message,
            "fetch incomplete: 1 pack hidden by the late-content rule"
        );
        assert!(
            !u.fix.iter().any(|f| f.contains("collab add")),
            "{:?}",
            u.fix
        );
        assert!(u.fix[0].contains("push the branch again"), "{:?}", u.fix);
    }
    use forge_core::rules::RefState;

    fn resolved(oid: &str) -> RefState {
        RefState::Resolved {
            oid: oid.to_string(),
            author: "A".into(),
            created_at: 0,
        }
    }

    /// F-11: `git push --mirror` saw the `HEAD` symref in `list for-push`, had no local
    /// ref of that name, and deleted it on every run, a paid write that changed nothing.
    /// A push listing leaves `HEAD` out; a fetch listing still has it (clone checks it out).
    #[test]
    fn head_is_advertised_to_fetches_only() {
        let refs = vec![
            ("refs/heads/main".to_string(), resolved(&"a".repeat(40))),
            ("refs/tags/v1".to_string(), resolved(&"b".repeat(40))),
        ];
        let fetch = list_lines(&refs, "main", false);
        assert_eq!(fetch.last().unwrap(), "@refs/heads/main HEAD");
        let push = list_lines(&refs, "main", true);
        assert_eq!(push.len(), 2);
        assert!(push.iter().all(|l| !l.ends_with(" HEAD")), "{push:?}");
    }

    /// RC1 accepts `refs/heads/x.lock/y` (the contract's regex cannot refuse a middle `.lock`
    /// component), but git cannot hold it: it is not advertised, so a `--prune` / `--mirror`
    /// push never asks to delete it.
    #[test]
    fn a_ref_git_cannot_hold_is_not_advertised() {
        let refs = vec![
            ("refs/heads/main".to_string(), resolved(&"a".repeat(40))),
            ("refs/heads/x.lock/y".to_string(), resolved(&"b".repeat(40))),
        ];
        for for_push in [false, true] {
            let lines = list_lines(&refs, "main", for_push);
            assert!(lines.iter().all(|l| !l.contains("x.lock")), "{lines:?}");
        }
    }

    /// A push that names `HEAD` anyway (an explicit `:HEAD` or `HEAD:HEAD`) is answered
    /// without a write: a delete is a no-op `ok`, an update is refused.
    #[test]
    fn a_push_to_head_writes_nothing() {
        assert!(is_head("HEAD") && !is_head("refs/heads/HEAD"));
        let spec = |src: &str| PushSpec {
            force: false,
            src: src.into(),
            dst: "HEAD".into(),
        };
        assert_eq!(head_outcome(spec("")).wire(), "ok HEAD");
        assert!(head_outcome(spec("refs/heads/main"))
            .wire()
            .starts_with("error HEAD "));
    }

    /// A real one-commit history index of `main` in a scratch repository, and its tip (hex).
    fn scratch_history() -> (tempfile::TempDir, PushHistory, String) {
        let d = tempfile::TempDir::new().unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(d.path())
                .args(args)
                .env("GIT_AUTHOR_NAME", "t")
                .env("GIT_AUTHOR_EMAIL", "t@e.x")
                .env("GIT_COMMITTER_NAME", "t")
                .env("GIT_COMMITTER_EMAIL", "t@e.x")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q", "-b", "main"]);
        std::fs::write(d.path().join("a"), "1").unwrap();
        git(&["add", "-A"]);
        git(&["commit", "-q", "-m", "one"]);
        let tip = git(&["rev-parse", "HEAD"]);
        let oid = forge_core::pack::historyindex::parse_hex_oid(tip.as_bytes()).unwrap();
        let plan = forge_core::repo::HistoryPlan::fresh();
        let prepared = forge_core::repo::prepare_history_index(d.path(), oid, &plan)
            .unwrap()
            .unwrap();
        let history = PushHistory {
            prepared,
            branch: "refs/heads/main".into(),
        };
        (d, history, tip)
    }

    /// The cost guard prices a push's history as the artifacts it publishes, each its own
    /// manifest (the column index and the version lists): exactly what forge-core quotes for
    /// them, and more than one artifact of their combined size would cost.
    #[test]
    fn the_guard_prices_each_history_artifact() {
        let (_d, history, _tip) = scratch_history();
        let cost = history.prepared.cost();
        assert_eq!(
            cost.manifests(),
            2,
            "the column index and the version lists"
        );
        // Off Platform an artifact costs its manifest alone: two manifests, each a repository's
        // first of its kind, each carrying the targets' URIs.
        for external in [0, 1, 3] {
            let manifest =
                forge_core::cost::push_fees::history_index(0, false, external, false, true);
            assert_eq!(cost.credits(false, external, false), 2 * manifest);
        }
        for (sealed, external, platform) in [(false, 0, true), (true, 2, true), (false, 1, false)] {
            let as_one = forge_core::cost::push_fees::history_index(
                cost.plain_len(),
                sealed,
                external,
                platform,
                true,
            );
            assert!(cost.credits(sealed, external, platform) > as_one);
        }
        let fallback_free = forge_core::repo::HistoryCost::default();
        assert_eq!(
            (
                fallback_free.manifests(),
                fallback_free.credits(false, 1, true)
            ),
            (0, 0)
        );
    }

    /// Review H1: the history index is published only when the refs read after the push show
    /// the default branch at the tip it was computed for. A multi-ref push whose `main` update
    /// was rejected (non-fast-forward, a lost race) leaves `main` elsewhere: no index, even
    /// though the push's other refs landed.
    #[test]
    fn the_history_index_needs_the_default_branch_at_its_tip() {
        let (_d, history, tip) = scratch_history();
        let other = "c".repeat(40);
        // main landed at the tip (and a feature branch with it): publish.
        let landed = vec![
            ("refs/heads/main".to_string(), resolved(&tip)),
            ("refs/heads/feature".to_string(), resolved(&other)),
        ];
        assert!(history_tip_landed(&history, &landed));
        // main was rejected and still reads at its old tip; the feature branch landed.
        let rejected = vec![
            ("refs/heads/main".to_string(), resolved(&other)),
            ("refs/heads/feature".to_string(), resolved(&tip)),
        ];
        assert!(!history_tip_landed(&history, &rejected));
        // main diverged (a concurrent pusher) or is gone: no index either.
        let diverged = vec![("refs/heads/main".to_string(), RefState::Unborn)];
        assert!(!history_tip_landed(&history, &diverged));
        assert!(!history_tip_landed(&history, &[]));
    }

    /// Review H2: the default branch forge-import names is honoured only in a push it spawned.
    #[test]
    fn the_default_branch_hint_needs_forge_import() {
        let _env = ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let saved: Vec<_> = ["DASH_FORGE_DEFAULT_BRANCH", "DASH_FORGE_SPAWNED_BY"]
            .iter()
            .map(|k| (*k, std::env::var_os(k)))
            .collect();
        // ENV_LOCK serializes every test in this binary that touches these variables.
        std::env::set_var("DASH_FORGE_DEFAULT_BRANCH", "develop");
        std::env::remove_var("DASH_FORGE_SPAWNED_BY");
        assert_eq!(default_branch_hint(), None);
        std::env::set_var("DASH_FORGE_SPAWNED_BY", "forge-import");
        assert_eq!(default_branch_hint().as_deref(), Some("develop"));
        for (k, v) in saved {
            match v {
                Some(v) => std::env::set_var(k, v),
                None => std::env::remove_var(k),
            }
        }
    }

    /// Serializes tests that change process environment variables.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// F-2: building the helper (what `git clone dash://…` does first) reads no identity, so
    /// `list` and `fetch` of a public repo work with no key source at all. It used to resolve
    /// the key path up front (E301 with no HOME) and then load the identity file before
    /// connecting (E301 with no file). No other test in this binary reads these variables;
    /// ENV_LOCK serializes any that ever does.
    #[test]
    fn the_helper_starts_without_any_identity() {
        let url = crate::url::DashUrl::parse(
            "dash://9cBMULwtQUMtxhBkgaTKb4tJtoczd8TEQ8gmiroDWf4F/sqa-anon",
        )
        .unwrap();
        let _env = ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let saved: Vec<_> = ["DASH_FORGE_KEY", "HOME", "XDG_CONFIG_HOME"]
            .iter()
            .map(|k| (*k, std::env::var_os(k)))
            .collect();
        for (k, _) in &saved {
            std::env::remove_var(k);
        }
        let built = super::Helper::new(url, None, false);
        for (k, v) in saved {
            if let Some(v) = v {
                std::env::set_var(k, v);
            }
        }
        let helper = built.expect("no identity is needed to start a read");
        assert!(helper.conn.is_none(), "nothing is loaded before a command");
    }

    #[test]
    fn an_archived_repo_refuses_the_push_and_names_the_override() {
        let d = archived_refusal("owner/repo");
        assert_eq!((d.error.code, d.error.exit_code()), ("E606", 6));
        assert!(d.refs.is_empty(), "an archived repo refuses every ref");
        let text = d.error.to_json().to_string();
        assert!(text.contains("dg repo unarchive owner/repo"), "{text}");
        assert!(text.contains("-o allow-archived"), "{text}");
        assert!(text.contains("checked before building"), "{text}");
    }

    #[test]
    fn a_writer_on_a_protected_ref_is_told_it_needs_maintainer() {
        let d = protected_denied("owner/repo", "me", &["refs/heads/main"]);
        let text = d.error.render("dash: ", false);
        assert!(
            text.contains("only maintainers of owner/repo can update refs/heads/main"),
            "{text}"
        );
        assert!(text.contains("--role maintainer"), "{text}");
        // Local refusal, not a consensus verdict.
        assert!(text.contains("checked before building or paying"), "{text}");
    }

    #[test]
    fn a_non_member_is_pointed_at_collab_add() {
        let d = write_denied("owner/repo", "me", true);
        assert_eq!((d.error.code, d.error.exit_code()), ("E601", 6));
        let text = d.error.render("dash: ", false);
        assert!(
            text.starts_with("dash: error: push rejected: you are not a writer of owner/repo"),
            "{text}"
        );
        assert!(
            text.contains("dg collab add owner/repo me --role writer"),
            "{text}"
        );
        // Must not read as the consensus error, or e2e scenario 04 could not tell a local
        // refusal from a network verdict.
        assert!(
            !text.contains("40120") && !text.contains("consensus refused"),
            "{text}"
        );
        assert!(text.contains("dg repo fork owner/repo"), "{text}");
        let private = write_denied("owner/repo", "me", false).error;
        assert!(!private.render("", false).contains("fork"), "{private:?}");
        assert!(text.lines().all(|l| l.starts_with("dash: ")), "{text}");
    }

    #[test]
    fn a_triage_member_or_reader_is_told_what_the_role_allows() {
        use forge_core::rules::v2::{Role, Visibility};
        let repo = forge_core::scope::RepoRef {
            forge: forge_core::network::ForgeIds::test_forge(),
            repo_id: "R".into(),
            owner_id: "owner".into(),
            name: "repo".into(),
            visibility: Visibility::Private,
        };
        let tri = role_denied(&repo, "me", Role::Triage);
        assert_eq!(tri.wire, "triage members cannot push");
        let text = tri.error.render("dash: ", false);
        assert!(
            text.contains("push rejected: you are a triage member of owner/repo, not a writer"),
            "{text}"
        );
        assert!(
            text.contains("triage can close, reopen and lock") && text.contains("cannot push"),
            "{text}"
        );
        assert!(
            text.contains("dg collab add owner/repo me --role writer"),
            "{text}"
        );
        let rdr = role_denied(&repo, "me", Role::Reader);
        assert_eq!(rdr.wire, "readers cannot push");
        let text = rdr.error.render("dash: ", false);
        assert!(text.contains("you are a reader of owner/repo"), "{text}");
    }

    fn git_devnet() -> NetworkSettings {
        NetworkSettings::from_git_config(|k| match k {
            "dash.network" => Some("devnet".into()),
            "dash.devnetName" => Some("moutai".into()),
            "dash.dapiAddresses" => Some("10.0.0.1,10.0.0.2".into()),
            _ => None,
        })
    }

    /// The helper's layers with `dg`'s saved default `dg`, resolved.
    fn network_key(env: NetworkSettings, git: NetworkSettings, dg: NetworkSettings) -> String {
        let s = NetworkSettings::git_helper_layers(env, git, || Ok(dg)).unwrap();
        resolve_network(s).unwrap().network.key()
    }

    fn dg_saved(network: &str) -> NetworkSettings {
        NetworkSettings {
            network: Some(network.into()),
            ..Default::default()
        }
    }

    #[test]
    fn git_config_selects_a_devnet_when_the_env_is_silent() {
        let none = NetworkSettings::default;
        assert_eq!(network_key(none(), git_devnet(), none()), "devnet-moutai");
        // ... and over the network dg saved.
        assert_eq!(
            network_key(none(), git_devnet(), dg_saved("mainnet")),
            "devnet-moutai"
        );
    }

    #[test]
    fn the_env_beats_git_config() {
        let t = network_key(
            dg_saved("testnet"),
            git_devnet(),
            NetworkSettings::default(),
        );
        assert_eq!(t, "testnet");
    }

    #[test]
    fn the_network_dg_saved_applies_when_env_and_git_config_are_silent() {
        // L-03: after `dg auth new --devnet-name moutai`, `git push` resolved testnet.
        let none = NetworkSettings::default;
        let moutai = NetworkSettings {
            network: Some("devnet".into()),
            devnet_name: Some("moutai".into()),
            ..Default::default()
        };
        assert_eq!(network_key(none(), none(), moutai), "devnet-moutai");
    }

    #[test]
    fn nothing_configured_is_mainnet() {
        let none = NetworkSettings::default;
        assert_eq!(network_key(none(), none(), none()), "mainnet");
    }

    #[test]
    fn oid_round_trips_to_20_bytes() {
        let oid = "0123456789abcdef0123456789abcdef01234567";
        let bytes = oid_to_bytes(oid).unwrap();
        assert_eq!(bytes.len(), 20);
        assert_eq!(hex::encode(bytes), oid);
    }

    #[test]
    fn oid_rejects_bad_input() {
        assert!(oid_to_bytes("nothex").is_err());
        assert!(oid_to_bytes("abcd").is_err()); // too short
    }

    /// D-601: the sealed pack a private push kept outlives the push until its refs land, and
    /// only that pack's is dropped then (another pack's pending retry keeps its own).
    #[test]
    fn landed_refs_drop_only_the_pushed_packs_sealed_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let (ours, other) = (tmp.path().join("R1-aa.pack"), tmp.path().join("R1-bb.pack"));
        std::fs::write(&ours, b"x").unwrap();
        std::fs::write(&other, b"y").unwrap();
        forget_sealed(Some(&ours));
        assert!(!ours.exists() && other.exists());
        // A public push kept none; a missing file is not an error.
        forget_sealed(None);
        forget_sealed(Some(&ours));
    }

    #[test]
    fn push_outcome_wire_format() {
        assert_eq!(
            PushOutcome::Ok("refs/heads/main".into()).wire(),
            "ok refs/heads/main"
        );
        assert_eq!(
            PushOutcome::Error("refs/heads/main".into(), "non-fast-forward".into()).wire(),
            "error refs/heads/main non-fast-forward"
        );
    }

    /// A push asks whether a pack is already stored, and whether its index is, from the copies
    /// the repository's manifests record, never a pack mirror (source check): a mirror anyone
    /// may record and delete must not let a push skip storing its pack or its index.
    /// `is_pack_indexed` reading recorded copies only is pinned in forge-core
    /// (`only_the_read_path_reaches_pack_mirrors`).
    #[test]
    fn a_push_never_takes_a_pack_mirror_as_stored() {
        let src = include_str!("helper.rs");
        let body = |from: &str| {
            let at = src.find(from).unwrap_or_else(|| panic!("{from}"));
            &src[at..at + src[at..].find("\n}\n").expect("its end")]
        };
        let stored = body("async fn confirm_existing_manifest");
        assert!(stored.contains(".fetch_best_copy(ctx.repo"), "{stored}");
        let indexed = body("async fn missing_index(");
        assert!(indexed.contains(".is_pack_indexed(ctx.repo"), "{indexed}");
        for b in [stored, indexed] {
            assert!(!b.contains("mirror("), "{b}");
        }
    }

    /// The cost guard weighs a push once, before its first paid write (source check): every
    /// push that writes a ref gets a context, deletes and ref-only pushes too, and no pack is
    /// guarded on its own. The one later question is a Platform fallback's, asked for the whole
    /// push again with what the fallback adds.
    #[test]
    fn the_cost_guard_weighs_each_push_once_before_it_pays() {
        let src = include_str!("helper.rs");
        let body = |from: &str| {
            let at = src.find(from).unwrap_or_else(|| panic!("{from}"));
            &src[at..at + src[at..].find("\n}\n").expect("its end")]
        };
        let guarded = |b: &str| b.contains("policy::enforce");
        let approve = body("async fn approve_push<");
        assert!(approve.contains("policy::enforce_push(") && approve.contains("require_funds("));
        for f in [
            "async fn prepare_push_pack(",
            "async fn store_push_pack(",
            "async fn prepare_members_pack<",
            "async fn store_members_pack(",
            "async fn missing_index(",
        ] {
            let b = body(f);
            assert!(
                !guarded(b) && !b.contains("require_funds("),
                "{f} guards on its own"
            );
        }
        let fallback = body("async fn store_pack(");
        assert!(fallback.contains("ctx.approved.get().saturating_add(fallback_extra)"));
        let push = {
            let at = src.find("    async fn push_refs(").expect("push_refs");
            &src[at..at + src[at..].find("\n    }\n").expect("its end")]
        };
        assert!(push.contains("let ctx = accepted.then(|| PushContext {"));
        assert!(push.contains("PushPolicy::guard_only("));
        let approve_at = push.find("approve_push(").unwrap();
        for store in [
            "store_push_pack(",
            "store_members_pack(",
            "write_ref_updates(",
        ] {
            assert!(
                push.find(store).unwrap() > approve_at,
                "{store} before the guard"
            );
        }
    }

    pub(super) fn manifest(
        hash: u8,
        owner: &str,
        supersedes: &[u8],
    ) -> forge_core::repo::PackManifestInfo {
        forge_core::repo::PackManifestInfo {
            document_id: format!("d{hash}{owner}"),
            created_at: u64::from(hash),
            owner_id: owner.into(),
            pack_hash: [hash; 32],
            kind: 0,
            size_bytes: 10,
            object_count: 1,
            chunk_count: 0,
            storage: 1,
            uris: Vec::new(),
            supersedes: supersedes.iter().map(|h| [*h; 32]).collect(),
            tips: Vec::new(),
            created_at_block_height: 0,
        }
    }

    fn members() -> forge_core::repo::RoleMap {
        [("m".to_string(), forge_core::rules::v2::Role::Writer)].into()
    }

    /// Q5-B15: the skipping is limited to the incremental pass; the full pass that runs when
    /// the history has gaps reads every pack.
    #[test]
    fn only_the_incremental_pass_skips_superseded_packs() {
        let repack = [manifest(3, "m", &[1, 2])];
        assert_eq!(super::claims_for(true, &repack, &members()).len(), 2);
        assert!(super::claims_for(false, &repack, &members()).is_empty());
    }

    /// A `list` never installs the `pre-push` hook (it may be `git ls-remote`): the `fetch` after
    /// it does, and only in a clone of the remote. A clone that holds members-only commits and
    /// lost its hook gets it back at once; a blocked hook says why.
    #[test]
    fn the_hook_waits_for_a_fetch_into_a_clone_of_the_remote() {
        use super::{members::HookState, members_gate, MembersGate};
        use forge_core::user_error::{codes, UserError};
        let installable = || HookState::Installable {
            dir: "/r/.git/hooks".into(),
            me: "/bin/git-remote-dash".into(),
        };
        let blocked =
            || HookState::Blocked(UserError::new(codes::MEMBERS_ONLY_TO_OTHER_REMOTE, "x"));
        for holds in [false, true] {
            for hook in [HookState::Ready, installable(), blocked()] {
                assert!(matches!(
                    members_gate(false, hook, holds),
                    MembersGate::NotAClone
                ));
            }
            assert!(matches!(
                members_gate(true, HookState::Ready, holds),
                MembersGate::Now
            ));
            assert!(matches!(
                members_gate(true, blocked(), holds),
                MembersGate::Blocked(_)
            ));
        }
        assert!(matches!(
            members_gate(true, installable(), false),
            MembersGate::Defer
        ));
        assert!(matches!(
            members_gate(true, installable(), true),
            MembersGate::InstallNow
        ));
    }

    /// ECON-12: a resume quotes only the chunks it still has to upload.
    #[test]
    fn a_resumed_push_subtracts_the_chunks_the_journal_confirmed() {
        use forge_core::pack::DOC_PAYLOAD_MAX;
        use forge_core::platform::{JournalEntry, PushJournal};
        let payload = DOC_PAYLOAD_MAX as u64;
        // Three chunks: two full and a 100-byte tail.
        let len = 2 * payload + 100;
        let mut journal = PushJournal::new("00", 3);
        assert_eq!(
            super::stored_chunks(len, &journal),
            super::Resumed::default()
        );
        let entry = |seq| JournalEntry {
            seq,
            document_id: format!("d{seq}"),
        };
        journal.uploaded = vec![entry(0), entry(2), entry(0), entry(9)];
        // Seq 0 (a duplicate counts once), the tail, and a seq past the pack (ignored).
        let r = super::stored_chunks(len, &journal);
        let (n, credits) = (r.chunks, r.credits);
        assert_eq!(n, 2);
        assert_eq!(r.bytes, payload + 100);
        assert_eq!(
            credits,
            forge_core::cost::push_fees::chunks(payload) + forge_core::cost::push_fees::chunks(100)
        );
        // Everything stored: the whole chunk part of the quote.
        journal.uploaded = (0..3).map(entry).collect();
        let r = super::stored_chunks(len, &journal);
        let (n, credits) = (r.chunks, r.credits);
        assert_eq!(n, 3);
        assert_eq!(r.bytes, len);
        assert_eq!(credits, forge_core::cost::push_fees::chunks(len));
    }
}
