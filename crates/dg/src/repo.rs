//! `dg repo` — repository lifecycle: create / fork / view / list / star / backend set
//! (+ clone). `create` (and `dg init`) live in [`crate::publish`].
//!
//! New repositories are forge-v2: a `repo` document plus the owner's `maintainer`
//! membership and an initial `config` in the network's shared forge-core contract, written
//! by one resumable session (`forge_core::create`). A fork is the same plus `forkOf`, the
//! parent's packs recorded by reference and its refs copied (`forge_core::fork`).
//! Repositories cannot be deleted.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::Stdio;

use anyhow::{Context, Result};
use serde_json::json;

use forge_core::create::{default_journal_dir, CreateRepoOpts};
use forge_core::members::MemberReader;
use forge_core::repo::RepoService;
use forge_core::resolve::{list_owned, repo_description, repo_fork_defaults, repo_slug};
use forge_core::user_error::{codes, UserError};

use crate::common::{resolve, Reader, RepoRef, Session};
use crate::context::Ctx;
use crate::fmt::{cost_json, cost_line, REPO_CREATE_ESTIMATE_CREDITS};
use crate::git;
use crate::publish::Report;
use crate::storage_wizard::shell_word;

pub use crate::publish::init;
use crate::web_url::Link;
use crate::{RepoBackendCommand, RepoCommand};
use forge_core::rules::v2::Visibility;

/// How often, and how far apart, `dg repo star/unstar` re-reads the count after a write that
/// landed, until a node that has the write answers.
const STAR_VISIBLE_ATTEMPTS: usize = 8;
const STAR_VISIBLE_DELAY: std::time::Duration = std::time::Duration::from_millis(1500);

/// Dispatch a `repo` subcommand.
pub async fn run(ctx: &Ctx, cmd: &RepoCommand) -> Result<()> {
    match cmd {
        RepoCommand::Create(args) => crate::publish::create(ctx, args).await,
        RepoCommand::Clone { repo, dir } => clone(ctx, repo, dir.as_deref()).await,
        RepoCommand::Fork {
            repo,
            name,
            default_branch_only,
            pin,
            storage,
            no_copy,
        } => {
            Box::pin(fork(
                ctx,
                repo,
                name.as_deref(),
                *default_branch_only,
                *pin,
                storage.as_deref(),
                *no_copy,
            ))
            .await
        }
        RepoCommand::Pin(args) => crate::repo_pin::pin(ctx, args).await,
        RepoCommand::Unpin { repo } => crate::repo_pin::unpin(ctx, repo).await,
        RepoCommand::Sync {
            repo,
            branch,
            storage,
            no_copy,
        } => {
            crate::repo_sync::sync(ctx, repo, branch.as_deref(), storage.as_deref(), *no_copy).await
        }
        RepoCommand::Reindex {
            repo,
            profile,
            git_dir,
        } => crate::maint::reindex(ctx, repo, profile.as_deref(), git_dir.as_deref()).await,
        RepoCommand::Star { repo, no_trending } => star(ctx, repo, true, !no_trending).await,
        RepoCommand::Unstar { repo } => star(ctx, repo, false, false).await,
        RepoCommand::Watch { repo } => watch(ctx, repo, true).await,
        RepoCommand::Unwatch { repo } => watch(ctx, repo, false).await,
        RepoCommand::Topic { repo, add, remove } => topic(ctx, repo, add, remove).await,
        RepoCommand::View {
            repo,
            skip_security_policy,
        } => Box::pin(view(ctx, repo, *skip_security_policy)).await,
        RepoCommand::Activity {
            repo,
            ref_name,
            tag,
        } => crate::ref_activity::activity(ctx, repo, ref_name, *tag).await,
        RepoCommand::List { owner_arg, owner } => {
            list(ctx, owner_arg.as_deref().or(owner.as_deref())).await
        }
        RepoCommand::Backend(RepoBackendCommand::Set { repo, mode }) => {
            backend_set(ctx, repo, mode.mode(), mode.label()).await
        }
        RepoCommand::Keys(cmd) => Box::pin(crate::keys::run(ctx, cmd)).await,
        RepoCommand::Members(cmd) => Box::pin(crate::keys::run_members(ctx, cmd)).await,
        RepoCommand::MakePublic(a) => Box::pin(crate::repo_make_public::run(ctx, a)).await,
        RepoCommand::Edit(args) => crate::repo_settings::edit(ctx, args).await,
        RepoCommand::Protect(cmd) => crate::repo_settings::protect(ctx, cmd).await,
        RepoCommand::Policy(cmd) => crate::repo_settings::policy(ctx, cmd).await,
        RepoCommand::Archive { repo } => crate::repo_settings::archive(ctx, repo, true).await,
        RepoCommand::Unarchive { repo } => crate::repo_settings::archive(ctx, repo, false).await,
        RepoCommand::Ban { repo, who, reason } => {
            crate::bans::ban(ctx, repo, who, reason.as_deref()).await
        }
        RepoCommand::Unban { repo, who } => crate::bans::unban(ctx, repo, who).await,
        RepoCommand::Bans { repo } => crate::bans::list(ctx, repo).await,
    }
}

/// A link that pins a repository's id was copied from that repository's page. Its `owner/name`
/// may name another by now (a username can move), which must not be cloned in its place.
async fn same_repo_as_the_page(ctx: &Ctx, repo: &str, repo_ref: &RepoRef, id: &str) -> Result<()> {
    let client = ctx.connect().await?;
    let named = crate::common::resolve_for(&client, None, repo_ref).await?;
    if named.repo_id == id {
        return Ok(());
    }
    Err(UserError::new(
        codes::INVALID_REPO_REF,
        "this link is to another repository than its name",
    )
    .cause(format!(
        "`{repo}` is the repository {} now, and the link is to {id}",
        named.repo_id
    ))
    .fix(format!(
        "to clone the one the link is to: `git clone -c dash.network={} dash://{id}`",
        ctx.network_label()
    ))
    .fix(format!(
        "to clone the other: `dg repo clone {repo} --network {}`",
        ctx.network_label()
    ))
    .note("nothing was cloned")
    .into())
}

fn clone_dest_taken(ctx: &Ctx, dest: &Path, repo: &str, link: &Link) -> anyhow::Error {
    // The link named the network; its `owner/name` alone does not.
    let network = match link {
        Link::Repo(_) => format!(" --network {}", ctx.network_label()),
        Link::No | Link::NoRepo | Link::Elsewhere => String::new(),
    };
    crate::errors::usage(format!(
        "{} already exists and is not an empty directory: pass another directory \
         (`dg repo clone {repo} <dir>{network}`)",
        dest.display()
    ))
}

