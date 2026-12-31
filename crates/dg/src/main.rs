//! `dg` — the gh-shaped Dash Forge CLI.
//!
//! The command surface deliberately mirrors `gh` (see `docs/design/ux-dx-spec.md` §7). Every
//! command supports the global `--json` flag for machine-readable output, plus
//! `--network`, `--yes`, and an `--identity <file>` override. Cost-bearing commands print a
//! DASH (primary) / USD (secondary) estimate and prompt unless `--yes`.

mod api;
mod attestation_signer;
mod audience;
mod auth;
mod bans;
mod board;
mod bot;
mod bot_push;
mod branch;
mod branch_share;
mod ci;
mod collab;
mod common;
mod config;
mod context;
mod cost;
mod doctor;
mod embargo;
mod env;
mod errors;
mod fmt;
mod git;
#[cfg(test)]
mod help_lint;
mod import;
mod infer;
mod ipfs;
mod ipfs_pin;
mod issue;
#[cfg(test)]
mod json_schemas;
mod keys;
mod label;
mod long_body;
mod maint;
mod make_public;
mod make_public_keep;
mod meta;
mod milestone;
mod narrow;
mod org;
mod pack_mirror;
mod pin;
mod pr;
mod profile;
mod prompt;
mod publish;
mod publish_code;
mod quote;
mod ref_activity;
mod release;
mod release_verify;
mod repo;
mod repo_make_public;
mod repo_pin;
mod repo_settings;
mod repo_sync;
mod search;
mod secret_out;
mod signing;
mod status;
mod storage;
mod storage_wizard;
mod sync;
mod verify_app;
mod verify_mirror;
mod web_url;
mod webhook;

use std::path::PathBuf;

use anyhow::Result;
use clap::{CommandFactory, Parser, Subcommand};
use tokio::runtime::Runtime;

pub use auth::AuthCommand;
use config::Config;
use context::Ctx;
use forge_core::user_error::{codes, ErrorContext, UserError};

/// What `dg --version` prints (`-V` prints the first line only): the build, then the Forge
/// contracts it uses on each network, named by their contract group. A dg built before a
/// network's contracts were registered cannot use them, and this is how a user tells.
static LONG_VERSION: std::sync::LazyLock<String> = std::sync::LazyLock::new(long_version);

fn long_version() -> String {
    use std::fmt::Write as _;
    let mut out = format!("{}\nForge contracts:", env!("DASH_FORGE_VERSION"));
    for key in forge_core::network::deployment_keys() {
        let Ok(Some(d)) = forge_core::network::deployment(key) else {
            continue;
        };
        if d.retired {
            continue;
        }
        let _ = match d.v2 {
            Some(ids) => write!(out, "\n  {key:<15} contract group {}", ids.group),
            None => write!(out, "\n  {key:<15} not deployed"),
        };
    }
    out
}

/// What `dg` alone prints: the first commands someone new needs, not all of them.
const START: &str = "\
Work with Dash Forge from the command line

Start here
  dg auth login                  Sign in with DashPay (or --mnemonic for your recovery phrase)
  dg auth new                    Create an identity, if you have none
  dg init                        Publish this directory's git repository
  dg repo clone <owner>/<name>   Clone a repository

In a clone
  dg issue list                  Issues: also create, view, comment, close
  dg pr list                     Pull requests: also create, checkout, review, merge
  dg repo fork                   Fork it, to propose a change with dg pr create

New to Dash? Add --network testnet when you sign in: test DASH is free.

All commands     dg --help
One command      dg <command> --help
Check the setup  dg doctor
Guide            https://github.com/PastaPastaPasta/dash-forge/blob/master/docs/guides/quick-start.md";

/// Dash Forge command-line interface.
#[derive(Debug, Parser)]
#[command(
    name = "dg",
    version = env!("DASH_FORGE_VERSION"),
    long_version = LONG_VERSION.as_str(),
    about = "Work with Dash Forge from the command line",
    after_help = "Inside a dash:// clone, leave out <REPO> to use the clone's repository \
                  (`dg issue label 3 add bug`), or name one anywhere on the line with \
                  -R/--repo <REPO>, as with gh.\n\nNew here? `dg` alone shows the first steps."
)]
pub struct Cli {
    /// Emit machine-readable JSON instead of human output.
    #[arg(long, global = true)]
    pub json: bool,

    /// Show fiat equivalents in this currency, or off (off in any setting wins).
    #[arg(long, global = true, value_name = "CODE|off", value_parser = forge_core::fiat::parse_setting)]
    pub fiat: Option<String>,

    /// Skip confirmation prompts (for automation/CI).
    #[arg(long, short = 'y', global = true)]
    pub yes: bool,

    /// Target network (default: this clone's, else the one `dg auth` saved, else
    /// DASH_FORGE_NETWORK, else the key's network, else mainnet).
    #[arg(long, global = true, value_enum)]
    pub network: Option<NetworkArg>,

    /// Devnet name (e.g. `my-devnet`); implies `--network devnet`.
    #[arg(long, global = true, value_name = "NAME")]
    pub devnet_name: Option<String>,

    /// Testnet/devnet DAPI addresses, comma-separated `host[:port]` (default port 1443). Defaults
    /// to the network's embedded deployment list.
    #[arg(long, global = true, value_name = "ADDRS")]
    pub dapi_addresses: Option<String>,

    /// Check proofs against quorum keys from this service instead of the network's, for when
    /// that one is down or blocked. Also DASH_FORGE_QUORUM_URL or git config dash.quorumUrl.
    #[arg(long, global = true, value_name = "URL")]
    pub quorum_url: Option<String>,

    /// Override the identity file for this invocation.
    #[arg(long, global = true, value_name = "FILE")]
    pub identity: Option<PathBuf>,

    /// Write to an archived repository anyway (issues, PRs, comments, reviews, merges,
    /// releases). Forge apps enforce archiving, not Platform.
    #[arg(long, global = true)]
    pub allow_archived: bool,

    #[command(subcommand)]
    pub command: Command,
}

/// The network selector exposed on the CLI.
#[derive(Debug, Clone, Copy, clap::ValueEnum)]
pub enum NetworkArg {
    /// Dash testnet.
    Testnet,
    /// Dash mainnet (default).
    Mainnet,
    /// A named devnet (with `--devnet-name`).
    Devnet,
}

