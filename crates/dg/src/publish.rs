//! `dg repo create [--push]` and `dg init` (UX spec §1c, §7.2): create a forge-v2 repository
//! whose on-chain config advertises where its packs live, and — with `--push` / `init` —
//! wire the git repository in the current directory to it and push.
//!
//! Everything that can refuse runs **before anything is spent** ([`plan`]): the identity,
//! the local repository and its remote, then the storage — `--storage` > git config
//! `dash.storage` (this repo's, then the global one) > the user's only storage profile (one
//! external profile, or with none, synced ones included, a saved Platform profile) > a
//! picker (in a terminal) > stop with E508, pricing what Platform storage would cost — and,
//! for a push, that every storage secret resolves and that `git-remote-dash` gets the key this
//! run unlocked (a sealed key's passphrase is asked once; the key reaches the helper over an
//! inherited pipe, never the environment).
//!
//! With `--push`, after the create: the remote (`origin` unless `--remote`) is added or
//! checked, the repo-local git config gets `dash.storage` + `dash.replicas`, and — when the
//! helper would otherwise resolve another network — `dash.network` and friends, so a later
//! plain `git push` goes where this one did. Then `git push` with the identity and network
//! this `dg` resolved (`-u` unless the branch already tracks another remote).
//!
//! A public repository turns members-only content on right after its config (DESIGN §11 Q3),
//! unless `--no-members-only`: the owner's key and the anchor, priced in the plan. Without an
//! encryption key the plan says it stays off and how to add one. If turning it on fails, the
//! repository stands without it and the run says how to turn it on. Everything is
//! safe to re-run: the create is resumable and returns the existing repository, an equal
//! remote is left alone, and a push of an up-to-date branch writes nothing.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{Context as _, Result};
use serde_json::{json, Value};

use forge_core::create::{create_repo, default_journal_dir, CreateRepoOpts, StepOutcome};
use forge_core::platform::Network;
use forge_core::repo::BACKEND_URIS_V2;
use forge_core::resolve::repo_slug;
use forge_core::storage::policy::git_config_scoped;
use forge_core::storage::{human_bytes, ResolvedPolicy, StoragePolicy, StorageProfiles};
use forge_core::user_error::{codes, dash, repo_link, UserError};

use crate::context::Ctx;
use crate::fmt::{cost_json, cost_line, REPO_CREATE_ESTIMATE_CREDITS};
use crate::git::{current_branch, dash_env_signing, git, git_ok, pin_network};
use crate::keys::enable_estimate;
use crate::storage_wizard::shell_word;
use crate::{CreateOptions, InitArgs, RepoCreateArgs};

/// `dg repo create`.
/// The create estimate for a private repository: `repo`, `maintainer`, the owner's
/// self-`repoKey` and the anchor `config` (four documents).
const PRIVATE_CREATE_ESTIMATE_CREDITS: u64 = 260_000_000;

/// The four facts a private create states before it spends (ux-dx-spec §9 "Create"), and
/// what stays visible (`docs/security/private-repos.md` §7).
const PRIVATE_FACTS: &[&str] = &[
    "private: code, ref names, issues, PRs, comments, reviews and the labels on them are encrypted to members",
    "visible to everyone: that it exists, its name, description and topics, owner, members,",
    "  how many issues and pull requests it has, sizes and timing, commit ids, and label",
    "  definitions (not encrypted in this release); releases are sealed",
    "members keep whatever they could already read, even after they are removed",
    "no recovery: if every member loses their encryption key, the contents are gone",
];

pub async fn create(ctx: &Ctx, args: &RepoCreateArgs) -> Result<()> {
    if let Some(owner) = &args.owner {
        return Box::pin(crate::org::request_repo_create(ctx, owner, args)).await;
    }
    if !args.push && args.opts.remote.is_some() {
        return Err(crate::errors::usage(
            "--remote only applies with --push (or `dg init`), which add the remote",
        ));
    }
    check_members_flag(&args.opts)?;
    let flow = if args.push {
        Flow::CreatePush
    } else {
        Flow::Create
    };
    publish(ctx, args.name.as_deref(), &args.opts, flow).await
}

/// `dg init`: `repo create --push` for the git repository in the current directory.
pub async fn init(ctx: &Ctx, args: &InitArgs) -> Result<()> {
    check_members_flag(&args.opts)?;
    publish(ctx, args.name.as_deref(), &args.opts, Flow::Init).await
}

/// `--no-members-only` with `--private`: everything in a private repository is members-only.
fn check_members_flag(opts: &CreateOptions) -> Result<()> {
    if opts.private && opts.no_members_only {
        return Err(crate::errors::usage(
            "--no-members-only applies to public repositories: everything in a private one is members-only",
        ));
    }
    Ok(())
}

/// Whether the create turns members-only content on (public repositories only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MembersPlan {
    /// A private repository: everything in it is members-only already.
    Private,
    /// Turned on after the config (the default).
    On,
    /// `--no-members-only`.
    Skipped,
    /// The default, but the key `dg` signs with holds no usable encryption key to share it
    /// with. `on_identity`: the identity has one on chain (this computer just doesn't hold it).
    NoKey { on_identity: bool },
}

impl MembersPlan {
    /// How to get an encryption key `dg` can use: store the identity's, or add one.
    fn key_fix(self) -> &'static str {
        match self {
            MembersPlan::NoKey { on_identity: false } => {
                "your identity has no encryption key: `dg auth keys add --encryption` adds one"
            }
            _ => "the key dg stored holds no encryption key: `dg auth status` says how to store yours",
        }
    }
}

/// Which command is running.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Flow {
    Create,
    CreatePush,
    Init,
}

impl Flow {
    fn pushes(self) -> bool {
        self != Flow::Create
    }

    /// The command, as the user typed it.
    fn command(self) -> &'static str {
        match self {
            Flow::Create => "`dg repo create`",
            Flow::CreatePush => "`dg repo create --push`",
            Flow::Init => "`dg init`",
        }
    }

    /// The whole command line that repeats this run without prompts.
    fn equivalent(
        self,
        name: &str,
        storage: &str,
        opts: &CreateOptions,
        network: &Network,
    ) -> String {
        let mut words: Vec<String> = match self {
            Flow::Create => vec![
                "dg".into(),
                "repo".into(),
                "create".into(),
                shell_word(name),
            ],
            Flow::CreatePush => vec![
                "dg".into(),
                "repo".into(),
                "create".into(),
                shell_word(name),
                "--push".into(),
            ],
            Flow::Init => vec![
                "dg".into(),
                "init".into(),
                "--name".into(),
                shell_word(name),
            ],
        };
        let mut flag = |f: &str, v: Option<&str>| {
            if let Some(v) = v.filter(|v| !v.is_empty()) {
                words.push(format!("--{f}"));
                words.push(shell_word(v));
            }
        };
        let replicas = opts.replicas.map(|r| r.to_string());
        flag("network", Some(network.kind()));
        flag("devnet-name", network.devnet_name());
        flag("storage", Some(storage));
        flag("replicas", replicas.as_deref());
        flag("description", Some(&opts.description));
        flag("display-name", Some(&opts.display_name));
        flag("default-branch", opts.default_branch.as_deref());
        flag("remote", opts.remote.as_deref());
        if opts.allow_private_uri {
            words.push("--allow-private-uri".into());
        }
        if opts.private {
            words.push("--private".into());
        }
        if opts.no_protect {
            words.push("--no-protect".into());
        }
        if opts.no_members_only {
            words.push("--no-members-only".into());
        }
        words.join(" ")
    }
}

/// The git repository a push goes from.
struct Local {
    /// The work tree root.
    root: PathBuf,
    /// The current branch (`None`: detached HEAD).
    branch: Option<String>,
    /// Whether the current branch has a commit (false on an unborn branch).
    has_commits: bool,
}

impl Local {
    /// The git work tree containing the current directory, if any.
    fn discover() -> Option<Self> {
        let cwd = std::env::current_dir().ok()?;
        let root = PathBuf::from(git(&cwd, &["rev-parse", "--show-toplevel"], &[]).ok()?);
        let branch = current_branch(&root);
        let has_commits = match &branch {
            Some(b) => git_ok(
                &root,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{b}"),
                ],
            ),
            None => git_ok(
                &root,
                &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
            ),
        };
        Some(Self {
            root,
            branch,
            has_commits,
        })
    }

    /// The repository's size on disk (loose objects + packs), from `git count-objects -v`.
    fn size_bytes(&self) -> Option<u64> {
        crate::git::ObjectCount::of(&self.root).map(|c| c.bytes)
    }

    /// Whether any history exists (any ref at all), for the unborn-branch message.
    fn has_history(&self) -> bool {
        git(
            &self.root,
            &["for-each-ref", "--count=1", "--format=x"],
            &[],
        )
        .is_ok_and(|o| !o.is_empty())
    }

    /// Whether `remote` is configured (with or without a URL).
    fn remote_exists(&self, remote: &str) -> bool {
        git(&self.root, &["remote"], &[]).is_ok_and(|out| out.lines().any(|l| l.trim() == remote))
    }

    /// The remote's fetch and push URLs as git resolves them (`git remote get-url --all`,
    /// then `--push --all`): a push goes to the push URL, a clone reads the fetch URL.
    fn remote_urls(&self, remote: &str) -> Vec<String> {
        let mut urls = Vec::new();
        for args in [
            &["remote", "get-url", "--all", remote][..],
            &["remote", "get-url", "--push", "--all", remote][..],
        ] {
            for u in git(&self.root, args, &[]).unwrap_or_default().lines() {
                if !urls.iter().any(|x| x == u) {
                    urls.push(u.to_string());
                }
            }
        }
        urls
    }

    /// The branch's upstream remote, if it tracks one.
    fn upstream_remote(&self, branch: &str) -> Option<String> {
        git(
            &self.root,
            &["config", "--get", &format!("branch.{branch}.remote")],
            &[],
        )
        .ok()
        .filter(|r| !r.is_empty())
    }
}