/// `git clone dash://<owner>/<name> [<dir>]` on `dg`'s network, then pin that network in the
/// clone's git config, so `cd <dir> && git push` works in any shell (L-21). The helper does
/// the cloning; its progress and errors go to the terminal as with a plain `git clone`.
async fn clone(ctx: &Ctx, repo: &str, dir: Option<&Path>) -> Result<()> {
    // The link's network is this run's already (`Ctx::resolve`).
    let link = crate::web_url::read(repo);
    let repo = match &link {
        Link::Repo(r) => r.repo.as_str(),
        Link::No | Link::NoRepo | Link::Elsewhere => repo,
    };
    let repo_ref = RepoRef::parse(repo)?;
    let Some(owner) = &repo_ref.owner else {
        return Err(crate::errors::usage(
            "clone needs an explicit owner: `dg repo clone <owner>/<name>`",
        ));
    };
    // E702 with dg's own fix (flags) before git runs, rather than the helper's git-shaped one.
    ctx.target.require_v2()?;
    if let Link::Repo(crate::web_url::WebRepo { pin: Some(id), .. }) = &link {
        same_repo_as_the_page(ctx, repo, &repo_ref, id).await?;
    }
    let url = format!("dash://{owner}/{}", repo_ref.name);
    let dest = dir.unwrap_or_else(|| Path::new(clone_dir_name(&repo_ref.name)));
    // git refuses a non-empty destination; say so here, where --json can show it.
    if !clone_dest_usable(dest) {
        return Err(clone_dest_taken(ctx, dest, repo, &link));
    }
    if !helper_installed() {
        return Err(helper_missing(format!("could not clone {url}")).into());
    }
    let (_report_dir, report) = Report::new()?;
    let mut cmd = crate::git::dash_env(ctx).git_command()?;
    // an empty clone is put on the repository's branch below: git's own advice about naming
    // it would only add noise
    cmd.args(["-c", "advice.defaultBranchName=false"])
        .args(["clone", "--"])
        .arg(&url)
        .arg(dest)
        .envs(report.env())
        .stdin(Stdio::null());
    // Under --json git's own words (`fatal: …`) are captured for the cause; otherwise they
    // go to the terminal as with a plain `git clone`.
    let (status, stderr) = if ctx.json {
        let out = cmd
            .stdout(Stdio::null())
            .output()
            .context("running git clone")?;
        (
            out.status,
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    } else {
        (cmd.status().context("running git clone")?, String::new())
    };
    if !status.success() {
        let (code, cause) = Report::helper_error(&report.events(), ctx.json).unwrap_or_else(|| {
            let git_said = last_fatal_line(&stderr)
                .map_or_else(|| format!("git clone exited with {status}"), str::to_string);
            (codes::UNEXPECTED, git_said)
        });
        let mut error = UserError::new(code, format!("could not clone {url}"))
            .cause(cause)
            .fix("fix what the clone reported, then run the same command again");
        if code == codes::NOT_FOUND && ctx.network_is_default {
            error = error.fix("if you meant testnet, run this command with `--network testnet`");
        }
        return Err(error.into());
    }
    let pinned = crate::git::pin_network(ctx, dest).map_err(|e| {
        UserError::new(
            codes::GIT_REPO,
            format!(
                "cloned into {}, but recording the network failed",
                dest.display()
            ),
        )
        .cause(format!("{e:#}"))
        .fix(format!(
            "in {}: `{}`",
            dest.display(),
            ctx.network().git_config_command("")
        ))
    })?;
    let first_branch = empty_clone_branch(ctx, repo, dest).await;
    let (shown, network) = (dest.display(), ctx.network_label());
    ctx.emit(
        json!({
            "remoteUrl": url,
            "directory": shown.to_string(),
            "network": network,
            "gitConfig": pinned,
            "empty": first_branch.is_some(),
        }),
        || {
            println!("✓ cloned {url} into {shown} ({network})");
            if !pinned.is_empty() {
                println!(
                    "✓ git config {} (so `git push` there uses {network})",
                    pinned.join(", ")
                );
            }
            println!("{}", clone_next(&shown.to_string(), first_branch.as_ref()));
        },
    );
    Ok(())
}

/// The branch an empty clone starts on.
struct FirstBranch {
    name: String,
    /// The repository's own default branch could not be read.
    assumed: bool,
}

/// The last line of a clone: where to go, and for an empty repository how to fill it.
fn clone_next(dir: &str, first_branch: Option<&FirstBranch>) -> String {
    let Some(first) = first_branch else {
        return format!("next: cd {}", shell_word(dir));
    };
    let branch = shell_word(&first.name);
    let assumed = if first.assumed {
        format!("; {branch} is a guess, as its default branch could not be read")
    } else {
        String::new()
    };
    format!(
        "next: cd {}, commit something, then `git push -u origin {branch}` (no commits here yet{assumed})",
        shell_word(dir)
    )
}

/// The branch to start on in the clone at `dest` when nothing was cloned (a repository with only
/// tags is not empty); `None` when something was.
async fn empty_clone_branch(ctx: &Ctx, repo: &str, dest: &Path) -> Option<FirstBranch> {
    if nothing_cloned(dest) {
        Some(start_on_default_branch(ctx, repo, dest).await)
    } else {
        None
    }
}

fn nothing_cloned(dest: &Path) -> bool {
    crate::git::git(dest, &["for-each-ref", "--count=1"], &[]).is_ok_and(|refs| refs.is_empty())
}

/// Put the empty clone at `dest` on the repository's default branch, so the first push lands
/// there rather than on whatever branch this computer's git starts with. Returns the branch the
/// clone is on. The clone stands as git made it when the branch cannot be read.
async fn start_on_default_branch(ctx: &Ctx, repo: &str, dest: &Path) -> FirstBranch {
    let current = || crate::git::current_branch(dest).unwrap_or_else(|| "HEAD".to_string());
    let made = current();
    let Ok(reader) = crate::common::Reader::open_unsealed(ctx, repo).await else {
        return FirstBranch {
            name: made,
            assumed: true,
        };
    };
    // a private repository's branch is sealed: its usual name, with no second passphrase prompt
    let read = reader
        .service()
        .read_default_branch(&reader.repo)
        .await
        .ok()
        .flatten();
    let wanted = read.as_deref().unwrap_or(forge_core::repo::DEFAULT_BRANCH);
    let _ = use_first_branch(dest, &made, wanted);
    let name = current();
    FirstBranch {
        assumed: read.as_ref() != Some(&name),
        name,
    }
}

/// Move a clone with no commits from branch `made` to `wanted`, tracking origin's.
fn use_first_branch(dest: &Path, made: &str, wanted: &str) -> Result<()> {
    let full = format!("refs/heads/{wanted}");
    if !forge_core::rules::is_legal_branch_name(wanted)
        || !forge_core::rules::is_git_ref_name(&full)
    {
        anyhow::bail!("{wanted:?} is not a branch name git can use");
    }
    if made == wanted {
        return Ok(());
    }
    let git = |args: &[&str]| crate::git::git(dest, args, &[]);
    git(&["symbolic-ref", "HEAD", &full])?;
    git(&[
        "config",
        "--local",
        &format!("branch.{wanted}.remote"),
        "origin",
    ])?;
    git(&[
        "config",
        "--local",
        &format!("branch.{wanted}.merge"),
        &full,
    ])?;
    // git tracked the branch it made up; absent on older versions
    let _ = git(&[
        "config",
        "--local",
        "--remove-section",
        &format!("branch.{made}"),
    ]);
    Ok(())
}

/// Whether `git clone` can use `dest`: it does not exist, or is an empty directory.
fn clone_dest_usable(dest: &Path) -> bool {
    match std::fs::read_dir(dest) {
        Ok(mut entries) => entries.next().is_none(),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// git's last `fatal: …` line in `stderr`, without the prefix.
fn last_fatal_line(stderr: &str) -> Option<&str> {
    stderr
        .lines()
        .rev()
        .find_map(|l| l.trim().strip_prefix("fatal: "))
}

/// The directory `git clone` would make for a repository called `name` (its name without a
/// trailing `.git`, which `RepoRef` keeps and the helper strips).
fn clone_dir_name(name: &str) -> &str {
    name.strip_suffix(".git")
        .filter(|n| !n.is_empty())
        .unwrap_or(name)
}

/// Fork `repo`: a new forge-v2 repository with `forkOf` = the parent, the parent's packs
/// copied to the forker's own storage when they have some (listed first, the parent's copies
/// after them) or else recorded by reference (external URIs as they are; Platform chunks by a
/// locator into the parent's scope), and the parent's branches and tags copied (its default
/// branch alone with `default_branch_only`). Resumable.
#[allow(
    clippy::too_many_arguments,
    clippy::fn_params_excessive_bools,
    clippy::too_many_lines
)]
async fn fork(
    ctx: &Ctx,
    repo: &str,
    name: Option<&str>,
    default_branch_only: bool,
    pin: bool,
    storage: Option<&str>,
    no_copy: bool,
) -> Result<()> {
    let copy_to = crate::repo_pin::fork_storage(storage, no_copy)?;
    let Session {
        client,
        bridge,
        identity,
        repo: parent,
    } = Session::open(ctx, repo).await?;
    let slug = repo_slug(name.unwrap_or(parent.name()))?;
    if parent.owner_id() == identity.id() && slug == parent.name() {
        return Err(crate::errors::usage(format!(
            "{} is yours already; pass --name <new name> to fork it under another name",
            parent.display()
        )));
    }
    // Refused before any read a private parent would need its keys for.
    parent.require_public("forking")?;
    let price = ctx.fiat_price();
    let svc = RepoService::new(&client, &identity, &bridge);
    let (parent_packs, default_branch, doc_defaults) = tokio::join!(
        Box::pin(svc.read_pack_manifests(&parent)),
        Box::pin(svc.read_default_branch(&parent)),
        Box::pin(repo_fork_defaults(&client, &parent))
    );
    let parent_packs = parent_packs.context("reading the parent's packs")?;
    // a parent made public: its sealed packs are never recorded in the fork
    let sealed =
        forge_core::fork::sealed_parent_packs(&svc, &parent, &parent_packs, &BTreeMap::new())
            .await
            .context("checking the parent's packs")?;
    // The manifests the fork will write, with the URIs each records (each adds to its price).
    let planned: Vec<forge_core::repo::PackManifestInput> =
        forge_core::fork::plan_manifests(&parent_packs, &BTreeMap::new(), &sealed)
            .iter()
            .filter_map(|copies| {
                forge_core::fork::fork_manifest(&parent, copies)
                    .ok()
                    .flatten()
            })
            .collect();
    // A copy adds its own addresses (a public URL or gateway, and a locator or CID) to each
    // manifest that is not on Platform.
    let own_uris = if copy_to.is_some() { OWN_COPY_URIS } else { 0 };
    let manifest_uris: Vec<u64> = planned
        .iter()
        .map(|m| {
            let own = if m.storage == 1 && !m.uris.iter().any(|u| u.starts_with("platform://")) {
                own_uris
            } else {
                0
            };
            (m.uris.len() as u64 + own).min(8)
        })
        .collect();
    let packs = manifest_uris.len();
    warn_unreadable_packs(&parent, &planned);
    // As on GitHub, the fork takes the parent's default branch (QW2-013) and description
    // (QW2-062; it was "fork of <parent>", which `forkOf` already records).
    let default_branch = default_branch.context("reading the parent's default branch")?;
    let (description, doc_branch) = doc_defaults.context("reading the parent's repo document")?;
    // The newest config's branch, else the one the repo document names (as the web reads it).
    let default_branch = default_branch.filter(|b| !b.is_empty()).or(doc_branch);
    let opts = fork_opts(slug.clone(), default_branch, &description);
    // Its branches and tags (a mirror's PR heads stay the parent's, QW3-009), or the default
    // branch alone.
    let refs = forge_core::fork::plan_refs(
        &svc.read_refs(&parent)
            .await
            .context("reading the parent's refs")?,
        &[],
        default_branch_only.then_some(opts.default_branch.as_str()),
    )
    .len();
    let estimate = fork_estimate(&manifest_uris, refs as u64);
    if !ctx.json {
        let packs_line = match &copy_to {
            Some((name, _)) => format!("{} copied to {name}", crate::fmt::plural(packs, "pack")),
            None => format!("{} by reference", crate::fmt::plural(packs, "pack")),
        };
        println!(
            "Forking {} as {}/{slug} on {}\n  repo + {packs_line} + {}   {}",
            parent.display(),
            identity.id(),
            ctx.network_label(),
            crate::fmt::plural(refs, "ref"),
            cost_line(estimate, price)
        );
        if copy_to.is_none() && packs > 0 {
            println!(
                "  Files stay on {}'s storage; `--storage <profile>` keeps your own copy.",
                parent.display()
            );
        }
    }
    let copy_name = copy_to.as_ref().map(|(name, _)| name.clone());
    let copy_to = copy_to
        .map(|(name, profile)| crate::repo_pin::target(&name, &profile))
        .transpose()?;
    ctx.confirm_or_cancel(&format!("Fork {}?", parent.display()))?;
    let result = forge_core::fork::fork_repo(
        &client,
        &identity,
        &bridge,
        &parent,
        &opts,
        &default_journal_dir()?,
        default_branch_only,
        copy_to,
    )
    .await
    .context("forking the repository")?;
    if let Some(name) = copy_name {
        crate::repo_pin::record_fork_storage(
            &ctx.network_label(),
            &identity.id(),
            result.created.repo.id(),
            &name,
        )?;
    }
    let pinned = if pin && result.unreferenceable.is_empty() {
        Some(
            Box::pin(crate::ipfs_pin::pin_parent_after_fork(
                ctx,
                &parent.display(),
            ))
            .await,
        )
    } else {
        None
    };
    let label = repo.split_once('/').map_or(repo, |(owner, _)| owner);
    let in_clone =
        crate::infer::repo_from_clone() || crate::storage::dash_remote_is(&parent, label);
    report_fork(ctx, &parent, &result, price, pinned, in_clone)
}

/// QW4-062: warn, before the prompt (on stderr, JSON mode too), when some of the parent's packs
/// are recorded only where no other computer reads them: the fork records the same copies, so
/// a clone of it fails (E503) until the parent's pusher copies them to public storage.
fn warn_unreadable_packs(
    parent: &forge_core::scope::RepoRef,
    planned: &[forge_core::repo::PackManifestInput],
) {
    let (n, places) = forge_core::fork::unreadable_by_others(planned);
    if n == 0 {
        return;
    }
    eprintln!(
        "warning: {n} of {p}'s {} are recorded only at {}, which other computers don't read: a fork records the copies its parent has when it is made, so cloning this one fails (E503). Ask {p}'s maintainers to record them at a public https address first (`dg repack {p} --profile <profile>`), then fork",
        crate::fmt::plural(planned.len(), "pack"),
        if places.is_empty() {
            "no address".to_string()
        } else {
            places.join(", ")
        },
        p = parent.display()
    );
}

/// A fork's create options: the parent's default branch (`main` when it has none) and its
/// description.
fn fork_opts(slug: String, default_branch: Option<String>, description: &str) -> CreateRepoOpts {
    let base = CreateRepoOpts::public(slug);
    CreateRepoOpts {
        default_branch: default_branch
            .filter(|b| !b.is_empty())
            .unwrap_or(base.default_branch.clone()),
        // A fork of a mirror is no mirror (QW3-011): the copied description loses its marker.
        description: forge_core::fork::without_mirror_marker(description),
        ..base
    }
}

/// The addresses one copy to the forker's storage adds to a manifest, at most.
pub(crate) const OWN_COPY_URIS: u64 = 2;

/// The pre-sign quote for a fork writing one manifest per entry of `manifest_uris` (each
/// recording that many URIs) and copying `refs` refs (QW2-020: it priced each manifest and ref
/// at 20M credits and was exceeded 1.5x): the repository's three documents, its first manifest
/// and first ref update as firsts of their kind (their subtrees are created), and every later
/// one as what it is: a manifest into a repository that has one, and the first update of a new
/// ref name. The web's fork dialog prices the same writes the same way (QW4-047: pricing every
/// one as the repository's first quoted 17-36 % over the web, and over the charge). An upper
/// bound.
fn fork_estimate(manifest_uris: &[u64], refs: u64) -> u64 {
    use forge_core::cost::push_fees;
    let manifests: u64 = manifest_uris
        .iter()
        .enumerate()
        .map(|(i, uris)| {
            let base = if i == 0 {
                push_fees::MANIFEST_FIRST
            } else {
                push_fees::MANIFEST_LATER
            };
            base + uris * push_fees::URIS_PER_TARGET
        })
        .sum();
    let refs = match refs {
        0 => 0,
        n => push_fees::REF_FIRST + (n - 1) * push_fees::REF_NEW_NAME,
    };
    REPO_CREATE_ESTIMATE_CREDITS + manifests + refs
}

/// The `--json` body of a fork (an incomplete one is printed with its error).
pub(crate) fn fork_body(
    parent: &forge_core::scope::RepoRef,
    result: &forge_core::fork::ForkResult,
    price: crate::fmt::Price,
) -> serde_json::Value {
    let fork = &result.created.repo;
    let nothing_new = result.created.already_existed()
        && result.manifests_written == 0
        && result.refs_written.is_empty();
    let incomplete = !result.unreferenceable.is_empty();
    json!({
        "status": if incomplete { "incomplete" } else if nothing_new { "exists" } else { "forked" },
        "repoId": fork.id(),
        "ownerId": fork.owner_id(),
        "name": fork.name(),
        "forkOf": parent.id(),
        "parent": parent.display(),
        "remoteUrl": fork.remote_url(),
        "manifestsWritten": result.manifests_written,
        "platformPacksReferenced": result.platform_referenced,
        "manifestsExisting": result.manifests_existing,
        "unreferenceablePacks": result.unreferenceable.iter().map(hex::encode).collect::<Vec<_>>(),
        "refsWritten": result.refs_written,
        "packsCopied": result.copied,
        "cost": cost_json(result.cost_credits, price),
    })
}

/// The remote a fork made inside its parent's clone gets there.
const FORK_REMOTE: &str = "fork";

/// Add the fork at `url` to the clone at `dir` as the remote [`FORK_REMOTE`]; `None` when the
/// clone already uses that name for another address, which is left alone.
fn add_fork_remote(dir: &Path, url: &str) -> Option<&'static str> {
    let get = |key: &str| crate::git::config_get(dir, &format!("remote.{FORK_REMOTE}.{key}"));
    if let Some(taken) = get("url") {
        let pushes_there = get("pushurl").is_none_or(|p| p == url);
        return (taken == url && pushes_there).then_some(FORK_REMOTE);
    }
    crate::git::git(dir, &["remote", "add", FORK_REMOTE, url], &[])
        .ok()
        .map(|_| FORK_REMOTE)
}