impl NetworkArg {
    /// The network kind string forge-core's resolver takes.
    pub fn kind(self) -> &'static str {
        match self {
            NetworkArg::Testnet => "testnet",
            NetworkArg::Mainnet => "mainnet",
            NetworkArg::Devnet => "devnet",
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Identities and keys: create, sign in, limited keys, DPNS names, export.
    #[command(subcommand)]
    Auth(AuthCommand),
    /// Repository lifecycle and configuration.
    #[command(subcommand)]
    Repo(RepoCommand),
    /// Issue tracking.
    #[command(subcommand)]
    Issue(IssueCommand),
    /// Pull requests.
    #[command(subcommand)]
    Pr(PrCommand),
    /// Releases.
    #[command(subcommand)]
    Release(ReleaseCommand),
    /// Label definitions (apply one with `dg issue label`).
    #[command(subcommand)]
    Label(LabelCommand),
    /// Milestones (put an issue in one with `dg issue milestone`).
    #[command(subcommand)]
    Milestone(MilestoneCommand),
    /// Boards: issues and pull requests in columns, with fields, iterations and saved views.
    #[command(subcommand)]
    Board(BoardCommand),
    /// Your public profile: display name, bio, avatar, links, location, company, signing keys.
    #[command(subcommand)]
    Profile(ProfileCommand),
    /// Check commits' signatures, as the web's Verified badge does.
    ///
    /// They are checked against the keys a repository's owner and members publish on their
    /// profiles.
    VerifyCommit {
        /// Commits to check, as git names them (`HEAD`, `main~3`, an oid), like `git verify-commit`.
        #[arg(required = true, num_args = 1..)]
        revs: Vec<String>,
        /// The repository whose owner's and members' keys count (`owner/name`; default: this
        /// clone's).
        #[arg(short = 'R', long, value_name = "REPO")]
        repo: Option<String>,
        /// Also trust this identity's keys (a pull request's author; id or DPNS name; repeatable).
        #[arg(long = "author", value_name = "IDENTITY")]
        author: Vec<String>,
    },
    /// Check a plain-git mirror of a repository against Dash Platform.
    ///
    /// Each ref the gateway's https clone URL serves is a match, stale (behind) or a MISMATCH.
    VerifyMirror {
        /// The mirror's clone URL, `https://<gateway>/<owner>/<name>.git`.
        url: String,
        /// Fail on a stale ref too, not only on a mismatch.
        #[arg(long)]
        strict: bool,
    },
    /// Repository members and their access (Read, Triage, Write, Maintain).
    #[command(subcommand)]
    Collab(CollabCommand),
    /// Organizations: repository owners that several people sign for together (N of M).
    ///
    /// `dg org create <name>` makes one with you as its only signer; `dg org add` grows it. Owner
    /// actions are signed at once while you sign alone, else become requests the members sign.
    #[command(subcommand)]
    Org(org::OrgCommand),
    /// Make members-only posts public: issues, comments and reviews.
    ///
    /// Your own posts are edited to Public; a maintainer makes anyone's public, and their authors
    /// are told. Everyone can read them from then on. This can't be undone.
    MakePublic {
        /// The repository (`owner/name`).
        repo: String,
        /// The posts: a document id (`id` in `dg issue view --json` / `dg pr view --comments
        /// --json`, a review's too), or an issue's or pull request's number.
        #[arg(required = true, num_args = 1.., value_name = "POST")]
        posts: Vec<String>,
        /// Each POST is an issue or pull request: make its whole thread public, every comment
        /// and review you can read (maintainers).
        #[arg(long)]
        thread: bool,
        /// Also make an issue's earlier edits public (maintainers).
        #[arg(long)]
        history: bool,
    },
    /// Branches and who can see them.
    ///
    /// List them, start a members-only branch, share one with someone as it is now, and delete
    /// the local branches `dg publish` published.
    ///
    /// `dg branch` alone lists this clone's repository's branches in two groups, Public and
    /// Members only (members see both; anyone else sees the public ones).
    Branch {
        #[command(subcommand)]
        cmd: Option<branch::BranchCommand>,
    },
    /// Publish a members-only branch onto a public one.
    ///
    /// Also a members-only pull request's branch. This can't be undone.
    ///
    /// By default it squashes the branch into one new commit on the base, so the members-only
    /// history stays members-only (`--history` publishes the commits as they are). It lists
    /// what becomes public, checks the files for secrets and asks first. Run it in a clone.
    Publish(Box<publish_code::PublishArgs>),
    /// Publication dates for coordinated fixes.
    ///
    /// List them, withdraw one, and run the release bot that publishes each one when its time
    /// comes (`dg publish … --at` sets them).
    #[command(subcommand)]
    Embargo(embargo::EmbargoCommand),
    /// Cost estimates and spend audits.
    #[command(subcommand)]
    Cost(CostCommand),
    /// Consolidate a repo's packs into one superseding pack (deletes nothing on Platform).
    Repack {
        /// The repository (`owner/name`).
        repo: Option<String>,
        /// Destination backend for the consolidated pack (default: platform). Legacy
        /// env-configured targets (FORGE_S3_* / FORGE_IPFS_*); prefer --profile.
        #[arg(long, conflicts_with = "profile")]
        backend: Option<Backend>,
        /// Storage profiles (from `dg storage add`, or `platform`) for the consolidated
        /// pack; a comma-separated list stores it on each, and every one must confirm.
        #[arg(long)]
        profile: Option<String>,
        /// Which packs: `public` (the default; members-only packs are left as they are) or
        /// `members`, which is refused: each members-only branch keeps its own packs, so
        /// publishing one never exposes another.
        #[arg(long, value_enum, default_value = "public")]
        packs: PacksArg,
    },
    /// Re-upload packs and record the new copies (maintainers and writers; --from-local
    /// writes nothing to Platform).
    Reseed {
        /// The repository (`owner/name`).
        repo: Option<String>,
        /// Target backend to reseed to. Legacy env-configured targets; prefer --profile.
        #[arg(long = "to", conflicts_with = "profile")]
        to: Option<Backend>,
        /// Storage profile (from `dg storage add`) to reseed to.
        #[arg(long)]
        profile: Option<String>,
        /// Restore lost copies from THIS clone's local pack files (the git dir, default
        /// `.git`) instead of downloading them, uploading to the repo's storage policy
        /// (dash.storage / dash.replicas), or to --profile.
        #[arg(long, value_name = "GIT_DIR", num_args = 0..=1, default_missing_value = ".git", conflicts_with = "to")]
        from_local: Option<PathBuf>,
        /// With --from-local: only this pack (hex SHA-256).
        #[arg(long, requires = "from_local")]
        pack: Option<String>,
        /// With --from-local: re-upload even packs whose recorded copies still verify.
        #[arg(long, requires = "from_local")]
        force: bool,
    },
    /// Storage profiles: add and test them, choose where pushes store packs, check a repo's copies.
    #[command(subcommand)]
    Storage(StorageCommand),
    /// Run an IPFS node on this computer and keep repositories' files on it.
    #[command(subcommand)]
    Ipfs(ipfs::IpfsCommand),
    /// Manage webhooks.
    #[command(subcommand)]
    Webhook(webhook::WebhookCommand),
    /// Environments: secrets and settings kept out of git
    ///
    /// Each environment (dev, staging, production) is encrypted for Maintainers or Members.
    /// Run code with one through `dg env run`.
    #[command(subcommand)]
    Env(env::EnvCommand),
    /// CI: runner keys and memberships, and check runs on commits.
    #[command(subcommand)]
    Ci(ci::CiCommand),
    /// Bots: what each may do, and asking one to work on something.
    #[command(subcommand)]
    Bot(bot::BotCommand),
    /// Search issues, pull requests and repositories.
    ///
    /// Issues and pull requests are searched in one repository. The web search box's qualifiers
    /// work: `is:open label:bug author:@me -label:wontfix`.
    #[command(subcommand)]
    Search(SearchCommand),
    /// Raw Platform reads: a proved document query, printed as JSON (gh api).
    #[command(subcommand)]
    Api(ApiCommand),
    /// Import or re-sync a GitHub or GitLab repo: code, issues, pull requests, releases.
    Import(Box<import::ImportArgs>),
    /// Check a deployed copy of the web app against its published build.
    ///
    /// Every file is compared with the build manifest: a release's, or the one this repository's
    /// CI attested.
    VerifyApp(verify_app::VerifyAppArgs),
    /// Diagnose the identity, network, contracts, storage, git config and toolchain.
    Doctor {
        /// Create private config directories (0700) and restrict identity file permissions (0600).
        #[arg(long)]
        fix: bool,
        /// Start this clone's record of members-only commits, for a clone made before Dash
        /// Forge kept one. Only for a clone that never fetched members-only branches: it asks
        /// first.
        #[arg(long, conflicts_with_all = ["fix", "install_hook"])]
        init_ledger: bool,
        /// Install the pre-push hook that stops members-only commits from reaching another
        /// remote, in the directory git runs hooks from (`core.hooksPath` included). A pre-push
        /// hook already there keeps running after it.
        #[arg(long, conflicts_with_all = ["fix", "init_ledger"])]
        install_hook: bool,
    },
    /// Publish this directory's git repo to Forge (creates it if needed, safe to re-run).
    ///
    /// Adds the remote and pushes the current branch: `repo create --push` for the current
    /// directory.
    Init(Box<InitArgs>),
    /// Print a shell completion script to stdout.
    ///
    /// bash: `dg completions bash > ~/.local/share/bash-completion/completions/dg`
    /// zsh:  `dg completions zsh > "${fpath[1]}/_dg"`
    /// fish: `dg completions fish > ~/.config/fish/completions/dg.fish`
    /// PowerShell: `dg completions powershell | Out-String | Invoke-Expression`
    #[command(visible_alias = "completion")]
    Completions {
        /// The shell to generate completions for.
        shell: clap_complete::Shell,
    },
}

/// Options `dg repo create` and `dg init` share.
#[derive(Debug, Clone, clap::Args)]
#[allow(clippy::struct_excessive_bools)] // independent command-line switches
pub struct CreateOptions {
    /// Where pushes store packs: comma-separated storage profile names (`platform` is built
    /// in). Default: git config `dash.storage`, else your only profile (a saved Platform profile
    /// counts when you have no other); with neither, the command stops before spending (E508).
    /// With `--owner`, only this flag counts (default: Platform).
    #[arg(long, value_name = "PROFILES")]
    pub storage: Option<String>,
    /// Confirmations a push needs (default: every listed profile).
    #[arg(long)]
    pub replicas: Option<usize>,
    /// Description.
    #[arg(long, default_value = "")]
    pub description: String,
    /// Display name (defaults to none; the slug is shown).
    #[arg(long, default_value = "")]
    pub display_name: String,
    /// Default branch (default: the current branch when pushing, else `main`).
    #[arg(long)]
    pub default_branch: Option<String>,
    /// The git remote to add for the repo (default: origin). Pushing flows only.
    #[arg(long, value_name = "NAME")]
    pub remote: Option<String>,
    /// Record the storage's public URL on Platform even though it is not a public https
    /// address (loopback, LAN, plain http, a temporary tunnel). Without it the command stops
    /// before creating anything. `dg init` keeps it for the repository (git config
    /// `dash.allowPrivateUri`), so later plain `git push`es record it too.
    #[arg(long)]
    pub allow_private_uri: bool,
    /// Create a public repository (the default; explicit alias for scripts and `gh` muscle memory).
    #[arg(long, conflicts_with = "private")]
    pub public: bool,
    /// Create a private repository: contents (code, ref names, issues, PRs, comments,
    /// reviews) are encrypted to its members. Needs an encryption key on your identity
    /// (`dg auth keys add --encryption`). Its owner can make it public later, once and for good,
    /// with `dg repo make-public` (code only or everything); a public repository can never become
    /// private.
    #[arg(long)]
    pub private: bool,
    /// Leave the default branch and tags unprotected. By default a new repository protects
    /// both, so only maintainers can push to the default branch or create and move tags;
    /// writers propose changes with pull requests. Change it later with `dg repo protect`.
    #[arg(long)]
    pub no_protect: bool,
    /// Don't turn on members-only content. By default a new public repository turns it on at
    /// once (about 0.0011 DASH, shown before you confirm), so members can post comments,
    /// reviews and issues only members can read. Turn it on later with `dg repo members
    /// enable`. A private repository is members-only already.
    #[arg(long)]
    pub no_members_only: bool,
}

impl CreateOptions {
    /// The remote name (`origin` unless `--remote`).
    pub fn remote(&self) -> &str {
        self.remote.as_deref().unwrap_or("origin")
    }
}

/// `dg repo create` arguments.
#[derive(Debug, clap::Args)]
pub struct RepoCreateArgs {
    /// Repository name: the URL slug (a-z, 0-9, `.`, `_`, `-`; upper case becomes lower case).
    /// Default: this directory's name.
    pub name: Option<String>,
    /// Also add the remote (`--remote`, default origin) to the git repository here and push
    /// the current branch with `-u`.
    #[arg(long)]
    pub push: bool,
    /// Create it for an organization you connected (`dg org list`): its identity id or name.
    /// The repository exists once enough of its members sign the request this makes.
    #[arg(long, value_name = "ORG")]
    pub owner: Option<String>,
    #[command(flatten)]
    pub opts: CreateOptions,
    #[command(flatten)]
    pub phrase: org::PhraseArgs,
}

/// `dg init` arguments.
#[derive(Debug, clap::Args)]
pub struct InitArgs {
    /// Repository name (default: the git repository's directory name).
    #[arg(long)]
    pub name: Option<String>,
    #[command(flatten)]
    pub opts: CreateOptions,
}

#[derive(Debug, Subcommand)]
pub enum RepoCommand {
    /// Create a repo, with you as its maintainer.
    ///
    /// With --push, also add the remote and push the current branch.
    Create(Box<RepoCreateArgs>),
    /// Clone a repo (`owner/name`, or its web address) with `git clone dash://…`, and record this
    /// network in the clone's git config so `git push` from it goes to the same place.
    Clone {
        /// The repository: `owner/name`, or the link to any of its pages on forge.dashhq.org or
        /// testnet-forge.dashhq.org (which also chooses the network).
        repo: String,
        /// Where to clone it (default: the repository's name).
        dir: Option<std::path::PathBuf>,
    },
    /// Fork a repo: your own copy you can push to.
    ///
    /// The parent's packs are copied to your storage (the first profile in your storage policy
    /// that others can read, or --storage) and recorded with your copy first; with no such
    /// storage, or --no-copy, they are recorded by reference. Its branches and tags are copied.
    Fork {
        /// The repository (`owner/name`).
        repo: String,
        /// The fork's name (default: the parent's).
        #[arg(long)]
        name: Option<String>,
        /// Copy the parent's default branch only (GitHub's "Copy the main branch only"), not
        /// every branch and tag: one ref update instead of one per branch and tag.
        #[arg(long)]
        default_branch_only: bool,
        /// Also keep the parent's files on your IPFS node.
        #[arg(long, hide = true)]
        pin: bool,
        /// The storage profile to copy the parent's packs to.
        #[arg(long, value_name = "PROFILE", conflicts_with = "no_copy")]
        storage: Option<String>,
        /// Record the parent's packs by reference only, without copying them.
        #[arg(long)]
        no_copy: bool,
    },
    /// Pin a repo: keep a copy of its packs on your own storage and tell readers about it.
    ///
    /// Each pack is copied to your storage profile (an IPFS node, or a bucket with a public
    /// URL) and recorded as a pack mirror, so clones fall back to your copy when the repo's own
    /// storage is gone. One record per pack (shown before you confirm). Public repos only.
    Pin(crate::repo_pin::RepoPinArgs),
    /// Unpin a repo: delete your pack mirror records for it and stop following it.
    ///
    /// The copies stay on your storage.
    Unpin {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Sync a fork with the repo it was forked from (GitHub's "Sync fork").
    ///
    /// Fast-forwards the fork's default branch to the parent's default branch, or `--branch`
    /// to the parent's branch of the same name. Copies new packs to usable storage. With
    /// `--no-copy` or no usable storage profile, it records them by reference. One ref update
    /// moves the branch. A branch with commits of its own is never moved
    /// (E105 names the pull request that merges the parent's instead). Maintainers and writers
    /// of the fork; a protected branch, maintainers.
    Sync {
        /// The fork (`owner/name`).
        repo: String,
        /// The fork's branch to sync (default: its default branch).
        #[arg(long)]
        branch: Option<String>,
        /// The storage profile to copy the parent's new packs to (default: the one the fork's
        /// packs are already on, else your storage policy's).
        #[arg(long, value_name = "PROFILE", conflicts_with = "no_copy")]
        storage: Option<String>,
        /// Record the parent's new packs by reference only, without copying them.
        #[arg(long)]
        no_copy: bool,
    },
    /// Star a repo. Stars count toward Trending on Explore.
    ///
    /// Trending leaves out stars on private repositories, and an owner's star on a repository
    /// less than a week old. On a network with a Trending opt-out, `--no-trending` or
    /// `trending = false` in config.toml leaves this star out too.
    Star {
        /// The repository (`owner/name`).
        repo: String,
        /// Star without counting toward Trending, on a network that has the opt-out.
        #[arg(long)]
        no_trending: bool,
    },
    /// Remove your star from a repo.
    Unstar {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Watch a repo: the web app's inbox follows it, on every device you sign in on.
    Watch {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Stop watching a repo.
    Unwatch {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// A repository's topics: list them, or (its owner) add and remove.
    Topic {
        /// The repository (`owner/name`).
        repo: String,
        /// Topics to add.
        #[arg(long = "add", value_name = "NAME")]
        add: Vec<String>,
        /// Topics to remove.
        #[arg(long = "remove", value_name = "NAME")]
        remove: Vec<String>,
    },
    /// View repo metadata (`owner/name`).
    View {
        /// The repository (`owner/name`).
        repo: String,
        /// Don't look for the repo's security policy. Outside a clone of it, `dg` downloads the
        /// default branch to look; this skips that.
        #[arg(long)]
        skip_security_policy: bool,
    },
    /// A branch's or tag's activity: every push, force-push, move and deletion, and every
    /// change to its protection, newest first. Inside a clone, a push is checked against local
    /// git to tell a force-push from a fast-forward.
    Activity {
        /// The repository (`owner/name`).
        repo: String,
        /// The branch (`main`), or with --tag the tag (`v1.0`); a full `refs/…` name also works.
        #[arg(value_name = "REF")]
        ref_name: String,
        /// Name a tag rather than a branch.
        #[arg(long)]
        tag: bool,
    },
    /// List an owner's repositories.
    List {
        /// The owner (identity id, DPNS name, or the name of an organization you connected);
        /// defaults to the signing identity. `--owner` works too.
        #[arg(value_name = "OWNER", conflicts_with = "owner")]
        owner_arg: Option<String>,
        /// The owner, as an option.
        #[arg(long)]
        owner: Option<String>,
    },
    /// Backend configuration.
    #[command(subcommand)]
    Backend(RepoBackendCommand),
    /// A repository's members key (private repositories, and public ones with members-only
    /// content): epochs, wraps, pending rotation, repair.
    #[command(subcommand)]
    Keys(RepoKeysCommand),
    /// Make a private repo public, once (its owner). This can't be undone.
    ///
    /// Choose what becomes public: `--code-only` (the code of the branches and tags you pick;
    /// discussion and other branches stay members-only) or `--everything` (everything members
    /// could ever read until now). `--check` shows what becomes public, what stays private and
    /// the cost, and signs nothing. Code only can become Everything later, never the reverse.
    MakePublic(Box<crate::repo_make_public::MakePublicArgs>),
    /// Members-only content in a public repository: turn it on, or see who has the key.
    #[command(subcommand)]
    Members(RepoMembersCommand),
    /// Edit a repo's settings: default branch (config, maintainers), description and topics
    /// (the repo document, its owner).
    Edit(RepoEditArgs),
    /// Protected branches: which refs only maintainers may update.
    #[command(subcommand)]
    Protect(RepoProtectCommand),
    /// The branch policy: required approvals, approver role and merge methods.
    ///
    /// Forge apps enforce it, not Platform.
    #[command(subcommand)]
    Policy(RepoPolicyCommand),
    /// Publish missing browse and history indexes.
    ///
    /// Publishes the browse index for stored packs that have none (a push that could not
    /// publish it), and the default branch's history index (last-commit column, exact commit
    /// count) when its tip has none. Reads the packs and uploads only the indexes: nothing is
    /// stored again.
    Reindex {
        /// The repository (`owner/name`).
        repo: String,
        /// Storage profiles for the index (from `dg storage add`, or `platform`); every one
        /// must confirm. Default: Platform, when the packs are stored there. Required when they
        /// are not, and inside a clone of the repository whose dash.storage names your own
        /// storage.
        #[arg(long)]
        profile: Option<String>,
        /// A local clone holding the default branch's tip, to compute the history index in.
        /// Default: the current directory.
        #[arg(long, value_name = "DIR")]
        git_dir: Option<std::path::PathBuf>,
    },
    /// Archive a repo, making it read-only (maintainers).
    ///
    /// Forge apps refuse writes to it. Platform doesn't check this, so it still accepts a
    /// member's writes from elsewhere.
    Archive {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Clear a repo's archived mark (maintainers).
    Unarchive {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Ban an identity from a repo (maintainers): Forge apps hide its issues, pull requests,
    /// comments and reviews there and refuse its new ones. Platform does not stop it writing.
    Ban {
        /// The repository (`owner/name`).
        repo: String,
        /// Who (an identity id, a DPNS name or `@name`).
        #[arg(value_name = "IDENTITY")]
        who: String,
        /// Why: `spam`, `abuse` or `off-topic` (shown to readers and to the banned identity).
        #[arg(long, value_name = "REASON")]
        reason: Option<String>,
    },
    /// Lift your ban of an identity (only the maintainer who wrote a ban can lift it).
    Unban {
        /// The repository (`owner/name`).
        repo: String,
        /// Who (an identity id, a DPNS name or `@name`).
        #[arg(value_name = "IDENTITY")]
        who: String,
    },
    /// List every ban: who wrote it, whether it counts, and the one that decides.
    Bans {
        /// The repository (`owner/name`).
        repo: String,
    },
}

#[derive(Debug, clap::Args)]
pub struct RepoEditArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// The new default branch (`main` or `refs/heads/main`): what clones check out and the
    /// web opens. Writes a new `config` (maintainers only).
    #[arg(long = "default-branch")]
    pub default_branch: Option<String>,
    /// The new description (`""` clears it). Edits the `repo` document (its owner only).
    #[arg(long)]
    pub description: Option<String>,
    /// The topics, comma-separated (`""` clears them): up to 10 of `a-z`, `0-9`, `-`.
    #[arg(long)]
    pub topics: Option<String>,
    /// Mark the repository as moved to another (`owner/name` or a repo id; `""` clears the
    /// mark). Readers show where it went; nothing is redirected. Public repositories only;
    /// writes a new `config` (maintainers only).
    #[arg(long = "moved-to", value_name = "REPO")]
    pub moved_to: Option<String>,
}

#[derive(Debug, Subcommand)]
pub enum RepoProtectCommand {
    /// List the protected patterns in force.
    List {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Protect the refs matching a pattern (a branch name like `main`, or a glob like
    /// `refs/heads/release/*`; `*` stays within one path segment, `**` crosses them).
    Add {
        /// The repository (`owner/name`).
        repo: String,
        /// The branch or glob.
        pattern: String,
    },
    /// Protect the default branch and every tag, as a new repository does: only maintainers
    /// can then push to the default branch or create and move tags. Adds only what is missing.
    Defaults {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Stop protecting a pattern.
    Remove {
        /// The repository (`owner/name`).
        repo: String,
        /// The pattern, as `dg repo protect list` prints it (a bare branch name also works).
        pattern: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum RepoPolicyCommand {
    /// Show the branch policy in force.
    Show {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Set the branch policy (maintainers). Unset options keep the current policy's value.
    Set(RepoPolicySetArgs),
}

#[derive(Debug, clap::Args)]
pub struct RepoPolicySetArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// Approvals a merge needs (0-10).
    #[arg(long = "required-approvals")]
    pub required_approvals: Option<u32>,
    /// Count only maintainers' approvals (`true`), or maintainers' and writers' (`false`; triage and reader approvals never count).
    #[arg(long = "maintainers-only")]
    pub maintainers_only: Option<bool>,
    /// Require passing checks.
    #[arg(long = "require-checks")]
    pub require_checks: Option<bool>,
    /// Allowed merge methods, comma-separated: `ff`, `merge`, `squash`, `rebase`, or `any`.
    #[arg(long = "merge-methods")]
    pub merge_methods: Option<String>,
    /// A check a merge requires, by name (`build`), or pinned to the one source whose runs count
    /// (`build=@ci-runner`, an identity id or DPNS name). Repeat it for each check; the list
    /// replaces the current one and turns `--require-checks` on. Pin every check or none.
    #[arg(
        long = "required-check",
        value_name = "NAME[=SOURCE]",
        conflicts_with = "clear_required_checks"
    )]
    pub required_check: Vec<String>,
    /// Drop the required check names and their pinned sources (otherwise the current policy's
    /// are kept).
    #[arg(long = "clear-required-checks")]
    pub clear_required_checks: bool,
    /// Require a code owner's approval for every changed file that has code owners (`true`),
    /// read from the CODEOWNERS file on the base branch.
    #[arg(long = "require-code-owners")]
    pub require_code_owners: Option<bool>,
}

#[derive(Debug, Subcommand)]
pub enum RepoKeysCommand {
    /// Show the key epochs, who holds a wrap for the current one, alerts and pending repairs.
    Status {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Run the repair check (maintainers): rotate if a non-member holds the current key,
    /// else wrap it to every member who has none.
    Repair {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Rotate to a new key epoch now (maintainers). Removing a member rotates on its own.
    Rotate {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Export this repository's current encryption key (`dfrk1:`) for a CI runner secret (`DASH_FORGE_REPO_KEY`).
    Export {
        /// The repository (`owner/name`).
        repo: String,
        /// Write the key unencrypted (`dfrk1:<repoId>:<epoch>:<hex>`).
        #[arg(long)]
        reveal_secrets: bool,
        /// Where to write (a new 0600 file, or `-` for stdout outside CI and `--json`).
        #[arg(long, short = 'o')]
        output: std::path::PathBuf,
    },
}

#[derive(Debug, Subcommand)]
pub enum RepoMembersCommand {
    /// Turn on members-only content (maintainers): sets up a key for the current members and
    /// shares it with each (shows the cost and asks first; `--yes` skips the question).
    Enable {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Whether members-only content is on, and who has no key yet.
    Status {
        /// The repository (`owner/name`).
        repo: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum RepoBackendCommand {
    /// Set the storage backend mode.
    Set {
        /// The repository (`owner/name`), or just `name` for the signing identity.
        repo: String,
        /// The backend mode.
        mode: Backend,
    },
}

/// `dg search` subcommands.
#[derive(Debug, Subcommand)]
pub enum SearchCommand {
    /// Search a repository's issues: every state unless the query names one, newest first.
    /// Qualifiers: is:open|closed, label:, -label:, no:label|milestone|assignee, author:,
    /// assignee:, mentions:@me, milestone:, in:title|body, reason:, sort:created-asc; the rest
    /// is matched in titles and bodies ("a phrase", -word, #12).
    Issues(SearchArgs),
    /// Search a repository's pull requests (the newest 100): the issue qualifiers, plus
    /// is:merged|unmerged|draft, draft:true|false and review-requested:.
    Prs(SearchArgs),
    /// Search repositories by name prefix, topic (`topic:rust` or --topic) or owner
    /// (`owner:alice` or --owner, then the words match names and descriptions).
    Repos(SearchReposArgs),
}

/// `dg search issues|prs` arguments.
#[derive(Debug, clap::Args)]
pub struct SearchArgs {
    /// The repository (`owner/name`; inside a clone, the clone's).
    pub repo: String,
    /// The query: words, "phrases" and qualifiers. Quote it, or put it after `--` when it
    /// starts with a negation (`-- -label:wontfix`), as with gh.
    #[arg(required = true, num_args = 1..)]
    pub query: Vec<String>,
    /// At most this many results.
    #[arg(long, short = 'L', default_value_t = 30)]
    pub limit: u32,
    /// Also show (marked) the threads maintainers hid, which a search leaves out as `dg issue
    /// list` and `dg pr list` do. In `--json`, `hiddenOmitted` counts those left out.
    #[arg(long)]
    pub include_hidden: bool,
}

/// `dg search repos` arguments.
#[derive(Debug, clap::Args)]
pub struct SearchReposArgs {
    /// A name (or its start), and qualifiers topic:<name> and owner:<name>.
    #[arg(num_args = 0..)]
    pub query: Vec<String>,
    /// Only this owner's repositories (an identity id, DPNS name or organization name).
    #[arg(long)]
    pub owner: Option<String>,
    /// Only repositories tagged with this topic.
    #[arg(long)]
    pub topic: Option<String>,
    /// At most this many results (1-100).
    #[arg(long, short = 'L', default_value_t = 30)]
    pub limit: u32,
}

/// `dg api` subcommands.
#[derive(Debug, Subcommand)]
pub enum ApiCommand {
    /// One proved document query, printed as JSON: `dg api query core repo
    /// '[["$ownerId","==","<id>"]]' --order '[["name","asc"]]'`. The where-clauses must fit one
    /// of the type's indexes (Drive's rule). Operands: identifiers base58, byte arrays hex,
    /// integers numbers, `in` a list.
    Query(ApiQueryArgs),
}

/// `dg api query` arguments.
#[derive(Debug, clap::Args)]
pub struct ApiQueryArgs {
    /// The contract: core, collab, community, dpns, or a contract id.
    pub contract: String,
    /// The document type (`repo`, `issue`, `event`, `domain`, …).
    pub doc_type: String,
    /// The where-clauses, JSON: `[["field", "op", value], …]` (op: ==, >, >=, <, <=,
    /// startsWith, in).
    #[arg(value_name = "WHERE")]
    pub where_json: Option<String>,
    /// The order, JSON: `[["field", "asc"|"desc"], …]`.
    #[arg(long)]
    pub order: Option<String>,
    /// Rows to read (1-100).
    #[arg(long, default_value_t = 100)]
    pub limit: u32,
    /// Start after this document id (the next page).
    #[arg(long, value_name = "ID", conflicts_with = "all")]
    pub start_after: Option<String>,
    /// Read every matching row, page after page: reading stops past 10,000 and the first
    /// 10,000 are printed.
    #[arg(long, conflicts_with = "count")]
    pub all: bool,
    /// Print the proved count of matching documents instead (the clauses must match a
    /// countable index).
    #[arg(long)]
    pub count: bool,
}

#[derive(Debug, Subcommand)]
pub enum IssueCommand {
    /// Issues that concern you in a repository: assigned to you, mentioning you, opened by you
    /// (open ones; gh issue status).
    Status {
        /// The repository (`owner/name`; inside a clone, the clone's).
        repo: String,
    },
    /// List issues (filters apply to the whole repo).
    List(Box<IssueListArgs>),
    /// View an issue.
    View {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// Show what maintainers hid (collapsed to one line by default).
        #[arg(long)]
        show_hidden: bool,
        /// Also show the earlier versions a maintainer made public.
        #[arg(long)]
        history: bool,
    },
    /// Create an issue.
    Create {
        /// The repository (`owner/name`).
        repo: String,
        /// Issue title. Without it, `dg` asks for the title and the description (in a
        /// terminal).
        #[arg(long)]
        title: Option<String>,
        /// Issue body.
        #[arg(long, default_value = "", conflicts_with = "body_file")]
        body: String,
        /// Read the issue body from a file (`-` for stdin).
        #[arg(long, value_name = "FILE")]
        body_file: Option<PathBuf>,
        /// Members-only: only the repository's members can read it (everyone still sees that
        /// something was posted, by whom and when). Needs your encryption key, and members-only
        /// content turned on in the repository (`dg repo members enable`).
        #[arg(long, alias = "private")]
        members: bool,
        /// Send it to specific people only: `@alice,@bob` (DPNS names or identity ids), or a
        /// role group, `maintainers` or `writers` (writers and maintainers), as it is now. You are
        /// always included; up to 16 people. Only they can read it (everyone still sees that
        /// something was posted, by whom, when, and to how many people). Each needs an encryption
        /// key. In a conversation for specific people, replies go to its people anyway and `--to`
        /// adds people (they read from that reply on).
        #[arg(
            long,
            value_name = "WHO",
            value_delimiter = ',',
            conflicts_with = "members"
        )]
        to: Vec<String>,
    },
    /// Edit an issue: its title and body (its author only), labels, assignees and milestone
    /// (maintainers, writers and triage members), as `gh issue edit` does. One confirmation for
    /// every change.
    Edit {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// The new title.
        #[arg(long)]
        title: Option<String>,
        /// The new body (`""` clears it).
        #[arg(long, conflicts_with = "body_file")]
        body: Option<String>,
        /// Read the new body from a file (`-` for stdin).
        #[arg(long, value_name = "FILE")]
        body_file: Option<PathBuf>,
        /// Labels, assignees and milestone.
        #[command(flatten)]
        meta: MetaArgs,
    },
    /// Comment on an issue.
    Comment {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// Comment body.
        #[arg(
            long,
            conflicts_with = "body_file",
            required_unless_present = "body_file"
        )]
        body: Option<String>,
        /// Read the comment body from a file (`-` for stdin).
        #[arg(long, value_name = "FILE")]
        body_file: Option<PathBuf>,
        /// Reply to this comment (its thread; `id` in `dg issue view --json`). A reply in a
        /// members-only conversation is members-only, and one in a conversation for specific
        /// people goes to its people.
        #[arg(long = "reply-to", value_name = "COMMENT_ID")]
        reply_to: Option<String>,
        /// Members-only: only the repository's members can read it (everyone still sees that
        /// something was posted, by whom and when). Needs your encryption key, and members-only
        /// content turned on in the repository (`dg repo members enable`).
        #[arg(long, alias = "private")]
        members: bool,
        /// Public: everyone can read it, in a conversation written while the repository was
        /// private (a member's reply there is members-only unless you ask for this). A
        /// conversation written since stays members-only, and a private repository takes no
        /// public reply.
        #[arg(long, conflicts_with_all = ["members", "to"])]
        public: bool,
        /// Send it to specific people only: `@alice,@bob` (DPNS names or identity ids), or a
        /// role group, `maintainers` or `writers` (writers and maintainers), as it is now. You are
        /// always included; up to 16 people. Only they can read it (everyone still sees that
        /// something was posted, by whom, when, and to how many people). Each needs an encryption
        /// key. In a conversation for specific people, replies go to its people anyway and `--to`
        /// adds people (they read from that reply on).
        #[arg(
            long,
            value_name = "WHO",
            value_delimiter = ',',
            conflicts_with = "members"
        )]
        to: Vec<String>,
        /// As a bot: the request you are answering (its id, from `dg bot jobs`). On a
        /// members-only thread you read what that request shared with you; without it, the
        /// newest request on this thread that shared something with you. Ignored for anyone
        /// but a bot.
        #[arg(long, value_name = "REQUEST_ID")]
        job: Option<String>,
    },
    /// Edit one of your comments (on an issue or a PR): its body only. In a private repo the
    /// text is re-sealed; an edit made while someone else's landed is refused (E607).
    EditComment {
        /// The repository (`owner/name`).
        repo: String,
        /// The comment's document id (`id` in `dg issue view --json` / `dg pr view --comments --json`).
        comment_id: String,
        /// The new body.
        #[arg(
            long,
            conflicts_with = "body_file",
            required_unless_present = "body_file"
        )]
        body: Option<String>,
        /// Read the new body from a file (`-` for stdin).
        #[arg(long, value_name = "FILE")]
        body_file: Option<PathBuf>,
    },
    /// Delete one of your comments (on an issue or a PR). Only its author can; replies to it
    /// stay, and read as replies to a deleted comment.
    DeleteComment {
        /// The repository (`owner/name`).
        repo: String,
        /// The comment's document id (`id` in `dg issue view --json` / `dg pr view --comments --json`).
        comment_id: String,
    },
    /// Close an issue, saying why (`--reason`; completed by default, as on GitHub).
    Close {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// Why: completed (the default), not-planned, or duplicate.
        #[arg(long, value_enum)]
        reason: Option<CloseReasonArg>,
        /// The issue (of this repository) it duplicates; implies `--reason duplicate`.
        #[arg(long, value_name = "NUMBER")]
        duplicate_of: Option<u32>,
    },
    /// Reopen an issue.
    Reopen {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
    },
    /// Add or remove labels on an issue: `dg issue label <repo> <n> add bug docs`, or the
    /// older `--add bug` / `--remove bug`.
    Label {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// `add` or `remove`, followed by the label names.
        #[arg(value_name = "add|remove LABEL...")]
        words: Vec<String>,
        /// Label to add.
        #[arg(long)]
        add: Option<String>,
        /// Label to remove.
        #[arg(long)]
        remove: Option<String>,
    },
    /// Assign identities (ids or DPNS names; `me` for yourself) to an issue. Maintainers, writers and triage members.
    Assign {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// Who to assign.
        #[arg(required = true)]
        who: Vec<String>,
    },
    /// Remove assignees from an issue. Maintainers, writers and triage members.
    Unassign {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// Who to unassign.
        #[arg(required = true)]
        who: Vec<String>,
    },
    /// Put an issue in a milestone, or take it out with `--clear`. Maintainers, writers and triage members.
    Milestone {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// The milestone's title (see `dg milestone list`).
        #[arg(required_unless_present = "clear")]
        title: Option<String>,
        /// Take the issue out of its milestone.
        #[arg(long, conflicts_with = "title")]
        clear: bool,
    },
    /// Pin an issue to the top of the repository's issue list (unpin with `--off`). Maintainers and writers.
    Pin {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// Unpin.
        #[arg(long)]
        off: bool,
    },
    /// Lock an issue's conversation to members (unlock with `--off`). Maintainers, writers and triage members.
    Lock {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// Unlock.
        #[arg(long)]
        off: bool,
    },
    /// Hide a comment (`--comment`), or the whole issue, from readers (unhide with `--off`).
    ///
    /// Maintainers only. Nothing is deleted: readers see a collapsed "hidden by" row they can
    /// expand, and the hide stays in the timeline as the record of who hid what.
    Hide {
        /// The repository (`owner/name`).
        repo: String,
        /// The issue number.
        number: u64,
        /// The comment's document id (`id` in `dg issue view --json`); omit to hide the issue.
        #[arg(long, value_name = "ID")]
        comment: Option<String>,
        /// Why, as GitHub's "hide comment" says it.
        #[arg(long, value_enum, conflicts_with = "off")]
        reason: Option<HideReasonArg>,
        /// Unhide.
        #[arg(long)]
        off: bool,
    },
}

/// `dg profile` subcommands. A profile is public, whatever repositories it is shown beside.
#[derive(Debug, Subcommand)]
pub enum ProfileCommand {
    /// Show a profile: yours, or an identity's (id, DPNS name or `@name`).
    Show {
        /// The identity (default: yours).
        #[arg(value_name = "IDENTITY")]
        who: Option<String>,
    },
    /// Set fields of your profile; a field not named is kept, an empty value clears it.
    Set(profile::SetArgs),
    /// Delete your profile document (part of its storage fee is refunded).
    Delete,
    /// The keys you sign commits with, published on your profile for Verified badges.
    #[command(subcommand)]
    Key(ProfileKeyCommand),
    /// Mark an identity as a bot: its profile names its operator, and the operator's profile
    /// lists it. Forge shows a "bot" badge only when both say so.
    #[command(subcommand)]
    Bot(ProfileBotCommand),
}

/// `dg profile bot` subcommands.
#[derive(Debug, Subcommand)]
pub enum ProfileBotCommand {
    /// Run as the bot: name the identity that operates you (id, DPNS name or `@name`; `""`
    /// clears it).
    Operator {
        /// The operator.
        #[arg(value_name = "IDENTITY")]
        who: String,
    },
    /// Run as the operator: list a bot you operate on your profile (at most 8).
    Add {
        /// The bot (id, DPNS name or `@name`).
        #[arg(value_name = "IDENTITY")]
        bot: String,
    },
    /// Run as the operator: stop listing a bot.
    Remove {
        /// The bot (id, DPNS name or `@name`).
        #[arg(value_name = "IDENTITY")]
        bot: String,
    },
}

/// `dg profile key` subcommands.
#[derive(Debug, Subcommand)]
pub enum ProfileKeyCommand {
    /// List the signing keys on your profile.
    List,
    /// Publish a signing key: git's own (`user.signingkey`, `gpg.format`) unless one is named.
    /// Ed25519 SSH keys and Ed25519 or ECDSA OpenPGP keys (an RSA key does not fit a profile).
    Add {
        /// An SSH public key: a `.pub` file, or the `ssh-ed25519 AAAA…` line itself.
        #[arg(long, value_name = "KEY", conflicts_with = "gpg")]
        ssh: Option<String>,
        /// An OpenPGP key id or fingerprint, exported with `gpg --export` (`!` at the end: exactly
        /// that key, as gpg reads it).
        #[arg(long, value_name = "KEYID")]
        gpg: Option<String>,
    },
    /// Remove a signing key by the end of its fingerprint (`dg profile key list` shows them).
    Remove {
        /// The fingerprint, or its last 8 or more characters.
        fingerprint: String,
    },
}

/// `dg milestone` subcommands.
#[derive(Debug, Subcommand)]
pub enum MilestoneCommand {
    /// List a repository's milestones with their open and closed issue counts.
    List {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Define (or redefine: the newest per title wins) a milestone. Maintainers, writers and triage members.
    Create {
        /// The repository (`owner/name`).
        repo: String,
        /// The title (1-63 characters): what issues name it by.
        title: String,
        /// A description.
        #[arg(long, default_value = "")]
        description: String,
        /// Due date, `YYYY-MM-DD` (UTC midnight).
        #[arg(long)]
        due: Option<String>,
    },
    /// Close a milestone (a new definition with `closed`), or reopen it with `--reopen`.
    Close {
        /// The repository (`owner/name`).
        repo: String,
        /// The title.
        title: String,
        /// Reopen instead.
        #[arg(long)]
        reopen: bool,
    },
}

/// A new board's starting definition (`dg board create --template`): the web's create-dialog
/// templates (forge-web `components/repo/boards/board-templates.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum BoardTemplate {
    /// Todo, In progress and Done; every issue and pull request of the repository; Priority,
    /// Estimate and a two-week Iteration; done items archived after 14 days.
    Kanban,
    /// Backlog, Todo, In progress, In review and Done, with two-week sprints, estimates and a
    /// "Current sprint" view.
    Sprint,
    /// Needs triage, Confirmed, In progress and Fixed, holding every issue labelled bug, with a
    /// Priority.
    #[value(alias = "bugs")]
    Triage,
    /// One column and nothing added for you: only the items you put on it.
    Empty,
}

#[derive(Debug, Subcommand)]
pub enum BoardCommand {
    /// List a repository's boards, open and closed.
    List {
        /// The repository (`owner/name`).
        repo: String,
        /// Include deleted boards.
        #[arg(long)]
        deleted: bool,
    },
    /// Show a board: each column with its items, their fields, the column's totals and its
    /// work-in-progress limit.
    View {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number (as `dg board list` shows it) or its name.
        board: String,
        /// Show it as one of its saved views shows it (its filter, sort and totals).
        #[arg(long = "view", value_name = "NAME")]
        view: Option<String>,
        /// Also show archived items.
        #[arg(long)]
        archived: bool,
    },
    /// Create a board. Maintainers and writers.
    Create {
        /// The repository (`owner/name`).
        repo: String,
        /// The board's name.
        #[arg(long)]
        name: String,
        /// The columns, in order, comma-separated (default `Todo,In progress,Done`). A column
        /// named Done takes closed and merged items.
        #[arg(long, value_name = "A,B,C")]
        columns: Option<String>,
        /// What the board starts with.
        #[arg(long, value_enum, default_value = "kanban")]
        template: BoardTemplate,
    },
    /// Move an item to a column: to its bottom, or with `--top`, `--before` or `--after`.
    /// Maintainers, writers and triage members.
    Move {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
        /// The item: `#12`, `12`, `owner/name#12`, or `pr#12` when an issue and a pull request share the number.
        item: String,
        /// The column, by name.
        column: String,
        /// At the top of the column.
        #[arg(long, conflicts_with_all = ["bottom", "before", "after"])]
        top: bool,
        /// At the bottom of the column (the default).
        #[arg(long, conflicts_with_all = ["before", "after"])]
        bottom: bool,
        /// Just above this item of the column.
        #[arg(long, value_name = "ITEM", conflicts_with = "after")]
        before: Option<String>,
        /// Just below this item of the column.
        #[arg(long, value_name = "ITEM")]
        after: Option<String>,
    },
    /// Set an item's fields, `priority=P1 estimate=3 iteration=@next` (an empty value clears
    /// one; `status=<column>` moves it). Maintainers, writers and triage members.
    Set {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
        /// The item: `#12`, `12`, `owner/name#12` or `pr#12`.
        item: String,
        /// `field=value` pairs, field names as the board names them.
        #[arg(required = true, num_args = 1.., value_name = "FIELD=VALUE")]
        values: Vec<String>,
    },
    /// Put items on a board, or open a new issue there with `--title`. Maintainers, writers
    /// and triage members.
    Add {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
        /// The items: `#12`, `12`, `owner/name#12` or `pr#12`.
        #[arg(required_unless_present = "title", value_name = "ITEM")]
        items: Vec<String>,
        /// The column to put them in (default: the board's default column).
        #[arg(long)]
        column: Option<String>,
        /// Open a new issue with this title in the repository and put it on the board.
        #[arg(long, conflicts_with = "items")]
        title: Option<String>,
    },
    /// Archive items: hidden from the board unless a view asks for archived ones.
    /// Maintainers, writers and triage members.
    Archive {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
        /// The items: `#12`, `12`, `owner/name#12` or `pr#12`.
        #[arg(required = true, value_name = "ITEM")]
        items: Vec<String>,
        /// Bring archived items back instead.
        #[arg(long)]
        restore: bool,
    },
    /// Remove items from a board, even ones it would include by itself. Maintainers, writers
    /// and triage members.
    Remove {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
        /// The items: `#12`, `12`, `owner/name#12` or `pr#12`.
        #[arg(required = true, value_name = "ITEM")]
        items: Vec<String>,
    },
    /// Move every open item of the current iteration that is not done into the next iteration.
    NextIteration {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
        /// The iteration field, by name (default: the board's first).
        #[arg(long)]
        field: Option<String>,
    },
    /// Close a board (read-only, listed under closed), or reopen it with `--reopen`.
    /// Maintainers and writers.
    Close {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
        /// Reopen instead.
        #[arg(long)]
        reopen: bool,
    },
    /// Delete a board. Maintainers and writers.
    Delete {
        /// The repository (`owner/name`).
        repo: String,
        /// The board: its number or its name.
        board: String,
    },
}

/// `dg issue list` arguments.
#[derive(Debug, clap::Args)]
pub struct IssueListArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// State filter.
    #[arg(long, value_enum, default_value = "open")]
    pub state: StateArg,
    /// Only issues with this label (repeatable: every one must match).
    #[arg(long = "label", value_name = "NAME")]
    pub labels: Vec<String>,
    /// Only issues by this author (identity id, DPNS name, or `me`).
    #[arg(long)]
    pub author: Option<String>,
    /// Only issues assigned to this identity (id, DPNS name, `me`), or `none`.
    #[arg(long)]
    pub assignee: Option<String>,
    /// Only issues whose title contains every word (`#12` matches the number).
    #[arg(long)]
    pub search: Option<String>,
    /// Rows per page (default 30, at most 100).
    #[arg(long, default_value_t = 30)]
    pub limit: u32,
    /// Page number, 1-based.
    #[arg(long, default_value_t = 1)]
    pub page: u32,
    /// Also list the issues maintainers hid, marked with who hid them and why (left out by
    /// default, as on the web). Meant for maintainers reviewing hides; reading them is public.
    /// In `--json`, `count` (rows shown) plus `hiddenOmitted` (rows left out) is the page's size;
    /// `truncated` says whether more pages follow.
    #[arg(long)]
    pub include_hidden: bool,
}

#[derive(Debug, Subcommand)]
pub enum PrCommand {
    /// Pull requests that concern you in a repository: your current branch's, yours, and
    /// those requesting your review (gh pr status).
    Status {
        /// The repository (`owner/name`; inside a clone, the clone's).
        repo: String,
    },
    /// Open a pull request from a branch of this repo or of your fork.
    Create(Box<PrCreateArgs>),
    /// List pull requests.
    List(Box<PrListArgs>),
    /// View a pull request: state, reviewers, approvals, reviews, threads.
    View {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// Show every conversation: inline threads under their file and line (outdated and
        /// resolved marked), replies, suggestions, and general comments.
        #[arg(long)]
        comments: bool,
        /// Show what maintainers hid (collapsed to one line by default).
        #[arg(long)]
        show_hidden: bool,
    },
    /// Check that a merged pull request's recorded merge contains its commits. Writes nothing.
    ///
    /// Fetches the base branch and the PR head, then says whether the merge commit contains the
    /// PR's commits, is a squash or a rebase of them, or does not contain them. Then lists the
    /// branch rules in force when it was merged (protection, approvals, required checks) and
    /// whether the merge met them, or a maintainer recorded a bypass.
    Verify {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// Check out a pull request as branch `pr/<n>`, fetching its head from the source repo,
    /// and switch to it (left for `git switch` when there are uncommitted changes).
    Checkout {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// Review a pull request: a verdict, a summary and inline comments.
    ///
    /// Written on the PR's current head as one review plus one comment per `--file`. `--pending` keeps the inline
    /// comments in a local draft until a later run submits them with a verdict. An
    /// interrupted submit resumes when run again, and writes nothing twice.
    Review(Box<PrReviewArgs>),
    /// Post one comment: general, inline (`--file --line`), or a reply (`--reply-to`).
    Comment(Box<PrCommentArgs>),
    /// Edit a pull request: its title and description (its author only), labels, assignees
    /// and milestone (maintainers, writers and triage members), and its base branch (`--base`,
    /// maintainers and writers), as `gh pr edit` does. One confirmation for every change.
    Edit(Box<PrEditArgs>),
    /// Update the PR to the latest commit on its branch.
    ///
    /// `git push` does this for you when you push the branch of your own PR (unless
    /// `git config dash.prAutoSync false`).
    Sync {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// Move the head to this commit instead of the branch tip.
        #[arg(long)]
        head: Option<String>,
    },
    /// Mark a draft pull request ready for review.
    Ready {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// Convert a pull request to a draft.
    Draft {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// Lock a pull request's conversation to members (unlock with `--off`). Maintainers, writers and triage members.
    Lock {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// Unlock.
        #[arg(long)]
        off: bool,
    },
    /// Hide a comment (`--comment`), a review (`--review`), or the whole pull request, from
    /// readers (unhide with `--off`). Maintainers only. Nothing is deleted, and a hidden
    /// review's verdict still counts: dismiss it (`dg pr dismiss-review`) to stop it counting.
    Hide {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// The comment's document id (`dg pr view --comments --json`).
        #[arg(long, value_name = "ID", conflicts_with = "review")]
        comment: Option<String>,
        /// The review's document id (`dg pr view --json`).
        #[arg(long, value_name = "ID")]
        review: Option<String>,
        /// Why, as GitHub's "hide comment" says it.
        #[arg(long, value_enum, conflicts_with = "off")]
        reason: Option<HideReasonArg>,
        /// Unhide.
        #[arg(long)]
        off: bool,
    },
    /// Resolve a conversation (the thread of `comment_id`).
    Resolve {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// A comment of the thread (its root or any reply).
        comment_id: String,
    },
    /// Unresolve a conversation.
    Unresolve {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// A comment of the thread (its root or any reply).
        comment_id: String,
    },
    /// Request a review from identities (an identity id, or a DPNS name like `@alice`).
    /// Requesting again someone who has reviewed since re-requests.
    RequestReview {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// The reviewers.
        #[arg(required = true)]
        reviewers: Vec<String>,
        /// Remove the requests instead.
        #[arg(long)]
        remove: bool,
    },
    /// Remove review requests (`request-review --remove`).
    UnrequestReview {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// The reviewers.
        #[arg(required = true)]
        reviewers: Vec<String>,
    },
    /// Dismiss a review (maintainers and writers): it no longer counts for or against.
    DismissReview {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// The review's id (`dg pr view --json` lists them).
        review_id: String,
        /// Why (at most 120 characters; public, even in a private repository).
        #[arg(long, default_value = "")]
        reason: String,
    },
    /// The check runs reported on the PR's current head, and the branch policy's required
    /// checks. Exits 1 when a counted or required check fails, and 8 while a required check is
    /// missing or pending (as `gh pr checks` does).
    Checks {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// The commits the PR adds to its base (fetched over dash://).
    Commits {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// At most this many (newest first).
        #[arg(long, default_value_t = 250)]
        limit: usize,
    },
    /// Merge a pull request: fast-forward, merge commit or squash, push to the base, post the
    /// event.
    Merge(Box<PrMergeArgs>),
    /// Revert a merged pull request: push a branch that undoes its merge and open a pull
    /// request for it (GitHub's Revert button).
    ///
    /// Works in a throwaway repository, as `dg pr merge` does, so your working tree is never
    /// touched. Fetches the base branch, checks that the recorded merge contains the PR, and
    /// builds one commit on the base's tip that undoes what the merge brought in: a merge
    /// commit against its first parent, a squash commit, or the commits a rebase or a
    /// fast-forward added. Nothing is pushed when the revert conflicts with later changes.
    /// Then it pushes the branch `revert-<n>-<head branch>` and opens a pull request titled
    /// `Revert "<title>"` into the same base. Needs write access to the repository.
    Revert {
        /// The repository (`owner/name`).
        repo: String,
        /// The merged PR's number.
        number: u64,
        /// The branch to push the revert to (default: `revert-<n>-<the PR's head branch>`).
        #[arg(long, value_name = "BRANCH")]
        branch: Option<String>,
    },
    /// Merge the base branch into the PR's source branch (a merge commit pushed to the source
    /// repository, then a head update). Needs write access to the source repository.
    UpdateBranch {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// Review suggestions.
    #[command(subcommand)]
    Suggestion(PrSuggestionCommand),
    /// Close a pull request without merging.
    Close {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// Reopen a closed pull request.
    Reopen {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
    /// Show a pull request's diff against its base, fetching both first.
    Diff {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
    },
}

/// The labels, assignees and milestone `dg issue edit` and `dg pr edit` change (gh's flags).
/// Each change is one event; maintainers, writers and triage members only.
#[derive(Debug, Clone, Default, clap::Args)]
pub struct MetaArgs {
    /// Add labels the repository defines (comma-separated, or repeat the flag).
    #[arg(long = "add-label", value_name = "NAME", value_delimiter = ',')]
    pub add_label: Vec<String>,
    /// Remove labels (comma-separated, or repeat the flag).
    #[arg(long = "remove-label", value_name = "NAME", value_delimiter = ',')]
    pub remove_label: Vec<String>,
    /// Assign identities (ids, DPNS names, `@me`; comma-separated, or repeat the flag).
    #[arg(long = "add-assignee", value_name = "WHO", value_delimiter = ',')]
    pub add_assignee: Vec<String>,
    /// Unassign identities (comma-separated, or repeat the flag).
    #[arg(long = "remove-assignee", value_name = "WHO", value_delimiter = ',')]
    pub remove_assignee: Vec<String>,
    /// Put it in this open milestone (see `dg milestone list`).
    #[arg(long, value_name = "TITLE", conflicts_with = "remove_milestone")]
    pub milestone: Option<String>,
    /// Take it out of its milestone.
    #[arg(long = "remove-milestone")]
    pub remove_milestone: bool,
}

impl MetaArgs {
    /// The changes asked for.
    pub fn edit(&self) -> meta::MetaEdit {
        meta::MetaEdit {
            add_labels: self.add_label.clone(),
            remove_labels: self.remove_label.clone(),
            add_assignees: self.add_assignee.clone(),
            remove_assignees: self.remove_assignee.clone(),
            milestone: if self.remove_milestone {
                Some(meta::MilestoneChange::Clear)
            } else {
                self.milestone.clone().map(meta::MilestoneChange::Set)
            },
        }
    }
}

/// `dg pr edit` arguments.
#[derive(Debug, clap::Args)]
pub struct PrEditArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// The PR number.
    pub number: u64,
    /// The new title.
    #[arg(long)]
    pub title: Option<String>,
    /// The new description (an empty string removes it).
    #[arg(long, conflicts_with = "body_file")]
    pub body: Option<String>,
    /// Read the new description from a file (`-` for stdin).
    #[arg(long = "body-file")]
    pub body_file: Option<PathBuf>,
    /// Retarget the PR: the branch of this repository it merges into (`main` or
    /// `refs/heads/main`). An open PR only; maintainers and writers (one event, kind 8).
    #[arg(long, short = 'B', value_name = "BRANCH")]
    pub base: Option<String>,
    /// Labels, assignees and milestone.
    #[command(flatten)]
    pub meta: MetaArgs,
}

/// `dg pr suggestion`.
#[derive(Debug, Subcommand)]
pub enum PrSuggestionCommand {
    /// Apply ```` ```suggestion ```` blocks from review comments as one commit on the PR's
    /// source branch, then move the PR head to it. Needs write access to the source repo.
    Apply {
        /// The repository (`owner/name`).
        repo: String,
        /// The PR number.
        number: u64,
        /// The comments whose suggestions to apply.
        comment_ids: Vec<String>,
        /// Every suggestion on the current head that is not applied yet and whose thread is
        /// not resolved.
        #[arg(long, conflicts_with = "comment_ids")]
        all: bool,
    },
}

/// `dg pr review` arguments.
#[derive(Debug, clap::Args)]
#[allow(clippy::struct_excessive_bools)] // clap flags
pub struct PrReviewArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// The PR number.
    pub number: u64,
    /// Approve.
    #[arg(long)]
    pub approve: bool,
    /// Request changes.
    #[arg(long)]
    pub request_changes: bool,
    /// Comment without a verdict.
    #[arg(long)]
    pub comment: bool,
    /// The verdict (alternative to the flags above).
    #[arg(long, value_enum)]
    pub verdict: Option<VerdictArg>,
    /// Keep the given inline comments in the local pending review; nothing is written.
    #[arg(long, conflicts_with_all = ["approve", "request_changes", "comment", "verdict", "discard"])]
    pub pending: bool,
    /// Throw the local pending review away.
    #[arg(long, conflicts_with_all = ["approve", "request_changes", "comment", "verdict"])]
    pub discard: bool,
    /// Finish an interrupted submit (the verdict and summary are the draft's).
    #[arg(long, conflicts_with_all = ["approve", "request_changes", "comment", "verdict", "pending", "discard"])]
    pub resume: bool,
    /// Members-only: only the repository's members can read the review's text and its inline
    /// comments (everyone still sees that a review was posted, by whom and when, and an
    /// approval or request for changes still counts). Needs your encryption key, and
    /// members-only content turned on in the repository (`dg repo members enable`).
    #[arg(long, alias = "private")]
    pub members: bool,
    /// Send it to specific people only: `@alice,@bob` (DPNS names or identity ids), or a
    /// role group, `maintainers` or `writers` (writers and maintainers), as it is now. You are
    /// always included; up to 16 people. Only they can read it (everyone still sees that
    /// something was posted, by whom, when, and to how many people). Each needs an encryption
    /// key. In a conversation for specific people, replies go to its people anyway and `--to`
    /// adds people (they read from that reply on).
    #[arg(
        long,
        value_name = "WHO",
        value_delimiter = ',',
        conflicts_with = "members"
    )]
    pub to: Vec<String>,
    /// As a bot: the request you are answering (its id, from `dg bot jobs`). On a
    /// members-only pull request you read what that request shared with you; without it, the
    /// newest request on it that shared something with you. Ignored for anyone but a bot.
    #[arg(long, value_name = "REQUEST_ID")]
    pub job: Option<String>,
    /// The summary and the inline comments, in order.
    #[command(flatten)]
    pub inline: pr::inline::InlineArgs,
}

/// `dg pr comment` arguments.
#[derive(Debug, clap::Args)]
pub struct PrCommentArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// The PR number.
    pub number: u64,
    /// The comment.
    #[arg(long, conflicts_with = "body_file")]
    pub body: Option<String>,
    /// Read the comment from a file (`-` for stdin).
    #[arg(long = "body-file")]
    pub body_file: Option<PathBuf>,
    /// Reply to this comment (its thread).
    #[arg(long = "reply-to", conflicts_with_all = ["file", "line", "start_line", "side"])]
    pub reply_to: Option<String>,
    /// Comment on this file (a file-level comment without `--line`).
    #[arg(long)]
    pub file: Option<String>,
    /// The line (the last line of a range).
    #[arg(long, requires = "file")]
    pub line: Option<u64>,
    /// The first line of a range.
    #[arg(long = "start-line", requires = "line")]
    pub start_line: Option<u64>,
    /// The side of the diff the line is on.
    #[arg(long, value_enum, requires = "line")]
    pub side: Option<pr::inline::SideArg>,
    /// Suggest this text for the lines (a ```` ```suggestion ```` block, new side).
    #[arg(long, requires = "line")]
    pub suggest: Option<String>,
    /// Members-only: only the repository's members can read it (everyone still sees that
    /// something was posted, by whom and when). Needs your encryption key, and
    /// members-only content turned on in the repository (`dg repo members enable`). Inside a
    /// members-only thread replies are members-only anyway.
    #[arg(long, alias = "private")]
    pub members: bool,
    /// Public: everyone can read it, in a conversation written while the repository was
    /// private (a member's reply there is members-only unless you ask for this). A
    /// conversation written since stays members-only, and a private repository takes no
    /// public reply.
    #[arg(long, conflicts_with_all = ["members", "to"])]
    pub public: bool,
    /// Send it to specific people only: `@alice,@bob` (DPNS names or identity ids), or a
    /// role group, `maintainers` or `writers` (writers and maintainers), as it is now. You are
    /// always included; up to 16 people. Only they can read it (everyone still sees that
    /// something was posted, by whom, when, and to how many people). Each needs an encryption
    /// key. In a conversation for specific people, replies go to its people anyway and `--to`
    /// adds people (they read from that reply on).
    #[arg(
        long,
        value_name = "WHO",
        value_delimiter = ',',
        conflicts_with = "members"
    )]
    pub to: Vec<String>,
    /// As a bot: the request you are answering (its id, from `dg bot jobs`). On a
    /// members-only thread you read what that request shared with you; without it, the
    /// newest request on this thread that shared something with you. Ignored for anyone
    /// but a bot.
    #[arg(long, value_name = "REQUEST_ID")]
    pub job: Option<String>,
}

/// `dg pr merge` arguments.
#[derive(Debug, clap::Args)]
#[allow(clippy::struct_excessive_bools)] // clap flags
pub struct PrMergeArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// The PR number.
    pub number: u64,
    /// Squash the PR's commits into one commit on the base.
    #[arg(long, conflicts_with = "event_only")]
    pub squash: bool,
    /// The commit's message: the merge commit's (default: `Merge pull request #<n> from
    /// <branch>` and the PR title) or, with --squash, the squash commit's (default: the PR title,
    /// body and `Co-authored-by` lines). A fast-forward writes no commit: pass --no-ff with it.
    #[arg(long, conflicts_with = "event_only")]
    pub message: Option<String>,
    /// Always write a merge commit, even when the base could fast-forward to the head
    /// (`git merge --no-ff`; GitHub's "Create a merge commit").
    #[arg(long = "no-ff", conflicts_with_all = ["squash", "event_only"])]
    pub no_ff: bool,
    /// Rebase the PR's commits onto the base branch and fast-forward it (`git rebase --merge`;
    /// GitHub's "Rebase and merge"): each commit keeps its author and message and you commit
    /// it. A head already on the base tip with a linear history is fast-forwarded unchanged.
    #[arg(long, conflicts_with_all = ["squash", "no_ff", "message", "event_only"])]
    pub rebase: bool,
    /// Delete the source branch after merging (needs write access to the source repo). Refused
    /// before merging when another open PR uses the branch as its head or its base. Only the
    /// newest 100 pull requests are checked; the output says when there are older ones.
    #[arg(long = "delete-branch", conflicts_with = "event_only")]
    pub delete_branch: bool,
    /// Delete the source branch after merging even when other open PRs use it as their head
    /// or base (implies --delete-branch). Those PRs are left without their branch.
    #[arg(long = "force-delete-branch", conflicts_with = "event_only")]
    pub force_delete_branch: bool,
    /// Merge although the branch policy's approvals or checks are not met (maintainers only;
    /// "bypass rules"). The bypassed rules are recorded on the PR as a policy-bypass event,
    /// which nobody can delete; the allowed merge methods still apply. Forge apps enforce the
    /// policy, not Platform.
    #[arg(long = "override-policy")]
    pub override_policy: bool,
    /// Only post the merge event (the merge was pushed some other way).
    #[arg(long)]
    pub event_only: bool,
    /// Leave open the issues the description closes ("Fixes #12"); by default they are closed
    /// after the merge, as on GitHub and in the web's merge box.
    #[arg(long = "keep-linked-open")]
    pub keep_linked_open: bool,
    /// With --event-only: the commit the event names (default: the PR head, or the base
    /// tip when the head is already in it).
    #[arg(long = "merge-oid", requires = "event_only")]
    pub merge_oid: Option<String>,
    /// With --override-policy, on a merged PR: record the policy bypass of its merge, when the
    /// merge's own record of it did not land (E106). The rules not met now are recorded; nothing
    /// else is written.
    #[arg(long = "record-bypass", requires = "override_policy")]
    pub record_bypass: bool,
}

/// Sort order for `dg pr list`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum PrSortArg {
    /// Newest PR number first (default).
    Newest,
    /// Oldest PR number first.
    Oldest,
}

/// `dg pr list` arguments.
#[derive(Debug, clap::Args)]
pub struct PrListArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// Max results per page (1-100; 0 = 100).
    #[arg(long, default_value_t = 0)]
    pub limit: u32,
    /// State filter (`closed` includes merged ones, as on GitHub).
    #[arg(long, value_enum, default_value = "open")]
    pub state: PrStateArg,
    /// Only pull requests by this author (identity id, DPNS name, or `me`).
    #[arg(long)]
    pub author: Option<String>,
    /// Only pull requests with this label (repeatable: every one must match).
    #[arg(long = "label", value_name = "NAME")]
    pub labels: Vec<String>,
    /// Only pull requests assigned to this identity (id, DPNS name, `me`), or `none`.
    #[arg(long)]
    pub assignee: Option<String>,
    /// Only pull requests targeting this base branch (short name or `refs/heads/...`).
    #[arg(long, value_name = "BRANCH")]
    pub base: Option<String>,
    /// Only pull requests from this head branch (short name or `refs/heads/...`).
    #[arg(long, value_name = "BRANCH")]
    pub head: Option<String>,
    /// Filter by draft status (`--draft` for drafts only; `--draft=false` to exclude drafts).
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    pub draft: Option<bool>,
    /// Page number, 1-based.
    #[arg(long, default_value_t = 1)]
    pub page: u32,
    /// Sort order (`newest` or `oldest`).
    #[arg(long, value_enum, default_value = "newest")]
    pub sort: PrSortArg,
    /// Also list the pull requests maintainers hid, marked with who hid them and why (left
    /// out by default, as on the web). Meant for maintainers reviewing hides; reading them
    /// is public. In `--json`, `count` (rows shown) plus `hiddenOmitted` (rows left out) is
    /// the rows read in the state asked for; `truncated` says whether older PRs exist.
    #[arg(long)]
    pub include_hidden: bool,
    /// Only the pull requests for this audience: `public`, `members` (members-only, listed
    /// even when you can't read them) or `people` (sent to specific people).
    #[arg(long, value_enum)]
    pub audience: Option<AudienceArg>,
}

/// `dg pr create` arguments.
#[derive(Debug, clap::Args)]
pub struct PrCreateArgs {
    /// The target repository (`owner/name`).
    pub repo: String,
    /// PR title (default: the head commit's subject).
    #[arg(long)]
    pub title: Option<String>,
    /// PR body.
    #[arg(long, default_value = "", conflicts_with = "body_file")]
    pub body: String,
    /// Read the PR body from a file (`-` for stdin).
    #[arg(long, value_name = "FILE")]
    pub body_file: Option<PathBuf>,
    /// Base branch in the target repo (default: its default branch).
    #[arg(long)]
    pub base: Option<String>,
    /// The branch holding the change (default: the current branch).
    #[arg(long)]
    pub head: Option<String>,
    /// The repository holding that branch, `owner/name` or repo id (default: your fork of
    /// the target, else the target itself).
    #[arg(long = "head-repo")]
    pub head_repo: Option<String>,
    /// The head commit (default: where the branch points in the head repo).
    #[arg(long = "head-oid")]
    pub head_oid: Option<String>,
    /// Open it as a draft (`dg pr ready` marks it ready for review).
    #[arg(long)]
    pub draft: bool,
    /// Do not ask the code owners of the changed files for review. By default the base
    /// branch's CODEOWNERS (`.forge/`, `.github/`, the root, `docs/` or `.gitlab/`) is read and
    /// each owner who is a maintainer or writer is asked, one event each.
    #[arg(long)]
    pub no_code_owners: bool,
    /// Members-only: only the repository's members can read its title, description and branch
    /// names (everyone still sees its number, who opened it and when, its state and the
    /// reviews' verdicts). A pull request from a members-only branch, or into one, is
    /// members-only without it. Needs your encryption key, and members-only content turned on
    /// in the repository (`dg repo members enable`).
    #[arg(long, alias = "private")]
    pub members: bool,
    /// Send it to specific people only: `@alice,@bob` (DPNS names or identity ids), or a role
    /// group, `maintainers` or `writers` (writers and maintainers), as it is now. You are always
    /// included; up to 16 people. Only they can read its title, description and branch names.
    /// Its branch must be public. Each person needs an encryption key.
    #[arg(
        long,
        value_name = "WHO",
        value_delimiter = ',',
        conflicts_with = "members"
    )]
    pub to: Vec<String>,
}

#[derive(Debug, Subcommand)]
pub enum ReleaseCommand {
    /// Create a release (maintainers only), optionally with files.
    Create(Box<ReleaseCreateArgs>),
    /// List releases.
    List {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Download a release's assets (every one, or `--asset`). Needs no identity.
    Download {
        /// The repository (`owner/name`).
        repo: String,
        /// The release tag.
        tag: String,
        /// Only this asset (default: every asset of the release).
        #[arg(long)]
        asset: Option<String>,
        /// A directory to save the assets in, by name (default: the current directory), or a
        /// file name for a single asset. An existing file is kept unless --force. `-o` works too.
        #[arg(long, short = 'O', short_alias = 'o', conflicts_with = "dir")]
        output: Option<PathBuf>,
        /// A directory to save the assets in, made if it does not exist (gh's `-D/--dir`).
        #[arg(long, short = 'D')]
        dir: Option<PathBuf>,
        /// Replace a file that already exists (a symlink there is replaced, not followed).
        /// Without it, an existing file is refused. `--clobber` works too.
        #[arg(long, alias = "clobber")]
        force: bool,
    },
    /// Unpublish a live release (maintainers only).
    ///
    /// Writes a revision with `delta` −1, so the tag no longer shows as a release. The tag itself, and its previous revisions, are kept
    /// (a release is never deleted); publishing the tag again starts a fresh one.
    Unpublish {
        /// The repository (`owner/name`).
        repo: String,
        /// The release tag.
        tag: String,
    },
    /// Check that a release's tag and assets are still what was first published. Exits with
    /// E504 when the tag moved, was deleted or races, the assets changed, or the release
    /// records another commit than its tag held at publish.
    ///
    /// It compares the tag's history on Platform (who pushed it, every later move) and the
    /// assets with the first publish, and checks the tag's signature when this directory's git
    /// holds the tag. Needs no identity for a public repository.
    Verify {
        /// The repository (`owner/name`).
        repo: String,
        /// The release tag.
        tag: String,
    },
}

/// `dg release create` arguments.
#[derive(Debug, Clone, clap::Args)]
pub struct ReleaseCreateArgs {
    /// The repository (`owner/name`).
    pub repo: String,
    /// Tag name.
    #[arg(long)]
    pub tag: String,
    /// Display name (`--title` / `-t`, as `gh release create` spells it, works too).
    #[arg(long, visible_alias = "title", short = 't', default_value = "")]
    pub name: String,
    /// Release notes.
    #[arg(long, default_value = "", conflicts_with = "notes_file")]
    pub notes: String,
    /// Read the release notes from a file (`-` for stdin).
    #[arg(long, value_name = "FILE")]
    pub notes_file: Option<PathBuf>,
    /// Mark the release yanked (`--yanked=false` un-yanks it). A public release is yanked only
    /// when a revision says so; a private one keeps its last revision's by default.
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    pub yanked: Option<bool>,
    /// A file to attach (repeatable): uploaded to your storage, sha256 recorded.
    #[arg(long = "asset", value_name = "FILE")]
    pub assets: Vec<PathBuf>,
    /// Storage profiles for the assets (default: this repository's `dash.storage`).
    #[arg(long)]
    pub storage: Option<String>,
    /// Mark the release a draft (`--draft=false` clears it). Private repositories only: a
    /// sealed label every member sees, not access control. Default: as the tag's last revision.
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    pub draft: Option<bool>,
    /// Mark the release a pre-release (`--prerelease=false` clears it). Private repositories
    /// only; a tag with a pre-release suffix (`-rc.1`) is one anyway. Default: as the tag's
    /// last revision.
    #[arg(long, num_args = 0..=1, default_missing_value = "true", value_name = "BOOL")]
    pub prerelease: Option<bool>,
}

#[derive(Debug, Subcommand)]
pub enum LabelCommand {
    /// List a repository's labels.
    List {
        /// The repository (`owner/name`).
        repo: String,
        /// Include retired labels.
        #[arg(long)]
        all: bool,
    },
    /// Define (or redefine) a label.
    Create {
        /// The repository (`owner/name`).
        repo: String,
        /// The label name.
        name: String,
        /// Color, `#rrggbb`.
        #[arg(long, default_value = "")]
        color: String,
        /// Description.
        #[arg(long, default_value = "")]
        description: String,
    },
    /// Retire a label (a newer definition marked retired).
    Retire {
        /// The repository (`owner/name`).
        repo: String,
        /// The label name.
        name: String,
    },
    /// Delete a label: retire it, then delete your own definition documents of it (a label
    /// defined by another member stays, retired). Issues keep the label events.
    Delete {
        /// The repository (`owner/name`).
        repo: String,
        /// The label name.
        name: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum CollabCommand {
    /// Add a member, or change a member's access: Read, Triage, Write or Maintain. Every role
    /// holds the members key when the repo has members-only content. The member must have run
    /// `dg collab accept <repo>` first.
    Add {
        /// The repository (`owner/name`).
        repo: String,
        /// The collaborator (identity id or DPNS name, e.g. `alice` or `alice.dash`).
        member: String,
        /// The role to grant: reader (Read), triage (Triage), writer (Write) or maintainer
        /// (Maintain); `read`, `write` and `maintain` work too.
        #[arg(long, value_enum, default_value = "writer")]
        role: RoleArg,
        /// Wait up to this many seconds for the member to accept (`dg collab accept`) before
        /// adding them. Without it, an add the member has not accepted yet is refused.
        #[arg(long, value_name = "SECONDS")]
        wait: Option<u64>,
        #[command(flatten)]
        phrase: org::PhraseArgs,
    },
    /// Accept membership of a repository (write your consent), so its owner can add you.
    Accept {
        /// The repository (`owner/name`).
        repo: String,
        /// Withdraw an earlier acceptance instead (a membership already granted stands until
        /// the owner removes it).
        #[arg(long)]
        withdraw: bool,
    },
    /// Remove a member (the owner deletes their document; their next push is refused).
    Remove {
        /// The repository (`owner/name`).
        repo: String,
        /// The collaborator (identity id or DPNS name, e.g. `alice` or `alice.dash`).
        member: String,
        /// The role to revoke: maintainer (Maintain), or the writer document (writer, triage
        /// and reader, i.e. Write, Triage and Read, are one document: any of them removes it).
        #[arg(long, value_enum, default_value = "writer")]
        role: RoleArg,
        /// Don't save again the environments whose latest change this maintainer made (they
        /// then go back to the version before it).
        #[arg(long)]
        no_resave: bool,
        #[command(flatten)]
        phrase: org::PhraseArgs,
    },
    /// List members.
    List {
        /// The repository (`owner/name`).
        repo: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum CostCommand {
    /// Pre-write quote for a first push: what Platform bills on the chosen backend (an upper
    /// bound, as `git push` quotes it). With neither --bytes nor --path, prices the repository
    /// in the current directory.
    Estimate {
        /// Where the pack bytes go (default: for a repository, the storage its `git push` uses;
        /// for --bytes or a file, platform). s3, ipfs and https keep them off-chain: Platform
        /// bills only the manifests and the ref update.
        #[arg(long)]
        backend: Option<Backend>,
        /// Pack size in bytes.
        #[arg(long, conflicts_with = "path")]
        bytes: Option<u64>,
        /// A repository (the pack of its HEAD and its history index are built, as a push
        /// builds them), or a file whose size is priced.
        #[arg(long)]
        path: Option<PathBuf>,
        /// Price a private repository: its pack and indexes are stored sealed (a little
        /// larger). Visibility is set on Platform when the repository is created, so a local
        /// clone cannot tell.
        #[arg(long)]
        private: bool,
    },
    /// An identity's estimated Forge spend: total, per repository, per document type.
    Audit {
        /// The identity to audit (identity id or DPNS name); defaults to the signing
        /// identity. Named `--owner`, not `--identity`, to avoid colliding with the global
        /// `--identity <FILE>` (a key file, not the id being audited) and to mirror `repo
        /// list --owner`'s same "defaults to the signing identity" meaning. Not combined
        /// with the positional REPO argument (that mode audits a repository's storage, not
        /// an identity).
        #[arg(long, conflicts_with = "repo")]
        owner: Option<String>,
        /// Only count documents created at or after this: a duration (`24h`, `7d`, `2w`,
        /// `1y`) or an absolute date (`2026-01-01`). Not combined with REPO.
        #[arg(long, conflicts_with = "repo")]
        since: Option<String>,
        /// A repository (`owner/name`), for its live pack-storage tally instead of the
        /// identity-wide spend estimate.
        repo: Option<String>,
    },
    /// The per-operation price reference: what each kind of write costs, as an upper bound.
    Prices,
}

#[derive(Debug, Subcommand)]
pub enum StorageCommand {
    /// Per-URI availability matrix for a repo's packs.
    Status {
        /// The repository (`owner/name`).
        repo: String,
    },
    /// Add (or replace) a storage profile in ~/.config/dash-forge/storage.toml. With no
    /// arguments in a terminal, asks for each value, tests the storage and prints the
    /// equivalent command.
    Add(Box<StorageAddArgs>),
    /// List storage profiles (secrets are shown as references, never values).
    List,
    /// Remove a storage profile.
    Remove {
        /// The profile name.
        name: String,
    },
    /// Put/get/delete a probe object, then check public reads and browser CORS.
    Test {
        /// The profile name.
        name: String,
    },
    /// Set which profiles `git push` stores packs on, for the repo in the current
    /// directory (git config dash.storage / dash.replicas).
    Use {
        /// Comma-separated profile names (`platform` is built in).
        profiles: String,
        /// Confirmations required (default: every listed profile).
        #[arg(long)]
        replicas: Option<usize>,
        /// Store on Platform when the external targets cannot confirm.
        #[arg(long)]
        platform_fallback: bool,
        /// Write to the user's global git config instead of this repo's.
        #[arg(long)]
        global: bool,
    },
    /// Share storage profiles with a repository's maintainers, the only storage they ever get from you (owner only).
    Share {
        /// The repository (`owner/name`).
        repo: String,
        /// Comma-separated profile names to share.
        #[arg(required_unless_present = "stop", conflicts_with = "stop")]
        profiles: Option<String>,
        /// Copies that must confirm (default: every listed profile).
        #[arg(long, conflicts_with = "stop")]
        copies: Option<usize>,
        /// Stop sharing storage with the repository's maintainers.
        #[arg(long)]
        stop: bool,
    },
    /// Publish where this repo's files can be read.
    Advertise {
        /// The repository (`owner/name`).
        repo: String,
        /// Read the policy the helper would use for this git remote (its
        /// `remote.<name>.dash*` overrides), not just `dash.*`.
        #[arg(long)]
        remote: Option<String>,
    },
    /// Pack mirrors: another copy of a public repo's pack that readers try when its own copies
    /// fail.
    #[command(subcommand)]
    Mirror(StorageMirrorCommand),
    /// Manage the key for settings sync across devices.
    #[command(subcommand)]
    Sync(StorageSyncCommand),
}

/// `dg storage sync` subcommands. Both ask for your recovery phrase (hidden), or read it from
/// the identity file given with `--master`; it is never stored.
#[derive(Debug, Subcommand)]
pub enum StorageSyncCommand {
    /// Move your synced settings to a new key, after a sign-in you didn't mean to approve.
    ///
    /// Adds a new sync key to your identity and disables the one in use, in one update signed
    /// with your recovery phrase, then seals your synced settings and the storage you share
    /// with maintainers under the new key. Nothing is lost; if it stops part-way, run it again
    /// to finish. Other devices then need `dg storage sync add-key` once.
    MoveKey {
        /// Read the recovery phrase from this identity file instead of asking for it.
        #[arg(long, value_name = "FILE")]
        master: Option<PathBuf>,
    },
    /// Add your identity's sync key to this computer, after a move on another device; or turn
    /// sync on.
    ///
    /// When your identity has no sync key yet, this turns settings sync on: it adds a sync key
    /// made from your recovery phrase to your identity (one small fee, signed with your
    /// recovery phrase) and keeps it on this computer.
    AddKey {
        /// Read the recovery phrase from this identity file instead of asking for it.
        #[arg(long, value_name = "FILE")]
        master: Option<PathBuf>,
    },
}

/// `dg storage mirror` subcommands.
#[derive(Debug, Subcommand)]
pub enum StorageMirrorCommand {
    /// Record a mirror of one pack of a public repo: up to 4 `https://` URLs (no user name or
    /// password) or `ipfs://<CID>` addresses. Readers check the bytes against the pack's hash
    /// and try members' mirrors first.
    Add {
        /// The repository (`owner/name`).
        repo: String,
        /// The pack's hash (hex), as `dg storage status` lists it.
        #[arg(value_name = "PACK")]
        pack: String,
        /// The addresses (1-4), all https or all IPFS.
        #[arg(value_name = "URI", required = true)]
        uris: Vec<String>,
        /// Record it without first checking that the addresses serve the pack.
        #[arg(long)]
        no_verify: bool,
    },
    /// List the mirrors of a repo's packs (`--mine`: the ones you recorded, in every repo or just REPO).
    List {
        /// The repository (`owner/name`); omit with --mine to list every repo.
        #[arg(required_unless_present = "mine")]
        repo: Option<String>,
        /// Only the mirrors you recorded (every repo, or just REPO).
        #[arg(long)]
        mine: bool,
    },
    /// Delete one of your mirror records (part of its storage fee is refunded).
    Remove {
        /// The record's id (`dg storage mirror list --mine` shows them).
        id: String,
    },
}

/// A storage profile kind (`dg storage add --kind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum ProfileKindArg {
    /// S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, Garage, RustFS).
    S3,
    /// A kubo node's RPC API.
    IpfsKubo,
    /// kubo add + an IPFS Pinning Service API pin.
    IpfsPinningService,
    /// Pinata: IPFS with no node to run (a Pinata JWT uploads directly).
    Pinata,
    /// Dash Platform itself: packs stored as chunks on Platform.
    Platform,
}

/// `dg storage add` arguments. Secrets are given as references (`env:VAR` or
/// `keychain:<service>/<account>`), never values. The prompt flow builds the same struct
/// (`storage_wizard`), so its answers map 1:1 onto these flags.
#[derive(Debug, Default, Clone, PartialEq, Eq, clap::Args)]
#[allow(clippy::struct_field_names)]
pub struct StorageAddArgs {
    /// The profile name (letters, digits, `-`, `_`, `.`). Omit (with every other flag) in a
    /// terminal for the interactive setup.
    pub name: Option<String>,
    /// The profile kind (required with a name).
    #[arg(long, value_enum)]
    pub kind: Option<ProfileKindArg>,
    /// s3: API endpoint origin (e.g. https://<account>.r2.cloudflarestorage.com).
    #[arg(long)]
    pub endpoint: Option<String>,
    /// s3: SigV4 region (R2: auto; B2: e.g. us-west-004).
    #[arg(long)]
    pub region: Option<String>,
    /// s3: bucket name.
    #[arg(long)]
    pub bucket: Option<String>,
    /// s3: use virtual-hosted addressing (bucket.endpoint) instead of path-style.
    #[arg(long)]
    pub virtual_hosted: bool,
    /// s3: public read origin readers use (r2.dev / custom domain / CDN).
    #[arg(long)]
    pub public_url: Option<String>,
    /// s3: key prefix inside the bucket.
    #[arg(long)]
    pub prefix: Option<String>,
    /// s3: access key id (literal, or env:/keychain: reference).
    #[arg(long)]
    pub access_key_id: Option<String>,
    /// s3: secret access key REFERENCE (env:VAR or keychain:service/account).
    #[arg(long)]
    pub secret_access_key: Option<String>,
    /// s3: session token reference.
    #[arg(long)]
    pub session_token: Option<String>,
    /// ipfs: kubo RPC API origin (e.g. http://127.0.0.1:5001).
    #[arg(long)]
    pub api: Option<String>,
    /// ipfs: a gateway serving this node's content (for upload verification).
    #[arg(long)]
    pub gateway: Option<String>,
    /// ipfs: a PUBLIC https gateway to record for browsers.
    #[arg(long)]
    pub public_gateway: Option<String>,
    /// ipfs: kubo RPC Authorization header reference.
    #[arg(long)]
    pub api_auth: Option<String>,
    /// pinning service: Pinning Service API base URL.
    #[arg(long)]
    pub pinning_endpoint: Option<String>,
    /// pinning service: access token reference.
    #[arg(long)]
    pub pinning_token: Option<String>,
    /// pinning service: seconds to wait for `pinned`.
    #[arg(long)]
    pub pin_timeout_secs: Option<u64>,
    /// Let pushes record this profile's public URL or gateway on Platform even though it
    /// is not a public https address (loopback, LAN, plain http, a temporary tunnel): for a
    /// local test or a LAN-only mirror. Pushes refuse such an address otherwise.
    #[arg(long)]
    pub allow_private_uri: bool,
}

/// Why an issue is closed (`dg issue close --reason`, as `gh issue close --reason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum CloseReasonArg {
    /// Done.
    Completed,
    /// Won't be done.
    #[value(alias = "not_planned", alias = "not planned")]
    NotPlanned,
    /// A duplicate of another issue.
    Duplicate,
}

/// Why a maintainer hid something (`dg issue hide --reason`, `dg pr hide --reason`): GitHub's
/// "hide comment" reasons, as `event.value` (forge-core `HIDE_REASONS`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum HideReasonArg {
    /// Spam.
    Spam,
    /// Abusive.
    Abuse,
    /// Off-topic.
    #[value(alias = "off_topic")]
    OffTopic,
    /// Outdated.
    Outdated,
    /// Resolved.
    Resolved,
    /// A duplicate.
    Duplicate,
}

impl HideReasonArg {
    /// The stored reason (`event.value`).
    pub fn as_str(self) -> &'static str {
        match self {
            HideReasonArg::Spam => "spam",
            HideReasonArg::Abuse => "abuse",
            HideReasonArg::OffTopic => "off-topic",
            HideReasonArg::Outdated => "outdated",
            HideReasonArg::Resolved => "resolved",
            HideReasonArg::Duplicate => "duplicate",
        }
    }
}

/// A storage backend mode (`repo backend set`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum Backend {
    Platform,
    Ipfs,
    S3,
    Https,
    Mixed,
}

impl Backend {
    /// The `config.backend.mode` numeric encoding.
    pub fn mode(self) -> u8 {
        match self {
            Backend::Platform => 0,
            Backend::Ipfs => 1,
            Backend::S3 => 2,
            Backend::Https => 3,
            Backend::Mixed => 4,
        }
    }

    /// The lowercase label.
    pub fn label(self) -> &'static str {
        match self {
            Backend::Platform => "platform",
            Backend::Ipfs => "ipfs",
            Backend::S3 => "s3",
            Backend::Https => "https",
            Backend::Mixed => "mixed",
        }
    }
}

/// Pull request state filter: [`StateArg`] plus `merged`, as `gh pr list --state` takes
/// (QW3-069).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum PrStateArg {
    All,
    Open,
    /// Closed or merged.
    Closed,
    Merged,
}

impl PrStateArg {
    /// Whether a PR that is `open` (and `merged`) passes this filter.
    pub fn matches(self, open: bool, merged: bool) -> bool {
        match self {
            PrStateArg::All => true,
            PrStateArg::Open => open,
            PrStateArg::Closed => !open,
            PrStateArg::Merged => merged,
        }
    }