/// A repo name from a directory name: lower-cased, anything outside `a-z 0-9 . _ -` turned
/// into `-`, leading punctuation dropped, at most 63 characters.
pub fn default_name(dir: &str) -> Option<String> {
    let mut out = String::new();
    for c in dir.chars() {
        let c = c.to_ascii_lowercase();
        let c = if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-') {
            c
        } else {
            '-'
        };
        let doubled_dash = c == '-' && out.ends_with('-');
        let leading_punctuation = out.is_empty() && !c.is_ascii_alphanumeric();
        if !doubled_dash && !leading_punctuation {
            out.push(c);
        }
    }
    out.truncate(forge_core::rules::v2::MAX_REPO_NAME_LEN);
    let out = out.trim_end_matches(['-', '.', '_']).to_string();
    (!out.is_empty()).then_some(out)
}

/// A `dash://` URL's `(owner, name)`, ignoring a trailing `/` or `.git`; `name` is `None` for
/// the id form (`dash://<repoId>`). The owner is percent-decoded as the helper decodes it
/// ([`forge_core::resolve::url_owner`]).
pub(crate) fn parse_dash_url(url: &str) -> Option<(String, Option<String>)> {
    let rest = url.strip_prefix("dash://")?.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    match rest.split_once('/') {
        Some((owner, name)) if !owner.is_empty() && !name.is_empty() && !name.contains('/') => {
            Some((
                forge_core::resolve::url_owner(owner),
                Some(name.to_ascii_lowercase()),
            ))
        }
        None if !rest.is_empty() => Some((rest.to_string(), None)),
        _ => None,
    }
}

/// Where the storage choice came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    Flag,
    GitConfig,
    OnlyProfile,
    Prompt,
}

impl Source {
    /// Human wording, for the plan.
    fn label(self) -> &'static str {
        match self {
            Source::Flag => "--storage",
            Source::GitConfig => "git config dash.storage",
            Source::OnlyProfile => "your only storage profile",
            Source::Prompt => "chosen at the prompt",
        }
    }

    /// Stable `--json` value.
    fn key(self) -> &'static str {
        match self {
            Source::Flag => "flag",
            Source::GitConfig => "gitConfig",
            Source::OnlyProfile => "onlyProfile",
            Source::Prompt => "prompt",
        }
    }
}

/// The storage a new repository's pushes use.
pub(crate) struct Storage {
    policy: ResolvedPolicy,
    source: Source,
}

impl Storage {
    /// The profiles `spec` names (`replicas`, `fallback`: as git config gives them).
    fn resolve(
        profiles: &StorageProfiles,
        spec: &str,
        replicas: Option<&str>,
        fallback: Option<&str>,
        source: Source,
    ) -> Result<Self> {
        let policy =
            StoragePolicy::from_git_values(Some(spec), replicas, fallback)?.resolve(profiles)?;
        Ok(Self { policy, source })
    }

    /// The `config.backend.mode` it advertises.
    pub(crate) fn mode(&self) -> u8 {
        self.policy.advertised_mode()
    }

    fn names(&self) -> String {
        self.policy.target_names().join(",")
    }

    /// The advertised read bases that fit `config.backend.uris`.
    pub(crate) fn uris(&self) -> Vec<String> {
        let max_len = BACKEND_URIS_V2.max_item_len;
        let mut uris: Vec<String> = self
            .policy
            .advertised_uris()
            .into_iter()
            .filter(|u| u.len() <= max_len)
            .collect();
        uris.truncate(BACKEND_URIS_V2.max_items);
        uris
    }

    pub(crate) fn json(&self) -> Value {
        json!({
            "profiles": self.policy.target_names(),
            "replicas": self.policy.replicas,
            "source": self.source.key(),
            "mode": self.policy.advertised_mode(),
            "uris": self.uris(),
        })
    }

    /// Fail unless every secret the external targets name resolves now (a push that
    /// cannot sign would fail after the create was paid for).
    fn require_secrets(&self) -> Result<()> {
        for (name, profile) in &self.policy.external {
            for (field, r) in profile.secret_refs() {
                if let Err(e) = r.resolve() {
                    return Err(UserError::new(
                        codes::STORAGE_SECRET,
                        "repository not created: storage credentials are not available",
                    )
                    .cause(format!("profile {name}: {field}: {e}"))
                    .fix("export the variable (or add the keychain entry) in this shell, then run the command again")
                    .fix("`dg storage list` shows which references resolve")
                    .note("nothing was written")
                    .into());
                }
            }
        }
        Ok(())
    }
}

/// `~0.39 DASH/MiB`, plus what `size` bytes would cost when known: the calibrated chunk
/// fees `git push` quotes.
fn platform_price(size: Option<u64>) -> String {
    let rate = crate::fmt::platform_rate();
    match size.filter(|b| *b > 0) {
        Some(b) => {
            let cost = forge_core::cost::push_fees::chunks(b);
            let total = format!(
                "{} ≈ {} DASH{}",
                human_bytes(b),
                dash(cost),
                crate::fmt::cost_note(cost)
            );
            if forge_core::fiat::price()
                .text(crate::fmt::credits_to_dash(cost))
                .is_some()
            {
                format!("{rate}; {total}")
            } else {
                format!("{rate} ({total})")
            }
        }
        None => rate,
    }
}

/// The plan's storage line: `packs → r2-main (1 of 1 must confirm); Platform: manifest + refs only`.
fn packs_line(p: &ResolvedPolicy, size: Option<u64>) -> String {
    let head = format!(
        "packs → {} ({} of {} must confirm)",
        p.target_names().join(", "),
        p.replicas,
        p.total()
    );
    if p.platform {
        format!(
            "{head}; Platform stores the packs at {}",
            platform_price(size)
        )
    } else {
        format!("{head}; Platform: manifest + refs only")
    }
}

/// E508: no storage, stopped before anything was written.
fn no_storage(size: Option<u64>) -> anyhow::Error {
    UserError::new(codes::NO_STORAGE, "repository not created: no storage configured")
        .cause(format!(
            "No storage profile. Packs would go to Platform at {}",
            platform_price(size)
        ))
        .fix("run `dg storage add` first (in a terminal it asks for each value), or pass `--storage platform` to accept that price")
        .fix("`git config --global dash.storage <profile>` makes a profile the default for new repos")
        .note("nothing was written")
        .into()
}

/// The storage `--storage` (and `--replicas`) name for a repository an organization creates
/// (`dg repo create --owner`), checked as `dg repo create` checks it before anything is written.
/// Its config then advertises it as a repository of your own does. `None` without `--storage`:
/// only the flag counts with `--owner`, and the repository advertises Platform (mode 0).
pub(crate) fn owner_storage(opts: &CreateOptions) -> Result<Option<Storage>> {
    let Some(spec) = &opts.storage else {
        return Ok(None);
    };
    let replicas = opts.replicas.map(|r| r.to_string());
    let storage = Storage::resolve(
        &StorageProfiles::load()?,
        spec,
        replicas.as_deref(),
        None,
        Source::Flag,
    )?;
    crate::storage::check_publishable(
        storage.policy.external.iter().map(|(n, p)| (n.as_str(), p)),
        Some((crate::storage::ALLOW_FLAG, opts.allow_private_uri)),
        None,
        "repository not created",
    )?;
    Ok(Some(storage))
}

/// Decide the storage (see the module docs). `size`: the repository's size, for prices.
async fn choose_storage(ctx: &Ctx, opts: &CreateOptions, size: Option<u64>) -> Result<Storage> {
    let mut profiles = StorageProfiles::load()?;
    let replicas = opts.replicas.map(|r| r.to_string());
    let resolve = Storage::resolve;
    if let Some(spec) = &opts.storage {
        return resolve(&profiles, spec, replicas.as_deref(), None, Source::Flag);
    }
    let get = |k: &str| git_config_scoped(k).map(|(_, v)| v);
    if let Some(spec) = get("dash.storage") {
        let replicas = replicas.or_else(|| get("dash.replicas"));
        let fallback = get("dash.platformFallback");
        return resolve(
            &profiles,
            &spec,
            replicas.as_deref(),
            fallback.as_deref(),
            Source::GitConfig,
        );
    }
    let external: Vec<String> = profiles
        .profiles
        .iter()
        .filter(|(_, p)| !p.is_platform())
        .map(|(n, _)| n.clone())
        .collect();
    // A saved Platform profile is not the only storage when sync brings external profiles
    // (which this choice does not list): those keep the picker / E508, as before.
    let only = match only_profile(&profiles, &external) {
        Some(_) if external.is_empty() && synced_external(ctx, &profiles).await => None,
        only => only,
    };
    if let Some(only) = only {
        return resolve(
            &profiles,
            only,
            replicas.as_deref(),
            None,
            Source::OnlyProfile,
        );
    }
    if !ctx.interactive() {
        return Err(no_storage(size));
    }
    // The picker: Platform first and the default (no setup, the web's default too), the
    // user's profiles, or setting one up now.
    let platform = format!(
        "platform — on-chain, no setup (recommended to start), {}",
        platform_price(size)
    );
    let options = storage_options(&platform, &external);
    let mut p = crate::prompt::TtyPrompter;
    let pick = crate::prompt::Prompter::choose(
        &mut p,
        "No storage configured for this repo. Where should pushes store packs?",
        &options,
        0,
    )?;
    let spec = match pick {
        0 => forge_core::storage::PLATFORM_PROFILE.to_string(),
        i if i <= external.len() => external[i - 1].clone(),
        _ => {
            let added = crate::storage_wizard::run(&mut p, ctx.network().web_origin()).await?;
            // Storage that just failed its checks would fail the push after the create.
            if added.broken
                && !crate::prompt::Prompter::confirm(
                    &mut p,
                    &format!(
                        "{} failed its checks. Create the repository with it anyway?",
                        added.name
                    ),
                    false,
                )
                .unwrap_or(false)
            {
                return Err(UserError::new(
                    codes::STORAGE_TEST,
                    "repository not created: the new storage failed its checks",
                )
                .fix(format!(
                    "fix what the failing rows name, run `dg storage test {}`, then run this command again",
                    added.name
                ))
                .note("the profile is saved; nothing was written to Platform")
                .into());
            }
            profiles = StorageProfiles::load()?;
            added.name
        }
    };
    resolve(&profiles, &spec, replicas.as_deref(), None, Source::Prompt)
}