/// How to propose a change from the new fork, ready to paste.
fn fork_next(parent: &str, url: &str, remote: Option<&str>) -> String {
    let (to, note, create) = match remote {
        Some(r) => (
            r,
            format!("  remote `{r}` added to this clone\n"),
            "dg pr create".to_string(),
        ),
        None => (url, String::new(), format!("dg pr create {parent}")),
    };
    format!(
        "{note}  next:    commit on a branch, then:\n             git push -u {to} <branch>\n             {create}"
    )
}

/// Print (or `--json`-emit) a finished fork; an incomplete one is E503. `in_clone`: it was made
/// in a clone of `parent`, which gets the fork as a remote.
fn report_fork(
    ctx: &Ctx,
    parent: &forge_core::scope::RepoRef,
    result: &forge_core::fork::ForkResult,
    price: crate::fmt::Price,
    pinned: Option<crate::ipfs_pin::ForkPinResult>,
    in_clone: bool,
) -> Result<()> {
    let fork = &result.created.repo;
    let incomplete = !result.unreferenceable.is_empty();
    let mut body = fork_body(parent, result, price);
    if let Some(pin) = pinned {
        body["pin"] = pin.body;
        if pin.failed {
            return Err(crate::errors::reported(
                forge_core::user_error::UserError::new(
                    forge_core::user_error::codes::PARTIAL,
                    "fork created, but its parent's files could not all be pinned",
                )
                .note(format!("the fork exists at {}", fork.remote_url()))
                .fix(format!("run dg ipfs pin {} to resume", parent.display())),
                body,
            ));
        }
    }
    if incomplete {
        // Some objects are nowhere a fork can point at: refs were not copied (they could
        // name commits the fork cannot serve). The repository exists; the user pushes.
        return Err(crate::errors::reported(
            forge_core::user_error::UserError::new(
                forge_core::user_error::codes::PACKS_UNREADABLE,
                format!(
                    "fork incomplete: {} of {} have no copy a fork can reference",
                    crate::fmt::plural(result.unreferenceable.len(), "pack"),
                    parent.display()
                ),
            )
            .cause("their only recorded copies are URLs too long for a manifest, or none at all")
            .fix(format!(
                "push your branches to {} from a full clone of the parent",
                fork.remote_url()
            ))
            .note(format!(
                "{} exists with {} recorded; no ref was copied",
                fork.display(),
                crate::fmt::plural(result.manifests_written, "pack")
            )),
            body,
        ));
    }
    let remote = in_clone
        .then(|| add_fork_remote(Path::new("."), &fork.remote_url()))
        .flatten();
    body["gitRemote"] = json!(remote);
    ctx.emit(
        body,
        || {
            println!("✓ forked {} → {}", parent.display(), fork.display());
            if result.copied > 0 {
                println!(
                    "  packs:   {} recorded, {} copied to your storage",
                    result.manifests_written, result.copied
                );
            } else {
                println!(
                    "  packs:   {} recorded ({} by reference to the parent's Platform chunks), nothing re-uploaded",
                    result.manifests_written, result.platform_referenced
                );
            }
            println!("  refs:    {} copied", result.refs_written.len());
            println!("  remote:  {}", fork.remote_url());
            println!("  cost:    {}", cost_line(result.cost_credits, price));
            println!("{}", fork_next(&parent.display(), &fork.remote_url(), remote));
        },
    );
    Ok(())
}