    /// What an empty list says ([`StateArg::empty`]).
    pub fn empty(self, plural: &str) -> String {
        match self {
            PrStateArg::All => format!("no {plural}"),
            PrStateArg::Open => format!("no open {plural}"),
            PrStateArg::Closed => format!("no closed {plural}"),
            PrStateArg::Merged => format!("no merged {plural}"),
        }
    }

    /// The states this filter leaves out, for the empty list's hint (`None` for `all`).
    pub fn others(self) -> Option<&'static str> {
        match self {
            PrStateArg::All => None,
            PrStateArg::Open => Some("closed or merged"),
            PrStateArg::Closed => Some("open"),
            PrStateArg::Merged => Some("open or closed"),
        }
    }
}

/// Which packs `dg repack` consolidates (`--packs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum PacksArg {
    /// The public packs.
    Public,
    /// The members-only packs (refused: they are never consolidated).
    Members,
}

/// Who a document is for, as a list filter (`--audience`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum AudienceArg {
    /// Everyone can read it.
    Public,
    /// Members-only.
    Members,
    /// Sent to specific people.
    People,
}

impl AudienceArg {
    /// Whether a document for `audience` passes this filter.
    pub fn matches(self, audience: forge_core::rules::v2::Audience) -> bool {
        use forge_core::rules::v2::Audience;
        matches!(
            (self, audience),
            (AudienceArg::Public, Audience::Public)
                | (AudienceArg::Members, Audience::Members)
                | (AudienceArg::People, Audience::SpecificPeople)
        )
    }
}