/// The user's only storage: their one external profile, else (with none) a Platform profile
/// they saved (`dg storage add` → Dash Platform), which says they chose Platform's price.
fn only_profile<'a>(profiles: &'a StorageProfiles, external: &'a [String]) -> Option<&'a str> {
    match external {
        [only] => Some(only),
        [] => profiles
            .profiles
            .iter()
            .find(|(_, p)| p.is_platform())
            .map(|(n, _)| n.as_str()),
        _ => None,
    }
}

/// Whether settings sync adds an external profile `storage.toml` does not have.
async fn synced_external(ctx: &Ctx, local: &StorageProfiles) -> bool {
    crate::sync::merged(ctx, local)
        .await
        .profiles
        .profiles
        .values()
        .any(|p| !p.is_platform())
}

/// The storage picker's choices, in order: Platform (the default: nothing to set up), the
/// user's own profiles, then setting up new storage (S3, R2, IPFS, …) now.
fn storage_options<'a>(platform: &'a str, external: &'a [String]) -> Vec<&'a str> {
    let mut options = vec![platform];
    options.extend(external.iter().map(String::as_str));
    options.push("set up new storage now: S3, R2, IPFS… (dg storage add)");
    options
}

/// E206.
fn git_repo_error(message: impl Into<String>, cause: impl Into<String>) -> UserError {
    UserError::new(codes::GIT_REPO, message).cause(cause)
}

/// Everything decided before the prompt: nothing here spends or writes.
struct Plan {
    slug: String,
    owner: String,
    storage: Storage,
    /// The local repository, when the flow pushes.
    local: Option<Local>,
    size: Option<u64>,
    default_branch: String,
    /// The visibility of the repository already on chain (a re-run): the plan says so instead
    /// of quoting a create (QW2-083).
    existing: Option<forge_core::rules::v2::Visibility>,
    /// Whether the create turns members-only content on.
    members: MembersPlan,
}

/// The repo name: `--name`, else (pushing) the name in an existing `dash://` remote of this
/// identity, else the directory's name.
fn repo_name(
    name: Option<&str>,
    local: Option<&Local>,
    remote: &str,
    owner: &str,
) -> Result<String> {
    if let Some(n) = name {
        return Ok(repo_slug(n)?);
    }
    if let Some(l) = local {
        let from_remote = l
            .remote_urls(remote)
            .iter()
            .find_map(|u| match parse_dash_url(u) {
                Some((o, Some(n))) if o == owner => Some(n),
                _ => None,
            });
        if let Some(n) = from_remote {
            return Ok(repo_slug(&n)?);
        }
    }
    // Pushing: the repository's directory. Otherwise: this directory.
    let dir = match local {
        Some(l) => Some(l.root.clone()),
        None => std::env::current_dir().ok(),
    };
    dir.as_deref()
        .and_then(Path::file_name)
        .map(|n| n.to_string_lossy().into_owned())
        .as_deref()
        .and_then(default_name)
        .ok_or_else(|| {
            crate::errors::usage("cannot derive a repository name from this directory; pass one")
        })
}

/// Check everything that can refuse, before the prompt and before any spend. The cheap,
/// storage-independent checks run first, so the interactive storage setup is never reached
/// when the command would fail anyway.
async fn plan(ctx: &Ctx, name: Option<&str>, opts: &CreateOptions, flow: Flow) -> Result<Plan> {
    if ctx.target.v2.is_none() {
        return Err(forge_core::Error::V2NotDeployed {
            network: ctx.network_label(),
        }
        .into());
    }
    if flow.pushes() && !crate::repo::helper_installed() {
        return Err(crate::repo::helper_missing(
            "not published: git can't push to dash:// URLs".into(),
        )
        .into());
    }
    let owner = ctx.load_bridge()?.identity_id;
    let local = if flow.pushes() {
        Some(Local::discover().ok_or_else(|| {
            anyhow::Error::from(
                git_repo_error(
                    "not published: this is not a git repository",
                    "`dg init` and `dg repo create --push` push the git repository in the current directory",
                )
                .fix("run `git init` (and commit something), or `cd` into the repository")
                .note("nothing was written"),
            )
        })?)
    } else {
        None
    };
    let slug = repo_name(name, local.as_ref(), opts.remote(), &owner)?;
    // The local checks refuse before anything needs the network.
    let by_id = match &local {
        Some(l) => check_local(l, opts.remote(), &owner, &slug)?,
        None => None,
    };
    let client = ctx.connect().await?;
    if let Some(url) = by_id {
        // `dash://<repoId>`: it fits only if that id is this repository (a free read).
        let id = url.trim_start_matches("dash://").trim_end_matches('/');
        let id = id.strip_suffix(".git").unwrap_or(id);
        let same = forge_core::resolve::resolve_id(&client, id)
            .await
            .is_ok_and(|r| r.owner_id() == owner && r.name() == slug);
        if !same {
            return Err(remote_in_use(opts.remote(), &[url], &owner, &slug));
        }
    }
    // A re-run finds its repository (a free read): nothing to create, so nothing to quote.
    let existing = forge_core::resolve::find_named(
        &client,
        ctx.target.require_v2()?,
        forge_core::platform::decode_identifier(&owner)?,
        &slug,
    )
    .await
    .context("looking for the repository")?
    .map(|r| r.visibility);
    // Priced by the repository being pushed; a plain create has nothing to price.
    let size = local.as_ref().and_then(Local::size_bytes);
    let default_branch = opts
        .default_branch
        .clone()
        .or_else(|| local.as_ref().and_then(|l| l.branch.clone()))
        .unwrap_or_else(|| "main".into());
    let storage = choose_storage(ctx, opts, size).await?;
    // The new repo's config advertises these read bases, and its pushes record them.
    crate::storage::check_publishable(
        storage.policy.external.iter().map(|(n, p)| (n.as_str(), p)),
        Some((crate::storage::ALLOW_FLAG, opts.allow_private_uri)),
        Some(opts.remote()),
        "repository not created",
    )?;
    if local.is_some() {
        storage.require_secrets()?;
    }
    if local.as_ref().is_some_and(|l| l.has_commits) {
        // The push after the create signs through git-remote-dash: check it gets the key this
        // run unlocked (the passphrase was asked above, once) before anything is paid for.
        crate::git::check_helper_key(ctx, &owner)?;
        ctx.helper_checked(|| true);
    }
    let members = members_plan(ctx, &client, opts).await?;
    if existing.is_none() {
        // The create is paid for before the push: an identity that cannot pay for both is
        // stopped here, before an empty repository is left behind (F11).
        let branch = local
            .as_ref()
            .filter(|l| l.has_commits)
            .and_then(|l| Some((l, l.branch.as_deref()?)));
        let needed = create_estimate(opts.private, members)
            + branch.map_or(0, |(l, b)| push_estimate(&storage.policy, &l.root, b));
        let balance = client.get_balance(&owner).await.ok();
        check_funds(needed, balance, ctx.network())?;
    }
    Ok(Plan {
        slug,
        owner,
        storage,
        local,
        size,
        default_branch,
        existing,
        members,
    })
}

/// What the create is quoted at: a private repository's documents, or a public one's, with
/// members-only content when the create turns it on.
fn create_estimate(private: bool, members: MembersPlan) -> u64 {
    if private {
        PRIVATE_CREATE_ESTIMATE_CREDITS
    } else if members == MembersPlan::On {
        REPO_CREATE_ESTIMATE_CREDITS + enable_estimate(1)
    } else {
        REPO_CREATE_ESTIMATE_CREDITS
    }
}

/// The first push's share of the funds check: the chunks of the pack a push of `branch` uploads
/// (measured, not the whole repository's size) when Platform stores the packs. Manifests and
/// refs on external storage are small, and the helper's own check weighs them.
fn push_estimate(policy: &ResolvedPolicy, root: &Path, branch: &str) -> u64 {
    if !policy.platform {
        return 0;
    }
    crate::git::ObjectCount::pack_of(root, &format!("refs/heads/{branch}"))
        .map_or(0, |p| forge_core::cost::push_fees::chunks(p.bytes))
}