/// Star or unstar `repo` (forge-community `star`, `indexOnly`; unstar is the values-carrying
/// delete). A new star also writes a `starBeat` when `trending` and the config allow it, unless
/// the contract is RC2's fused star, where the star itself counts toward Trending.
async fn star(ctx: &Ctx, repo: &str, on: bool, trending: bool) -> Result<()> {
    let s = Session::open(ctx, repo).await?;
    let handle = &s.repo;
    if on {
        forge_core::collab::v2::require_public_for(handle, "starred")?;
    }
    let collab = s.collab();
    let trending = on
        && trending
        && crate::config::Config::load()
            .ok()
            .and_then(|c| c.trending)
            .unwrap_or(forge_core::collab::v2::TRENDING_DEFAULT);
    // RC2's fused star (C1): the star is the only document, and a public repository's star
    // counts toward Trending by itself, with nothing to opt out of. (Readers leave out private
    // repositories, and an owner's star only where they can tell it is in the window: on a
    // repository created inside it. Elsewhere an owner's star counts too, so the warning stands.)
    let fused = collab.fused_star(handle).await?;
    if on && fused && !trending && handle.visibility == Visibility::Public {
        eprintln!(
            "warning: on this network a star counts toward Trending by itself, so --no-trending \
             (or `trending = false`) has no effect"
        );
    }
    let name = handle.display();
    let price = ctx.fiat_price();
    ctx.confirm_or_cancel(&match (on, trending && !fused) {
        (true, true) => format!(
            "Star {name}? (two documents: the star, and one that counts it toward Trending, {}; --no-trending skips it)",
            cost_line(crate::quote::STAR + crate::quote::STAR_BEAT, price)
        ),
        (true, false) => format!("Star {name}? (one document, {})", cost_line(crate::quote::STAR, price)),
        (false, _) => unstar_question(&name, fused),
    })?;
    let before = collab.star_count(handle).await.ok();
    // A new star pays; an unstar is refunded, so only a star's spend is measured.
    let (changed, spent) = if on {
        let before = s.balance().await;
        let changed = collab.star(handle, trending).await?;
        // Only a write that landed is measured: an already-starred repo answers at once
        // (`spent_since` waits for the balance to move).
        let spent = if changed {
            Some(s.spent_since(before).await)
        } else {
            None
        };
        (changed, spent)
    } else {
        (collab.unstar(handle).await?, None)
    };
    // A read right after the write can hit a node a block behind, which still counts the old
    // star set: re-read a few times until the count has moved the way this write moved it.
    let mut count = collab.star_count(handle).await.ok();
    if let (true, Some(b)) = (changed, before) {
        let moved = |c: Option<u64>| c.is_some_and(|c| if on { c > b } else { c < b });
        for _ in 0..STAR_VISIBLE_ATTEMPTS {
            if moved(count) {
                break;
            }
            tokio::time::sleep(STAR_VISIBLE_DELAY).await;
            count = collab.star_count(handle).await.ok();
        }
    }
    // A write that landed decides the answer; only a no-op needs the (possibly lagging) read.
    let starred = if changed {
        on
    } else {
        collab.is_starred(handle).await.unwrap_or(on)
    };
    let (status, what) = match (on, changed) {
        (true, true) => ("starred", "starred"),
        (true, false) => ("already_starred", "already starred"),
        (false, true) => ("unstarred", "unstarred"),
        (false, false) => ("not_starred", "was not starred"),
    };
    ctx.emit(
        json!({
            "status": status,
            "repo": handle.display(),
            "starred": starred,
            "stars": count,
            "cost": spent.map(|c| cost_json(c, price)),
        }),
        || {
            let n = count
                .map(|c| format!(" ({})", crate::fmt::plural(c, "star")))
                .unwrap_or_default();
            let paid = spent.map_or(String::new(), |c| format!(" · {}", cost_line(c, price)));
            println!("✓ {} {what}{n}{paid}", handle.display());
        },
    );
    Ok(())
}

/// What a deleted document gives back: part of its storage fee (the deposit is spread over the
/// network's epochs, so the share falls with the document's age; ECON-02), never "refunded" whole.
const DELETE_REFUND: &str = "part of its storage fee is refunded";

/// The unstar confirmation. RC2's fused star has no `starBeat`, so no week count outlives it.
fn unstar_question(name: &str, fused: bool) -> String {
    if fused {
        format!("Unstar {name}? (one document, {DELETE_REFUND})")
    } else {
        format!("Unstar {name}? (one document, {DELETE_REFUND}; a Trending count stays until its week ends)")
    }
}

/// Watch or stop watching `repo` (forge-community `watch`, indexOnly).
async fn watch(ctx: &Ctx, repo: &str, on: bool) -> Result<()> {
    // Not a write to the repo: an archived repo can be watched, as it can be starred.
    let s = Session::open(ctx, repo).await?;
    if on {
        forge_core::collab::v2::require_public_for(&s.repo, "watched")?;
    }
    let verb = if on { "Watch" } else { "Stop watching" };
    let price = ctx.fiat_price();
    ctx.confirm_or_cancel(&format!(
        "{verb} {}? (one document, {})",
        s.repo.display(),
        if on {
            cost_line(crate::quote::WATCH, price)
        } else {
            DELETE_REFUND.to_string()
        }
    ))?;
    let collab = s.collab();
    let (changed, spent) = if on {
        let before = s.balance().await;
        let changed = collab.watch(&s.repo).await?;
        let spent = if changed {
            Some(s.spent_since(before).await)
        } else {
            None
        };
        (changed, spent)
    } else {
        (collab.unwatch(&s.repo).await?, None)
    };
    let watchers = collab.watcher_count(&s.repo).await.ok();
    let status = match (on, changed) {
        (true, true) => "watching",
        (true, false) => "already_watching",
        (false, true) => "unwatched",
        (false, false) => "not_watching",
    };
    ctx.emit(
        json!({
            "status": status,
            "repo": s.repo.display(),
            "watchers": watchers,
            "cost": spent.map(|c| cost_json(c, price)),
        }),
        || {
            let n = watchers
                .map(|c| format!(" ({c} watching)"))
                .unwrap_or_default();
            let paid = spent.map_or(String::new(), |c| format!(" · {}", cost_line(c, price)));
            println!(
                "✓ {}: {}{n}{paid}",
                s.repo.display(),
                status.replace('_', " ")
            );
        },
    );
    Ok(())
}

/// List `repo`'s topics, or add / remove some (its owner): `repo.topics` changes, and the
/// `topic` documents Explore counts follow it.
async fn topic(ctx: &Ctx, repo: &str, add: &[String], remove: &[String]) -> Result<()> {
    if add.is_empty() && remove.is_empty() {
        let r = Reader::open(ctx, repo).await?;
        let topics = r.collab().topics(&r.repo).await?;
        ctx.emit(
            json!({ "repo": r.repo.display(), "topics": topics }),
            || {
                if topics.is_empty() {
                    println!("no topics");
                }
                for t in &topics {
                    println!("{t}");
                }
            },
        );
        return Ok(());
    }
    let s = Session::open_for_write(ctx, repo, "topics not changed").await?;
    let collab = s.collab();
    let current = collab.topics(&s.repo).await?;
    let added: Vec<String> = add
        .iter()
        .filter(|t| !current.contains(t))
        .cloned()
        .collect();
    let removed: Vec<String> = remove
        .iter()
        .filter(|t| current.contains(t))
        .cloned()
        .collect();
    let mut topics: Vec<String> = current
        .iter()
        .filter(|t| !removed.contains(t))
        .cloned()
        .collect();
    for t in &added {
        if !topics.contains(t) {
            topics.push(t.clone());
        }
    }
    // The repo document's list is replaced, and each added topic writes its document (a removed
    // one's delete is refunded).
    let price = ctx.fiat_price();
    let list_bytes: usize = topics.iter().map(String::len).sum();
    let quote = crate::quote::replace(list_bytes as u64) + added.len() as u64 * crate::quote::TOPIC;
    ctx.confirm_or_cancel(&format!(
        "Change the topics of {}? (+{} / -{}: the repo document's list, and one topic document each, {}; owner only)",
        s.repo.display(),
        added.len(),
        removed.len(),
        cost_line(quote, price)
    ))?;
    // Also run when the list is unchanged: it repairs topic documents that lag the list.
    let before = s.balance().await;
    collab.set_topics(&s.repo, &topics).await?;
    let spent = s.spent_since(before).await;
    ctx.emit(
        json!({
            "repo": s.repo.display(),
            "added": added,
            "removed": removed,
            "topics": topics,
            "cost": cost_json(spent, price),
        }),
        || {
            println!(
                "✓ {}: {} · {}",
                s.repo.display(),
                if topics.is_empty() {
                    "no topics".to_string()
                } else {
                    topics.join(", ")
                },
                cost_line(spent, price)
            );
        },
    );
    Ok(())
}