/// Issue state filter.
#[derive(Debug, Clone, Copy, clap::ValueEnum)]
pub enum StateArg {
    All,
    Open,
    Closed,
}

impl StateArg {
    /// Whether an item that is `open` passes this filter.
    pub fn matches(self, open: bool) -> bool {
        match self {
            StateArg::All => true,
            StateArg::Open => open,
            StateArg::Closed => !open,
        }
    }

    /// What an empty list says, as `gh` does ("no open pull requests"): the state filter is
    /// named, so an empty default (open) list is not read as an empty repository (QW2-086).
    pub fn empty(self, plural: &str) -> String {
        match self {
            StateArg::All => format!("no {plural}"),
            StateArg::Open => format!("no open {plural}"),
            StateArg::Closed => format!("no closed {plural}"),
        }
    }
}

/// PR review verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum VerdictArg {
    Approve,
    RequestChanges,
    Comment,
}

impl VerdictArg {
    /// The stored numeric verdict (data-contracts §2.3).
    pub fn code(self) -> u64 {
        match self {
            VerdictArg::Approve => 1,
            VerdictArg::RequestChanges => 2,
            VerdictArg::Comment => 3,
        }
    }
}

/// A member role. The values keep the internal names; the aliases are the role words copy
/// uses (Read, Triage, Write, Maintain; DESIGN §10).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum RoleArg {
    /// Write: can also push, approve and merge (a `writer` document, role 1).
    #[value(alias = "write")]
    Writer,
    /// Triage: can also close, label and assign; no push, approve or merge (a `writer`
    /// document, role 2).
    Triage,
    /// Read: can read members-only content and comment; can't push or approve (a `writer`
    /// document, role 3).
    #[value(alias = "read")]
    Reader,
    /// Maintain: can also change settings, protected branches, releases and environments (a
    /// `maintainer` document).
    #[value(alias = "maintain")]
    Maintainer,
    /// Bot: an automated account. It can post comments and reviews. It can't approve or merge,
    /// it pushes only to branches a maintainer allows, and it reads members-only content only
    /// when someone asks it to. To report checks it also needs to be added as a CI runner. Needs
    /// a network whose contracts have the Bot role.
    Bot,
}