/// E401 before anything is written: `needed` (the create, and the first push when the plan
/// has one) is more than the identity's `balance`. A balance that could not be read never
/// blocks (the create and the push check again).
// A refusal happens at most once per command; boxing it buys nothing.
#[allow(clippy::result_large_err)]
fn check_funds(needed: u64, balance: Option<u64>, network: &Network) -> Result<(), UserError> {
    let Some(have) = balance.filter(|b| needed > *b) else {
        return Ok(());
    };
    let u = UserError::new(
        codes::INSUFFICIENT_CREDITS,
        "repository not created: not enough credits",
    )
    .cause(format!(
        "creating and pushing it is estimated at {} DASH{}; the identity has {} DASH{}",
        dash(needed),
        forge_core::fiat::note_credits(needed),
        dash(have),
        forge_core::fiat::balance_note_credits(have)
    ))
    .fix(format!(
        "top up the identity from any Dash wallet at {} (`dg auth balance` shows the balance)",
        network.top_up_url()
    ));
    let u = if *network == Network::Testnet {
        u.fix(format!("on testnet: open the web app ({}), click your balance (Top up your balance), enter your 12 words, and pay the address it shows from the faucet at https://faucet.thepasta.org", network.web_origin()))
    } else {
        u
    };
    Err(u
        .fix("or store packs on your own storage, which costs far less on Platform: `dg storage add`, then `dg init --storage <profile>`")
        .note("checked before anything was paid for; nothing was written"))
}

/// Whether this create turns members-only content on: by default for a public repository whose
/// owner's identity file holds a usable encryption key (a free read of the identity's keys).
async fn members_plan(
    ctx: &Ctx,
    client: &forge_core::platform::PlatformClient,
    opts: &CreateOptions,
) -> Result<MembersPlan> {
    if opts.private {
        return Ok(MembersPlan::Private);
    }
    if opts.no_members_only {
        return Ok(MembersPlan::Skipped);
    }
    let (bridge, identity) = ctx.signer_on(client).await?;
    let forge = ctx.target.require_v2()?;
    let held = forge_core::keyring::EncryptionKeys::held(
        &bridge,
        &identity.public_keys(),
        &forge.core,
        forge.user.as_deref(),
        client.network(),
    );
    Ok(if held.sender().is_some() {
        MembersPlan::On
    } else {
        MembersPlan::NoKey {
            on_identity: identity
                .public_keys()
                .iter()
                .any(|k| k.purpose == "ENCRYPTION" && !k.disabled),
        }
    })
}

/// The plan's members-only line (public repositories): its cost, or why it stays off.
fn members_line(members: MembersPlan, repo: &str, price: crate::fmt::Price) -> Option<String> {
    match members {
        MembersPlan::Private => None,
        MembersPlan::On => Some(format!(
            "members-only content           {}   (your key; --no-members-only to skip)",
            cost_line(enable_estimate(1), price)
        )),
        MembersPlan::Skipped => Some(format!(
            "members-only content stays off: `dg repo members enable {repo}` turns it on later"
        )),
        MembersPlan::NoKey { .. } => Some(format!(
            "members-only content stays off: {}; then `dg repo members enable {repo}`",
            members.key_fix()
        )),
    }
}

/// Whether `url` names the repository `owner/slug` (`.git` and a trailing `/` ignored).
fn same_repo(url: &str, owner: &str, slug: &str) -> bool {
    matches!(parse_dash_url(url), Some((o, Some(n))) if o == owner && n == slug)
}

/// Refuse a push the local repository cannot take: a bad remote name, a remote that points
/// elsewhere, or a detached HEAD. Returns a `dash://<repoId>` remote URL that can only be
/// compared once resolved.
fn check_local(l: &Local, remote: &str, owner: &str, slug: &str) -> Result<Option<String>> {
    if remote.starts_with('-')
        || !git_ok(
            &l.root,
            &["check-ref-format", &format!("refs/remotes/{remote}/x")],
        )
    {
        return Err(crate::errors::usage(format!(
            "{remote:?} is not a valid git remote name"
        )));
    }
    let mut by_id = None;
    if l.remote_exists(remote) {
        let urls = l.remote_urls(remote);
        let fits = |u: &String| match parse_dash_url(u) {
            Some((_, None)) => {
                by_id = Some(u.clone());
                true
            }
            _ => same_repo(u, owner, slug),
        };
        if urls.is_empty() || !urls.iter().all(fits) {
            return Err(remote_in_use(remote, &urls, owner, slug));
        }
        // git runs one helper per push URL, and the key is handed to the first only: a second
        // would ask for the passphrase (or, without a terminal, fail after the first had
        // pushed). Refused up front instead.
        let push_urls = git(
            &l.root,
            &["remote", "get-url", "--push", "--all", remote],
            &[],
        )
        .unwrap_or_default();
        if push_urls.lines().filter(|u| !u.trim().is_empty()).count() > 1 {
            return Err(git_repo_error(
                format!("not published: remote '{remote}' has more than one push URL"),
                "git pushes to each push URL in turn, and dg hands your key to one push only",
            )
            .fix(format!(
                "keep one: `git remote set-url --push {remote} <url>` (or `git config --unset-all remote.{remote}.pushurl`)"
            ))
            .note("nothing was written")
            .into());
        }
    }
    if l.has_commits && l.branch.is_none() {
        return Err(git_repo_error(
            "not published: HEAD is detached",
            "a push needs a branch to push and track",
        )
        .fix("`git switch -c main` (or check out a branch), then run the command again")
        .note("nothing was written")
        .into());
    }
    Ok(by_id)
}

/// E206: the remote exists and names another repository (or none).
fn remote_in_use(remote: &str, urls: &[String], owner: &str, slug: &str) -> anyhow::Error {
    let have = if urls.is_empty() {
        "no URL".to_string()
    } else {
        urls.join(", ")
    };
    git_repo_error(
        format!("not published: remote '{remote}' is already in use"),
        format!("it points at {have}, not dash://{owner}/{slug}"),
    )
    .fix(
        "pass `--remote <name>` to add the Forge remote under another name (e.g. `--remote forge`)",
    )
    .note("nothing was written")
    .into()
}

/// The plan's protection line: what a new repository protects, and how to opt out.
fn protection_line(default_branch: &str, no_protect: bool) -> String {
    if no_protect {
        format!("leaves {default_branch} and tags unprotected: every writer can move them")
    } else {
        format!(
            "protects {default_branch} and every tag: only maintainers can push to {default_branch} or move tags (--no-protect to skip)"
        )
    }
}

/// Print the plan (§1c), ask `Proceed? [Y/n]`, and print the flags a prompted storage choice
/// maps to.
fn confirm_plan(
    ctx: &Ctx,
    plan: &Plan,
    flow: Flow,
    opts: &CreateOptions,
    price: crate::fmt::Price,
) -> Result<()> {
    if !ctx.json {
        let who = format!("{}/{} on {}", plan.owner, plan.slug, ctx.network_label());
        if let Some(visibility) = plan.existing {
            // A re-run: say so, not "Creating … ~0.002 DASH" (QW2-083).
            let create_quote = create_estimate(
                visibility == forge_core::rules::v2::Visibility::Private,
                plan.members,
            );
            println!("Already published: {who}");
            println!(
                "  nothing to create (finishing a create an earlier run left undone is at most {})",
                cost_line(create_quote, price)
            );
            if visibility == forge_core::rules::v2::Visibility::Public
                && plan.members == MembersPlan::On
            {
                println!("  if it was left undone, finishing it turns on members-only content");
            }
        } else if opts.private {
            println!("Creating {who}");
            println!(
                "  repo + maintainer + key + anchor {}",
                cost_line(PRIVATE_CREATE_ESTIMATE_CREDITS, price)
            );
            for line in PRIVATE_FACTS {
                println!("  {line}");
            }
            if !opts.description.is_empty() || !opts.display_name.is_empty() {
                println!("  note: the description and display name are public; leave them empty to keep them private");
            }
        } else {
            println!("Creating {who}");
            println!(
                "  repo + maintainer + config     {}",
                cost_line(REPO_CREATE_ESTIMATE_CREDITS, price)
            );
            if let Some(line) = members_line(
                plan.members,
                &format!("{}/{}", plan.owner, plan.slug),
                price,
            ) {
                println!("  {line}");
            }
        }
        if plan.existing.is_none() {
            println!(
                "  {}",
                protection_line(&plan.default_branch, opts.no_protect)
            );
        } else {
            // A config an earlier run left unwritten is written now, with the same patterns.
            println!(
                "  if an earlier run left the config unwritten, it {}",
                protection_line(&plan.default_branch, opts.no_protect)
            );
        }
        println!("  {}", packs_line(&plan.storage.policy, plan.size));
        if plan.storage.source != Source::Flag && plan.existing.is_none() {
            // QW3-072: this is recorded in the repository's public config (the web's storage
            // badge, where readers look first), not only used by this machine's pushes.
            println!(
                "  (storage: {}; recorded in the repository's public config, which readers and the web follow; `--storage <profile|platform>` records another)",
                plan.storage.source.label()
            );
        }
    }
    ctx.proceed("Proceed?")?;
    if plan.storage.source == Source::Prompt && !ctx.json {
        println!(
            "Equivalent: {}",
            flow.equivalent(&plan.slug, &plan.storage.names(), opts, ctx.network())
        );
    }
    Ok(())
}

/// What the create writes: the plan's name, branch and storage, and the user's options.
fn create_opts(plan: &Plan, opts: &CreateOptions) -> CreateRepoOpts {
    CreateRepoOpts {
        display_name: opts.display_name.clone(),
        description: opts.description.clone(),
        default_branch: plan.default_branch.clone(),
        backend_mode: plan.storage.policy.advertised_mode(),
        backend_uris: plan.storage.uris(),
        visibility: if opts.private {
            forge_core::rules::v2::Visibility::Private
        } else {
            forge_core::rules::v2::Visibility::Public
        },
        protect: !opts.no_protect,
        members_only: plan.members == MembersPlan::On,
        ..CreateRepoOpts::public(plan.slug.clone())
    }
}