/// View a repo: resolved refs, default branch, pack manifests, members.
#[allow(clippy::too_many_lines)] // one linear flow: reads, listing, security policy, report
async fn view(ctx: &Ctx, repo: &str, skip_security_policy: bool) -> Result<()> {
    let r = Reader::open(ctx, repo).await?;
    let (client, handle) = (&r.client, &r.repo);
    let svc = r.service();
    // A private repo this identity cannot read (no encryption key, not a member, …): say
    // why, rather than show an empty repo (E306 / E307 and their fixes).
    if handle.visibility == Visibility::Private {
        svc.keyring(handle).await?.require_key(handle)?;
    }
    // `archived` is `null` when the config cannot be read, not a guessed `false` (QW-081);
    // likewise `description` (`""` when the repo has none, as `repo list` has it).
    let member_reader = MemberReader::new(client);
    let (default_branch, config, description, refs, manifests, members) = tokio::join!(
        svc.read_default_branch(handle),
        svc.current_config(handle),
        repo_description(client, handle),
        svc.read_refs(handle),
        svc.read_pack_manifests(handle),
        member_reader.list(handle),
    );
    let archived = config.ok().map(|c| c.archived);
    let description = description.ok();
    let visibility = match handle.visibility {
        Visibility::Private => "private",
        Visibility::Public => "public",
    };
    let ViewListing {
        default_branch,
        refs,
        manifests,
        members,
    } = view_listing(default_branch, refs, manifests, members.map(|m| m.len()))?;

    // Sorted by name (QW4-063: in the order they were read).
    let mut refs = refs;
    refs.sort_by(|a, b| a.0.cmp(&b.0));
    let refs_json: Vec<_> = refs
        .iter()
        .map(|(name, state)| {
            json!({ "name": name, "state": serde_json::to_value(state).unwrap_or_default() })
        })
        .collect();
    // Git packs only (kind 0): browse indexes, long bodies (a members-only one is kind 70),
    // release assets and history indexes are artifacts of their own, not packs.
    let manifests: Vec<_> = manifests
        .into_iter()
        .filter(|m| m.kind == u64::from(forge_core::pack::KIND_GIT_PACK))
        .collect();
    let total_bytes: u64 = manifests.iter().map(|m| m.size_bytes).sum();
    let policy = security_policy(
        ctx,
        handle,
        default_branch.as_deref(),
        &refs,
        total_bytes,
        skip_security_policy,
    );

    ctx.emit(
        json!({
            "repoId": handle.id(),
            "ownerId": handle.owner_id(),
            "name": handle.name(),
            "description": description,
            "visibility": visibility,
            "archived": archived,
            "defaultBranch": default_branch,
            "refs": refs_json,
            "packCount": manifests.len(),
            "packBytes": total_bytes,
            "members": members,
            "securityPolicy": policy.path,
            "securityPolicyChecked": policy.checked,
            "securityPolicyNote": policy.note,
            "securityPolicyError": policy.error,
            "remoteUrl": handle.remote_url(),
        }),
        || {
            println!("{}", handle.display());
            println!("  id:             {}", handle.id());
            if let Some(d) = description.as_deref().filter(|d| !d.is_empty()) {
                println!("  description:    {}", crate::fmt::safe(d));
            }
            println!(
                "  visibility:     {visibility}{}",
                if archived == Some(true) {
                    " (archived)"
                } else {
                    ""
                }
            );
            println!(
                "  default branch: {}",
                default_branch.clone().unwrap_or_else(|| "(none)".into())
            );
            for line in ref_summary(&refs, default_branch.as_deref()) {
                println!("{line}");
            }
            println!(
                "  packs:          {} ({total_bytes} bytes)",
                manifests.len()
            );
            println!("  members:        {members}");
            if let Some(path) = &policy.path {
                println!("  Security policy: {path}");
            } else if let Some(note) = &policy.note {
                println!("  Security policy: {note}");
            }
            println!("  remote:         {}", handle.remote_url());
            if let Some(next) = &policy.next {
                println!("  next step:      {next}");
            }
        },
    );
    Ok(())
}

/// The largest repo `repo view` downloads to look for the security policy when it is not run
/// in a clone that has the default branch (the helper fetches a repo's whole packs, and the
/// policy is one line of a summary).
const SECURITY_POLICY_FETCH_MAX_BYTES: u64 = 25 * 1024 * 1024;

/// What `repo view` knows about the repo's security policy (D37).
struct PolicyLookup {
    /// The first of `SECURITY_POLICY_PATHS` that is a file on the default branch.
    path: Option<String>,
    /// Whether the default branch's files were looked at. False for a private repo (its files
    /// are not read here) and for a repo too large to download for this line.
    checked: bool,
    /// What the human output says in place of the path when `checked` is false and the viewer
    /// can do something about it.
    note: Option<String>,
    /// What to do next, for the human output, when the look failed.
    next: Option<String>,
    /// Why the look failed, as git or the helper said it (`--json` only: scripts and bug reports).
    error: Option<String>,
}

/// The security policy on the default branch: from the clone `dg` runs in when it has the
/// branch's tip, else from a scratch fetch of that branch for a repo under
/// [`SECURITY_POLICY_FETCH_MAX_BYTES`]. A failed look is a note, never a failed `repo view`.
/// Only a public repo is read: members-only content is not involved.
fn security_policy(
    ctx: &Ctx,
    handle: &forge_core::scope::RepoRef,
    default_branch: Option<&str>,
    refs: &[(String, forge_core::rules::RefState)],
    pack_bytes: u64,
    skip: bool,
) -> PolicyLookup {
    let unchecked = |note: Option<String>| PolicyLookup {
        path: None,
        checked: false,
        note,
        next: None,
        error: None,
    };
    if skip || handle.visibility == Visibility::Private {
        return unchecked(None);
    }
    // An empty repo (no default branch, or no tip yet) has no policy to find.
    let default_ref = default_branch.map(crate::git::full_ref);
    let tip = default_ref.as_ref().and_then(|d| {
        refs.iter()
            .find(|(name, _)| name == d)
            .and_then(|(_, state)| forge_core::rules::tip_of(state))
    });
    let (Some(default_ref), Some(tip)) = (default_ref, tip) else {
        return PolicyLookup {
            path: None,
            checked: true,
            note: None,
            next: None,
            error: None,
        };
    };
    // Read from Platform, but handed to git as an argument: only an object id goes through.
    if !git::is_oid(&tip) {
        return unchecked(None);
    }
    let found = std::env::current_dir()
        .ok()
        .filter(|cwd| git::has_object(cwd, &tip))
        .map(|cwd| security_policy_in(&cwd, &tip));
    let found = match found {
        Some(found) => found,
        None if pack_bytes > SECURITY_POLICY_FETCH_MAX_BYTES => {
            return unchecked(Some(format!(
                "not checked (this repo is {} MiB; run this in a clone of it to see it)",
                pack_bytes.div_ceil(1024 * 1024)
            )));
        }
        None if !helper_installed() => {
            return lookup_failed(
                handle,
                true,
                "git-remote-dash was not found on PATH or in git's exec-path".into(),
            );
        }
        None => security_policy_fetched(ctx, handle, &default_ref, &tip),
    };
    match found {
        Ok(path) => PolicyLookup {
            path: path.map(str::to_string),
            checked: true,
            note: None,
            next: None,
            error: None,
        },
        Err(e) => lookup_failed(handle, false, format!("{e:#}")),
    }
}

/// A security policy look that failed, in plain words (the raw `error` stays for `--json`):
/// without the helper git can't read a `dash://` URL at all, so installing it is the next step.
fn lookup_failed(
    handle: &forge_core::scope::RepoRef,
    helper_missing: bool,
    error: String,
) -> PolicyLookup {
    let repo = handle.display();
    let (note, next) = if helper_missing {
        (
            "not checked (git-remote-dash isn't installed, so git can't read dash:// URLs)",
            format!("install git-remote-dash next to dg (docs/INSTALL.md; `dg doctor` checks it), then `dg repo clone {repo}`"),
        )
    } else {
        (
            "not checked (the default branch couldn't be fetched)",
            format!("`dg repo clone {repo}`, then run `dg repo view` in the clone"),
        )
    };
    PolicyLookup {
        path: None,
        checked: false,
        note: Some(note.to_string()),
        next: Some(next),
        error: Some(error),
    }
}

/// E206 before git runs: without the helper, git only says "'remote-dash' is not a git command".
pub(crate) fn helper_missing(headline: String) -> UserError {
    UserError::new(codes::GIT_REPO, headline)
        .cause("git-remote-dash is not installed: git runs it for dash:// URLs, and it is not on PATH or in git's exec-path")
        .fix("install git-remote-dash next to dg and put its directory on PATH (docs/INSTALL.md); `dg doctor` checks it")
        .note("nothing was written")
}

/// Whether git can run `git-remote-dash` for a `dash://` URL: it looks on PATH and in its
/// exec-path.
pub(crate) fn helper_installed() -> bool {
    let name = format!("git-remote-dash{}", std::env::consts::EXE_SUFFIX);
    let mut dirs: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Ok(exec) = git::git(Path::new("."), &["--exec-path"], &[]) {
        dirs.push(exec.into());
    }
    dirs.iter().any(|d| d.join(&name).is_file())
}

/// [`security_policy_in`] over a scratch fetch of `default_ref`.
fn security_policy_fetched(
    ctx: &Ctx,
    handle: &forge_core::scope::RepoRef,
    default_ref: &str,
    tip: &str,
) -> Result<Option<&'static str>> {
    // The default branch is a repo setting anyone may have written: only a plain branch is
    // handed to git as a refspec.
    if !git::is_plain_branch_ref(default_ref) {
        anyhow::bail!("the default branch {default_ref:?} is not a plain branch");
    }
    if !ctx.json {
        eprintln!("Fetching the default branch to look for a security policy…");
    }
    let scratch = crate::pr::scratch_repo()?;
    // A public repo's fetch needs no key.
    crate::pr::fetch_base(scratch.path(), handle, default_ref, &git::dash_env(ctx))?;
    security_policy_in(scratch.path(), tip)
}