impl RoleArg {
    /// The forge-v2 role.
    pub fn to_core(self) -> forge_core::rules::v2::Role {
        match self {
            RoleArg::Writer => forge_core::rules::v2::Role::Writer,
            RoleArg::Triage => forge_core::rules::v2::Role::Triage,
            RoleArg::Reader => forge_core::rules::v2::Role::Reader,
            RoleArg::Maintainer => forge_core::rules::v2::Role::Maintainer,
            RoleArg::Bot => forge_core::rules::v2::Role::Bot,
        }
    }
}

fn main() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if args.len() == 1 {
        let _ = std::io::Write::write_fmt(&mut std::io::stdout(), format_args!("{START}\n"));
        return;
    }
    let cli = match infer::parse(args, storage::clone_repo) {
        Ok((cli, from_clone)) => {
            if from_clone {
                infer::mark_repo_from_clone();
            }
            cli
        }
        Err(e) => exit_on_parse_error(&e),
    };

    if matches!(cli.command, Command::Ipfs(ipfs::IpfsCommand::Serve)) {
        if let Err(error) = ipfs::init_serve_logging() {
            eprintln!("dg: cannot initialize IPFS logging: {error}");
            std::process::exit(1);
        }
    } else {
        forge_core::logging::init_cli();
    }

    // Completions touch neither config nor the network: handle them before `Ctx::resolve`,
    // so a broken config or an undeployed network cannot stop a shell from loading them.
    if let Command::Completions { shell } = cli.command {
        // Render to a buffer, then write once: `generate` panics on a write error, and a
        // closed pipe (`dg completions zsh | head`) is not an error worth a backtrace.
        let mut script = Vec::new();
        print_completions(shell, &mut script);
        let mut stdout = std::io::stdout().lock();
        if let Err(e) = std::io::Write::write_all(&mut stdout, &script)
            .and_then(|()| std::io::Write::flush(&mut stdout))
        {
            if e.kind() != std::io::ErrorKind::BrokenPipe {
                eprintln!("dg: writing completions: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let (goal, repo) = errors::context_for(&cli.command);
    let err_ctx = ErrorContext {
        goal,
        repo,
        ..ErrorContext::default()
    };
    if let Err(err) = run(&cli) {
        std::process::exit(errors::report(cli.json, &err, &err_ctx));
    }
}

/// Write the `shell` completion script for `dg` to `out`.
fn print_completions(shell: clap_complete::Shell, out: &mut dyn std::io::Write) {
    clap_complete::generate(shell, &mut Cli::command(), "dg", out);
}
/// A command line clap rejected: `--help`/`--version` print and exit 0 as usual; a usage
/// error exits 2 (E201), as `{"error": …}` on stdout when `--json` was asked for.
fn exit_on_parse_error(e: &clap::Error) -> ! {
    if infer::is_help_or_version(e) {
        e.exit();
    }
    let text = e.to_string();
    let (mut u, mut usage) = usage_error(&text);
    // The command's own usage, not clap's error-time one (QW4-066), and a pointer for an option
    // `gh` spells differently.
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if let Some(line) = infer::usage_line(&args, storage::clone_repo().is_some()) {
        usage = line;
    }
    let unknown = (e.kind() == clap::error::ErrorKind::UnknownArgument)
        .then(|| e.get(clap::error::ContextKind::InvalidArg))
        .flatten()
        .map(ToString::to_string);
    if let Some(unknown) = unknown {
        let flag = unknown.split('=').next().unwrap_or_default();
        if let Some(tip) = infer::flag_tip(&args, flag) {
            u = UserError::new(codes::USAGE, "invalid arguments")
                .cause(format!("unexpected argument '{flag}'"))
                .fix(tip);
        }
    }
    let named = |kind| match e.get(kind) {
        Some(clap::error::ContextValue::String(s)) => vec![s.clone()],
        Some(clap::error::ContextValue::Strings(all)) => all.clone(),
        _ => Vec::new(),
    };
    if e.kind() == clap::error::ErrorKind::InvalidSubcommand {
        if let Some(tip) = named(clap::error::ContextKind::InvalidSubcommand)
            .first()
            .and_then(|word| infer::command_tip(&args, word))
        {
            u.fix = vec![tip.into()];
        }
    }
    if infer::is_missing_argument(e) {
        let mut missing = named(clap::error::ContextKind::InvalidArg);
        if infer::number_for_repo(&args) {
            for m in missing.iter_mut().filter(|m| *m == "<NUMBER>") {
                *m = "<REPO>".to_string();
            }
        }
        if let Some(m) = missing_arguments(
            &missing,
            &infer::command_path(&args),
            infer::takes_clone_repo(&args),
        ) {
            u = m;
        }
    }
    if std::env::args().any(|a| a == "--json") {
        errors::print_json(&u.to_json());
    } else {
        // The block every dg error prints (with its code, QW-082), then clap's usage line.
        u.eprint("");
        if !usage.is_empty() {
            eprintln!("\n{usage}");
        }
    }
    std::process::exit(u.exit_code());
}

/// E201 for required arguments left out (`missing`, as clap names them) of `command`: what is
/// missing, and for a repository the current directory does not supply (`from_clone`: the command
/// takes a clone's), how to name one. `None` when clap named none.
fn missing_arguments(missing: &[String], command: &str, from_clone: bool) -> Option<UserError> {
    const REPO: &str = "<REPO>";
    let rest: Vec<&str> = missing
        .iter()
        .map(String::as_str)
        .filter(|m| *m != REPO)
        .collect();
    let help = format!("see `{command} --help`");
    if rest.len() == missing.len() {
        return (!rest.is_empty()).then(|| {
            UserError::new(codes::USAGE, format!("missing {}", rest.join(" "))).fix(help)
        });
    }
    let mut u = UserError::new(codes::USAGE, "which repository?");
    if from_clone {
        u = u
            .cause("this directory is not a clone of a Dash Forge repository, and none was named")
            .fix(format!(
                "name it: `{command} <owner>/<name>`, or run this inside a clone (`dg repo clone <owner>/<name>`)"
            ));
    } else {
        u = u.fix(format!("name it: `{command} <owner>/<name>`"));
    }
    if !rest.is_empty() {
        u = u.note(format!("also missing: {}", rest.join(" ")));
    }
    Some(u.fix(help))
}

/// E201 for clap's rendering of a usage error `text`: the whole message (not just its first
/// line: "the following required arguments were not provided: <REPO>") as the cause, and the
/// `Usage:` block, returned apart to print after it.
fn usage_error(text: &str) -> (UserError, String) {
    let (message, usage) = match text.find("\nUsage:") {
        Some(at) => text.split_at(at),
        None => (text, ""),
    };
    let cause = message
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let usage = usage
        .lines()
        .filter(|l| !l.starts_with("For more information"))
        .collect::<Vec<_>>()
        .join("\n");
    // "invalid value 'abc' for '<NUMBER>': invalid digit found in string" (QW3-069).
    if let Some(value) = cause
        .split_once("invalid value '")
        .and_then(|(_, rest)| rest.split_once("' for '<NUMBER>'"))
        .map(|(v, _)| v)
    {
        let u = UserError::new(
            codes::USAGE,
            format!("{value:?} is not an issue or PR number"),
        )
        .fix("pass the number `dg issue list` / `dg pr list` shows (e.g. `dg issue view 3`)");
        return (u, usage.trim().to_string());
    }
    let u = UserError::new(codes::USAGE, "invalid arguments")
        .cause(cause.trim_start_matches("error: "))
        .fix("see `dg --help` or `dg <command> --help`");
    (u, usage.trim().to_string())
}

/// Build the tokio runtime and dispatch the parsed command.
fn run(cli: &Cli) -> Result<()> {
    if cli.json {
        // `--json` is for scripts: no hidden prompt may wait on a terminal.
        forge_core::sealed::forbid_prompts();
    }
    let config = match Config::load() {
        Ok(config) => config,
        // `dg doctor` reports a config.toml that does not parse as a failing row, with the
        // fix, and runs its other checks on the defaults; every other command stops (E204).
        Err(_) if matches!(cli.command, Command::Doctor { .. }) => Config::default(),
        Err(e) => return Err(e),
    };
    let ctx = Ctx::resolve(cli, &config)?;
    forge_core::user_error::set_network_target(&ctx.target);
    forge_core::fiat::initialize(
        ctx.network(),
        cli.fiat.as_deref(),
        forge_core::fiat::Mode::Wait,
    );
    let rt = Runtime::new()?;
    rt.block_on(dispatch(&ctx, cli))
}

/// Route the parsed command to its handler.
async fn dispatch(ctx: &Ctx, cli: &Cli) -> Result<()> {
    match &cli.command {
        Command::Auth(cmd) => auth::run(ctx, cmd).await,
        Command::Repo(cmd) => Box::pin(repo::run(ctx, cmd)).await,
        Command::Issue(cmd) => issue::run(ctx, cmd).await,
        Command::Pr(cmd) => Box::pin(pr::run(ctx, cmd)).await,
        Command::Release(cmd) => Box::pin(release::run(ctx, cmd)).await,
        Command::Label(cmd) => label::run(ctx, cmd).await,
        Command::Milestone(cmd) => milestone::run(ctx, cmd).await,
        Command::Board(cmd) => Box::pin(board::run(ctx, cmd)).await,
        Command::Profile(cmd) => profile::run(ctx, cmd).await,
        Command::VerifyCommit { repo, revs, author } => {
            signing::verify_commits(ctx, repo.as_deref(), revs, author).await
        }
        Command::VerifyMirror { url, strict } => verify_mirror::run(ctx, url, *strict).await,
        Command::Collab(cmd) => collab::run(ctx, cmd).await,
        Command::Org(cmd) => Box::pin(org::run(ctx, cmd)).await,
        Command::MakePublic {
            repo,
            posts,
            thread,
            history,
        } => make_public::run(ctx, repo, posts, *thread, *history).await,
        Command::Branch { cmd } => branch::run(ctx, cmd.as_ref()).await,
        Command::Publish(args) => Box::pin(publish_code::run(ctx, args)).await,
        Command::Embargo(cmd) => Box::pin(embargo::run(ctx, cmd)).await,
        Command::Cost(cmd) => cost::run(ctx, cmd).await,
        Command::Storage(cmd) => storage::run(ctx, cmd).await,
        Command::Ipfs(cmd) => Box::pin(ipfs::run(ctx, cmd)).await,
        Command::Webhook(cmd) => webhook::run(ctx, cmd).await,
        Command::Env(cmd) => env::run(ctx, cmd).await,
        Command::Ci(cmd) => ci::run(ctx, cmd).await,
        Command::Bot(cmd) => bot::run(ctx, cmd).await,
        Command::Search(cmd) => search::run(ctx, cmd).await,
        Command::Api(cmd) => api::run(ctx, cmd).await,
        Command::Repack {
            repo,
            backend,
            profile,
            packs,
        } => maint::repack(ctx, repo.as_deref(), *backend, profile.as_deref(), *packs).await,
        Command::Reseed {
            repo,
            profile,
            from_local: Some(git_dir),
            pack,
            force,
            ..
        } => {
            maint::reseed_from_local(
                ctx,
                repo.as_deref(),
                git_dir,
                profile.as_deref(),
                pack.as_deref(),
                *force,
            )
            .await
        }
        Command::Reseed {
            repo, to, profile, ..
        } => maint::reseed(ctx, repo.as_deref(), *to, profile.as_deref()).await,
        Command::Import(args) => import::import(ctx, args).await,
        Command::VerifyApp(args) => verify_app::run(ctx, args).await,
        Command::Doctor {
            init_ledger: true, ..
        } => doctor::init_ledger(ctx),
        Command::Doctor {
            install_hook: true, ..
        } => doctor::install_hook(ctx),
        Command::Doctor { fix, .. } => doctor::run(ctx, *fix).await,
        Command::Init(args) => repo::init(ctx, args).await,
        Command::Completions { .. } => unreachable!("handled in main before Ctx::resolve"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn fiat_flag_is_global_and_rejects_non_fiat_codes() {
        for value in ["USD", "EUR", "off"] {
            let cli =
                Cli::try_parse_from(["dg", "cost", "estimate", "--bytes", "1", "--fiat", value])
                    .unwrap();
            assert_eq!(cli.fiat.as_deref(), Some(value));
        }
        assert!(
            Cli::try_parse_from(["dg", "--fiat", "BTC", "cost", "estimate", "--bytes", "1"])
                .is_err()
        );
    }

    /// P1-5: `dg pr edit` / `dg issue edit` take gh's metadata flags, comma-separated or
    /// repeated; `--milestone` and `--remove-milestone` exclude each other.
    #[test]
    fn edit_takes_ghs_metadata_flags() {
        let cli = Cli::try_parse_from([
            "dg",
            "pr",
            "edit",
            "o/r",
            "7",
            "--add-label",
            "bug,docs",
            "--add-label",
            "ui",
            "--remove-assignee",
            "@me",
            "--base",
            "dev",
            "--remove-milestone",
        ])
        .unwrap();
        let Command::Pr(PrCommand::Edit(a)) = cli.command else {
            panic!("not pr edit");
        };
        let e = a.meta.edit();
        assert_eq!(e.add_labels, ["bug", "docs", "ui"]);
        assert_eq!(e.remove_assignees, ["@me"]);
        assert_eq!(e.milestone, Some(meta::MilestoneChange::Clear));
        assert_eq!(a.base.as_deref(), Some("dev"));
        let cli =
            Cli::try_parse_from(["dg", "issue", "edit", "o/r", "3", "--milestone", "v1"]).unwrap();
        let Command::Issue(IssueCommand::Edit { meta, .. }) = cli.command else {
            panic!("not issue edit");
        };
        assert_eq!(
            meta.edit().milestone,
            Some(meta::MilestoneChange::Set("v1".into()))
        );
        assert!(Cli::try_parse_from([
            "dg",
            "issue",
            "edit",
            "o/r",
            "3",
            "--milestone",
            "v1",
            "--remove-milestone"
        ])
        .is_err());
    }

    /// `--public` on `dg issue comment` and `dg pr comment` (a public reply on a thread written
    /// while a repository was private) excludes `--members` and `--to`.
    #[test]
    fn public_replies_exclude_the_other_audiences() {
        let issue = ["dg", "issue", "comment", "o/r", "3", "--body", "x"];
        let pr = ["dg", "pr", "comment", "o/r", "3", "--body", "x"];
        for base in [issue, pr] {
            let with = |flag: &[&str]| {
                let mut args = base.to_vec();
                args.extend_from_slice(flag);
                Cli::try_parse_from(args)
            };
            assert!(with(&["--public"]).is_ok(), "{base:?}");
            assert!(with(&["--members"]).is_ok(), "{base:?}");
            assert!(with(&["--public", "--members"]).is_err(), "{base:?}");
            assert!(with(&["--public", "--private"]).is_err(), "{base:?}");
            assert!(with(&["--public", "--to", "@bob"]).is_err(), "{base:?}");
        }
        let cli = Cli::try_parse_from([
            "dg", "issue", "comment", "o/r", "3", "--body", "x", "--public",
        ])
        .unwrap();
        let Command::Issue(IssueCommand::Comment {
            public, members, ..
        }) = cli.command
        else {
            panic!("not issue comment");
        };
        assert!(public && !members);
        let cli =
            Cli::try_parse_from(["dg", "pr", "comment", "o/r", "3", "--body", "x", "--public"])
                .unwrap();
        let Command::Pr(PrCommand::Comment(a)) = cli.command else {
            panic!("not pr comment");
        };
        assert!(a.public && !a.members);
        // no other write takes it
        assert!(
            Cli::try_parse_from(["dg", "issue", "create", "o/r", "--title", "t", "--public"])
                .is_err()
        );
    }

    /// A bot's members-only replies name their request (`--job`), as forge-runner writes them
    /// (`agents::post_args`): general and inline on a pull request, general on an issue, and a
    /// review.
    #[test]
    fn a_bots_replies_take_the_request_they_answer() {
        const JOB: &str = "4uX8Lw2XoJw7Yb5mJgk8u7cGcF6dJmJ1yV9rBq3cQ6Zk";
        let cli = Cli::try_parse_from([
            "dg",
            "pr",
            "comment",
            "o/r",
            "3",
            "--file=a.rs",
            "--line=4",
            "--suggest=-x",
            "--body=Suggested change.",
            "--members",
            &format!("--job={JOB}"),
        ])
        .unwrap();
        let Command::Pr(PrCommand::Comment(a)) = cli.command else {
            panic!("not pr comment");
        };
        assert_eq!(a.job.as_deref(), Some(JOB));
        assert!(a.members);
        assert_eq!(a.suggest.as_deref(), Some("-x"));
        let cli = Cli::try_parse_from([
            "dg",
            "issue",
            "comment",
            "o/r",
            "5",
            "--body=-r",
            "--members",
            "--job",
            JOB,
        ])
        .unwrap();
        let Command::Issue(IssueCommand::Comment { job, members, .. }) = cli.command else {
            panic!("not issue comment");
        };
        assert_eq!((job.as_deref(), members), (Some(JOB), true));
        let cli =
            Cli::try_parse_from(["dg", "pr", "review", "o/r", "3", "--comment", "--job", JOB])
                .unwrap();
        let Command::Pr(PrCommand::Review(a)) = cli.command else {
            panic!("not pr review");
        };
        assert_eq!(a.job.as_deref(), Some(JOB));
        // a human's comment is unchanged: no request
        let cli = Cli::try_parse_from(["dg", "pr", "comment", "o/r", "3", "--body", "hi"]).unwrap();
        let Command::Pr(PrCommand::Comment(a)) = cli.command else {
            panic!("not pr comment");
        };
        assert!(a.job.is_none());
    }

    /// `dg search`: flags after the query are flags, and a leading negation goes after `--`.
    #[test]
    fn search_takes_flags_after_the_query() {
        let cli =
            Cli::try_parse_from(["dg", "search", "prs", "o/r", "is:merged", "-L", "5"]).unwrap();
        let Command::Search(SearchCommand::Prs(a)) = cli.command else {
            panic!("not search prs");
        };
        assert_eq!((a.query, a.limit), (vec!["is:merged".to_string()], 5));
        let cli = Cli::try_parse_from([
            "dg",
            "search",
            "issues",
            "o/r",
            "--",
            "-label:wontfix",
            "bug",
        ])
        .unwrap();
        let Command::Search(SearchCommand::Issues(a)) = cli.command else {
            panic!("not search issues");
        };
        assert_eq!(a.query, ["-label:wontfix", "bug"]);
    }

    /// QW2-086: an empty list names its state filter ("no open pull requests"), as `gh` does.
    #[test]
    fn an_empty_list_names_its_state() {
        assert_eq!(
            StateArg::Open.empty("pull requests"),
            "no open pull requests"
        );
        assert_eq!(StateArg::Closed.empty("issues"), "no closed issues");
        assert_eq!(StateArg::All.empty("issues"), "no issues");
    }

    /// QW2-086: `dg ci status` takes the commit as `dg ci report` does (`--sha`), or as the
    /// positional it always took; never both.
    #[test]
    fn ci_status_takes_the_sha_either_way() {
        let sha = "ab".repeat(20);
        for args in [
            vec!["dg", "ci", "status", "o/r", sha.as_str()],
            vec!["dg", "ci", "status", "o/r", "--sha", sha.as_str()],
            vec!["dg", "ci", "status", "o/r", "--head", sha.as_str()],
        ] {
            let cli = Cli::try_parse_from(&args).unwrap_or_else(|e| panic!("{args:?}: {e}"));
            let Command::Ci(ci::CiCommand::Status {
                sha: pos, sha_flag, ..
            }) = cli.command
            else {
                panic!("{args:?}: not ci status");
            };
            assert_eq!(pos.or(sha_flag).as_deref(), Some(sha.as_str()), "{args:?}");
        }
        // QW3-026: no commit is the clone's HEAD (resolved when it runs).
        assert!(Cli::try_parse_from(["dg", "ci", "status", "o/r"]).is_ok());
        assert!(Cli::try_parse_from(["dg", "ci", "status", "o/r", &sha, "--sha", &sha]).is_err());
    }

    /// QW-082 / QW-081: a clap usage error is E201 with its whole message as the cause (the
    /// missing argument's name included), and the usage block kept for after the error block.
    #[test]
    fn a_usage_error_is_e201_with_the_whole_message() {
        let e = Cli::try_parse_from(["dg", "issue", "list"]).unwrap_err();
        let (u, usage) = usage_error(&e.to_string());
        assert_eq!((u.code, u.exit_code()), ("E201", 2));
        let cause = u.cause.unwrap();
        assert!(
            cause.contains("not provided") && cause.contains("<REPO>"),
            "{cause}"
        );
        assert!(!cause.starts_with("error:"), "{cause}");
        assert!(usage.starts_with("Usage: dg issue list"), "{usage}");
        assert!(!usage.contains("For more information"), "{usage}");
    }

    /// A command run without its arguments says which are missing, and how to name a repository
    /// outside a clone.
    #[test]
    fn missing_arguments_say_what_to_add() {
        let of = |m: &[&str], command: &str, from_clone: bool| {
            let m: Vec<String> = m.iter().map(ToString::to_string).collect();
            missing_arguments(&m, command, from_clone)
        };
        let u = of(&["--body <BODY>"], "dg issue comment", true).unwrap();
        assert_eq!((u.code, u.exit_code()), ("E201", 2));
        assert_eq!(u.message, "missing --body <BODY>");
        assert_eq!(u.fix, ["see `dg issue comment --help`"]);
        let u = of(&["<REPO>", "<NUMBER>"], "dg pr view", true).unwrap();
        assert_eq!(u.message, "which repository?");
        assert!(u.fix[0].contains("`dg pr view <owner>/<name>`"), "{u:?}");
        assert!(u.note.as_deref().unwrap().contains("<NUMBER>"), "{u:?}");
        assert!(of(&["<REPO>"], "dg repo clone", false)
            .unwrap()
            .cause
            .is_none());
        assert!(of(&[], "dg issue list", true).is_none());
    }

    /// The first steps name commands that exist, and what a newcomer types first is pointed on.
    #[test]
    fn the_first_steps_and_the_guesses_name_real_commands() {
        let root = Cli::command();
        let exists = |line: &str| {
            let mut cmd = &root;
            for word in line.split_whitespace().skip(1) {
                if word.starts_with(['<', '-', '[', '"']) {
                    break;
                }
                match cmd.find_subcommand(word) {
                    Some(sub) => cmd = sub,
                    None => return !cmd.has_subcommands(),
                }
            }
            true
        };
        for line in START
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with("dg "))
        {
            assert!(exists(line), "{line}");
        }
        for word in [
            "login", "clone", "fork", "create", "status", "whoami", "prs", "issues",
        ] {
            let args: Vec<std::ffi::OsString> = ["dg", word].map(Into::into).to_vec();
            let tip = infer::command_tip(&args, word).unwrap_or_else(|| panic!("{word}"));
            for named in tip
                .split('`')
                .skip(1)
                .step_by(2)
                .filter(|c| c.starts_with("dg "))
            {
                assert!(exists(named), "{word}: {named}");
            }
        }
        assert_eq!(
            infer::command_tip(&["dg".into(), "zzz".into()], "zzz"),
            None
        );
        let given = |line: &str| {
            let args: Vec<std::ffi::OsString> = line.split(' ').map(Into::into).collect();
            infer::number_for_repo(&args)
        };
        assert!(given("dg issue view 3"));
        assert!(!given("dg issue view o/r") && !given("dg issue view"));
        assert!(!given("dg issue view -R 2026") && !given("dg issue view --repo=2026"));
    }

    /// QW3-069: a non-number where an issue or PR number goes says so.
    #[test]
    fn a_bad_number_is_named_as_one() {
        let e = Cli::try_parse_from(["dg", "issue", "view", "o/r", "abc"]).unwrap_err();
        let (u, _) = usage_error(&e.to_string());
        assert_eq!(u.code, "E201");
        assert_eq!(u.message, "\"abc\" is not an issue or PR number");
        assert!(u.fix[0].contains("dg issue view 3"), "{u:?}");
    }

    /// QW3-069: gh's argument shapes: `--state merged`, `repo list <owner>`, and
    /// `release download -O/-o/-D/--dir`.
    #[test]
    fn gh_shaped_arguments_parse() {
        let cli = Cli::parse_from(["dg", "pr", "list", "o/r", "--state", "merged"]);
        assert!(matches!(
            cli.command,
            Command::Pr(PrCommand::List(ref a)) if a.state == PrStateArg::Merged
        ));
        let cli = Cli::parse_from(["dg", "pr", "list", "o/r", "--include-hidden"]);
        assert!(matches!(
            cli.command,
            Command::Pr(PrCommand::List(ref a)) if a.include_hidden
        ));
        let cli = Cli::parse_from(["dg", "issue", "list", "o/r", "--include-hidden"]);
        assert!(
            matches!(cli.command, Command::Issue(IssueCommand::List(ref a)) if a.include_hidden)
        );
        assert!(PrStateArg::Merged.matches(false, true));
        assert!(!PrStateArg::Merged.matches(false, false));
        assert!(PrStateArg::Closed.matches(false, true));
        assert_eq!(
            PrStateArg::Merged.empty("pull requests"),
            "no merged pull requests"
        );
        let cli = Cli::parse_from(["dg", "repo", "list", "alice"]);
        assert!(matches!(
            cli.command,
            Command::Repo(RepoCommand::List { ref owner_arg, owner: None }) if owner_arg.as_deref() == Some("alice")
        ));
        assert!(Cli::try_parse_from(["dg", "repo", "list", "alice", "--owner", "bob"]).is_err());
        for flag in ["-o", "-O", "--output"] {
            let cli = Cli::parse_from(["dg", "release", "download", "o/r", "v1", flag, "out"]);
            assert!(
                matches!(
                    cli.command,
                    Command::Release(ReleaseCommand::Download { ref output, dir: None, .. })
                        if output.as_deref() == Some(std::path::Path::new("out"))
                ),
                "{flag}"
            );
        }
        for flag in ["-D", "--dir"] {
            let cli = Cli::parse_from(["dg", "release", "download", "o/r", "v1", flag, "out"]);
            assert!(
                matches!(
                    cli.command,
                    Command::Release(ReleaseCommand::Download { output: None, ref dir, .. })
                        if dir.as_deref() == Some(std::path::Path::new("out"))
                ),
                "{flag}"
            );
        }
        assert!(Cli::try_parse_from([
            "dg", "release", "download", "o/r", "v1", "-o", "a", "-D", "b"
        ])
        .is_err());
    }

    #[test]
    fn parses_issue_delete_comment() {
        let cli = Cli::parse_from([
            "dg",
            "-y",
            "issue",
            "delete-comment",
            "alice/proj",
            "CommentId1",
        ]);
        assert!(matches!(
            cli.command,
            Command::Issue(IssueCommand::DeleteComment { ref repo, ref comment_id })
                if repo == "alice/proj" && comment_id == "CommentId1"
        ));
    }

    #[test]
    fn parses_auth_balance_with_global_flags() {
        let cli = Cli::parse_from(["dg", "--json", "auth", "balance"]);
        assert!(cli.json);
        assert!(matches!(cli.command, Command::Auth(AuthCommand::Balance)));
    }

    #[test]
    fn parses_network_and_identity_globals_after_subcommand() {
        let cli = Cli::parse_from([
            "dg",
            "auth",
            "balance",
            "--network",
            "mainnet",
            "--identity",
            "/tmp/id.json",
        ]);
        assert!(matches!(cli.network, Some(NetworkArg::Mainnet)));
        assert_eq!(
            cli.identity.as_deref().unwrap().to_str().unwrap(),
            "/tmp/id.json"
        );
    }

    #[test]
    fn cost_audit_owner_does_not_collide_with_the_global_identity_file_flag() {
        // Regression test: `CostCommand::Audit` once named its "identity id to audit" field
        // `identity`, the same clap arg id as the global `--identity <FILE>` key-file
        // override. Both `Cli::try_parse_from` orders used to panic in `FromArgMatches`
        // ("Mismatch between definition and access") instead of failing gracefully or
        // parsing correctly, since `debug_assert()` does not catch a value-type mismatch on
        // a shared id. Renaming the subcommand field to `--owner` fixed it; this pins both
        // orders parsing cleanly, with each flag going to the right place.
        let cli = Cli::try_parse_from([
            "dg",
            "cost",
            "audit",
            "--owner",
            "9cBMULwtQUMtxhBkgaTKb4tJtoczd8TEQ8gmiroDWf4F",
        ])
        .expect("dg cost audit --owner <id> must parse");
        assert!(matches!(
            cli.command,
            Command::Cost(CostCommand::Audit { owner: Some(o), .. })
                if o == "9cBMULwtQUMtxhBkgaTKb4tJtoczd8TEQ8gmiroDWf4F"
        ));

        let cli = Cli::try_parse_from([
            "dg",
            "--identity",
            "/tmp/id.json",
            "cost",
            "audit",
            "--since",
            "7d",
        ])
        .expect("dg --identity <file> cost audit --since <dur> must parse");
        assert_eq!(
            cli.identity.as_deref().unwrap().to_str().unwrap(),
            "/tmp/id.json"
        );
        assert!(matches!(
            cli.command,
            Command::Cost(CostCommand::Audit { since: Some(s), .. }) if s == "7d"
        ));
    }

    #[test]
    fn parses_devnet_flags() {
        let cli = Cli::parse_from([
            "dg",
            "doctor",
            "--network",
            "devnet",
            "--devnet-name",
            "moutai",
            "--dapi-addresses",
            "10.0.0.1,10.0.0.2:2443",
        ]);
        assert!(matches!(cli.network, Some(NetworkArg::Devnet)));
        assert_eq!(cli.devnet_name.as_deref(), Some("moutai"));
        assert_eq!(
            cli.dapi_addresses.as_deref(),
            Some("10.0.0.1,10.0.0.2:2443")
        );
    }

    #[test]
    fn parses_repo_create_with_storage_and_description() {
        let cli = Cli::parse_from([
            "dg",
            "repo",
            "create",
            "my-repo",
            "--push",
            "--storage",
            "r2-main,platform",
            "--replicas",
            "1",
            "--description",
            "hello",
        ]);
        match cli.command {
            Command::Repo(RepoCommand::Create(a)) => {
                assert_eq!(a.name.as_deref(), Some("my-repo"));
                assert!(a.push);
                assert_eq!(a.opts.storage.as_deref(), Some("r2-main,platform"));
                assert_eq!(a.opts.replicas, Some(1));
                assert_eq!(a.opts.description, "hello");
                assert_eq!(a.opts.remote(), "origin");
                assert_eq!(a.opts.default_branch, None);
            }
            _ => panic!("expected repo create"),
        }
        // The name is optional (the directory's name), and so is storage.
        let cli = Cli::parse_from(["dg", "repo", "create"]);
        assert!(matches!(cli.command, Command::Repo(RepoCommand::Create(a))
            if a.name.is_none() && a.opts.storage.is_none() && !a.push));
    }

    #[test]
    fn parses_init() {
        let cli = Cli::parse_from([
            "dg",
            "init",
            "--storage",
            "minio",
            "--name",
            "proj",
            "--remote",
            "forge",
        ]);
        match cli.command {
            Command::Init(a) => {
                assert_eq!(a.name.as_deref(), Some("proj"));
                assert_eq!(a.opts.storage.as_deref(), Some("minio"));
                assert_eq!(a.opts.remote(), "forge");
            }
            _ => panic!("expected init"),
        }
    }

    #[test]
    fn parses_cost_estimate_bytes() {
        let cli = Cli::parse_from(["dg", "cost", "estimate", "--bytes", "1000000"]);
        match cli.command {
            Command::Cost(CostCommand::Estimate { bytes, .. }) => {
                assert_eq!(bytes, Some(1_000_000));
            }
            _ => panic!("expected cost estimate"),
        }
    }

    #[test]
    fn parses_collab_add_role() {
        let cli = Cli::parse_from([
            "dg",
            "collab",
            "add",
            "o/r",
            "member123",
            "--role",
            "maintain",
        ]);
        match cli.command {
            Command::Collab(CollabCommand::Add {
                repo, member, role, ..
            }) => {
                assert_eq!(repo, "o/r");
                assert_eq!(member, "member123");
                assert!(matches!(role, RoleArg::Maintainer));
            }
            _ => panic!("expected collab add"),
        }
    }

    #[test]
    fn parses_collab_add_member_roles() {
        let role_of = |args: &[&str]| {
            let mut argv = vec!["dg", "collab", "add", "o/r", "m"];
            argv.extend_from_slice(args);
            match Cli::parse_from(argv).command {
                Command::Collab(CollabCommand::Add { role, .. }) => role,
                _ => panic!("expected collab add"),
            }
        };
        assert_eq!(role_of(&[]), RoleArg::Writer);
        assert_eq!(role_of(&["--role", "triage"]), RoleArg::Triage);
        assert_eq!(role_of(&["--role", "reader"]), RoleArg::Reader);
        assert_eq!(role_of(&["--role", "read"]), RoleArg::Reader);
        assert_eq!(role_of(&["--role", "write"]), RoleArg::Writer);
        assert_eq!(role_of(&["--role", "writer"]), RoleArg::Writer);
        assert_eq!(role_of(&["--role", "maintainer"]), RoleArg::Maintainer);
        assert_eq!(role_of(&["--role", "maintain"]), RoleArg::Maintainer);
        assert_eq!(role_of(&["--role", "bot"]), RoleArg::Bot);
        assert_eq!(
            RoleArg::Triage.to_core(),
            forge_core::rules::v2::Role::Triage
        );
        assert_eq!(
            RoleArg::Reader.to_core(),
            forge_core::rules::v2::Role::Reader
        );
        assert!(
            Cli::try_parse_from(["dg", "collab", "add", "o/r", "m", "--role", "owner"]).is_err()
        );
    }

    #[test]
    fn cli_definition_is_consistent() {
        Cli::command().debug_assert();
    }

    #[test]
    fn version_names_commit_and_target() {
        let v = Cli::command().render_version();
        assert!(v.starts_with("dg "), "{v}");
        assert!(v.contains(env!("CARGO_PKG_VERSION")), "{v}");
        assert!(v.contains(env!("DASH_FORGE_TARGET")), "{v}");
        assert!(v.contains(env!("DASH_FORGE_GIT_SHA")), "{v}");
        // --version also names the contract set per network; a retired devnet is left out.
        let long = Cli::command().render_long_version();
        assert!(long.starts_with(&v.trim_end().to_string()), "{long}");
        let testnet = forge_core::network::deployment("testnet").unwrap().unwrap();
        let group = testnet.v2.unwrap().group;
        assert!(
            long.contains(&format!("testnet         contract group {group}")),
            "{long}"
        );
        assert!(!long.contains("devnet-moutai"), "{long}");
        assert!(!long.contains("devnet-sakura"), "{long}");
    }

    #[test]
    fn completions_generate_for_every_shell() {
        for (name, marker) in [
            ("bash", "_dg()"),
            ("zsh", "#compdef dg"),
            ("fish", "complete -c dg"),
            ("powershell", "Register-ArgumentCompleter"),
        ] {
            let cli = Cli::parse_from(["dg", "completions", name]);
            let Command::Completions { shell } = cli.command else {
                panic!("expected completions");
            };
            let mut out = Vec::new();
            print_completions(shell, &mut out);
            let script = String::from_utf8(out).unwrap();
            assert!(script.contains(marker), "{name}: missing {marker}");
            assert!(script.contains("doctor"), "{name}: subcommands missing");
            assert!(script.contains("init"), "{name}: `init` missing");
        }
        // `completion` (gh's spelling, spec §7.6) is an alias.
        let cli = Cli::parse_from(["dg", "completion", "zsh"]);
        assert!(matches!(cli.command, Command::Completions { .. }));
    }

    /// The form the helper and error fixes print must parse as intended: `--from-local`
    /// takes an optional GIT_DIR, so the repo has to come before it.
    #[test]
    fn the_printed_reseed_command_parses() {
        let id = "8hJmcHWTsdvkHyCrk4UgjbyugDAmE7QfuCTQXpXAc7nB";
        for repo in [format!("{id}/project"), id.to_string()] {
            let cli = Cli::parse_from(["dg", "reseed", repo.as_str(), "--from-local"]);
            match cli.command {
                Command::Reseed {
                    repo: Some(r),
                    from_local: Some(dir),
                    ..
                } => {
                    assert_eq!(r, repo);
                    assert_eq!(dir, PathBuf::from(".git"));
                }
                other => panic!("unexpected parse {other:?}"),
            }
        }
    }

    #[test]
    fn backend_mode_encoding() {
        assert_eq!(Backend::Platform.mode(), 0);
        assert_eq!(Backend::Ipfs.mode(), 1);
        assert_eq!(Backend::S3.mode(), 2);
        assert_eq!(Backend::Https.mode(), 3);
        assert_eq!(Backend::Mixed.mode(), 4);
    }

    #[test]
    fn verdict_codes() {
        assert_eq!(VerdictArg::Approve.code(), 1);
        assert_eq!(VerdictArg::RequestChanges.code(), 2);
        assert_eq!(VerdictArg::Comment.code(), 3);
    }

    #[test]
    fn short_repo_flag_works_on_branch_audience_and_embargo_cancel() {
        let (cli, _) = infer::parse(
            ["dg", "branch", "audience", "fix-auth", "-R", "alice/proj"]
                .into_iter()
                .map(Into::into)
                .collect(),
            || None,
        )
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Branch {
                cmd: Some(branch::BranchCommand::Audience {
                    ref name,
                    repo: Some(ref r),
                    ..
                })
            } if name == "fix-auth" && r == "alice/proj"
        ));

        let (cli, _) = infer::parse(
            ["dg", "embargo", "cancel", "4", "-R", "alice/proj"]
                .into_iter()
                .map(Into::into)
                .collect(),
            || None,
        )
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Embargo(embargo::EmbargoCommand::Cancel {
                number: 4,
                repo: Some(ref r),
            }) if r == "alice/proj"
        ));
    }

    #[test]
    fn body_file_notes_file_and_public_flags_parse_with_conflicts() {
        let cli = Cli::try_parse_from([
            "dg",
            "issue",
            "create",
            "o/r",
            "--title",
            "t",
            "--body-file",
            "b.md",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Issue(IssueCommand::Create {
                body_file: Some(ref p),
                ..
            }) if p == std::path::Path::new("b.md")
        ));
        assert!(Cli::try_parse_from([
            "dg",
            "issue",
            "create",
            "o/r",
            "--title",
            "t",
            "--body",
            "x",
            "--body-file",
            "b.md"
        ])
        .is_err());

        let cli = Cli::try_parse_from(["dg", "issue", "comment", "o/r", "3", "--body-file", "-"])
            .unwrap();
        assert!(matches!(
            cli.command,
            Command::Issue(IssueCommand::Comment {
                body: None,
                body_file: Some(ref p),
                ..
            }) if p == std::path::Path::new("-")
        ));
        assert!(Cli::try_parse_from(["dg", "issue", "comment", "o/r", "3"]).is_err());
        assert!(Cli::try_parse_from([
            "dg",
            "issue",
            "comment",
            "o/r",
            "3",
            "--body",
            "x",
            "--body-file",
            "c.md"
        ])
        .is_err());

        let cli =
            Cli::try_parse_from(["dg", "pr", "create", "o/r", "--body-file", "p.md"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Pr(PrCommand::Create(ref a)) if a.body_file.as_deref() == Some(std::path::Path::new("p.md"))
        ));
        assert!(Cli::try_parse_from([
            "dg",
            "pr",
            "create",
            "o/r",
            "--body",
            "x",
            "--body-file",
            "p.md"
        ])
        .is_err());

        let cli = Cli::try_parse_from([
            "dg",
            "release",
            "create",
            "o/r",
            "--tag",
            "v1.0",
            "--notes-file",
            "n.md",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Release(ReleaseCommand::Create(ref a)) if a.notes_file.as_deref() == Some(std::path::Path::new("n.md"))
        ));
        assert!(Cli::try_parse_from([
            "dg",
            "release",
            "create",
            "o/r",
            "--tag",
            "v1.0",
            "--notes",
            "x",
            "--notes-file",
            "n.md",
        ])
        .is_err());
    }

    #[test]
    fn public_flag_parses_and_conflicts_with_private() {
        let cli = Cli::try_parse_from(["dg", "repo", "create", "demo", "--public"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Repo(RepoCommand::Create(ref a)) if a.opts.public && !a.opts.private
        ));
        let cli = Cli::try_parse_from(["dg", "init", "--public"]).unwrap();
        assert!(matches!(cli.command, Command::Init(ref a) if a.opts.public && !a.opts.private));
        assert!(
            Cli::try_parse_from(["dg", "repo", "create", "demo", "--public", "--private"]).is_err()
        );
        assert!(Cli::try_parse_from(["dg", "init", "--public", "--private"]).is_err());
    }

    #[test]
    fn pr_list_filter_pagination_and_sort_flags_parse() {
        let cli = Cli::try_parse_from([
            "dg",
            "pr",
            "list",
            "o/r",
            "--author",
            "@alice",
            "--label",
            "bug",
            "--label",
            "urgent",
            "--assignee",
            "me",
            "--base",
            "main",
            "--head",
            "feat",
            "--draft",
            "--page",
            "2",
            "--sort",
            "oldest",
        ])
        .unwrap();
        let Command::Pr(PrCommand::List(a)) = cli.command else {
            panic!("not pr list");
        };
        assert_eq!(a.author.as_deref(), Some("@alice"));
        assert_eq!(a.labels, vec!["bug", "urgent"]);
        assert_eq!(a.assignee.as_deref(), Some("me"));
        assert_eq!(a.base.as_deref(), Some("main"));
        assert_eq!(a.head.as_deref(), Some("feat"));
        assert_eq!(a.draft, Some(true));
        assert_eq!(a.page, 2);
        assert_eq!(a.sort, PrSortArg::Oldest);

        let cli = Cli::try_parse_from(["dg", "pr", "list", "o/r", "--draft=false"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Pr(PrCommand::List(ref a)) if a.draft == Some(false)
        ));
    }
}