async fn publish(ctx: &Ctx, name: Option<&str>, opts: &CreateOptions, flow: Flow) -> Result<()> {
    // Every run ends at `Proceed?`: a script without --yes would do all the checks and print
    // the plan only to stop there, so it stops here instead.
    ctx.require_confirmable(flow.command())?;
    let plan = plan(ctx, name, opts, flow).await?;
    let price = ctx.fiat_price();
    confirm_plan(ctx, &plan, flow, opts, price)?;

    let (client, bridge, identity) = ctx.connect_with_identity().await?;
    let create_opts = create_opts(&plan, opts);
    let result = create_repo(
        &client,
        &identity,
        &bridge,
        &create_opts,
        &default_journal_dir()?,
    )
    .await
    .context("creating the repository")?;
    let repo = &result.repo;
    let url = repo_link(ctx.network(), repo.owner_id(), repo.name(), repo.visibility);
    // The config is the last step. Only one this run signed is reported: a resumed one was
    // signed by an earlier run, whose flags this one may not share.
    let config_written = result
        .steps
        .last()
        .is_some_and(|(_, o)| *o == StepOutcome::Created);
    let steps = steps_json(&result.steps);
    let body = json!({
        "status": if result.already_existed() { "exists" } else { "created" },
        "generation": "v2",
        "repoId": repo.id(),
        "ownerId": repo.owner_id(),
        "name": repo.name(),
        "remoteUrl": repo.remote_url(),
        "webUrl": url,
        "storage": plan.storage.json(),
        "network": ctx.network_label(),
        "visibility": if opts.private { "private" } else { "public" },
        // What the first config this run wrote protects; null when an earlier run wrote it
        // (`dg repo protect list` shows what is in force).
        "protectedPatterns": if config_written { json!(create_opts.protected_patterns()) } else { Value::Null },
        "steps": steps,
        "membersOnly": members_json(&result, plan.members),
        "cost": cost_json(result.cost_credits, price),
        "push": Value::Null,
    });
    if !ctx.json {
        print_created(&result, &url);
        print_members(&result, plan.members);
    }

    let Some(local) = &plan.local else {
        ctx.emit(body, || {
            println!("  repo id:  {}", repo.id());
            println!("  remote:   {}", repo.remote_url());
            println!("  cost:     {}", cost_line(result.cost_credits, price));
            println!(
                "  next:     {}   (adds the remote, sets dash.storage, pushes)",
                Flow::Init.equivalent(repo.name(), &plan.storage.names(), opts, ctx.network())
            );
        });
        return Ok(());
    };
    // After the create, a failure keeps what was made: the error carries the repository.
    // `body` gains the remote / git config fields as they are done, so a failure after
    // them still reports what changed locally.
    let mut body = body;
    let (push_cost, balance) = match wire_and_push(
        ctx,
        &client,
        &plan,
        local,
        &repo.remote_url(),
        opts,
        &mut body,
    )
    .await
    {
        Ok(done) => done,
        Err(e) => return Err(after_create(&e, repo.id(), &repo.remote_url(), body)),
    };
    body["totalCost"] = cost_json(result.cost_credits + push_cost.unwrap_or(0), price);
    ctx.emit(body, || {
        if let Some(push_cost) = push_cost {
            let balance = balance
                .map(|b| {
                    format!(
                        " · balance {} DASH{}",
                        dash(b),
                        crate::fmt::balance_note(crate::fmt::credits_to_dash(b), ctx.network())
                    )
                })
                .unwrap_or_default();
            println!(
                "  total {} (create {} + push {}){balance}",
                cost_line(result.cost_credits + push_cost, price),
                cost_line(result.cost_credits, price),
                cost_line(push_cost, price),
            );
        } else {
            println!("  cost:     {}", cost_line(result.cost_credits, price));
        }
        println!("Open it: {url}");
    });
    Ok(())
}

/// A create's steps for `--json`: each document's name and what this run did about it.
pub(crate) fn steps_json(steps: &[(&str, StepOutcome)]) -> Value {
    Value::Object(
        steps
            .iter()
            .map(|(name, o)| ((*name).to_string(), json!(o)))
            .collect(),
    )
}

/// Whether members-only content is on after the create, for `--json`: `null` for a private
/// repository and for a re-run that created nothing (it did not look), else `on`, `off` (with
/// why) or `failed` (with the error; the repository stands without it).
pub(crate) fn members_json(
    result: &forge_core::create::CreateRepoResult,
    members: MembersPlan,
) -> Value {
    use forge_core::create::MembersOnly;
    match (&result.members_only, members) {
        (Some(MembersOnly::On(_)), _) => json!({ "status": "on" }),
        (Some(MembersOnly::Failed(e)), _) => json!({
            "status": "failed",
            "error": members_error(e, &result.repo.display()).to_json()["error"].clone(),
        }),
        (None, MembersPlan::Skipped) if !result.already_existed() => {
            json!({ "status": "off", "reason": "skipped" })
        }
        (None, MembersPlan::NoKey { .. }) if !result.already_existed() => {
            json!({ "status": "off", "reason": "noEncryptionKey" })
        }
        _ => Value::Null,
    }
}

/// Why turning members-only content on failed, with the command that turns it on first.
fn members_error(e: &std::sync::Arc<forge_core::Error>, repo: &str) -> UserError {
    let mut user = forge_core::user_error::classify(
        std::iter::successors(Some(&**e as &(dyn std::error::Error + 'static)), |e| {
            e.source()
        }),
        &forge_core::user_error::ErrorContext {
            goal: Some("your repo is created, but members-only content isn't set up yet"),
            repo: Some(repo),
            ..forge_core::user_error::ErrorContext::default()
        },
    );
    // DESIGN rev 4.1 §4.1: finishing it is `dg repo members enable`, which completes a half
    // setup (it reuses an owner key share that landed without its anchor).
    user.fix.insert(0, format!("dg repo members enable {repo}"));
    user
}

/// The warning a create prints when members-only content was not set up: the create itself
/// succeeded (exit 0), so it is a `warning:`, not an `error:` block.
fn members_warning(user: &UserError) -> String {
    let block = user.render("", false);
    block
        .strip_prefix("error:")
        .map_or_else(|| block.clone(), |rest| format!("warning:{rest}"))
}

/// The create's members-only line: on, or why not and how to turn it on.
fn print_members(result: &forge_core::create::CreateRepoResult, members: MembersPlan) {
    use forge_core::create::MembersOnly;
    let repo = result.repo.display();
    match &result.members_only {
        Some(MembersOnly::On(_)) => {
            println!("✓ members-only content on: members can post things only members can read");
        }
        Some(MembersOnly::Failed(e)) => {
            eprint!("{}", members_warning(&members_error(e, &repo)));
        }
        None if matches!(members, MembersPlan::NoKey { .. }) && !result.already_existed() => {
            println!(
                "  members-only content is off: {}; then `dg repo members enable {repo}`",
                members.key_fix()
            );
        }
        None => {}
    }
}

/// `✓ created  <web url>` (or `✓ exists`), and any step an earlier run left unfinished.
fn print_created(result: &forge_core::create::CreateRepoResult, url: &str) {
    if result.already_existed() {
        println!("✓ exists   {url}  (nothing written)");
    } else {
        println!("✓ created  {url}");
    }
    for (name, o) in &result.steps {
        if *o == StepOutcome::Resumed {
            println!("  {name}: finished an interrupted create (not paid twice)");
        }
    }
}

/// A failure after the repository was created: the error names the repository (human mode),
/// and `--json` prints the create's result object with the error merged in.
fn after_create(
    err: &anyhow::Error,
    repo_id: &str,
    remote_url: &str,
    body: Value,
) -> anyhow::Error {
    let mut user = forge_core::user_error::classify(
        err.chain(),
        &forge_core::user_error::ErrorContext {
            goal: Some("repository created, but publishing it failed"),
            ..forge_core::user_error::ErrorContext::default()
        },
    );
    let exists = format!("the repository exists: {remote_url} (id {repo_id})");
    user.note = Some(match user.note.take() {
        Some(n) => format!("{n}; {exists}"),
        None => exists,
    });
    crate::errors::reported(user, body)
}

/// Add the remote, write the local git config, and push the current branch (when it has
/// commits), recording each step in `body`. Returns the push's cost (`None`: nothing was
/// pushed) and the balance after it.
async fn wire_and_push(
    ctx: &Ctx,
    client: &forge_core::platform::PlatformClient,
    plan: &Plan,
    local: &Local,
    dash_url: &str,
    opts: &CreateOptions,
    body: &mut Value,
) -> Result<(Option<u64>, Option<u64>)> {
    let remote = opts.remote();
    let added = !local.remote_exists(remote);
    if added {
        git(&local.root, &["remote", "add", remote, dash_url], &[])?;
    }
    let configured = configure_local(ctx, &local.root, &plan.storage, opts)?;
    if !ctx.json {
        println!("✓ remote '{remote}' → {dash_url}");
        println!("✓ git config {}", configured.join(", "));
    }
    body["remote"] = json!(remote);
    body["gitConfig"] = json!(configured);

    let Some(branch) = local.branch.as_ref().filter(|_| local.has_commits) else {
        if !ctx.json {
            if local.has_history() {
                println!("Nothing pushed: the current branch has no commits yet.");
            } else {
                println!("Nothing to push yet: this repository has no commits.");
            }
            println!(
                "  Commit something, then: git push -u {remote} {}",
                local.branch.as_deref().unwrap_or("<branch>")
            );
        }
        return Ok((None, None));
    };
    // Track the Forge remote unless the branch already follows another one (an existing
    // GitHub `origin` stays the upstream when the Forge remote is `--remote forge`).
    let track = local.upstream_remote(branch).is_none_or(|r| r == remote);
    let before = client.get_balance(&plan.owner).await.ok();
    let outcome = run_push(
        ctx,
        &local.root,
        remote,
        branch,
        track,
        opts.allow_private_uri,
    )?;
    // The helper measured the balance after its own writes; a read here can lag a block
    // behind them (QW-083: init and the helper printed different balances).
    let after = match outcome.remaining {
        Some(r) => Some(r),
        None => client.get_balance(&plan.owner).await.ok(),
    };
    // The helper's own measurement; the balance change only when it reported none.
    let push_cost = outcome
        .charged
        .or_else(|| before.zip(after).map(|(b, a)| b.saturating_sub(a)))
        .unwrap_or(0);
    let oid = git(&local.root, &["rev-parse", "HEAD"], &[]).unwrap_or_default();
    let price = ctx.fiat_price();
    body["push"] = json!({
        "remote": remote,
        "branch": branch,
        "oid": oid,
        "tracking": track,
        "cost": cost_json(push_cost, price),
    });
    // The helper printed it already in human mode; --json keeps it in the result.
    if let Some(skipped) = outcome.index_skipped {
        body["push"]["indexSkipped"] = skipped;
    }
    body["balanceCredits"] = json!(after);
    if !ctx.json {
        println!(
            "✓ {branch} → {}   this push {}",
            oid.get(..7).unwrap_or(&oid),
            cost_line(push_cost, price)
        );
        if !track {
            println!(
                "  {branch} still tracks its existing upstream; `git push {remote} {branch}` pushes here"
            );
        }
    }
    Ok((Some(push_cost), after))
}

/// Write the repo-local git config a later plain `git push` needs; returns what was set.
fn configure_local(
    ctx: &Ctx,
    root: &Path,
    storage: &Storage,
    opts: &CreateOptions,
) -> Result<Vec<String>> {
    let set = |k: &str, v: &str| git(root, &["config", k, v], &[]).map(drop);
    let mut out = Vec::new();
    let names = storage.names();
    set("dash.storage", &names)?;
    out.push(format!("dash.storage={names}"));
    // The count this run resolved (from --replicas or git config). Written only when it is
    // not the default (every target); a new --storage list without --replicas clears a
    // stale local count that could exceed it.
    let replicas = storage.policy.replicas;
    if replicas < storage.policy.total() || opts.replicas.is_some() {
        set("dash.replicas", &replicas.to_string())?;
        out.push(format!("dash.replicas={replicas}"));
    } else if storage.source != Source::GitConfig {
        // Only a git-config source read the local count; any other source replaces the
        // target list, and a stale count could exceed it.
        let _ = git(root, &["config", "--unset", "dash.replicas"], &[]);
    }
    // `--allow-private-uri` let this run record a non-public address: keep the allowance for
    // this repository, so the next plain `git push` goes where this one went (QW-033). Only
    // while a target needs it: storage that no longer does drops a stale local allowance, so
    // the E501 guard stands again for what the repository uses next.
    let allow_key = forge_core::storage::publish::ALLOW_PRIVATE_URI_GIT_KEY;
    if needs_private_uri_allowance(storage.policy.external.iter().map(|(_, p)| p)) {
        if opts.allow_private_uri {
            set(allow_key, "true")?;
            out.push(format!("{allow_key}=true"));
        }
    } else {
        let _ = git(root, &["config", "--local", "--unset", allow_key], &[]);
    }
    out.extend(pin_network(ctx, root)?);
    Ok(out)
}

/// Whether a push to `targets` needs `dash.allowPrivateUri`: one records a read address the
/// E501 guard refuses, and its profile does not allow that itself.
fn needs_private_uri_allowance<'a>(
    targets: impl IntoIterator<Item = &'a forge_core::storage::Profile>,
) -> bool {
    targets.into_iter().any(|p| {
        !p.allow_private_uri()
            && forge_core::storage::publish::profile_problems(p)
                .iter()
                .any(|x| x.problem.refused())
    })
}