/// The first of `SECURITY_POLICY_PATHS` that is a regular file at `commit` in `dir`.
fn security_policy_in(dir: &Path, commit: &str) -> Result<Option<&'static str>> {
    use forge_core::rules::security_policy::{security_policy_path, SECURITY_POLICY_PATHS};
    let mut args = vec!["ls-tree", "--full-tree", "-z", commit, "--"];
    args.extend(SECURITY_POLICY_PATHS);
    let listing = git::git_bytes(dir, &args)?;
    let listing = String::from_utf8_lossy(&listing);
    // `<mode> <type> <oid>\t<path>` per entry; a regular file only (git's `S_IFREG`), so a
    // symlink, a directory or a submodule named SECURITY.md is no policy.
    let files: BTreeSet<&str> = listing
        .split('\0')
        .filter_map(|entry| {
            let (meta, path) = entry.split_once('\t')?;
            let mut fields = meta.split(' ');
            let (mode, kind) = (fields.next()?, fields.next()?);
            (mode.starts_with("100") && kind == "blob").then_some(path)
        })
        .collect();
    Ok(security_policy_path(|p| files.contains(p)))
}

/// How many branches and tags `repo view` lists by name before it counts the rest.
const VIEW_REFS_SHOWN: usize = 10;

/// `repo view`'s refs (QW4-063: every ref, unsorted, 606 lines for dashpay/dash): the
/// branches, the default one first and the rest by short name (`compare_ref_names`), and the
/// tags in tag-list order (`tag_name_order`: plain versions, then each prefixed line, highest
/// first), as the web's ref switcher and branches/tags pages order them, each up to
/// [`VIEW_REFS_SHOWN`] with the rest counted; other refs (a mirror's PR heads) only counted. A diverged ref is always listed, wherever it falls: it is the one
/// that needs action. `--json` lists every ref.
fn ref_summary(
    refs: &[(String, forge_core::rules::RefState)],
    default_branch: Option<&str>,
) -> Vec<String> {
    use forge_core::collab::v2::{compare_ref_names, tag_name_order};
    use forge_core::rules::RefState;
    type Ref = (String, RefState);
    let diverged = |r: &&Ref| matches!(r.1, RefState::Diverged { .. });
    let short = |n: &str, prefix: &str| n.strip_prefix(prefix).unwrap_or(n).to_string();
    let default_ref = default_branch.map(crate::git::full_ref);
    let mut branches: Vec<&Ref> = refs
        .iter()
        .filter(|(n, _)| n.starts_with("refs/heads/"))
        .collect();
    branches.sort_by(|a, b| {
        (Some(&a.0) != default_ref.as_ref())
            .cmp(&(Some(&b.0) != default_ref.as_ref()))
            .then_with(|| {
                compare_ref_names(&short(&a.0, "refs/heads/"), &short(&b.0, "refs/heads/"))
            })
    });
    let mut tags: Vec<&Ref> = refs
        .iter()
        .filter(|(n, _)| n.starts_with("refs/tags/"))
        .collect();
    tags.sort_by(|a, b| tag_name_order(&short(&a.0, "refs/tags/"), &short(&b.0, "refs/tags/")));
    let others: Vec<&Ref> = refs
        .iter()
        .filter(|(n, _)| !n.starts_with("refs/heads/") && !n.starts_with("refs/tags/"))
        .collect();
    let mut out = Vec::new();
    let mut truncated = false;
    for (label, prefix, list) in [
        ("branches", "refs/heads/", &branches),
        ("tags", "refs/tags/", &tags),
    ] {
        out.push(format!(
            "  {label}:{}{}",
            " ".repeat(15 - label.len()),
            list.len()
        ));
        let shown: Vec<&&Ref> = list
            .iter()
            .enumerate()
            .filter(|(i, r)| *i < VIEW_REFS_SHOWN || diverged(r))
            .map(|(_, r)| r)
            .collect();
        for (name, state) in shown.iter().map(|r| (&r.0, &r.1)) {
            out.push(format!(
                "    {}  {}",
                short(name, prefix),
                ref_state_short(state)
            ));
        }
        if list.len() > shown.len() {
            truncated = true;
            out.push(format!("    … and {} more", list.len() - shown.len()));
        }
    }
    if !others.is_empty() {
        out.push(format!("  other refs:     {}", others.len()));
        for (name, state) in others.iter().filter(|r| diverged(r)).map(|r| (&r.0, &r.1)) {
            out.push(format!("    {name}  {}", ref_state_short(state)));
        }
    }
    if truncated || !others.is_empty() {
        out.push("  (`--json` lists every ref; `git ls-remote` in a clone too)".to_string());
    }
    out
}

/// What `repo view` lists: the default branch, live refs, pack manifests and member count.
struct ViewListing {
    default_branch: Option<String>,
    refs: Vec<(String, forge_core::rules::RefState)>,
    manifests: Vec<forge_core::repo::PackManifestInfo>,
    members: usize,
}

/// Every read `repo view` lists must have succeeded: a failed read (a DAPI outage, an
/// incomplete history) is the error, named, not a repo shown with no refs, no packs and no
/// members, which reads as "this repository is empty".
fn view_listing(
    default_branch: forge_core::Result<Option<String>>,
    refs: forge_core::Result<Vec<(String, forge_core::rules::RefState)>>,
    manifests: forge_core::Result<Vec<forge_core::repo::PackManifestInfo>>,
    members: forge_core::Result<usize>,
) -> Result<ViewListing> {
    Ok(ViewListing {
        default_branch: default_branch.context("reading the default branch")?,
        refs: live_refs(refs.context("reading the refs")?),
        manifests: manifests.context("reading the pack manifests")?,
        members: members.context("reading the members")?,
    })
}

/// Keep only refs that currently point at a commit: `read_refs` enumerates every ref name
/// that ever had a push, and a ref folding to `Unborn` there means it was deleted (Platform
/// history is append-only, so the name persists — `RefState::Unborn`'s doc comment). Neither
/// `git ls-remote` nor the web's Branches/Tags count (`isLive`, forge-web `lib/view/refs.ts`)
/// show a deleted ref, so `repo view` should not list or count one either (D-6).
fn live_refs(
    refs: Vec<(String, forge_core::rules::RefState)>,
) -> Vec<(String, forge_core::rules::RefState)> {
    refs.into_iter()
        .filter(|(_, state)| forge_core::rules::tip_of(state).is_some())
        .collect()
}

/// A compact human string for a resolved ref state.
fn ref_state_short(state: &forge_core::rules::RefState) -> String {
    use forge_core::rules::RefState;
    match state {
        RefState::Unborn => "(unborn)".to_string(),
        RefState::Resolved { oid, .. } => oid.chars().take(12).collect(),
        RefState::Diverged { heads } => format!("(diverged: {} heads)", heads.len()),
    }
}

/// List an owner's repositories.
async fn list(ctx: &Ctx, owner: Option<&str>) -> Result<()> {
    // Another owner's list is public: no key is opened for it (L-12).
    let client = ctx.connect().await?;
    let owner_id = match owner {
        Some(o) => {
            let viewer = ctx.identity_id_hint();
            forge_core::resolve::resolve_repo_owner(&client, o, viewer.as_deref(), None)
                .await
                .with_context(|| format!("resolving owner {o}"))?
        }
        None => match ctx.identity_id_hint() {
            Some(id) => id,
            None => ctx.signer_on(&client).await?.1.id(),
        },
    };
    let repos = list_owned(&client, &owner_id)
        .await
        .context("listing repositories")?;
    let rows: Vec<_> = repos
        .iter()
        .map(|r| {
            json!({
                "name": r.repo.name(),
                "repoId": r.repo.id(),
                "description": r.description,
            })
        })
        .collect();
    ctx.emit(
        json!({ "ownerId": owner_id, "count": rows.len(), "repos": rows }),
        || {
            println!(
                "{} for {owner_id}:",
                crate::fmt::plural(repos.len(), "repo")
            );
            for r in &repos {
                println!("  {}  {}", r.repo.name(), r.description);
            }
        },
    );
    Ok(())
}