/// What the helper reported about the push.
struct PushOutcome {
    /// The helper's measured (or estimated) Platform charge, in credits.
    charged: Option<u64>,
    /// The balance the helper read after its writes, in credits.
    remaining: Option<u64>,
    /// The helper's `indexSkipped` event: the pack was stored without its browse index (D-920).
    index_skipped: Option<Value>,
}

/// The helper's report file: its `done` / `error` events, one JSON object per line.
pub(crate) struct Report(PathBuf);

impl Report {
    pub(crate) fn new() -> Result<(tempfile::TempDir, Self)> {
        let dir = tempfile::tempdir().context("creating a temporary directory")?;
        let path = dir.path().join("report.jsonl");
        Ok((dir, Self(path)))
    }

    /// The `(variable, path)` that tells a `git` child's helper to write here.
    pub(crate) fn env(&self) -> [(&'static str, &Path); 1] {
        [(REPORT_FILE_ENV, &self.0)]
    }

    pub(crate) fn events(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.0)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect()
    }

    /// The helper's last error: its catalogue code (E001 for one this `dg` does not know)
    /// and, under `--json` (where the helper's own block was not shown), its
    /// `message: cause`; in human mode a pointer to the block git already printed.
    pub(crate) fn helper_error(events: &[Value], json: bool) -> Option<(&'static str, String)> {
        let e = events.iter().rev().find(|e| e["event"] == "error")?;
        let code = e["error"]["code"]
            .as_str()
            .and_then(forge_core::user_error::catalogued)
            .unwrap_or(codes::UNEXPECTED);
        // The helper's own error block is on the terminal just above.
        if !json {
            return Some((code, "git-remote-dash reported the error above".into()));
        }
        let m = e["error"]["message"].as_str().unwrap_or("git failed");
        let cause = match e["error"]["cause"].as_str() {
            Some(c) => format!("{m}: {c}"),
            None => m.to_string(),
        };
        Some((code, cause))
    }
}

/// `git push [-u] <remote> refs/heads/<b>:refs/heads/<b>` with this `dg`'s identity and
/// network. The helper reports its charge and any error through a report file, so its
/// stderr goes straight to the terminal (human mode: git and the helper see a tty and show
/// live progress); `--json` keeps git's and the helper's output off stdout entirely.
fn run_push(
    ctx: &Ctx,
    root: &Path,
    remote: &str,
    branch: &str,
    track: bool,
    allow_private_uri: bool,
) -> Result<PushOutcome> {
    let (_dir, report) = Report::new()?;
    let spec = format!("refs/heads/{branch}:refs/heads/{branch}");
    let mut cmd = dash_env_signing(ctx)?.git_command()?;
    cmd.current_dir(root);
    if ctx.yes {
        cmd.args(["-c", "dash.confirm=never"]);
    }
    cmd.arg("push");
    if track {
        cmd.arg("-u");
    }
    if allow_private_uri {
        cmd.args([
            "-o",
            forge_core::storage::publish::ALLOW_PRIVATE_URI_PUSH_OPTION,
        ]);
    }
    cmd.args([remote, spec.as_str()])
        .envs(report.env())
        .stdin(Stdio::inherit());
    if ctx.json {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    } else {
        cmd.stdout(Stdio::inherit()).stderr(Stdio::inherit());
    }
    let status = cmd.status().context("running git push")?;
    let events = report.events();
    let done = events.iter().rev().find(|e| e["event"] == "done");
    let charged = done.and_then(|e| e["chargedCredits"].as_u64());
    let remaining = done.and_then(|e| e["remainingCredits"].as_u64());
    let index_skipped = events
        .iter()
        .rev()
        .find(|e| e["event"] == "indexSkipped")
        .cloned();
    if status.success() {
        return Ok(PushOutcome {
            charged,
            remaining,
            index_skipped,
        });
    }
    let rejected = events.iter().rev().find(|e| e["event"] == "rejected");
    let (code, cause) = Report::helper_error(&events, ctx.json).unwrap_or_else(|| {
        let cause = match rejected {
            Some(r) => format!(
                "{} was rejected: {}",
                r["ref"].as_str().unwrap_or("the ref"),
                r["reason"].as_str().unwrap_or("refused")
            ),
            None => format!("git push exited with {status}"),
        };
        (codes::UNEXPECTED, cause)
    });
    let upstream = if track { "-u " } else { "" };
    let mut err = UserError::new(code, format!("the push of {branch} failed"))
        .cause(cause)
        .fix(format!(
            "fix what the push reported, then `git push {upstream}{remote} {branch}` (or run the same command again)"
        ));
    // The pack may be stored without its browse index (D-920): keep that, with its fix.
    if let Some(fix) = index_skipped.as_ref().and_then(|e| e["fix"].as_str()) {
        err = err.fix(format!("then publish the pack's browse index: `{fix}`"));
    }
    Err(err.into())
}

/// The helper's report-file variable (`git-remote-dash`'s `progress::REPORT_FILE_ENV`).
const REPORT_FILE_ENV: &str = "DASH_FORGE_REPORT_FILE";

#[cfg(test)]
mod tests {
    use super::*;

    /// F10: Platform (nothing to set up) is the picker's first choice and its default; the
    /// user's profiles and setting up new storage stay selectable after it.
    #[test]
    fn the_storage_picker_defaults_to_platform() {
        let external = vec!["r2-main".to_string(), "kubo".to_string()];
        let options = storage_options("platform — on-chain", &external);
        assert_eq!(options[0], "platform — on-chain");
        assert_eq!(&options[1..3], ["r2-main", "kubo"]);
        assert!(options[3].contains("dg storage add"), "{}", options[3]);
        assert_eq!(storage_options("p", &[]).len(), 2);
    }

    /// F11: an identity that cannot pay for the create and the first push is stopped before
    /// the create, with the top-up (and on testnet the faucet); an unread balance never blocks.
    #[test]
    fn init_refuses_an_underfunded_identity_before_the_create() {
        let needed = 4_330_000_000;
        let e = check_funds(needed, Some(1_790_000_000), &Network::Testnet).unwrap_err();
        assert_eq!(e.code, codes::INSUFFICIENT_CREDITS);
        let text = format!("{e:?}");
        assert!(text.contains("faucet.thepasta.org"), "{text}");
        assert!(
            text.contains("bridge.thepasta.org/?network=testnet"),
            "{text}"
        );
        assert!(
            text.contains("(https://testnet-forge.dashhq.org)"),
            "{text}"
        );
        assert!(text.contains("nothing was written"), "{text}");
        let mainnet = format!(
            "{:?}",
            check_funds(needed, Some(1), &Network::Mainnet).unwrap_err()
        );
        assert!(!mainnet.contains("faucet"), "{mainnet}");
        assert!(
            mainnet.contains("bridge.thepasta.org/?network=mainnet"),
            "{mainnet}"
        );
        assert!(check_funds(needed, Some(needed), &Network::Testnet).is_ok());
        assert!(check_funds(needed, None, &Network::Testnet).is_ok());
    }