/// Set a repo's storage backend mode (appends a new `config` doc; maintainer-gated).
async fn backend_set(ctx: &Ctx, repo: &str, mode: u8, label: &str) -> Result<()> {
    let repo_ref = RepoRef::parse(repo)?;
    let (client, bridge, identity) = ctx.connect_with_identity().await?;
    let handle = resolve(&client, &identity, &repo_ref).await?;

    if !ctx.confirm(&format!(
        "Set backend of {} to {label}? (a small config write)",
        handle.display()
    ))? {
        return Err(crate::errors::cancelled());
    }

    let svc = RepoService::new(&client, &identity, &bridge);
    let doc_id = svc
        .set_backend(&handle, mode, None)
        .await
        .context("writing the config")?;

    ctx.emit(
        json!({
            "status": if doc_id.is_some() { "backend_set" } else { "unchanged" },
            "repoId": handle.id(),
            "backend": label,
            "mode": mode,
            "configDocumentId": doc_id,
            "network": ctx.network_label(),
        }),
        || match &doc_id {
            Some(id) => println!(
                "Backend of {} set to {label} (config doc {id}).",
                handle.display()
            ),
            None => println!(
                "Backend of {} is already {label}; nothing was written.",
                handle.display()
            ),
        },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_clone(branch: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| crate::git::git(dir.path(), args, &[]).unwrap();
        git(&["init", "-q", "-b", branch]);
        git(&["remote", "add", "origin", "dash://o/r"]);
        git(&["config", &format!("branch.{branch}.remote"), "origin"]);
        git(&[
            "config",
            &format!("branch.{branch}.merge"),
            &format!("refs/heads/{branch}"),
        ]);
        dir
    }

    /// An empty clone starts on the repository's default branch, tracking it, whatever this
    /// computer's git would have named the first one.
    #[test]
    fn an_empty_clone_starts_on_the_repositorys_branch() {
        let dir = empty_clone("master");
        let get = |k: &str| crate::git::config_get(dir.path(), k);
        use_first_branch(dir.path(), "master", "work/main").unwrap();
        assert_eq!(
            crate::git::current_branch(dir.path()).as_deref(),
            Some("work/main")
        );
        assert_eq!(
            get("branch.work/main.merge").as_deref(),
            Some("refs/heads/work/main")
        );
        assert_eq!(get("branch.work/main.remote").as_deref(), Some("origin"));
        assert_eq!(get("branch.master.merge"), None);
        // the same branch, or one git cannot hold, changes nothing
        use_first_branch(dir.path(), "work/main", "work/main").unwrap();
        use_first_branch(dir.path(), "work/main", "topic+fix").unwrap();
        assert_eq!(get("branch.topic+fix.remote").as_deref(), Some("origin"));
        use_first_branch(dir.path(), "topic+fix", "work/main").unwrap();
        assert!(use_first_branch(dir.path(), "work/main", "-bad..name").is_err());
        assert_eq!(
            crate::git::current_branch(dir.path()).as_deref(),
            Some("work/main")
        );
    }

    #[test]
    fn a_clone_of_only_tags_is_not_empty() {
        let dir = empty_clone("main");
        assert!(nothing_cloned(dir.path()));
        let git = |args: &[&str]| crate::git::git(dir.path(), args, &[]).unwrap();
        let tree = git(&["hash-object", "-w", "-t", "tree", "/dev/null"]);
        git(&["update-ref", "refs/tags/tree", tree.trim()]);
        assert!(!nothing_cloned(dir.path()));
    }

    #[test]
    fn a_clone_says_what_to_do_next() {
        assert_eq!(clone_next("r", None), "next: cd r");
        let first = |name: &str, assumed| FirstBranch {
            name: name.into(),
            assumed,
        };
        let empty = clone_next("r", Some(&first("main", false)));
        assert!(empty.contains("`git push -u origin main`"), "{empty}");
        assert!(!empty.contains("guess"), "{empty}");
        let sealed = clone_next("r", Some(&first("main", true)));
        assert!(sealed.contains("main is a guess"), "{sealed}");
        // the owner chose the name: it never becomes a command of its own
        let odd = clone_next("my dir", Some(&first("main;id", false)));
        assert!(
            odd.contains("cd 'my dir',") && odd.contains("origin 'main;id'`"),
            "{odd}"
        );
    }

    /// A fork made in its parent's clone becomes the remote `fork` there, unless the name is taken.
    #[test]
    fn a_fork_becomes_a_remote_of_its_parents_clone() {
        let dir = empty_clone("main");
        let url = "dash://me/r";
        assert_eq!(add_fork_remote(dir.path(), url), Some("fork"));
        assert_eq!(
            crate::git::config_get(dir.path(), "remote.fork.url").as_deref(),
            Some(url)
        );
        assert_eq!(add_fork_remote(dir.path(), url), Some("fork"));
        assert_eq!(add_fork_remote(dir.path(), "dash://me/other"), None);
        let push = |to: &str| {
            crate::git::git(dir.path(), &["config", "remote.fork.pushurl", to], &[]).unwrap();
            add_fork_remote(dir.path(), url)
        };
        assert_eq!(push("dash://me/other"), None);
        assert_eq!(push(url), Some("fork"));
        assert_eq!(
            crate::git::config_get(dir.path(), "remote.fork.url").as_deref(),
            Some(url)
        );
    }

    #[test]
    fn a_fork_gives_the_commands_that_propose_a_change() {
        let here = fork_next("alice/r", "dash://me/r", Some("fork"));
        assert!(
            here.contains("git push -u fork <branch>\n") && here.ends_with("  dg pr create"),
            "{here}"
        );
        let elsewhere = fork_next("alice/r", "dash://me/r", None);
        assert!(
            elsewhere.contains("git push -u dash://me/r <branch>\n")
                && elsewhere.ends_with("  dg pr create alice/r"),
            "{elsewhere}"
        );
    }

    /// ECON-02: a delete gives back part of the storage fee, so no prompt says "refunded" alone.
    #[test]
    fn delete_prompts_say_part_of_the_fee_is_refunded() {
        assert_eq!(
            unstar_question("alice/project", true),
            "Unstar alice/project? (one document, part of its storage fee is refunded)"
        );
        assert_eq!(
            unstar_question("alice/project", false),
            "Unstar alice/project? (one document, part of its storage fee is refunded; a Trending count stays until its week ends)"
        );
    }

    /// A repo with `files` committed (a path ending in `->target` is a symlink to `target`).
    fn repo_with(files: &[(&str, &str)]) -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        let g = |args: &[&str]| git::git(p, args, &[]).unwrap();
        g(&["init", "-q"]);
        g(&["config", "user.email", "t@example.com"]);
        g(&["config", "user.name", "t"]);
        for (path, text) in files {
            let full = p.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            #[cfg(unix)]
            if let Some(target) = text.strip_prefix("->") {
                std::os::unix::fs::symlink(target, &full).unwrap();
                continue;
            }
            std::fs::write(full, text).unwrap();
        }
        g(&["add", "."]);
        g(&["commit", "-q", "-m", "c"]);
        let tip = g(&["rev-parse", "HEAD"]);
        (dir, tip)
    }

    /// A failed security policy look says what happened and what to do in plain words; git's own
    /// "'remote-dash' is not a git command" stays in the raw `error` (`--json` only).
    #[test]
    fn a_failed_policy_look_is_plain_words_with_the_next_step() {
        let handle = forge_core::scope::RepoRef {
            forge: forge_core::network::ForgeIds::test_forge(),
            repo_id: "r-id".into(),
            owner_id: "4X5xgudNAwLhWEL3jgsisYszZXPnf33VbyaAqjbUB9Yi".into(),
            name: "project".into(),
            visibility: Visibility::Public,
        };
        let raw =
            "fetching the base branch: git fetch failed: git: 'remote-dash' is not a git command.";
        let missing = lookup_failed(&handle, true, raw.into());
        assert!(!missing.checked);
        let note = missing.note.as_deref().unwrap();
        assert!(note.contains("git-remote-dash isn't installed"), "{note}");
        let next = missing.next.as_deref().unwrap();
        assert!(
            next.contains("docs/INSTALL.md") && next.contains("dg doctor"),
            "{next}"
        );
        assert!(
            next.contains(&format!("dg repo clone {}", handle.display())),
            "{next}"
        );
        for shown in [note, next] {
            assert!(!shown.contains("is not a git command"), "{shown}");
        }
        assert_eq!(missing.error.as_deref(), Some(raw));

        let failed = lookup_failed(&handle, false, "git fetch failed: timeout".into());
        assert!(failed
            .note
            .as_deref()
            .unwrap()
            .contains("couldn't be fetched"));
        assert!(failed
            .next
            .as_deref()
            .unwrap()
            .contains("run `dg repo view` in the clone"));
    }

    /// D37 / GitHub's order: `.github/`, then the root, then `docs/`.
    #[test]
    fn the_security_policy_is_the_first_file_in_githubs_order() {
        let (dir, tip) = repo_with(&[
            ("docs/SECURITY.md", "d"),
            ("SECURITY.md", "r"),
            (".github/SECURITY.md", "g"),
        ]);
        assert_eq!(
            security_policy_in(dir.path(), &tip).unwrap(),
            Some(".github/SECURITY.md")
        );
        let (dir, tip) = repo_with(&[("docs/SECURITY.md", "d"), ("SECURITY.md", "r")]);
        assert_eq!(
            security_policy_in(dir.path(), &tip).unwrap(),
            Some("SECURITY.md")
        );
        let (dir, tip) = repo_with(&[("docs/SECURITY.md", "d")]);
        assert_eq!(
            security_policy_in(dir.path(), &tip).unwrap(),
            Some("docs/SECURITY.md")
        );
        let (dir, tip) = repo_with(&[("README.md", "hi"), ("docs/security.txt", "x")]);
        assert_eq!(security_policy_in(dir.path(), &tip).unwrap(), None);
    }

    /// A directory or a symlink named SECURITY.md is no policy: the next place is tried.
    #[cfg(unix)]
    #[test]
    fn a_directory_or_symlink_is_not_a_security_policy() {
        let (dir, tip) = repo_with(&[
            (".github/SECURITY.md/inner.txt", "a directory"),
            ("SECURITY.md", "->README.md"),
            ("README.md", "hi"),
            ("docs/SECURITY.md", "d"),
        ]);
        assert_eq!(
            security_policy_in(dir.path(), &tip).unwrap(),
            Some("docs/SECURITY.md")
        );
    }

    /// QW2-013 / QW2-062: a fork takes the parent's default branch and description.
    #[test]
    fn a_fork_takes_the_parents_default_branch_and_description() {
        let opts = fork_opts("proj".into(), Some("develop".into()), "A project");
        assert_eq!(opts.default_branch, "develop");
        assert_eq!(opts.description, "A project");
        assert_eq!(opts.visibility, Visibility::Public);
        let bare = fork_opts("proj".into(), None, "");
        assert_eq!(bare.default_branch, "main");
        assert_eq!(bare.description, "");
        assert_eq!(
            fork_opts("proj".into(), Some(String::new()), "").default_branch,
            "main"
        );
        // QW3-011: a fork of a mirror does not claim to be one.
        let of_mirror = fork_opts(
            "dips".into(),
            None,
            "Dash Improvement Proposals (mirror of github.com/dashpay/dips)",
        );
        assert_eq!(of_mirror.description, "Dash Improvement Proposals");
    }

    /// QW2-020: a fork of a parent with two packs and two refs was quoted 0.0032 DASH and
    /// charged 0.00494466 on bonsia.
    #[test]
    fn a_fork_quote_covers_its_charge() {
        // Each of the two manifests names the parent's Platform locator (live: 0.0061 DASH
        // charged for 2 packs and 3 refs, quoted 0.00736).
        assert!(fork_estimate(&[1, 1], 2) >= 494_466_000);
        assert!(fork_estimate(&[1, 1], 3) >= 608_980_000);
        assert!(fork_estimate(&[1, 1], 2) < 2 * 494_466_000);
        assert!(fork_estimate(&[1, 1, 1], 2) > fork_estimate(&[1, 1], 2));
        assert!(fork_estimate(&[1, 1], 3) > fork_estimate(&[1, 1], 2));
        // A pack replicated to more stores records more URIs, and costs more.
        assert!(fork_estimate(&[4, 4], 2) > fork_estimate(&[1, 1], 2));
    }

    /// QW4-047: dg quoted a fork 17-36 % over the web's fork dialog for the same writes. The two
    /// now agree within a few percent, and still cover the charge.
    #[test]
    fn a_fork_quote_agrees_with_the_web_dialog() {
        let near = |dg: u64, web: u64| dg.max(web) * 100 <= dg.min(web) * 106;
        // Reprice the historical web fixtures with ECON-05's base increases (x1.06):
        // maintainer +2M, config +4M, each manifest +10M, each ref +5M.
        // The two upper bounds may differ in either direction within their margins.
        let web = |old: u64, manifests: u64, refs: u64| {
            old + (6_000_000 + manifests * 10_000_000 + refs * 5_000_000) * 106 / 100
        };
        assert!(near(fork_estimate(&[1, 1], 5), web(768_700_000, 2, 5)));
        assert!(near(fork_estimate(&[1], 606), web(41_180_300_000, 1, 606)));
        // The web's default-branch-only fork of dips (2 manifests, 1 ref) charged 0.004979.
        assert!(fork_estimate(&[1, 1], 1) >= 497_900_000);
    }

    /// A DAPI failure on any listed read is an error naming that read, never an empty repo
    /// (`refs: 0`, `packs: 0`, `members: 0`).
    #[test]
    fn repo_view_surfaces_a_failed_read_instead_of_an_empty_repo() {
        let down = || forge_core::Error::Timeout { retryable: true };
        let ok = view_listing(Ok(Some("main".into())), Ok(vec![]), Ok(vec![]), Ok(2)).unwrap();
        assert_eq!(ok.default_branch.as_deref(), Some("main"));
        assert_eq!(ok.members, 2);

        let cases = [
            (
                view_listing(Err(down()), Ok(vec![]), Ok(vec![]), Ok(1)),
                "default branch",
            ),
            (
                view_listing(Ok(None), Err(down()), Ok(vec![]), Ok(1)),
                "refs",
            ),
            (
                view_listing(Ok(None), Ok(vec![]), Err(down()), Ok(1)),
                "pack manifests",
            ),
            (
                view_listing(Ok(None), Ok(vec![]), Ok(vec![]), Err(down())),
                "members",
            ),
        ];
        for (r, what) in cases {
            let Err(e) = r else {
                panic!("a failed {what} read rendered as a repo")
            };
            let msg = format!("{e:#}");
            assert!(msg.contains(what), "{msg}");
            assert!(msg.contains("timed out"), "the cause is kept: {msg}");
        }
    }

    #[test]
    fn a_clone_destination_must_be_missing_or_empty() {
        let dir = tempfile::tempdir().unwrap();
        assert!(clone_dest_usable(&dir.path().join("new")));
        assert!(clone_dest_usable(dir.path()), "an empty directory");
        std::fs::write(dir.path().join("f"), "x").unwrap();
        assert!(!clone_dest_usable(dir.path()), "not empty");
        assert!(!clone_dest_usable(&dir.path().join("f")), "a file");
    }

    #[test]
    fn the_cause_is_gits_last_fatal_line() {
        let err = "Cloning into 'p'...\nwarning: x\nfatal: could not create work tree dir 'p': Permission denied\n";
        assert_eq!(
            last_fatal_line(err),
            Some("could not create work tree dir 'p': Permission denied")
        );
        assert_eq!(last_fatal_line("Cloning into 'p'...\n"), None);
    }

    /// QW4-063: `repo view` summarises the refs: branches (the default first) and tags, each
    /// bounded, other refs counted, not 606 lines in read order.
    #[test]
    fn repo_view_summarises_the_refs() {
        use forge_core::rules::RefState;
        let at = |n: &str| {
            (
                n.to_string(),
                RefState::Resolved {
                    oid: "a".repeat(40),
                    author: "who".into(),
                    created_at: 1,
                },
            )
        };
        let mut refs = vec![
            at("refs/tags/v0.1"),
            at("refs/heads/zeta"),
            at("refs/heads/_wip"),
            at("refs/heads/abc"),
            at("refs/heads/master"),
        ];
        refs.extend((0..15).map(|i| at(&format!("refs/tags/v1.{i:02}"))));
        refs.extend((0..30).map(|i| at(&format!("refs/mirror/pull/{i}/head"))));
        let lines = ref_summary(&refs, Some("master"));
        assert_eq!(lines[0], "  branches:       4");
        assert_eq!(lines[1], "    master  aaaaaaaaaaaa");
        // by short name, as the web: `abc` before `_wip` (separators dropped)
        assert_eq!(lines[2], "    abc  aaaaaaaaaaaa");
        assert_eq!(lines[3], "    _wip  aaaaaaaaaaaa");
        assert_eq!(lines[4], "    zeta  aaaaaaaaaaaa");
        assert_eq!(lines[5], "  tags:           16");
        assert_eq!(lines[6], "    v1.14  aaaaaaaaaaaa");
        assert_eq!(lines[16], "    … and 6 more");
        assert_eq!(lines[17], "  other refs:     30");
        assert!(lines[18].contains("`--json` lists every ref"));
        assert_eq!(lines.len(), 19);

        // Tag-list order: a release above its pre-releases, `v0.10` above `v0.9`, a hyphen
        // before the version (`jq-1.7.1`) read as the name, not a pre-release, and plain
        // versions ahead of a prefixed line (`jq-`), as the web lists them.
        let names = [
            "v24.0.0-rc.2",
            "v0.9",
            "v24.0.0",
            "v24.0.0-rc.10",
            "v0.10",
            "jq-1.7.1-rc1",
            "jq-1.7.1",
        ];
        let refs: Vec<_> = names
            .iter()
            .map(|n| at(&format!("refs/tags/{n}")))
            .collect();
        let lines = ref_summary(&refs, None);
        let shown: Vec<&str> = lines[2..9]
            .iter()
            .map(|l| l.trim().split("  ").next().unwrap())
            .collect();
        assert_eq!(
            shown,
            [
                "v24.0.0",
                "v24.0.0-rc.10",
                "v24.0.0-rc.2",
                "v0.10",
                "v0.9",
                "jq-1.7.1",
                "jq-1.7.1-rc1"
            ]
        );

        // A diverged ref is listed even past the first ten, and among the other refs.
        let mut refs: Vec<_> = (0..12)
            .map(|i| at(&format!("refs/heads/b{i:02}")))
            .collect();
        let fork = RefState::Diverged { heads: vec![] };
        refs.push(("refs/heads/zz-split".to_string(), fork.clone()));
        refs.push(("refs/mirror/pull/1/head".to_string(), fork));
        let lines = ref_summary(&refs, None);
        assert!(
            lines
                .iter()
                .any(|l| l.starts_with("    zz-split  (diverged")),
            "{lines:?}"
        );
        assert!(lines.contains(&"    … and 2 more".to_string()), "{lines:?}");
        assert!(
            lines
                .iter()
                .any(|l| l.starts_with("    refs/mirror/pull/1/head  (diverged")),
            "{lines:?}"
        );
    }

    /// D-6: a deleted branch (folds to `Unborn`) is neither listed nor counted — parity with
    /// `git ls-remote` and the web's Branches/Tags count. A resolved or diverged ref stays.
    #[test]
    fn live_refs_drops_deleted_branches_and_keeps_the_rest() {
        use forge_core::rules::{RefHead, RefState};

        let resolved = RefState::Resolved {
            oid: "a".repeat(40),
            author: "who".into(),
            created_at: 1,
        };
        let diverged = RefState::Diverged {
            heads: vec![RefHead {
                id: "id".into(),
                oid: "b".repeat(40),
                author: "who".into(),
                created_at: 2,
            }],
        };
        let refs = vec![
            ("refs/heads/main".to_string(), resolved.clone()),
            (
                "refs/heads/feature/greet-name".to_string(),
                RefState::Unborn,
            ),
            ("refs/heads/diverged-branch".to_string(), diverged.clone()),
        ];
        let live = live_refs(refs);
        assert_eq!(
            live,
            vec![
                ("refs/heads/main".to_string(), resolved),
                ("refs/heads/diverged-branch".to_string(), diverged),
            ]
        );
    }
}