    /// The first push is weighed by the Platform chunks of the branch's own pack, and only
    /// when Platform stores the packs.
    #[test]
    fn the_push_share_of_the_funds_check_follows_the_storage() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let run = |args: &[&str]| {
            assert!(std::process::Command::new("git")
                .current_dir(root)
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "commit.gpgsign=false"
                ])
                .args(args)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .output()
                .unwrap()
                .status
                .success());
        };
        run(&["init", "-q", "-b", "main"]);
        std::fs::write(root.join("a.txt"), "x".repeat(4096)).unwrap();
        run(&["add", "a.txt"]);
        run(&["commit", "-q", "-m", "a"]);
        let profiles = StorageProfiles::default();
        let platform = StoragePolicy::from_git_values(Some("platform"), None, None)
            .unwrap()
            .resolve(&profiles)
            .unwrap();
        let pack = crate::git::ObjectCount::pack_of(root, "refs/heads/main").unwrap();
        assert_eq!(
            push_estimate(&platform, root, "main"),
            forge_core::cost::push_fees::chunks(pack.bytes)
        );
        assert_eq!(push_estimate(&platform, root, "missing"), 0);
    }

    /// QW-033: `dg init --allow-private-uri` keeps the allowance for the repository only when
    /// its storage needs it, so a later plain `git push` is not refused with E501.
    #[test]
    fn init_keeps_the_private_uri_allowance_only_where_storage_needs_it() {
        let profile = |url: &str, allow: bool| {
            let mut argv = vec![
                "p",
                "--kind",
                "s3",
                "--endpoint",
                url,
                "--bucket",
                "b",
                "--public-url",
                url,
            ];
            if allow {
                argv.push("--allow-private-uri");
            }
            crate::storage::profile_from_args(&crate::storage::tests::add_args(&argv)).unwrap()
        };
        let loopback = profile("http://127.0.0.1:9000", false);
        assert!(needs_private_uri_allowance([&loopback]));
        // the profile allows it itself, or the address is public: nothing to keep
        let own = profile("http://127.0.0.1:9000", true);
        assert!(!needs_private_uri_allowance([&own]));
        let public = profile("https://files.example.org", false);
        assert!(!needs_private_uri_allowance([&public]));
        assert!(!needs_private_uri_allowance([]));
        // one target that needs it is enough
        assert!(needs_private_uri_allowance([&public, &loopback]));
    }

    /// F-17: without --yes and without a terminal, `dg init` / `dg repo create` stop with E802
    /// naming --yes before anything else runs (here, before the identity is even read: the
    /// path names no file, and no network is reachable from a unit test).
    #[tokio::test]
    async fn scripted_publish_without_yes_stops_before_any_work() {
        let opts = CreateOptions {
            storage: Some("platform".into()),
            replicas: None,
            description: String::new(),
            display_name: String::new(),
            default_branch: None,
            remote: None,
            public: false,
            private: false,
            allow_private_uri: false,
            no_protect: false,
            no_members_only: false,
        };
        let missing = PathBuf::from("/nonexistent/dash-forge-test/identity.json");
        for flow in [Flow::Create, Flow::CreatePush, Flow::Init] {
            let ctx = Ctx::scripted(false, false, false, Some(missing.clone()));
            let err = publish(&ctx, Some("proj"), &opts, flow).await.unwrap_err();
            let u = forge_core::user_error::classify(
                err.chain(),
                &forge_core::user_error::ErrorContext::default(),
            );
            assert_eq!(u.code, "E802", "{flow:?}: {err:#}");
            assert!(u.fix.iter().any(|f| f.contains("--yes")), "{:?}", u.fix);
            assert!(u.cause.unwrap().contains(flow.command()));
        }
        // With --yes the same run gets past the gate (and fails later, reading the identity).
        let ctx = Ctx::scripted(true, false, false, Some(missing));
        let err = publish(&ctx, Some("proj"), &opts, Flow::Create)
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("identity"), "{err:#}");
    }

    #[test]
    fn directory_names_become_repo_slugs() {
        assert_eq!(default_name("my-project").as_deref(), Some("my-project"));
        assert_eq!(default_name("My Project!").as_deref(), Some("my-project"));
        assert_eq!(default_name(".dotfiles").as_deref(), Some("dotfiles"));
        assert_eq!(default_name("__x__").as_deref(), Some("x"));
        assert_eq!(default_name("Ünïcode repo").as_deref(), Some("n-code-repo"));
        assert_eq!(default_name("---").as_deref(), None);
        let long = "a".repeat(80);
        assert_eq!(default_name(&long).unwrap().len(), 63);
        for n in ["My Project!", ".dotfiles", "a.b_c-d"] {
            let slug = default_name(n).unwrap();
            assert_eq!(repo_slug(&slug).unwrap(), slug, "{n}");
        }
    }

    #[test]
    fn dash_urls_compare_by_owner_and_name() {
        assert!(same_repo("dash://O/proj", "O", "proj"));
        assert!(same_repo("dash://O/proj.git", "O", "proj"));
        assert!(same_repo("dash://O/Proj/", "O", "proj"));
        assert!(!same_repo("dash://O/other", "O", "proj"));
        assert!(!same_repo("dash://P/proj", "O", "proj"));
        assert!(!same_repo("https://github.com/O/proj", "O", "proj"));
        assert_eq!(
            parse_dash_url("dash://REPOID"),
            Some(("REPOID".into(), None))
        );
        assert_eq!(parse_dash_url("dash://"), None);
        for url in ["dash://Rewalk 1206/app", "dash://Rewalk%201206/app.git"] {
            assert_eq!(
                parse_dash_url(url),
                Some(("Rewalk 1206".into(), Some("app".into()))),
                "{url}"
            );
        }
    }

    /// A remote with two push URLs would run two helpers, and only the first gets the key:
    /// refused before anything is written, with the fix.
    #[test]
    fn a_remote_with_two_push_urls_is_refused_up_front() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let g = |args: &[&str]| git(&root, args, &[]).unwrap();
        g(&["init", "-q", "-b", "main"]);
        g(&["remote", "add", "origin", "dash://O/proj"]);
        let l = Local {
            root: root.clone(),
            branch: Some("main".into()),
            has_commits: false,
        };
        assert!(
            check_local(&l, "origin", "O", "proj").is_ok(),
            "one URL is fine"
        );
        g(&[
            "remote",
            "set-url",
            "--add",
            "--push",
            "origin",
            "dash://O/proj",
        ]);
        g(&[
            "remote",
            "set-url",
            "--add",
            "--push",
            "origin",
            "dash://O/proj.git",
        ]);
        let err = check_local(&l, "origin", "O", "proj").unwrap_err();
        let u = forge_core::user_error::classify(
            err.chain(),
            &forge_core::user_error::ErrorContext::default(),
        );
        assert_eq!(u.code, "E206");
        assert!(
            u.message.contains("more than one push URL"),
            "{}",
            u.message
        );
        assert!(u.fix[0].contains("set-url --push origin"), "{:?}", u.fix);
        assert_eq!(u.note.as_deref(), Some("nothing was written"));
    }

    #[test]
    fn the_no_storage_error_prices_platform_storage() {
        let e = no_storage(Some(1_258_291)); // 1.2 MiB
        let u = forge_core::user_error::classify(
            e.chain(),
            &forge_core::user_error::ErrorContext::default(),
        );
        assert_eq!((u.code, u.exit_code()), ("E508", 5));
        let cause = u.cause.unwrap();
        assert!(
            cause.starts_with(
                "No storage profile. Packs would go to Platform at ~0.39 DASH/MiB (1.2 MiB ≈ 0.47"
            ),
            "{cause}"
        );
        assert!(u.fix[0].contains("dg storage add") && u.fix[0].contains("--storage platform"));
        assert_eq!(u.note.as_deref(), Some("nothing was written"));
        // Without a size, just the rate.
        assert_eq!(platform_price(None), "~0.39 DASH/MiB");
        assert_eq!(platform_price(Some(0)), "~0.39 DASH/MiB");
    }

    #[test]
    fn a_saved_platform_profile_is_the_only_storage_when_there_is_no_other() {
        let external = |p: &StorageProfiles| -> Vec<String> {
            p.profiles
                .iter()
                .filter(|(_, p)| !p.is_platform())
                .map(|(n, _)| n.clone())
                .collect()
        };
        let chain = StorageProfiles::parse("[profiles.chain]\nkind = \"platform\"\n").unwrap();
        let chain_external = external(&chain);
        let only = only_profile(&chain, &chain_external).unwrap();
        assert_eq!(only, "chain");
        let r = StoragePolicy::from_git_values(Some(only), None, None)
            .unwrap()
            .resolve(&chain)
            .unwrap();
        assert!(r.platform && r.external.is_empty());
        assert_eq!(r.target_names(), vec!["platform".to_string()]);
        let none = StorageProfiles::default();
        assert_eq!(only_profile(&none, &[]), None);
        // One external profile beside it is still the one used, as before.
        let both = StorageProfiles::parse(
            "[profiles.chain]\nkind = \"platform\"\n[profiles.r2]\nkind = \"s3\"\nendpoint = \"https://a.r2.cloudflarestorage.com\"\nbucket = \"b\"\n",
        )
        .unwrap();
        assert_eq!(only_profile(&both, &external(&both)), Some("r2"));
        let two = StorageProfiles::parse(
            "[profiles.chain]\nkind = \"platform\"\n[profiles.r2]\nkind = \"s3\"\nendpoint = \"https://a.r2.cloudflarestorage.com\"\nbucket = \"b\"\n[profiles.k]\nkind = \"ipfs-kubo\"\napi = \"http://127.0.0.1:5001\"\n",
        )
        .unwrap();
        assert_eq!(only_profile(&two, &external(&two)), None);
    }

    #[test]
    fn plan_lines_say_what_platform_stores() {
        let profiles = StorageProfiles::parse(
            "[profiles.r2-main]\nkind = \"s3\"\nendpoint = \"https://a.r2.cloudflarestorage.com\"\nbucket = \"b\"\npublic_url = \"https://pub.r2.dev\"\n",
        )
        .unwrap();
        let r = StoragePolicy::from_git_values(Some("r2-main"), None, None)
            .unwrap()
            .resolve(&profiles)
            .unwrap();
        assert_eq!(
            packs_line(&r, None),
            "packs → r2-main (1 of 1 must confirm); Platform: manifest + refs only"
        );
        let s = Storage {
            policy: r,
            source: Source::OnlyProfile,
        };
        assert_eq!(s.uris(), vec!["https://pub.r2.dev".to_string()]);
        assert_eq!(s.json()["mode"], 2);
        assert_eq!(s.json()["source"], "onlyProfile");
        assert!(s.require_secrets().is_ok(), "no secrets to resolve");
        let r = StoragePolicy::from_git_values(Some("platform"), None, None)
            .unwrap()
            .resolve(&profiles)
            .unwrap();
        let line = packs_line(&r, Some(2 * 1024 * 1024));
        assert!(
            line.contains("Platform stores the packs at ~0.39 DASH/MiB (2.0 MiB ≈ 0.78"),
            "{line}"
        );
    }

    #[test]
    fn unresolvable_push_secrets_stop_before_the_create() {
        std::env::remove_var("DG_PUBLISH_TEST_UNSET_SECRET");
        let profiles = StorageProfiles::parse(
            "[profiles.m]\nkind = \"s3\"\nendpoint = \"http://127.0.0.1:9\"\nbucket = \"b\"\naccess_key_id = \"AK\"\nsecret_access_key = \"env:DG_PUBLISH_TEST_UNSET_SECRET\"\n",
        )
        .unwrap();
        let policy = StoragePolicy::from_git_values(Some("m"), None, None)
            .unwrap()
            .resolve(&profiles)
            .unwrap();
        let s = Storage {
            policy,
            source: Source::Flag,
        };
        let e = s.require_secrets().unwrap_err();
        let u = forge_core::user_error::classify(
            e.chain(),
            &forge_core::user_error::ErrorContext::default(),
        );
        assert_eq!(u.code, "E505");
        assert_eq!(u.note.as_deref(), Some("nothing was written"));
    }

    #[test]
    fn a_failure_after_the_create_keeps_the_repository_in_the_json() {
        let e = after_create(
            &anyhow::anyhow!("git remote add failed: boom"),
            "RID",
            "dash://O/p",
            json!({ "status": "created", "repoId": "RID" }),
        );
        let r = e.downcast_ref::<crate::errors::Reported>().unwrap();
        assert_eq!(r.body["repoId"], "RID");
        assert!(r
            .error
            .note
            .as_deref()
            .unwrap()
            .contains("dash://O/p (id RID)"));
    }

    #[test]
    fn the_equivalent_of_a_prompted_choice_parses_and_is_complete() {
        use clap::Parser as _;
        let opts = CreateOptions {
            storage: None,
            replicas: Some(1),
            description: "my project".into(),
            display_name: String::new(),
            default_branch: Some("trunk".into()),
            remote: Some("forge".into()),
            allow_private_uri: true,
            public: false,
            private: true,
            no_protect: true,
            no_members_only: false,
        };
        for flow in [Flow::Create, Flow::CreatePush, Flow::Init] {
            // a public create that skips members-only content repeats the flag
            let public = CreateOptions {
                private: false,
                no_members_only: true,
                ..opts.clone()
            };
            let line = flow.equivalent("proj", "platform", &public, &Network::Testnet);
            let cli = crate::Cli::try_parse_from(shlex_split(&line)).unwrap();
            assert!(matches!(cli.network, Some(crate::NetworkArg::Testnet)));
            let got = match cli.command {
                crate::Command::Repo(crate::RepoCommand::Create(a)) => a.opts,
                crate::Command::Init(a) => a.opts,
                other => panic!("{other:?}"),
            };
            assert!(got.no_members_only && !got.private, "{line}");
            assert!(check_members_flag(&got).is_ok());
            let line = flow.equivalent(
                "proj",
                "r2,platform",
                &opts,
                &Network::from_key("devnet-moutai"),
            );
            let words = shlex_split(&line);
            let cli = crate::Cli::try_parse_from(&words).unwrap();
            assert!(matches!(cli.network, Some(crate::NetworkArg::Devnet)));
            assert_eq!(cli.devnet_name.as_deref(), Some("moutai"));
            let (name, got, pushes) = match cli.command {
                crate::Command::Repo(crate::RepoCommand::Create(a)) => (a.name, a.opts, a.push),
                crate::Command::Init(a) => (a.name, a.opts, true),
                other => panic!("{other:?}"),
            };
            assert_eq!(name.as_deref(), Some("proj"), "{line}");
            assert_eq!(got.storage.as_deref(), Some("r2,platform"), "{line}");
            assert_eq!(got.replicas, Some(1), "{line}");
            assert_eq!(got.description, "my project", "{line}");
            assert_eq!(got.default_branch.as_deref(), Some("trunk"), "{line}");
            assert_eq!(got.remote(), "forge", "{line}");
            assert!(got.allow_private_uri, "{line}");
            assert!(got.private, "{line}");
            assert!(got.no_protect, "{line}");
            assert_eq!(pushes, flow.pushes(), "{line}");
        }
    }

    /// `--no-members-only` is for public repositories: with `--private` it is refused before any
    /// work (a private repository is members-only throughout).
    #[test]
    fn no_members_only_with_private_is_a_usage_error() {
        let opts = CreateOptions {
            storage: None,
            replicas: None,
            description: String::new(),
            display_name: String::new(),
            default_branch: None,
            remote: None,
            allow_private_uri: false,
            public: false,
            private: true,
            no_protect: false,
            no_members_only: true,
        };
        let err = check_members_flag(&opts).unwrap_err();
        let u = forge_core::user_error::classify(
            err.chain(),
            &forge_core::user_error::ErrorContext::default(),
        );
        assert_eq!(u.code, "E201", "{err:#}");
        assert!(check_members_flag(&CreateOptions {
            no_members_only: false,
            ..opts
        })
        .is_ok());
    }

    /// The plan's members-only line: its price when it is turned on, else why not and how.
    #[test]
    fn the_plan_says_whether_members_only_content_is_turned_on() {
        let price = forge_core::fiat::Price::new(false);
        assert_eq!(members_line(MembersPlan::Private, "o/r", price), None);
        let on = members_line(MembersPlan::On, "o/r", price).unwrap();
        assert!(
            on.contains(&crate::fmt::cost_line(enable_estimate(1), price)),
            "{on}"
        );
        assert!(on.contains("--no-members-only"), "{on}");
        let skipped = members_line(MembersPlan::Skipped, "o/r", price).unwrap();
        assert!(
            skipped.contains("stays off") && skipped.contains("dg repo members enable o/r"),
            "{skipped}"
        );
        let none = members_line(MembersPlan::NoKey { on_identity: false }, "o/r", price).unwrap();
        assert!(
            none.contains("dg auth keys add --encryption")
                && none.contains("dg repo members enable o/r"),
            "{none}"
        );
        // the identity has one and this computer doesn't hold it: never "add one"
        let held = members_line(MembersPlan::NoKey { on_identity: true }, "o/r", price).unwrap();
        assert!(
            held.contains("dg auth status") && !held.contains("keys add"),
            "{held}"
        );
    }

    /// A failed members-only setup is a warning naming the repo's state and the one fix.
    #[test]
    fn a_failed_members_only_setup_warns_with_the_fix() {
        let e = std::sync::Arc::new(forge_core::Error::Config("test fault".into()));
        let text = members_warning(&members_error(&e, "o/r"));
        assert!(
            text.starts_with(
                "warning: your repo is created, but members-only content isn't set up yet"
            ),
            "{text}"
        );
        assert!(text.contains("fix:   dg repo members enable o/r"), "{text}");
    }

    /// Split a command line the way a POSIX shell does for single-quoted words.
    fn shlex_split(line: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut cur = String::new();
        let mut quoted = false;
        let mut in_word = false;
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '\'' => {
                    quoted = !quoted;
                    in_word = true;
                }
                '\\' if !quoted => {
                    if let Some(n) = chars.next() {
                        cur.push(n);
                    }
                }
                ' ' if !quoted => {
                    if in_word {
                        out.push(std::mem::take(&mut cur));
                        in_word = false;
                    }
                }
                c => {
                    cur.push(c);
                    in_word = true;
                }
            }
        }
        if in_word {
            out.push(cur);
        }
        out
    }
}
