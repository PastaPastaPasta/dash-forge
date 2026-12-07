//! One run, end to end: a push, or a pull request's activity. Check the commit out, read its
//! workflows, report every job queued, run each workflow file with act, and report each job's
//! result with its log.
//!
//! Every report goes through `dg ci report` (the CLI's own path: validation, the replace-or-create
//! choice, the log upload and its SHA-256, the checkRun-only key in DASH_FORGE_KEY). A job's
//! reports share one run id (`--external-id`, a hash of the repo, ref, commit, workflow file, job
//! and the run's start), so its queued, in-progress and completed reports update one check run,
//! and a re-run of the same commit (`forge-runner run`, a PR reopened) is a check run of its own:
//! `dg ci report` refuses a report that would change a completed run under its id.
//!
//! A pull request runs its head commit, fetched from the branch the PR names (in this
//! repository or a fork) and checked against the head `dg` reports. Its checks are posted on the
//! head, named `<workflow> / <job> (pull_request)`, and keyed by `refs/pull/<n>/head`. It gets
//! the secrets only when [`pull_trusted`] says so; otherwise it runs as GitHub runs a fork's PR:
//! no secrets and an empty `GITHUB_TOKEN`.

use std::collections::{BTreeMap, BTreeSet};
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, Context as _, Result};
use serde_json::json;

use crate::act::{self, Invocation, Outcome, Results};
use crate::artifacts;
use crate::config::{Config, RepoConfig};
use crate::envs;
use crate::watch::{PullEvent, PullRow, Push};
use crate::workflow::{self, Facts, Job, PullFacts, PushFacts};

/// Whether `s` is a valid Git object id: strictly 40 (SHA-1) or 64 (SHA-256) lowercase hex
/// characters.
pub fn is_valid_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Ensure `s` is a valid 40- or 64-character lowercase hex Git object id before passing it to git
/// or CLI tools.
pub fn validate_oid<'a>(s: &'a str, what: &str) -> Result<&'a str> {
    anyhow::ensure!(
        is_valid_oid(s),
        "{what} {s:?} is not a 40- or 64-character lowercase hex commit id"
    );
    Ok(s)
}

/// Who a pull request's author is to the repository, as the poll read its members.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Author {
    /// Not a member.
    Stranger,
    /// A writer: can push the repository's unprotected branches.
    Writer,
    /// The owner or a maintainer: can also push its protected branches.
    Maintainer,
}

/// What starts a run.
#[derive(Debug, Clone)]
pub enum Trigger {
    /// A push to one of the repository's own refs.
    Push(Push),
    /// A pull request's activity, and who its author is.
    Pull {
        event: Box<PullEvent>,
        author: Author,
    },
    /// A `schedule` cron expression's time came: the default branch's tip (`push.before` is
    /// `None`) runs the workflows that list `cron` and none of `earlier` (normalized
    /// expressions due in the same poll, whose runs come first).
    Schedule {
        push: Push,
        cron: String,
        earlier: Vec<String>,
    },
}

impl Trigger {
    /// The ref and commit a run is keyed and reported by: the pushed ref, or
    /// `refs/pull/<n>/head` at the PR's head, so a PR's runs never share a run id with the
    /// branch's own push runs.
    pub fn key(&self) -> Push {
        match self {
            Trigger::Push(p) | Trigger::Schedule { push: p, .. } => p.clone(),
            Trigger::Pull { event, .. } => Push {
                refname: format!("refs/pull/{}/head", event.pr.number),
                oid: event.pr.head_oid.clone(),
                before: event.before.clone(),
            },
        }
    }

    /// act's event name.
    pub fn event_name(&self) -> &'static str {
        match self {
            Trigger::Push(_) => "push",
            Trigger::Pull { .. } => "pull_request",
            Trigger::Schedule { .. } => "schedule",
        }
    }

    /// A job's check name: `<workflow> / <job>`, then ` (pull_request)` for a member's PR run,
    /// ` (pull_request, non-member)` for anyone else's, or ` (schedule)` for a scheduled run (at
    /// most 100 characters, the suffix kept). So a PR's or a schedule's checks and the branch's
    /// push checks on one commit never replace each other, and a stranger's PR that names a
    /// member's commit as its head cannot post the run that decides the member's required check
    /// (readers keep the newest run per name).
    pub fn check_name(&self, base: &str) -> String {
        let suffix = match self {
            Trigger::Push(_) => "",
            Trigger::Schedule { .. } => " (schedule)",
            Trigger::Pull {
                author: Author::Stranger,
                ..
            } => " (pull_request, non-member)",
            Trigger::Pull { .. } => " (pull_request)",
        };
        let keep = 100 - suffix.chars().count();
        format!("{}{suffix}", base.chars().take(keep).collect::<String>())
    }

    /// Whether a job may set docker options or mounts (`allow_container_options`): only a
    /// push, or a member's PR from a branch of the repository itself, whose code members
    /// pushed. Never a fork's or a stranger's PR, which could otherwise take the daemon.
    pub fn allows_container_options(&self, repo: &RepoConfig) -> bool {
        repo.allow_container_options
            && match self {
                Trigger::Push(_) | Trigger::Schedule { .. } => true,
                Trigger::Pull { event, author } => {
                    !event.pr.is_fork() && *author != Author::Stranger
                }
            }
    }

    /// How logs and summaries name what ran: the ref, or `PR #<n>`.
    pub fn label(&self) -> String {
        match self {
            Trigger::Push(p) => p.refname.clone(),
            Trigger::Pull { event, .. } => format!("PR #{}", event.pr.number),
            Trigger::Schedule { push, cron, .. } => {
                format!("schedule {cron:?} on {}", push.refname)
            }
        }
    }

    /// Whether this run gets the secrets file and its `GITHUB_TOKEN`.
    pub fn trusted(&self, repo: &RepoConfig) -> bool {
        match self {
            Trigger::Push(p) | Trigger::Schedule { push: p, .. } => repo.trusted(&p.refname),
            Trigger::Pull { event, author } => pull_trusted(repo, &event.pr, *author),
        }
    }
}

/// Whether a pull request's run gets the secrets: only when its head is a branch of this
/// repository, never a fork's, that `trusted_refs` covers (so only those who could push there
/// with secrets anyway wrote the code), and its author is the owner or a maintainer (so the
/// PR's title, base and other event fields, which pick what runs and may reach a shell, are
/// set by someone who could push that branch too). Anything else runs as GitHub runs a fork's
/// PR: no secrets and an empty `GITHUB_TOKEN`.
pub fn pull_trusted(repo: &RepoConfig, pr: &PullRow, author: Author) -> bool {
    !pr.is_fork()
        && author == Author::Maintainer
        && pr
            .source_ref_name
            .as_deref()
            .is_some_and(|r| repo.trusted(r))
}

/// What a report says (the arguments `dg ci report` takes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report<'a> {
    pub repo: &'a str,
    pub oid: &'a str,
    pub name: String,
    pub external_id: String,
    pub status: &'static str,
    pub conclusion: Option<&'static str>,
    pub summary: Option<String>,
    pub log: Option<PathBuf>,
    /// Artifacts to upload and record (a completed report only).
    pub artifacts: Vec<PathBuf>,
    /// A members-only branch's run ([`MembersRun::Branch`]): `oid` is its real commit, or the
    /// blind a members-only PR's head carries, and `dg` reports on the blind under an opaque name,
    /// with no summary or artifacts and the log sealed for members.
    pub members_branch: Option<&'a str>,
}

/// The `dg` arguments for `r` (the network flags come from the environment).
pub fn report_args(cfg: &Config, r: &Report<'_>) -> Vec<String> {
    let mut a: Vec<String> = vec![
        "--yes".into(),
        "--json".into(),
        "ci".into(),
        "report".into(),
        r.repo.into(),
        "--sha".into(),
        r.oid.into(),
        // `--flag=value`: a workflow/job name or summary may start with `-` and must never be
        // parsed as an extra CLI option by `dg`.
        format!("--name={}", r.name),
        "--status".into(),
        r.status.into(),
        "--external-id".into(),
        r.external_id.clone(),
    ];
    if let Some(c) = r.conclusion {
        a.extend(["--conclusion".into(), c.into()]);
    }
    if let Some(b) = r.members_branch {
        // no summary or artifacts (the summary goes into the sealed log, [`RunCtx::sealed`]); a
        // log, or without one a log naming the check, so members read its name
        a.extend(["--members-branch".into(), b.into()]);
        if let Some(storage) = &cfg.log_storage {
            if let Some(log) = &r.log {
                a.extend(["--log".into(), log.display().to_string()]);
            }
            a.extend(["--storage".into(), storage.clone()]);
        }
        return a;
    }
    if let Some(s) = &r.summary {
        let trimmed: String = s.chars().take(1000).collect();
        a.push(format!("--summary={trimmed}"));
    }
    // On a private repository `dg` leaves the summary, the run id, the log and the artifacts
    // out (a private repository's check run carries none) and uploads none of them.
    if let Some(storage) = &cfg.log_storage {
        if let Some(log) = &r.log {
            a.extend(["--log".into(), log.display().to_string()]);
        }
        for f in &r.artifacts {
            a.extend(["--artifact".into(), f.display().to_string()]);
        }
        if r.log.is_some() || !r.artifacts.is_empty() {
            a.extend(["--storage".into(), storage.clone()]);
        }
    }
    a
}

/// The run id a job's reports share: `forge-runner:` and a SHA-256 over what identifies the run
/// (repo, ref, commit, workflow file, job, and `attempt`: the run's start, so each re-run of a
/// commit is its own check run, as a GitHub re-run attempt is), cut to 40 hex digits. Fixed
/// length, and two runs never share one because a ref name or a file name was cut.
pub fn external_id(repo: &str, push: &Push, file: &Path, job: &str, attempt: u64) -> String {
    use sha2::{Digest as _, Sha256};
    let mut h = Sha256::new();
    let attempt = attempt.to_string();
    for part in [
        repo,
        &push.refname,
        &push.oid,
        &file.to_string_lossy(),
        job,
        &attempt,
    ] {
        h.update(part.as_bytes());
        h.update([0]);
    }
    format!("forge-runner:{}", &hex::encode(h.finalize())[..40])
}

/// The event act gets (`-e`) for a push: a GitHub-shaped `push` payload, enough for
/// `github.ref`, `github.sha` and `github.event.*` in workflows.
pub fn event_json(repo: &str, push: &Push) -> serde_json::Value {
    json!({
        "ref": push.refname,
        "before": push.before.clone().unwrap_or_else(|| "0".repeat(push.oid.len())),
        "after": push.oid,
        "repository": { "full_name": repo, "name": repo.rsplit('/').next().unwrap_or(repo) },
        "forge": { "remote": format!("dash://{repo}") },
    })
}

/// A branch's short name (`main` for `refs/heads/main`), as GitHub's `head.ref` / `base.ref`.
fn short_ref(r: &str) -> &str {
    r.strip_prefix("refs/heads/").unwrap_or(r)
}

/// The event act gets for a pull request: GitHub's `pull_request` payload shape. act reads
/// `number` (`github.ref` = `refs/pull/<n>/merge`) and `pull_request.head.ref` /
/// `pull_request.base.ref` (`github.head_ref` / `github.base_ref`); `github.sha` is the
/// checkout's HEAD, the PR head (GitHub runs a merge preview instead). `head.repo.fork` says
/// whether the head is a fork's; `forge.trusted` whether the run has the secrets.
pub fn pull_event_json(
    repo: &str,
    ev: &PullEvent,
    base_sha: Option<&str>,
    source_url: &str,
    trusted: bool,
) -> serde_json::Value {
    let pr = &ev.pr;
    let name = repo.rsplit('/').next().unwrap_or(repo);
    let repository = json!({ "full_name": repo, "name": name, "fork": false });
    let head_repo = if pr.is_fork() {
        json!({ "full_name": pr.source_repo_id, "name": pr.source_repo_id, "fork": true })
    } else {
        repository.clone()
    };
    let zeros = "0".repeat(pr.head_oid.len());
    let mut e = json!({
        "action": ev.action,
        "number": pr.number,
        "pull_request": {
            "number": pr.number,
            "title": pr.title,
            "draft": pr.draft,
            "state": "open",
            "user": { "login": pr.author },
            "head": {
                "ref": short_ref(pr.source_ref_name.as_deref().unwrap_or_default()),
                "sha": pr.head_oid,
                "repo": head_repo,
            },
            "base": {
                "ref": short_ref(pr.base()),
                "sha": base_sha.unwrap_or(&zeros),
                "repo": repository,
            },
        },
        "repository": repository,
        "sender": { "login": pr.author },
        "forge": { "remote": format!("dash://{repo}"), "source_remote": source_url, "trusted": trusted },
    });
    if let Some(before) = &ev.before {
        e["before"] = json!(before);
        e["after"] = json!(pr.head_oid);
    }
    e
}

/// Runs a command, returning stdout. A failure says what the command said: its stderr, else
/// (`dg --json` reports errors on stdout) the start of its stdout.
pub(crate) fn output(cmd: &mut Command, what: &str) -> Result<String> {
    let out = cmd
        .stdin(Stdio::null())
        .output()
        .with_context(|| format!("{what}: could not start"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let said = if err.trim().is_empty() {
            String::from_utf8_lossy(&out.stdout)
                .chars()
                .take(600)
                .collect()
        } else {
            err.trim().to_string()
        };
        bail!("{what} failed ({}): {}", out.status, said.trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The environment every child gets for the network (dg and git-remote-dash read it), run from
/// a directory of the runner's own, `<state_dir>/cwd`, with git kept from looking for a
/// repository above it: a `git ls-remote` or `dg` run from inside someone's clone would take that
/// clone for the runner's (git-remote-dash would record what it fetches there and install its
/// pre-push hook).
pub(crate) fn with_network(mut cmd: Command, cfg: &Config) -> Command {
    let neutral = cfg.state_dir.join("cwd");
    if std::fs::create_dir_all(&neutral).is_ok() {
        cmd.current_dir(&neutral);
    }
    if let Ok(state) = std::fs::canonicalize(&cfg.state_dir) {
        cmd.env("GIT_CEILING_DIRECTORIES", state);
    }
    cmd.env_remove("GIT_DIR").env_remove("GIT_WORK_TREE");
    if let Some(n) = &cfg.network {
        cmd.env("DASH_FORGE_NETWORK", n);
    }
    if let Some(n) = &cfg.devnet_name {
        cmd.env("DASH_FORGE_DEVNET_NAME", n);
    }
    cmd
}

/// `git ls-remote --symref -- <url>` (the `HEAD` symref names the default branch).
pub fn ls_remote(cfg: &Config, repo: &RepoConfig) -> Result<String> {
    let mut cmd = with_network(Command::new(&cfg.bin.git), cfg);
    cmd.args(["ls-remote", "--symref", "--", &repo.url()]);
    output(&mut cmd, "git ls-remote")
}

/// A `dg --json` read of `repo`: without the key (reading public documents needs none, and a
/// runner key signs check runs only), except for a repository whose members-only branches run
/// (`members_branches`), where the runner's identity opens its members-only pull requests.
fn dg_read(cfg: &Config, repo: &RepoConfig, args: &[&str]) -> Result<serde_json::Value> {
    dg_read_keyed(cfg, repo.members_branches, args)
}

/// [`dg_read`], with the key when `keyed`.
pub(crate) fn dg_read_keyed(cfg: &Config, keyed: bool, args: &[&str]) -> Result<serde_json::Value> {
    let mut cmd = with_network(Command::new(&cfg.bin.dg), cfg);
    if !keyed {
        cmd.env_remove("DASH_FORGE_KEY");
    }
    cmd.arg("--json").args(args);
    let out = output(&mut cmd, &format!("dg {}", args.join(" ")))?;
    serde_json::from_str(&out).with_context(|| format!("dg {}: not JSON", args.join(" ")))
}

/// The repository's pull requests (`dg pr list --state all`, the newest `limit`).
pub fn list_pulls(cfg: &Config, repo: &RepoConfig, limit: u32) -> Result<Vec<PullRow>> {
    let limit = limit.to_string();
    let v = dg_read(cfg, repo, &list_pulls_args(&repo.repo, &limit))?;
    pull_rows(&v)
}

/// `dg pr list --json`'s readable rows. A members-only PR the reader cannot open is listed as a
/// row with `"readable": false` and no head or branches: it never runs here, so it is left out.
fn pull_rows(v: &serde_json::Value) -> Result<Vec<PullRow>> {
    v["prs"]
        .as_array()
        .context("dg pr list: no rows")?
        .iter()
        .filter(|r| r["readable"].as_bool() != Some(false))
        .map(|r| serde_json::from_value(r.clone()).context("dg pr list: unexpected rows"))
        .collect()
}

/// `dg pr list`'s arguments for [`list_pulls`]. `--include-hidden`: a maintainer's hide is display
/// only, and CI must see every PR (a hidden PR still merges, and a required check still gates it).
fn list_pulls_args<'a>(repo: &'a str, limit: &'a str) -> [&'a str; 8] {
    [
        "pr",
        "list",
        repo,
        "--state",
        "all",
        "--include-hidden",
        "--limit",
        limit,
    ]
}

/// A members-only pull request this runner's identity cannot read ([`view_pull`]): it never runs
/// here, so it is not a read to try again.
#[derive(Debug)]
pub struct UnreadablePull(pub u64);

impl std::fmt::Display for UnreadablePull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "PR #{} is members-only, and this runner's identity cannot read it",
            self.0
        )
    }
}

impl std::error::Error for UnreadablePull {}

/// One pull request, read by number (`dg pr view`), whatever its age.
pub fn view_pull(cfg: &Config, repo: &RepoConfig, number: u64) -> Result<PullRow> {
    let v = dg_read(cfg, repo, &["pr", "view", &repo.repo, &number.to_string()])?;
    if v["readable"].as_bool() == Some(false) {
        return Err(UnreadablePull(number).into());
    }
    let mut pr: PullRow = serde_json::from_value(v)
        .with_context(|| format!("dg pr view {number}: unexpected JSON"))?;
    pr.head_oid = pr.head_oid.to_ascii_lowercase();
    validate_oid(&pr.head_oid, "PR head_oid")?;
    if let Some(real) = pr.real_head_oid.as_mut() {
        *real = real.to_ascii_lowercase();
        validate_oid(real, "PR real_head_oid")?;
    }
    Ok(pr)
}

/// [`view_pull`] as everyone reads it (no key): a members-only pull request is
/// [`UnreadablePull`] whatever the runner's identity could open.
pub fn view_pull_public(cfg: &Config, repo: &RepoConfig, number: u64) -> Result<PullRow> {
    let v = dg_read_keyed(cfg, false, &["pr", "view", &repo.repo, &number.to_string()])?;
    if v["readable"].as_bool() == Some(false) {
        return Err(UnreadablePull(number).into());
    }
    let mut pr: PullRow = serde_json::from_value(v)
        .with_context(|| format!("dg pr view {number}: unexpected JSON"))?;
    pr.head_oid = pr.head_oid.to_ascii_lowercase();
    validate_oid(&pr.head_oid, "PR head_oid")?;
    if let Some(real) = pr.real_head_oid.as_mut() {
        *real = real.to_ascii_lowercase();
        validate_oid(real, "PR real_head_oid")?;
    }
    Ok(pr)
}

/// The repository's current members by identity id: its maintainers and the owner as
/// [`Author::Maintainer`], its writers as [`Author::Writer`] (`dg collab list`).
pub fn list_members(cfg: &Config, repo: &RepoConfig) -> Result<Members> {
    members_of(&dg_read(cfg, repo, &["collab", "list", &repo.repo])?)
}

/// Identity id → role.
pub type Members = std::collections::BTreeMap<String, Author>;

/// The repository's refs as the runner's identity reads them (`dg ci refs`): each live ref's tip
/// and whether it is members-only. Read with the key, as git reads the repository: a member's
/// identity lists members-only refs too, by their real names and commits.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RefAudiences {
    /// Ref name → (tip, members-only).
    pub refs: BTreeMap<String, (String, bool)>,
    /// Whether the identity read the members-only refs (it holds the members key).
    pub members_view: bool,
    /// Whether the identity, outside the members, read the members-only branches shared with
    /// it (a runner bot whose access says it runs checks on members-only branches gets a
    /// `branch` key letter on every members-only push, DESIGN §4.9).
    pub shared_view: bool,
    /// A private repository: every run reads with the key.
    pub private: bool,
}

impl RefAudiences {
    /// The members-only refs and their tips.
    pub fn members_tips(&self) -> crate::watch::Tips {
        self.refs
            .iter()
            .filter(|(_, (_, m))| *m)
            .map(|(r, (t, _))| (r.clone(), t.clone()))
            .collect()
    }

    /// Whether `refname` is a members-only ref.
    pub fn is_members_only(&self, refname: &str) -> bool {
        self.refs.get(refname).is_some_and(|(_, m)| *m)
    }

    /// The public branches (full names).
    pub fn public_branches(&self) -> impl Iterator<Item = &str> {
        self.refs
            .iter()
            .filter(|(r, (_, m))| !*m && r.starts_with("refs/heads/"))
            .map(|(r, _)| r.as_str())
    }
}

/// [`RefAudiences`] from `dg --json ci refs` (`{"refs": [{"ref", "tip", "audience"}], "membersView"}`).
pub fn ref_audiences_of(v: &serde_json::Value) -> Result<RefAudiences> {
    let rows = v["refs"].as_array().context("dg ci refs: no refs")?;
    let mut out = RefAudiences {
        members_view: v["membersView"].as_bool().unwrap_or(false),
        shared_view: v["sharedView"].as_bool().unwrap_or(false),
        private: v["visibility"].as_str() == Some("private"),
        ..RefAudiences::default()
    };
    for r in rows {
        let (Some(name), Some(tip)) = (r["ref"].as_str(), r["tip"].as_str()) else {
            continue;
        };
        out.refs.insert(
            name.to_string(),
            (
                tip.to_ascii_lowercase(),
                r["audience"].as_str() == Some("members"),
            ),
        );
    }
    Ok(out)
}

/// The repository's refs and who can see each ([`RefAudiences`]), read with the key.
pub fn ref_audiences(cfg: &Config, repo: &RepoConfig) -> Result<RefAudiences> {
    let v = dg_read_keyed(cfg, true, &["ci", "refs", &repo.repo]).map_err(|e| {
        e.context(
            "the runner tells members-only branches from public ones with `dg ci refs` \
             (dg too old for this runner? upgrade dg)",
        )
    })?;
    ref_audiences_of(&v)
}

/// Whether a run is a members-only branch's ([`members_run`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MembersRun {
    /// A public run: as always.
    Public,
    /// A members-only branch's commit: checked out at `commit` (real), reported on the blind
    /// `dg ci report --members-branch <branch>` finds, under opaque names, logs sealed.
    Branch { branch: String, commit: String },
    /// Not run here, and why.
    Skip(String),
    /// Who can see it could not be told: not run now, tried again (an error).
    Unknown(String),
}

/// How `trig` runs given who can see what it names (mixed-visibility DESIGN §4.3):
///
/// * a push (or schedule) runs as public only when `refs` lists its ref as public (or private):
///   a members-only ref runs as [`MembersRun::Branch`] when the repository runs members-only
///   branches (`members_branches`), else is skipped, and a ref `refs` does not list (deleted
///   since) is skipped. With `members_branches`, a list read without the members view is
///   [`MembersRun::Unknown`]: the runner's identity must read them to tell them apart;
/// * a members-only pull request runs as [`MembersRun::Branch`] when its source is a members-only
///   branch of this repository (its real head from `dg pr view`), else is skipped: one from a
///   public branch is tested by that branch's push runs, and its members-only text must not
///   reach a public run;
/// * anything else is [`MembersRun::Public`].
pub fn members_run(repo: &RepoConfig, trig: &Trigger, refs: &RefAudiences) -> MembersRun {
    let off = |what: &str| {
        MembersRun::Skip(format!(
            "{what}, and this runner does not run members-only branches (members_branches = false)"
        ))
    };
    match trig {
        Trigger::Push(p) | Trigger::Schedule { push: p, .. } => {
            if repo.members_branches && !refs.members_view && !refs.shared_view && !refs.private {
                return MembersRun::Unknown(
                    "the runner's identity did not read the members-only branches (members_branches \
                     needs a member's identity with its encryption key, or a bot's the branches are \
                     shared with)"
                        .into(),
                );
            }
            match refs.refs.get(&p.refname) {
                // schedules run the default branch, which is never members-only (E809)
                Some((_, true)) if matches!(trig, Trigger::Schedule { .. }) => {
                    MembersRun::Skip("a schedule on a members-only branch".into())
                }
                Some((_, true)) if repo.members_branches => MembersRun::Branch {
                    branch: p.refname.clone(),
                    commit: p.oid.clone(),
                },
                Some((_, true)) => off("a members-only branch"),
                Some((_, false)) => MembersRun::Public,
                None => MembersRun::Skip(format!(
                    "{} is not listed by `dg ci refs` (deleted since it moved)",
                    p.refname
                )),
            }
        }
        Trigger::Pull { event, .. } => {
            let pr = &event.pr;
            let source = pr.source_ref_name.as_deref().unwrap_or_default();
            let from_members = !pr.is_fork() && refs.is_members_only(source);
            if pr.is_public() && !from_members {
                return MembersRun::Public;
            }
            if !repo.members_branches {
                return off("a members-only pull request");
            }
            if !from_members {
                return MembersRun::Skip(
                    "a members-only pull request from a public branch or a fork: its branch's \
                     own runs test that commit"
                        .into(),
                );
            }
            match &pr.real_head_oid {
                Some(real) => MembersRun::Branch {
                    branch: source.to_string(),
                    commit: real.to_ascii_lowercase(),
                },
                None => MembersRun::Skip(
                    "its real head could not be read (dg pr view gave none)".into(),
                ),
            }
        }
    }
}

/// [`list_members`]' reading of `dg collab list --json`. The owner counts as a maintainer
/// whether or not it holds a maintainer document.
///
/// A list without `"roles": true` comes from a dg older than RC2 member roles, which lists
/// triage members and readers as "writer": it is refused, so their PRs never get a writer's
/// trusted-runner treatment.
pub fn members_of(v: &serde_json::Value) -> Result<Members> {
    let rows = v["members"]
        .as_array()
        .context("dg collab list: no members")?;
    if v["roles"].as_bool() != Some(true) {
        bail!(
            "dg collab list: no member roles (dg too old for this runner: it lists triage \
             members and readers as writers); upgrade dg"
        );
    }
    let mut m = Members::new();
    for r in rows {
        let (Some(id), Some(role)) = (r["identityId"].as_str(), r["role"].as_str()) else {
            continue;
        };
        let role = match role {
            "maintainer" => Author::Maintainer,
            "writer" => Author::Writer,
            // A role this runner does not know is not a member's; triage members and readers
            // (RC2 member roles) cannot push, so they are strangers here too.
            _ => continue,
        };
        let held = m.entry(id.to_string()).or_insert(role);
        *held = (*held).max(role);
    }
    let owner = v["ownerId"]
        .as_str()
        .context("dg collab list: no ownerId (dg too old for this runner)")?;
    m.insert(owner.to_string(), Author::Maintainer);
    Ok(m)
}

/// Who `id` is among `members`.
pub fn author_of(members: &Members, id: &str) -> Author {
    members.get(id).copied().unwrap_or(Author::Stranger)
}

/// Keep in `plan` only what reports check `only` under `trig`: the workflows with a job of
/// that check name (all their jobs run), and a broken file whose failure carries it.
pub fn keep_check(plan: &mut workflow::Plan, trig: &Trigger, only: &str) {
    let reports = |wf: &workflow::Workflow| {
        wf.jobs
            .iter()
            .any(|j| trig.check_name(&j.check_name) == only)
    };
    plan.run.retain(reports);
    plan.path_filtered.retain(reports);
    plan.broken
        .retain(|b| trig.check_name(&format!("{} (invalid workflow)", b.file.display())) == only);
}

/// One CI re-run request as `dg --json ci reruns` gives it.
#[derive(Debug, Clone, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RerunRow {
    /// The request's event id.
    pub id: String,
    /// The pull request's number.
    pub number: u64,
    /// The commit (hex).
    pub sha: String,
    /// The check to run again; `None`: every check of the head (the PR's and its branch's push runs).
    #[serde(default)]
    pub check: Option<String>,
    /// Who asked.
    pub requester: String,
    /// When (`$createdAt`, ms).
    pub created_at: u64,
    /// Whether it counts: the owner's, or a maintainer's or writer's at the time
    /// (`forge_core::rules::ci_rerun::rerun_counts`, judged by dg).
    pub counts: bool,
}

/// The repository's CI re-run requests written at or after `since` (ms), oldest first.
pub fn list_reruns(cfg: &Config, repo: &RepoConfig, since: u64) -> Result<Vec<RerunRow>> {
    let since = since.to_string();
    let v = dg_read(cfg, repo, &["ci", "reruns", &repo.repo, "--since", &since])?;
    serde_json::from_value(v["requests"].clone()).context("dg ci reruns: unexpected rows")
}

/// The per-repo directory under the state dir.
pub fn repo_dir(cfg: &Config, repo: &RepoConfig) -> PathBuf {
    cfg.state_dir
        .join("work")
        .join(repo.repo.replace('/', "__"))
}

/// Fetch `refname` of `url` into the repo's bare cache as `dest` (dash:// serves full and
/// partial fetches, not shallow ones: E205), so each run fetches only what is new. Returns the
/// fetched tip.
fn fetch(cfg: &Config, src: &Source<'_>, refname: &str, dest: &str) -> Result<String> {
    init_cache(cfg, src)?;
    let spec = format!("+{refname}:{dest}");
    // git follows the tags that point into what it fetched; a fork's tags must never reach a
    // checkout, where they would shadow the repository's own.
    let mut args = vec!["fetch", "-q"];
    if !src.tags {
        args.push("--no-tags");
    }
    args.extend(["--", src.url, spec.as_str()]);
    cache_git(cfg, src, &args)?;
    Ok(cache_git(cfg, src, &["rev-parse", dest])?
        .trim()
        .to_string())
}

/// `git` on `src`'s bare cache, with the runner's key only when `src` is [`Source::keyed`].
fn cache_git(cfg: &Config, src: &Source<'_>, args: &[&str]) -> Result<String> {
    let mut c = with_network(Command::new(&cfg.bin.git), cfg);
    if !src.keyed {
        c.env_remove("DASH_FORGE_KEY");
    }
    c.arg("--git-dir").arg(src.cache).args(args);
    output(&mut c, &format!("git {}", args.first().unwrap_or(&"")))
}

/// Create `src`'s bare cache when it does not exist yet.
fn init_cache(cfg: &Config, src: &Source<'_>) -> Result<()> {
    if !src.cache.join("HEAD").exists() {
        std::fs::create_dir_all(src.cache)?;
        cache_git(cfg, src, &["init", "-q", "--bare"])?;
    }
    Ok(())
}

/// Where a fetch reads from and into.
struct Source<'a> {
    url: &'a str,
    /// The bare cache it fetches into.
    cache: &'a Path,
    /// Whether git reads with the runner's key: a private repository's runs and a members-only
    /// branch's. A public run of a public repository reads without it, so a member identity's
    /// git never brings members-only objects or tags into the cache public runs check out from.
    keyed: bool,
    /// Whether tags pointing into the fetched history come along (the repository's own only).
    tags: bool,
}

/// Fetch `refname` and check that it is at `oid`: what runs is what the ref holds.
fn fetch_at(cfg: &Config, src: &Source<'_>, refname: &str, oid: &str) -> Result<()> {
    validate_oid(oid, "commit")?;
    let tip = fetch(cfg, src, refname, "refs/forge-runner/fetched")?;
    if tip != oid {
        bail!(
            "{refname} is at {tip}, not {oid} (it moved, or the PR names another commit); the \
             next poll tries again"
        );
    }
    Ok(())
}

/// Fetch members-only branch `refname` at `oid` into the members cache, with every public branch
/// beside it: a members-only branch's packs hold only what its public bases lack (DESIGN D22), so
/// a cache without those bases could not take it ("did not send all necessary objects").
fn fetch_members(
    cfg: &Config,
    src: &Source<'_>,
    refname: &str,
    oid: &str,
    audiences: &RefAudiences,
) -> Result<()> {
    validate_oid(oid, "commit")?;
    init_cache(cfg, src)?;
    let mut specs = vec![format!("+{refname}:refs/forge-runner/fetched")];
    specs.extend(audiences.public_branches().map(|r| {
        format!(
            "+{r}:refs/forge-runner/public/{}",
            r.trim_start_matches("refs/heads/")
        )
    }));
    let mut args = vec!["fetch", "-q", "--no-tags", "--", src.url];
    args.extend(specs.iter().map(String::as_str));
    cache_git(cfg, src, &args)?;
    let tip = cache_git(cfg, src, &["rev-parse", "refs/forge-runner/fetched"])?
        .trim()
        .to_string();
    if tip != oid {
        bail!("{refname} is at {tip}, not {oid} (it moved); the next poll tries again");
    }
    Ok(())
}

/// A fresh clone of the cache in `dir`, detached at `oid`: act reads `github.sha` and
/// `github.ref` from the checkout's git metadata. Its origin is the cache on disk, never
/// dash://, and nothing a job writes survives into the next run.
fn checkout(cfg: &Config, cache: &Path, oid: &str, dir: &Path) -> Result<()> {
    validate_oid(oid, "commit")?;
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    let mut clone = Command::new(&cfg.bin.git);
    clone
        .args(["clone", "-q", "--no-checkout", "--no-hardlinks", "--"])
        .arg(cache)
        .arg(dir);
    output(&mut clone, "git clone (local cache)")?;
    let mut co = Command::new(&cfg.bin.git);
    co.arg("-C").arg(dir).args([
        "-c",
        "advice.detachedHead=false",
        "checkout",
        "-q",
        "--detach",
        "--end-of-options",
        oid,
        "--",
    ]);
    output(&mut co, "git checkout")?;
    Ok(())
}

/// How the changed paths are listed: the plumbing `diff-tree`, which no user config alters
/// (porcelain `git diff` follows `diff.relative` and `diff.ignoreSubmodules`, and `.gitmodules`
/// the PR's author writes), run against the bare cache so every path is listed from the top.
/// `--ignore-submodules=none` counts a submodule's new commit even when a setting says to ignore
/// it, and `--no-renames` lists a rename as both of its paths. A path hidden from this list
/// would hide it from a workflow's `paths` filter and skip a required workflow. The same
/// arguments as `dg pr create`'s code owner lookup (`crates/dg/src/pr/owners.rs`).
const CHANGED_PATHS_ARGS: [&str; 6] = [
    "diff-tree",
    "-r",
    "-z",
    "--name-only",
    "--no-renames",
    "--ignore-submodules=none",
];

/// The paths changed from `from` to `to` in the cache. With `since_merge_base` the change is
/// from the two commits' merge base (`git diff from...to`, a PR's changes); otherwise between
/// the two commits themselves (`from..to`, a push's).
fn changed_paths(
    cfg: &Config,
    cache: &Path,
    from: &str,
    to: &str,
    since_merge_base: bool,
) -> Option<Vec<String>> {
    if !is_valid_oid(from) || !is_valid_oid(to) {
        eprintln!("forge-runner: invalid commit id in changed_paths ({from:?}, {to:?})");
        return None;
    }
    let range = format!("{from}{}{to}", if since_merge_base { "..." } else { ".." });
    let read = || -> Result<String> {
        let from = if since_merge_base {
            let mut mb = Command::new(&cfg.bin.git);
            mb.arg("--git-dir")
                .arg(cache)
                .args(["merge-base", "--", from, to]);
            let base = output(&mut mb, "git merge-base")?.trim().to_string();
            validate_oid(&base, "merge-base")?;
            base
        } else {
            from.to_string()
        };
        let mut c = Command::new(&cfg.bin.git);
        c.arg("--git-dir")
            .arg(cache)
            .args(CHANGED_PATHS_ARGS)
            .args(["--end-of-options", from.as_str(), to, "--"]);
        output(&mut c, "git diff-tree")
    };
    let out = read()
        .map_err(|e| eprintln!("forge-runner: the changes {range} could not be read: {e:#}"))
        .ok()?;
    Some(
        out.split('\0')
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
    )
}

/// The first configured workflow directory the commit has (every path component from `checkout`
/// down is a real directory with no symlinks, and canonicalizes within `checkout`).
fn workflow_dir(cfg: &Config, checkout: &Path) -> Option<PathBuf> {
    cfg.workflow_dirs
        .iter()
        .find_map(|d| workflow::check_checkout_dir(checkout, Path::new(d)).ok())
}

/// The `on.schedule` cron expressions of the workflows `refname` holds at `oid` (fetched into the
/// repository's cache, then read from git: no checkout), each with the workflow file that lists
/// it, from the first configured workflow directory the commit has, as a run reads them. A file
/// a run would refuse whole (not YAML, a merge key, no jobs) lists none, and is logged.
pub fn scheduled_crons(
    cfg: &Config,
    repo: &RepoConfig,
    refname: &str,
    oid: &str,
) -> Result<Vec<(String, String)>> {
    validate_oid(oid, "commit")?;
    let cache = repo_dir(cfg, repo).join("cache.git");
    let url = repo.url();
    // a public repository's default branch is read without the key ([`Source::keyed`])
    let keyed = ref_audiences(cfg, repo).is_ok_and(|a| a.private);
    let own = Source {
        url: &url,
        cache: &cache,
        tags: true,
        keyed,
    };
    fetch_at(cfg, &own, refname, oid)?;
    let git = |args: &[&str]| {
        let mut c = Command::new(&cfg.bin.git);
        c.arg("--git-dir").arg(&cache).args(args);
        output(&mut c, &format!("git {}", args.first().unwrap_or(&"")))
    };
    let mut out = Vec::new();
    for dir in &cfg.workflow_dirs {
        let dir = format!("{}/", dir.trim_end_matches('/'));
        // `<mode> <type> <oid> <size>\t<path>` per entry.
        let listing = git(&["ls-tree", "-l", "-z", "--end-of-options", oid, "--", &dir])?;
        if listing.is_empty() {
            continue;
        }
        for (meta, path) in listing.split('\0').filter_map(|e| e.split_once('\t')) {
            let m: Vec<&str> = meta.split_whitespace().collect();
            // Regular files only (no symlinks or submodules), as a run reads them.
            let [mode, "blob", blob, size] = m[..] else {
                continue;
            };
            let yaml = Path::new(path)
                .extension()
                .is_some_and(|x| x == "yml" || x == "yaml");
            if !matches!(mode, "100644" | "100755")
                || !is_valid_oid(blob)
                || !yaml
                || size
                    .parse::<u64>()
                    .map_or(true, |n| n > workflow::MAX_WORKFLOW_BYTES)
            {
                continue;
            }
            let text = git(&["cat-file", "blob", blob])?;
            match workflow::read_workflow(Path::new(path), &text, true, &[]) {
                Ok((_, on)) => out.extend(
                    workflow::schedule_crons(&on)
                        .into_iter()
                        .map(|c| (c, path.to_string())),
                ),
                Err(why) => eprintln!(
                    "forge-runner: {} {path}: its schedules do not run: {why}",
                    repo.repo
                ),
            }
        }
        // The first directory the commit has is the one that runs.
        break;
    }
    Ok(out)
}

/// The repository's default branch (`dg repo view`), short (`main`).
pub fn default_branch_name(cfg: &Config, repo: &RepoConfig) -> Result<String> {
    let v = dg_read(
        cfg,
        repo,
        &["repo", "view", &repo.repo, "--skip-security-policy"],
    )?;
    v["defaultBranch"]
        .as_str()
        .map(str::to_string)
        .context("dg repo view: no defaultBranch")
}

/// The runner's clock, ms since 1970.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// What narrows or annotates one run.
#[derive(Debug, Clone, Default)]
pub struct RunOpts {
    /// Only the workflows that report this check (a re-run of one check): every job of each
    /// such workflow runs, as GitHub re-runs a workflow's jobs. `None`: every workflow.
    pub only: Option<String>,
    /// Who asked for this run (a CI re-run request's writer), named in each summary and in the
    /// event (`forge.rerun_requested_by`).
    pub requested_by: Option<String>,
    /// A re-run of a pull request's checks: its workflows are those of any activity the runner
    /// runs PRs on ([`workflow::PullFacts::any_type`]), not only the trigger's own.
    pub rerun: bool,
}

/// What a run produced: each check name and its conclusion.
#[derive(Debug, Default)]
pub struct Ran {
    pub checks: Vec<(String, &'static str)>,
}

/// Report one step of one run; a failed report is logged, not fatal (the run goes on, and a
/// later report of the same run id carries the state forward). Returns whether dg succeeded.
fn report(cfg: &Config, r: &Report<'_>) -> bool {
    let mut cmd = with_network(Command::new(&cfg.bin.dg), cfg);
    cmd.args(report_args(cfg, r));
    match output(&mut cmd, "dg ci report") {
        Ok(out) => {
            let v = serde_json::from_str::<serde_json::Value>(&out).unwrap_or_default();
            eprintln!(
                "forge-runner: {} {} = {} ({})",
                r.repo,
                r.name,
                r.conclusion.unwrap_or(r.status),
                v["status"].as_str().unwrap_or_default()
            );
            // Uploaded, but past what the run's artifact list holds.
            if let Some(left) = v["artifactsLeftOut"].as_array().filter(|a| !a.is_empty()) {
                eprintln!(
                    "forge-runner: {} {}: artifacts not recorded (the list is full): {}",
                    r.repo,
                    r.name,
                    left.iter()
                        .filter_map(serde_json::Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                );
            }
            true
        }
        Err(e) => {
            eprintln!(
                "forge-runner: report of {} {} failed: {e:#}",
                r.repo, r.name
            );
            false
        }
    }
}

/// What every workflow file of one run shares.
struct RunCtx<'a> {
    cfg: &'a Config,
    repo: &'a RepoConfig,
    trig: &'a Trigger,
    /// [`Trigger::key`]: the ref and commit reports are keyed by.
    key: &'a Push,
    checkout: &'a Path,
    event: &'a Path,
    secrets: Option<&'a Path>,
    secret_values: &'a [(String, String)],
    logs: &'a Path,
    run_dir: &'a Path,
    deadline: Instant,
    /// Appended to every summary (who asked for a re-run).
    note: String,
    /// When this run started (ms since 1970): part of every job's run id ([`external_id`]).
    attempt: u64,
    /// A members-only branch's run: the branch ([`MembersRun::Branch`]).
    members: Option<&'a str>,
}

impl RunCtx<'_> {
    /// A report of check `name` (`id` its job, `file` its workflow) with `status` and nothing
    /// else yet.
    fn report_of(&self, file: &Path, id: &str, name: &str, status: &'static str) -> Report<'_> {
        Report {
            repo: &self.repo.repo,
            oid: &self.key.oid,
            name: self.trig.check_name(name),
            external_id: external_id(&self.repo.repo, self.key, file, id, self.attempt),
            status,
            conclusion: None,
            summary: None,
            log: None,
            artifacts: Vec::new(),
            members_branch: self.members,
        }
    }

    /// `r` as a members-only branch's run reports it: its summary moved to the top of its log
    /// (a new file beside the job's log), which `dg` uploads sealed for members, and no
    /// artifacts. A public run's report is unchanged.
    fn sealed<'r>(&self, mut r: Report<'r>) -> Report<'r> {
        if self.members.is_none() {
            return r;
        }
        r.artifacts.clear();
        let Some(summary) = r.summary.take() else {
            return r;
        };
        let mut text = format!("{summary}\n\n");
        if let Some(log) = &r.log {
            text.push_str(&std::fs::read_to_string(log).unwrap_or_default());
        }
        let path = self
            .logs
            .join(format!("{}.members.log", r.external_id.replace(':', "-")));
        match std::fs::write(&path, text) {
            Ok(()) => r.log = Some(path),
            Err(e) => eprintln!("forge-runner: the members-only log could not be written: {e}"),
        }
        r
    }

    /// A completed `failure` for a reason the runner found itself (bad YAML, a refused job):
    /// the check run says why, and nothing ran. Returns the check's name. A report that cannot
    /// be delivered is kept for the next polls ([`report_or_keep`]).
    fn refuse(&self, file: &Path, id: &str, name: &str, why: &str) -> String {
        let r = self.sealed(Report {
            conclusion: Some("failure"),
            summary: Some(format!("forge-runner did not run this: {why}")),
            ..self.report_of(file, id, name, "completed")
        });
        report_or_keep(self.cfg, &r);
        r.name
    }
}

/// What a run fetched: the cache holding its commit, the paths it changes, the PR's base
/// branch (short), and act's event.
struct Fetched {
    cache: PathBuf,
    changed: Option<Vec<String>>,
    base: Option<String>,
    event: serde_json::Value,
}

/// Fetch what `trig` runs and build its event. The repository's own history is cached across
/// runs; a fork's head goes into a cache of this run's own, deleted with it, and brings no
/// tags, so a fork's objects and refs never reach the cache push runs (with their secrets) are
/// checked out from.
///
/// A members-only branch's run (`commit` given: the real commit) fetches into a cache of its own,
/// `members.git`, so its objects never reach the checkouts of public runs, whose logs anyone
/// reads.
fn fetch_run(
    cfg: &Config,
    repo: &RepoConfig,
    trig: &Trigger,
    run_dir: &Path,
    trusted: bool,
    members_commit: Option<&str>,
    audiences: &RefAudiences,
) -> Result<Fetched> {
    let fork = matches!(trig, Trigger::Pull { event, .. } if event.pr.is_fork());
    let members = members_commit.is_some();
    let cache = if fork {
        run_dir.join("fork.git")
    } else if members {
        repo_dir(cfg, repo).join("members.git")
    } else {
        repo_dir(cfg, repo).join("cache.git")
    };
    let repo_url = repo.url();
    let keyed = audiences.private || members;
    let own = Source {
        url: &repo_url,
        cache: &cache,
        // a members-only branch's run brings no tags: one could be members-only, another's
        tags: !fork && !members,
        keyed,
    };
    let (changed, base, event) = match trig {
        Trigger::Push(p) => {
            if members {
                fetch_members(cfg, &own, &p.refname, &p.oid, audiences)?;
            } else {
                fetch_at(cfg, &own, &p.refname, &p.oid)?;
            }
            let changed = p
                .before
                .as_deref()
                .and_then(|b| changed_paths(cfg, &cache, b, &p.oid, false));
            (changed, None, event_json(&repo.repo, p))
        }
        Trigger::Schedule { push, cron, .. } => {
            fetch_at(cfg, &own, &push.refname, &push.oid)?;
            // GitHub's `schedule` payload: the cron expression that fired. act takes a
            // schedule's `github.ref` from `repository.default_branch`, not from `ref`.
            let mut event = event_json(&repo.repo, push);
            event["schedule"] = json!(cron);
            event["repository"]["default_branch"] = json!(short_ref(&push.refname));
            (None, None, event)
        }
        Trigger::Pull { event: ev, .. } => {
            let pr = &ev.pr;
            let source = pr
                .source_ref_name
                .as_deref()
                .context("the PR names no source branch")?;
            let url = repo.pull_source_url(pr);
            let head = Source {
                url: &url,
                cache: &cache,
                tags: false,
                keyed,
            };
            // a members-only PR's head is a blind: git has the real commit behind it
            let commit = members_commit.unwrap_or(&pr.head_oid);
            if members {
                fetch_members(cfg, &head, source, commit, audiences)?;
            } else {
                fetch_at(cfg, &head, source, commit)?;
            }
            // The base, for `base.sha` and the PR's changed paths (`base...head`).
            let base = fetch(cfg, &own, pr.base(), "refs/forge-runner/base")
                .map_err(|e| eprintln!("forge-runner: {}: base not fetched: {e:#}", repo.repo))
                .ok();
            let changed = base
                .as_deref()
                .and_then(|b| changed_paths(cfg, &cache, b, commit, true));
            let mut event = pull_event_json(&repo.repo, ev, base.as_deref(), &url, trusted);
            if members {
                // what the job checks out and reads: the real commit, never the blind
                event["pull_request"]["head"]["sha"] = json!(commit);
                if event.get("after").is_some() {
                    event["after"] = json!(commit);
                }
                // a synchronize's `before` is the previous blind, which no git has
                if let Some(o) = event.as_object_mut() {
                    o.remove("before");
                }
            }
            (changed, Some(short_ref(pr.base()).to_string()), event)
        }
    };
    Ok(Fetched {
        cache,
        changed,
        base,
        event,
    })
}

/// Run `trig` for `repo`: every job of every workflow file that runs on it, reported queued →
/// in_progress → completed, one act run per file. Secrets go to act only when
/// [`Trigger::trusted`]. `run_dir` is this run's own directory (checkout, event, logs, act's
/// caches).
#[allow(clippy::too_many_lines)]
pub fn run(
    cfg: &Config,
    repo: &RepoConfig,
    trig: &Trigger,
    opts: &RunOpts,
    run_dir: &Path,
) -> Result<Ran> {
    let key = trig.key();
    validate_oid(&key.oid, "commit")?;
    let trusted = trig.trusted(repo);
    let mut ran = Ran::default();
    // Who can see what it runs: a members-only branch's run reports on blinds under opaque
    // names, and one this runner may not run is skipped (DESIGN §4.3).
    let audiences = ref_audiences(cfg, repo)?;
    let (members, commit) = match members_run(repo, trig, &audiences) {
        MembersRun::Public => (None, key.oid.clone()),
        MembersRun::Branch { branch, commit } => {
            validate_oid(&commit, "members commit")?;
            (Some(branch), commit)
        }
        MembersRun::Skip(why) => {
            eprintln!(
                "forge-runner: {} {} not run: {why}",
                repo.repo,
                trig.label()
            );
            return Ok(ran);
        }
        MembersRun::Unknown(why) => bail!("{why}"),
    };
    let mut f = fetch_run(
        cfg,
        repo,
        trig,
        run_dir,
        trusted,
        members.as_ref().map(|_| commit.as_str()),
        &audiences,
    )?;
    if let Some(who) = &opts.requested_by {
        f.event["forge"]["rerun_requested_by"] = json!(who);
    }
    let co = run_dir.join("checkout");
    checkout(cfg, &f.cache, &commit, &co)?;
    let Some(wf_dir) = workflow_dir(cfg, &co) else {
        eprintln!(
            "forge-runner: {} {} has no {}; nothing to run",
            repo.repo,
            &key.oid[..12],
            cfg.workflow_dirs.join(" or ")
        );
        return Ok(ran);
    };
    let changed = f.changed.as_deref();
    let facts = match (trig, &f.base) {
        (Trigger::Pull { event, .. }, Some(base)) => Facts::PullRequest(PullFacts {
            base,
            action: event.action,
            changed,
            any_type: opts.rerun,
        }),
        (Trigger::Schedule { cron, earlier, .. }, _) => Facts::Schedule(cron, earlier),
        _ => Facts::Push(PushFacts {
            refname: &key.refname,
            changed,
        }),
    };
    let labels: Vec<&str> = cfg.platforms.keys().map(String::as_str).collect();
    let allow = trig.allows_container_options(repo);
    let mut plan = workflow::plan(&co, &wf_dir, &facts, allow, &labels);
    if matches!(trig, Trigger::Schedule { .. }) {
        // A broken file is reported on its push, not again at every scheduled time.
        plan.broken.clear();
    }
    if let Some(only) = &opts.only {
        keep_check(&mut plan, trig, only);
        if plan.run.is_empty() && plan.broken.is_empty() && plan.path_filtered.is_empty() {
            eprintln!(
                "forge-runner: {} {}: no workflow here reports the check {only:?}; nothing re-run",
                repo.repo,
                &key.oid[..12]
            );
            return Ok(ran);
        }
    }
    // Environments' values ([`envs`]): looked up before anything is reported, so a lookup that
    // fails (a network error) retries the whole run, not half of it. Never for an untrusted run.
    let looked = if trusted {
        look_up_environments(cfg, repo, &plan)?
    } else {
        BTreeMap::new()
    };
    let nonce = envs::nonce()?;
    let event_path = run_dir.join("event.json");
    std::fs::write(&event_path, serde_json::to_vec(&f.event)?)?;
    let secrets = trusted.then(|| repo.secrets_file.clone()).flatten();
    let secret_values = secrets
        .as_deref()
        .map(read_secret_values)
        .transpose()?
        .unwrap_or_default();
    let logs = run_dir.join("logs");
    std::fs::create_dir_all(&logs)?;
    let deadline = Instant::now() + Duration::from_secs(cfg.job_timeout_secs);
    let ctx = RunCtx {
        cfg,
        repo,
        trig,
        key: &key,
        checkout: &co,
        event: &event_path,
        secrets: secrets.as_deref(),
        secret_values: &secret_values,
        logs: &logs,
        run_dir,
        deadline,
        note: opts
            .requested_by
            .as_ref()
            .map_or_else(String::new, |w| format!(", re-run requested by {w}")),
        attempt: now_ms(),
        members: members.as_deref(),
    };
    for b in &plan.broken {
        let name = format!("{} (invalid workflow)", b.file.display());
        let name = ctx.refuse(&b.file, "", &name, &b.reason);
        ran.checks.push((name, "failure"));
    }
    if !plan.path_filtered.is_empty() {
        let policy = match &opts.only {
            Some(_) => Err(anyhow::anyhow!("not read: a re-run names its check")),
            None => dg_read(cfg, repo, &["repo", "policy", "show", &repo.repo]),
        };
        let skips = judge_filtered(repo, trig, opts.only.as_deref(), policy, &mut plan);
        if !plan.path_filtered.is_empty() {
            skip_filtered(&ctx, &plan, &skips, &mut ran);
        } else if plan.run.is_empty() {
            if let Some(only) = &opts.only {
                eprintln!(
                    "forge-runner: {} {}: no workflow here reports the check {only:?}; nothing re-run",
                    repo.repo,
                    &key.oid[..12]
                );
            }
        }
    }
    for wf in &mut plan.run {
        let given = envs::apply(wf, trusted, &looked, &nonce);
        run_workflow(&ctx, wf, &given, &mut ran)?;
    }
    Ok(ran)
}

/// Look up every environment `plan`'s workflows name (those a push's `paths` filter left out
/// too: a required job among them runs), each once.
fn look_up_environments(
    cfg: &Config,
    repo: &RepoConfig,
    plan: &workflow::Plan,
) -> Result<BTreeMap<String, envs::Lookup>> {
    let all: Vec<&workflow::Workflow> = plan.run.iter().chain(&plan.path_filtered).collect();
    envs::named(&all)
        .into_iter()
        .map(|env| {
            let found = read_environment(cfg, repo, &env)?;
            if let envs::Lookup::Unavailable { detail: why, .. } = &found {
                eprintln!(
                    "forge-runner: {}: environment {env} not given: {why}",
                    repo.repo
                );
            }
            Ok((env, found))
        })
        .collect()
}

/// `dg --json ci env <repo> --env <env>`, signed for by the runner's identity (DASH_FORGE_KEY,
/// which must hold its encryption key): the environment's entries when it is shared with this
/// runner by name.
fn read_environment(cfg: &Config, repo: &RepoConfig, env: &str) -> Result<envs::Lookup> {
    let mut cmd = with_network(Command::new(&cfg.bin.dg), cfg);
    cmd.args(["--json", "ci", "env", &repo.repo, "--env", env])
        .stdin(Stdio::null());
    let out = cmd.output().context("dg ci env: could not start")?;
    envs::parse_lookup(
        out.status.success(),
        &String::from_utf8_lossy(&out.stdout),
        &String::from_utf8_lossy(&out.stderr),
    )
}

/// What [`skip_filtered`] may report: the check names (`None`: every filtered one), and who
/// changes no selected file ("PR #4 changes").
struct Skips {
    wanted: Option<BTreeSet<String>>,
    subject: String,
}

/// The check names of `plan`'s workflows that run here.
fn running_checks(plan: &workflow::Plan, trig: &Trigger) -> BTreeSet<String> {
    plan.run
        .iter()
        .flat_map(|wf| &wf.jobs)
        .map(|j| trig.check_name(&j.check_name))
        .collect()
}

/// Settle `plan.path_filtered`, the workflows a `paths` filter alone left out, against what a
/// merge waits for. The branch policy is read first, so a filtered workflow none of whose checks
/// it requires costs nothing more.
///
/// * A pull request's changes are the whole PR, so its filtered workflows stay in
///   `plan.path_filtered`, narrowed to those with a check to report `skipped` ([`Skips`]).
/// * A push's changes are only its own commits, not the PR's, so a skip there could pass a
///   required check on a head whose earlier commits it never ran on. Instead each job whose
///   check the policy requires (and the jobs it needs) moves to `plan.run` and runs for real,
///   whatever the filter says; when the policy can't be read, every filtered job runs. Nothing
///   is skipped on a push.
fn judge_filtered(
    repo: &RepoConfig,
    trig: &Trigger,
    only: Option<&str>,
    policy: std::result::Result<serde_json::Value, anyhow::Error>,
    plan: &mut workflow::Plan,
) -> Skips {
    let running = running_checks(plan, trig);
    // Nothing else reports here: under a policy requiring every check, the filtered ones are
    // then the only checks the head can get.
    let alone = plan.broken.is_empty() && running.is_empty();
    // Why every filtered check is wanted, when it is (`wanted` is `None`).
    let mut every = "the branch policy requires every check, and nothing else reports here";
    let wanted = match only {
        Some(o) => Some(BTreeSet::from([o.to_string()])),
        None => match policy {
            Ok(v) => checks_to_skip(&v, alone),
            Err(e) => {
                every = "the branch policy could not be read";
                eprintln!(
                    "forge-runner: {}: branch policy not read, so every path-filtered check is {}: {e:#}",
                    repo.repo,
                    if matches!(trig, Trigger::Push(_)) { "run" } else { "reported" }
                );
                None
            }
        },
    };
    let required = |wf: &workflow::Workflow| -> BTreeSet<String> {
        wf.jobs
            .iter()
            .filter(|j| {
                let name = trig.check_name(&j.check_name);
                !running.contains(&name) && wanted.as_ref().is_none_or(|w| w.contains(&name))
            })
            .map(|j| j.id.clone())
            .collect()
    };
    if let Trigger::Push(push) = trig {
        for wf in std::mem::take(&mut plan.path_filtered) {
            let jobs = required(&wf);
            if jobs.is_empty() {
                continue;
            }
            let why = if wanted.is_none() {
                every.to_string()
            } else {
                let names: Vec<String> = wf
                    .jobs
                    .iter()
                    .filter(|j| jobs.contains(&j.id))
                    .map(|j| format!("{:?}", trig.check_name(&j.check_name)))
                    .collect();
                format!("the branch policy requires {}", names.join(", "))
            };
            eprintln!(
                "forge-runner: {} {}: {} runs although its `paths` filter leaves this push out: {why}",
                repo.repo,
                push.refname,
                wf.file.display()
            );
            plan.run.push(wf.only_jobs(&jobs));
        }
    } else {
        plan.path_filtered.retain(|wf| !required(wf).is_empty());
    }
    Skips {
        wanted,
        subject: format!("{} changes", trig.label()),
    }
}

/// Which of a pull request's path-filtered checks get a report, from `dg repo policy show
/// --json`: the required names, or `None` for every one. With `requireChecks` and no names, the
/// policy requires every check the head has and at least one, so a head where nothing else
/// reports (`alone`) gets every filtered check; otherwise those checks are not required.
fn checks_to_skip(policy: &serde_json::Value, alone: bool) -> Option<BTreeSet<String>> {
    let names: BTreeSet<String> = policy["policy"]["requiredChecks"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(serde_json::Value::as_str)
                .filter(|n| !n.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let require_all = names.is_empty() && policy["policy"]["requireChecks"].as_bool() == Some(true);
    (!(require_all && alone)).then_some(names)
}

/// Report the checks of the workflows a pull request's paths filtered out (`plan.path_filtered`;
/// pull requests only: a push runs its required filtered jobs instead, [`judge_filtered`]) that a
/// merge waits for, so they are decided instead of waiting for a run that will never come
/// (GitHub's "Expected — waiting for status" trap): `skipped`, which counts as passed, or the
/// refusal a job the runner never runs gets wherever it runs. `subject` says who changes no
/// selected file ("PR #4 changes"). A check is reported when the branch policy requires it
/// ([`checks_to_skip`]; every one when the policy can't be read, and under a policy requiring
/// every check only when nothing else reports in this run and `alone` holds) or a re-run asks
/// for it (`only`), and never when a workflow that runs here reports the same name. Other
/// checks get nothing: each report is a paid write.
///
/// A report that cannot be delivered is kept for the next polls ([`report_or_keep`]).
fn skip_filtered(c: &RunCtx<'_>, plan: &workflow::Plan, skips: &Skips, ran: &mut Ran) {
    let running = running_checks(plan, c.trig);
    for wf in &plan.path_filtered {
        for j in &wf.jobs {
            let name = c.trig.check_name(&j.check_name);
            if running.contains(&name) || skips.wanted.as_ref().is_some_and(|w| !w.contains(&name))
            {
                continue;
            }
            let (conclusion, summary) = match &j.refused {
                Some(why) => ("failure", format!("forge-runner did not run this: {why}")),
                None => (
                    "skipped",
                    format!(
                        "Skipped: {} no file this workflow's `paths` filters select{}.",
                        skips.subject, c.note
                    ),
                ),
            };
            let r = c.sealed(Report {
                conclusion: Some(conclusion),
                summary: Some(summary),
                ..c.report_of(&wf.file, &j.id, &j.check_name, "completed")
            });
            report_or_keep(c.cfg, &r);
            ran.checks.push((r.name, conclusion));
        }
    }
}

/// Run one workflow file with act (its refused jobs reported, not run) and report its jobs.
/// `given`: what its jobs' environments give ([`envs::apply`]).
#[allow(clippy::too_many_lines)]
fn run_workflow(
    c: &RunCtx<'_>,
    wf: &workflow::Workflow,
    given: &envs::Given,
    ran: &mut Ran,
) -> Result<()> {
    let (refused, runnable): (Vec<&Job>, Vec<&Job>) =
        wf.jobs.iter().partition(|j| j.refused.is_some());
    for j in &refused {
        let why = j.refused.as_deref().unwrap_or("");
        let name = c.refuse(&wf.file, &j.id, &j.check_name, why);
        ran.checks.push((name, "failure"));
    }
    if runnable.is_empty() {
        return Ok(());
    }
    // Best-effort: the completed report below creates the run if these did not land, and it
    // is the one a failed delivery fails the run for.
    for status in ["queued", "in_progress"] {
        for j in &runnable {
            report(c.cfg, &c.report_of(&wf.file, &j.id, &j.check_name, status));
        }
    }
    let action_cache = c.run_dir.join("act");
    // With refused jobs, or jobs left out ([`workflow::Workflow::only_jobs`]), act gets a copy
    // without them (outside the checkout, where a job cannot rewrite it); else the file itself.
    let workflow_path = match wf.for_act() {
        Some(doc) => {
            let dir = c.run_dir.join("filtered");
            std::fs::create_dir_all(&dir)?;
            let p = dir.join(wf.file.file_name().unwrap_or_default());
            std::fs::write(&p, serde_json::to_vec(&doc)?)?;
            p
        }
        None => c.checkout.join(&wf.file),
    };
    // Each workflow file's uploads in a directory of their own, so they are told apart.
    let art_key = artifacts::file_name(&wf.file.to_string_lossy());
    let art_dir = c
        .cfg
        .artifacts
        .then(|| c.run_dir.join("artifacts").join(&art_key));
    // One value for both: a bare `-s GITHUB_TOKEN` with no token in act's environment would
    // make act prompt for it (on a null stdin, failing the run).
    let token = github_token(c.secret_values);
    let env_names: Vec<String> = given.secrets.iter().map(|(n, _)| n.clone()).collect();
    let args = act::run_args(
        c.cfg,
        &Invocation {
            event_name: c.trig.event_name(),
            checkout: c.checkout,
            workflow: &workflow_path,
            event: c.event,
            secrets: c.secrets,
            github_token: token,
            env_secrets: &env_names,
            action_cache: &action_cache,
            artifacts: art_dir.as_deref(),
        },
    );
    let values = masks(
        c.secret_values
            .iter()
            .map(|(_, v)| v.as_str())
            .chain(given.masks()),
    );
    let started = Instant::now();
    let limit = c.deadline.saturating_duration_since(Instant::now());
    let (results, timed_out, crashed) =
        run_act(c.cfg, &args, token, &given.secrets, &values, limit);
    if timed_out || crashed {
        sweep_containers(c.cfg);
    }
    let secs = started.elapsed().as_secs();
    let ids: Vec<&str> = runnable.iter().map(|j| j.id.as_str()).collect();
    let mut uploads = match &art_dir {
        Some(d) => job_artifacts(
            d,
            &c.run_dir.join("artifact-zips").join(&art_key),
            &results,
            &ids,
        ),
        None => BTreeMap::new(),
    };
    let mut unreported = Vec::new();
    for j in runnable {
        let outcome = results.outcome(&j.id);
        let conclusion = outcome.conclusion(timed_out);
        let log_path = c.logs.join(format!("{}.log", j.id));
        let raw = results.logs.get(&j.id).map_or("", String::as_str);
        // The job ran: a log that cannot be written leaves the report without one, never fails
        // the run (a poll would run the jobs again).
        let log = match std::fs::write(&log_path, redact(raw, &values)) {
            Ok(()) => Some(log_path),
            Err(e) => {
                eprintln!(
                    "forge-runner: the log of {} could not be written: {e}",
                    j.id
                );
                None
            }
        };
        let why = match (outcome, timed_out, crashed) {
            (Outcome::Unfinished, true, _) => " (stopped at the time limit)",
            (Outcome::Unfinished, _, true) => " (act exited without a result for this job)",
            (Outcome::Unfinished, _, _) => " (no result from act)",
            _ => "",
        };
        let (files, note) = uploads.remove(&j.id).unwrap_or_default();
        let summary = format!(
            "forge-runner: {conclusion} on {} in {secs}s ({}){}{}{}{why}{note}",
            c.trig.label(),
            wf.file.display(),
            if c.secrets.is_some() {
                ", with secrets"
            } else {
                ""
            },
            given.notes.get(&j.id).copied().unwrap_or(""),
            c.note,
        );
        let r = c.sealed(Report {
            conclusion: Some(conclusion),
            summary: Some(summary),
            log,
            artifacts: files,
            ..c.report_of(&wf.file, &j.id, &j.check_name, "completed")
        });
        if report_or_keep(c.cfg, &r) {
            unreported.push(r.name.clone());
        }
        ran.checks.push((r.name, conclusion));
    }
    if !unreported.is_empty() {
        eprintln!(
            "forge-runner: {} of {} kept for the next polls to report (the jobs are not run again): {}",
            if unreported.len() == 1 {
                "the result"
            } else {
                "the results"
            },
            wf.file.display(),
            unreported.join(", ")
        );
    }
    Ok(())
}

/// The waits between attempts at a check's completed report ([`report_completed`]).
const REPORT_BACKOFF: [Duration; 3] = [
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(15),
];

/// Report a job's result, retried with backoff ([`REPORT_BACKOFF`]); an error when no attempt
/// landed, so the caller does not count the run as done. A failed artifact upload must not
/// leave the run in progress for good: when the report with artifacts fails twice, the later
/// retries report the result without them, and say so.
///
/// The first report may have landed anyway (a timeout that "may still land"). A retry that
/// reads the run as completed continues it, and RC2 forge-community freezes a completed run's
/// summary, log and artifacts (S1): `dg ci report` leaves them as stored
/// (`forge_core::ci::EVIDENCE_FIELDS`), so the retry records nothing new instead of being
/// refused with 40128. A retry that reads a node still a block behind is refused (40128, or a
/// stale revision); the run then stands as the first report recorded it.
fn report_completed(cfg: &Config, r: &Report<'_>) -> Result<()> {
    deliver(r, &REPORT_BACKOFF, |r| report(cfg, r), std::thread::sleep)
}

/// Deliver a completed report ([`report_completed`]), else keep it for the next polls to resend
/// ([`crate::pending::keep`]). It never fails the run: a poll would run the push's jobs again,
/// deploy and secret-using steps included, only to report. Returns whether it was not delivered.
fn report_or_keep(cfg: &Config, r: &Report<'_>) -> bool {
    let Err(e) = report_completed(cfg, r) else {
        return false;
    };
    eprintln!("forge-runner: {e:#}");
    if let Err(k) = crate::pending::keep(cfg, r) {
        eprintln!(
            "forge-runner: {} {} could not be kept for the next polls either ({k:#}); send it by hand: dg {}",
            r.repo,
            r.name,
            crate::pending::hand_args(cfg, r).join(" ")
        );
    }
    true
}

/// [`report_completed`] over `send` (true: the report landed), waiting with `sleep` for each of
/// `backoff` before the next attempt.
fn deliver(
    r: &Report<'_>,
    backoff: &[Duration],
    mut send: impl FnMut(&Report<'_>) -> bool,
    mut sleep: impl FnMut(Duration),
) -> Result<()> {
    if send(r) {
        return Ok(());
    }
    let without_artifacts = (!r.artifacts.is_empty()).then(|| Report {
        artifacts: Vec::new(),
        summary: r
            .summary
            .as_ref()
            .map(|s| format!("{s}; artifacts not recorded: their upload failed")),
        ..r.clone()
    });
    for (i, wait) in backoff.iter().enumerate() {
        sleep(*wait);
        // once more as it was (the failure may have been the network), then without artifacts
        let retry = match (i, &without_artifacts) {
            (1.., Some(bare)) => bare,
            _ => r,
        };
        if send(retry) {
            return Ok(());
        }
    }
    bail!(
        "the check {:?} could not be reported ({} attempts)",
        r.name,
        backoff.len() + 1
    )
}

/// Each job's artifacts from act's server directory `dir` (zipped into `out`): at most
/// [`artifacts::MAX_PER_JOB`] files per job, and a note for its summary on what was left out.
fn job_artifacts(
    dir: &Path,
    out: &Path,
    results: &Results,
    jobs: &[&str],
) -> BTreeMap<String, (Vec<PathBuf>, String)> {
    let found = artifacts::collect(dir, out).unwrap_or_else(|e| {
        eprintln!("forge-runner: artifacts not collected: {e:#}");
        artifacts::Collected::default()
    });
    for s in &found.skipped {
        eprintln!("forge-runner: artifact left out: {s}");
    }
    let left_out =
        (!found.skipped.is_empty()).then(|| format!("left out: {}", found.skipped.join("; ")));
    artifacts::assign(&found.artifacts, &results.logs, jobs)
        .into_iter()
        .map(|(job, mine)| {
            let files: Vec<PathBuf> = mine
                .iter()
                .take(artifacts::MAX_PER_JOB)
                .map(|a| a.zip.clone())
                .collect();
            let over = mine.len().saturating_sub(artifacts::MAX_PER_JOB);
            let mut parts = Vec::new();
            if !files.is_empty() {
                parts.push(format!("{} artifact(s)", files.len()));
            }
            if over > 0 {
                parts.push(format!(
                    "{over} more not recorded (at most {})",
                    artifacts::MAX_PER_JOB
                ));
            }
            parts.extend(left_out.clone());
            let note = if parts.is_empty() {
                String::new()
            } else {
                format!("; {}", parts.join(", "))
            };
            (job, (files, note))
        })
        .collect()
}

/// The `KEY=value` pairs of a secrets file (`godotenv` format, as nektos/act parses
/// `--secret-file`).
fn read_secret_values(path: &Path) -> Result<Vec<(String, String)>> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("reading the secrets file {}", path.display()))?;
    Ok(parse_dotenv(&text))
}

/// Parse a single dotenv value starting at `b[*i]`, advancing `*i` past the value (and any
/// trailing comment/newline on its closing line).
fn parse_dotenv_value(text: &str, i: &mut usize) -> String {
    let b = text.as_bytes();
    while *i < b.len() && matches!(b[*i], b' ' | b'\t') {
        *i += 1;
    }
    if *i < b.len() && b[*i] == b'\'' {
        // Single-quoted literal: no escape expansion, may span lines.
        *i += 1;
        let start = *i;
        let mut closed = false;
        while *i < b.len() {
            if b[*i] == b'\'' {
                closed = true;
                break;
            }
            *i += 1;
        }
        let s = text[start..*i].to_string();
        if closed {
            *i += 1;
            while *i < b.len() && b[*i] != b'\n' {
                *i += 1;
            }
        }
        return s;
    }
    if *i < b.len() && b[*i] == b'"' {
        // Double-quoted value: supports `\n`, `\r`, `\"`, `\\`, `\$`, etc., and multi-line.
        *i += 1;
        let mut s = String::new();
        let mut closed = false;
        while *i < b.len() {
            if b[*i] == b'\\' && *i + 1 < b.len() {
                *i += 1;
                let ch = text[*i..].chars().next().unwrap_or_default();
                match ch {
                    'n' => s.push('\n'),
                    'r' => s.push('\r'),
                    other => s.push(other),
                }
                *i += ch.len_utf8();
            } else if b[*i] == b'"' {
                closed = true;
                *i += 1;
                break;
            } else {
                let ch = text[*i..].chars().next().unwrap_or_default();
                s.push(ch);
                *i += ch.len_utf8();
            }
        }
        if closed {
            while *i < b.len() && b[*i] != b'\n' {
                *i += 1;
            }
        }
        return s;
    }
    // Unquoted value: to end of line; strip inline `# comment` after whitespace.
    let start = *i;
    while *i < b.len() && b[*i] != b'\n' {
        *i += 1;
    }
    let raw = text[start..*i].trim_end_matches('\r');
    let mut end = raw.len();
    let rb = raw.as_bytes();
    for j in 0..rb.len() {
        if rb[j] == b'#' && (j == 0 || matches!(rb[j - 1], b' ' | b'\t')) {
            end = j;
            break;
        }
    }
    raw[..end].trim().to_string()
}

/// Parse a `godotenv`-format secrets file: comments, optional `export ` prefix, single-quoted
/// literals (`KEY='val'`), double-quoted values with `\n`/`\r`/`\"`/`\\`/`\$` escapes and
/// multi-line strings, and unquoted values with inline ` # comment` stripping.
fn parse_dotenv(text: &str) -> Vec<(String, String)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let b = text.as_bytes();
    let mut i = 0usize;
    let mut out = Vec::new();

    while i < b.len() {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
            i += 1;
        }
        if i >= b.len() {
            break;
        }
        if b[i] == b'#' {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if text[i..].starts_with("export")
            && b.get(i + 6).is_some_and(|c| *c == b' ' || *c == b'\t')
        {
            i += 6;
            while i < b.len() && matches!(b[i], b' ' | b'\t') {
                i += 1;
            }
        }
        let key_start = i;
        while i < b.len() && !matches!(b[i], b'=' | b':' | b'\n' | b'\r') {
            i += 1;
        }
        if i >= b.len() || !matches!(b[i], b'=' | b':') {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        let key = text[key_start..i].trim();
        i += 1;
        if key.is_empty() {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        let val = parse_dotenv_value(text, &mut i);
        out.push((key.to_string(), val));
    }
    out
}

/// What [`redact`] masks for `values`: each value, and each line of a value of several lines,
/// as a job may print one line of a key.
fn masks<'v>(values: impl Iterator<Item = &'v str>) -> Vec<String> {
    let mut out = Vec::new();
    for v in values {
        out.push(v.to_string());
        if v.contains('\n') {
            out.extend(
                v.lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(str::to_string),
            );
        }
    }
    out
}

/// The `GITHUB_TOKEN` a secrets file's pairs set, or `""` (act upper-cases the names it reads
/// from the file, so the match ignores case). act gets this value, the one [`redact`] masks.
fn github_token(values: &[(String, String)]) -> &str {
    values
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("GITHUB_TOKEN"))
        .map_or("", |(_, v)| v.as_str())
}

/// Precompute the sorted, deduplicated literal and encoded redaction forms for `secrets`.
fn redact_forms(secrets: &[String]) -> Vec<String> {
    let mut forms: Vec<String> = secrets
        .iter()
        .filter(|s| s.len() >= 4)
        .flat_map(|s| encoded_forms(s))
        .collect();
    // Longest first, so a form is never cut short by a shorter one inside it.
    forms.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    forms.dedup();
    forms
}

fn redact_with_forms(text: &str, forms: &[String]) -> String {
    forms
        .iter()
        .fold(text.to_string(), |acc, s| acc.replace(s.as_str(), "***"))
}

/// `log` with every secret value (of 4 characters or more) replaced by `***`, in the clear and
/// in the encoded forms a job most often prints it in: base64 (standard and URL-safe, at any
/// alignment, as inside a `Basic` credential) and URL-encoding. act masks secrets in its own
/// output already; this is a second fence before a log leaves the machine (logs are public).
pub fn redact(log: &str, secrets: &[String]) -> String {
    let forms = redact_forms(secrets);
    redact_with_forms(log, &forms)
}

/// The shortest base64 part [`encoded_forms`] masks.
const MIN_BASE64_FORM: usize = 6;

/// `s` itself, its URL-encoding (RFC 3986, upper-case hex: best effort, other encoders
/// differ), and the part of its base64 encoding that depends on `s` alone at each of the three
/// byte alignments it can start at inside a longer encoded string. A base64 part shorter than
/// [`MIN_BASE64_FORM`] is left out: it would match unrelated text too often.
fn encoded_forms(s: &str) -> Vec<String> {
    use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
    use base64::Engine as _;
    let mut forms = vec![s.to_string(), url_encode(s)];
    for lead in 0..3usize {
        let mut bytes = vec![0u8; lead];
        bytes.extend_from_slice(s.as_bytes());
        let bits = bytes.len() * 8;
        // Characters holding any bit of the `lead` filler bytes, and a last character that
        // holds bits of whatever follows `s`, are not `s`'s alone.
        let skip = (lead * 8).div_ceil(6);
        let keep = bits / 6;
        for engine in [&STANDARD_NO_PAD, &URL_SAFE_NO_PAD] {
            let enc = engine.encode(&bytes);
            if let Some(core) = enc.get(skip..keep).filter(|c| c.len() >= MIN_BASE64_FORM) {
                forms.push(core.to_string());
            }
        }
    }
    forms
}

/// Percent-encoding of everything but RFC 3986's unreserved characters (upper-case hex).
fn url_encode(s: &str) -> String {
    use std::fmt::Write as _;
    s.bytes().fold(String::new(), |mut out, b| {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
        out
    })
}

/// Maximum bytes forwarded from `act`'s stderr per invocation (the pipe is still drained to
/// EOF so `act` never blocks, but excess stderr is dropped).
const MAX_ACT_STDERR_BYTES: usize = 2 * 1024 * 1024;

/// Maximum bytes buffered per stderr line before flushing (prevents unbounded RAM on a single
/// line without `\n`).
const MAX_STDERR_LINE_BYTES: usize = 64 * 1024;

/// Drain `reader`, redact any secret in `forms`, and forward up to [`MAX_ACT_STDERR_BYTES`] to
/// `writer`.
fn forward_redacted_stderr(
    reader: impl std::io::Read,
    mut writer: impl std::io::Write,
    forms: &[String],
) {
    use std::io::BufRead as _;
    let mut br = BufReader::new(reader);
    let mut total = 0usize;
    let mut cut = false;
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = {
            use std::io::Read as _;
            (&mut br)
                .take(MAX_STDERR_LINE_BYTES as u64)
                .read_until(b'\n', &mut buf)
        };
        match n {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                if total < MAX_ACT_STDERR_BYTES {
                    let line = String::from_utf8_lossy(&buf);
                    let safe = redact_with_forms(&line, forms);
                    let _ = writer.write_all(safe.as_bytes());
                    total += buf.len();
                    if total >= MAX_ACT_STDERR_BYTES && !cut {
                        cut = true;
                        let _ = writer.write_all(b"\n[forge-runner: act stderr cut]\n");
                    }
                }
            }
        }
    }
}

/// Run act with `args`, streaming its JSON log, stopped after `limit`: SIGINT first (act then
/// tears its containers down), SIGKILL 20 s later. `github_token` and `secrets` (environments'
/// values) go in act's environment ([`act::command`]); `redactions` are masked in act's stderr.
/// Returns (results, timed out, crashed).
fn run_act(
    cfg: &Config,
    args: &[String],
    github_token: &str,
    secrets: &[(String, String)],
    redactions: &[String],
    limit: Duration,
) -> (Results, bool, bool) {
    let mut cmd = act::command(cfg, github_token, secrets);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Ok(mut child) = cmd.spawn() else {
        eprintln!("forge-runner: could not start act");
        return (Results::default(), false, true);
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return (Results::default(), false, true);
    };
    let forms = redact_forms(redactions);
    let err_reader = child.stderr.take().map(|stderr| {
        std::thread::spawn(move || {
            forward_redacted_stderr(stderr, std::io::stderr(), &forms);
        })
    });
    let reader = std::thread::spawn(move || {
        use std::io::BufRead as _;
        let mut r = Results::default();
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        // Bytes, not `lines()`: a job's invalid UTF-8 must not end the capture.
        while reader.read_until(b'\n', &mut buf).is_ok_and(|n| n > 0) {
            r.take_line(String::from_utf8_lossy(&buf).trim_end_matches('\n'));
            buf.clear();
        }
        r
    });
    let deadline = Instant::now() + limit;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) => {}
            Err(_) => break None,
        }
        if Instant::now() >= deadline {
            timed_out = true;
            interrupt(child.id());
            let grace = Instant::now() + Duration::from_secs(20);
            while Instant::now() < grace && child.try_wait().ok().flatten().is_none() {
                std::thread::sleep(Duration::from_millis(250));
            }
            let _ = child.kill();
            break child.wait().ok();
        }
        std::thread::sleep(Duration::from_millis(250));
    };
    let results = reader.join().unwrap_or_default();
    if let Some(t) = err_reader {
        let _ = t.join();
    }
    // act exits non-zero when a job fails; that is not a crash. A crash is an exit (or none)
    // with some job left without a result, which the caller sees as `Unfinished`.
    let crashed = !timed_out && status.is_none_or(|s| s.code().is_none());
    (results, timed_out, crashed)
}

/// SIGINT to `pid` (act stops its jobs on it); a no-op where there is no `kill`.
fn interrupt(pid: u32) {
    let _ = Command::new("kill")
        .args(["-INT", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Remove what a killed act can leave behind on the runner's Docker daemon: containers,
/// volumes and networks whose names start with `act-`. Only safe on a daemon the runner owns
/// (docs/guides/self-host-runner.md): it removes every act-made object there.
fn sweep_containers(cfg: &Config) {
    if !cfg.sweep_after_timeout {
        return;
    }
    let docker = |args: &[&str]| -> Vec<String> {
        let mut c = Command::new(&cfg.bin.docker);
        c.args(args);
        output(&mut c, "docker")
            .map(|o| {
                o.lines()
                    .map(str::to_string)
                    .filter(|l| !l.is_empty())
                    .collect()
            })
            .unwrap_or_default()
    };
    let containers = docker(&["ps", "-aq", "--filter", "name=^act-"]);
    if !containers.is_empty() {
        let mut a = vec!["rm", "-f"];
        a.extend(containers.iter().map(String::as_str));
        docker(&a);
    }
    let volumes = docker(&["volume", "ls", "-q", "--filter", "name=^act-"]);
    if !volumes.is_empty() {
        let mut a = vec!["volume", "rm", "-f"];
        a.extend(volumes.iter().map(String::as_str));
        docker(&a);
    }
    let networks = docker(&["network", "ls", "-q", "--filter", "name=^act-"]);
    if !networks.is_empty() {
        let mut a = vec!["network", "rm"];
        a.extend(networks.iter().map(String::as_str));
        docker(&a);
    }
}

/// Remove act's shared `act-toolcache` Docker volume so one run's tools never reach the next
/// (an untrusted PR or branch job could otherwise poison tools executed by later `trusted_refs`
/// jobs). Enabled by default via [`Config::reset_toolcache`], independent of
/// [`Config::sweep_after_timeout`].
pub fn reset_toolcache(cfg: &Config) -> Result<()> {
    if !cfg.reset_toolcache {
        return Ok(());
    }
    let out = Command::new(&cfg.bin.docker)
        .args(["volume", "rm", "-f", "act-toolcache"])
        .stdin(Stdio::null())
        .output()
        .with_context(|| format!("{}: could not start to reset act-toolcache", cfg.bin.docker))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.to_ascii_lowercase().contains("no such volume") {
            return Ok(());
        }
        bail!(
            "resetting act-toolcache failed ({}): {}",
            out.status,
            err.trim()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn completed(artifacts: Vec<PathBuf>) -> Report<'static> {
        Report {
            repo: "a/b",
            oid: "abc",
            name: "ci / build".into(),
            external_id: "x".into(),
            status: "completed",
            conclusion: Some("success"),
            summary: Some("forge-runner: success".into()),
            log: None,
            artifacts,
            members_branch: None,
        }
    }

    /// A completed report that fails is retried after each wait, without its artifacts once
    /// the report carrying them failed twice; one that never lands is an error, so the push is
    /// tried again instead of being counted done.
    #[test]
    fn a_completed_report_is_retried_with_backoff_and_fails_the_run_when_it_never_lands() {
        let backoff = [Duration::from_secs(1), Duration::from_secs(2)];
        // Lands on the third attempt; the retries carry no artifacts and say so.
        let mut sent = Vec::new();
        let mut waits = Vec::new();
        let r = completed(vec![PathBuf::from("a.zip")]);
        deliver(
            &r,
            &backoff,
            |r| {
                sent.push((r.artifacts.len(), r.summary.clone().unwrap_or_default()));
                sent.len() == 3
            },
            |d| waits.push(d),
        )
        .unwrap();
        assert_eq!(waits, backoff);
        assert_eq!((sent[0].0, sent[1].0), (1, 1));
        assert!(sent[2..]
            .iter()
            .all(|(n, s)| *n == 0 && s.ends_with("artifacts not recorded: their upload failed")));
        // No artifacts: retried all the same (it used to give up after one attempt).
        let mut tries = 0;
        let e = deliver(
            &completed(Vec::new()),
            &backoff,
            |_| {
                tries += 1;
                false
            },
            |_| {},
        )
        .unwrap_err();
        assert_eq!(tries, 3);
        assert!(
            e.to_string().contains("could not be reported (3 attempts)"),
            "{e}"
        );
        // The first attempt landing waits for nothing.
        let mut waited = false;
        deliver(
            &completed(Vec::new()),
            &backoff,
            |_| true,
            |_| waited = true,
        )
        .unwrap();
        assert!(!waited);
    }

    fn cfg(extra: &str) -> Config {
        Config::parse(&format!(
            "state_dir = \"/s\"\n{extra}\n[[repo]]\nrepo = \"a/b\""
        ))
        .unwrap()
    }

    /// git and dg never run inside whatever repository the runner was started from: a
    /// git-remote-dash that took it for a clone would record what it fetched there.
    #[test]
    fn children_run_in_the_runners_own_directory_and_never_find_a_repository_above_it() {
        let d = tempfile::tempdir().unwrap();
        let c = Config::parse(&format!(
            "state_dir = \"{}\"\n[[repo]]\nrepo = \"a/b\"",
            d.path().display()
        ))
        .unwrap();
        let cmd = with_network(Command::new("git"), &c);
        assert_eq!(cmd.get_current_dir(), Some(d.path().join("cwd").as_path()));
        let envs: Vec<_> = cmd.get_envs().collect();
        let ceiling = std::fs::canonicalize(d.path()).unwrap();
        assert!(envs.contains(&(
            std::ffi::OsStr::new("GIT_CEILING_DIRECTORIES"),
            Some(ceiling.as_os_str())
        )));
        assert!(envs.contains(&(std::ffi::OsStr::new("GIT_DIR"), None)));
    }

    fn push() -> Push {
        Push {
            refname: "refs/heads/main".into(),
            oid: "ab".repeat(20),
            before: None,
        }
    }

    #[test]
    fn a_rerun_of_one_check_keeps_the_workflows_that_report_it() {
        let wf = |file: &str, name: &str, jobs: &[&str]| workflow::Workflow {
            file: PathBuf::from(file),
            name: name.into(),
            jobs: jobs
                .iter()
                .map(|j| workflow::Job {
                    id: (*j).into(),
                    check_name: format!("{name} / {j}"),
                    refused: None,
                })
                .collect(),
            doc: serde_json::Value::Null,
            trimmed: false,
        };
        let plan = || workflow::Plan {
            run: vec![
                wf("ci.yml", "CI", &["build", "test"]),
                wf("lint.yml", "Lint", &["lint"]),
            ],
            broken: vec![workflow::Broken {
                file: PathBuf::from(".forge/workflows/bad.yml"),
                reason: "x".into(),
            }],
            path_filtered: vec![wf("docs.yml", "Docs", &["spell"])],
        };
        let push = Trigger::Push(push());
        let mut p = plan();
        keep_check(&mut p, &push, "CI / test");
        assert_eq!(p.run.len(), 1);
        assert_eq!(
            p.run[0].jobs.len(),
            2,
            "every job of the workflow runs again"
        );
        assert!(p.broken.is_empty() && p.path_filtered.is_empty());
        let mut p = plan();
        keep_check(&mut p, &push, "Docs / spell");
        assert!(
            p.run.is_empty() && p.path_filtered.len() == 1,
            "a re-run of a skipped check is judged again"
        );
        let mut p = plan();
        keep_check(&mut p, &push, ".forge/workflows/bad.yml (invalid workflow)");
        assert!(p.run.is_empty() && p.broken.len() == 1);
        let mut p = plan();
        keep_check(&mut p, &push, "CI / test (pull_request)");
        assert!(
            p.run.is_empty(),
            "a push run does not report a PR run's check"
        );
        let pr = Trigger::Pull {
            event: Box::new(pull(false, "refs/heads/feature")),
            author: Author::Writer,
        };
        let mut p = plan();
        keep_check(&mut p, &pr, "Lint / lint (pull_request)");
        assert_eq!(p.run.len(), 1);
        assert_eq!(p.run[0].name, "Lint");
    }

    #[test]
    fn the_checks_to_skip_come_from_the_policy() {
        let named = json!({"policy": {"requireChecks": true, "requiredChecks": ["CI / test (pull_request)", "Lint / lint"]}});
        let both = BTreeSet::from([
            "CI / test (pull_request)".to_string(),
            "Lint / lint".to_string(),
        ]);
        assert_eq!(checks_to_skip(&named, true), Some(both.clone()));
        assert_eq!(checks_to_skip(&named, false), Some(both));
        let none = Some(BTreeSet::new());
        assert_eq!(
            checks_to_skip(&json!({"policy": null}), true),
            none,
            "no policy requires nothing"
        );
        let all = json!({"policy": {"requireChecks": true, "requiredChecks": []}});
        assert_eq!(
            checks_to_skip(&all, true),
            None,
            "requiring every check, a head where nothing else reports gets them all"
        );
        assert_eq!(
            checks_to_skip(&all, false),
            none,
            "…and none when other checks report"
        );
        let off = json!({"policy": {"requireChecks": false, "requiredChecks": []}});
        assert_eq!(checks_to_skip(&off, true), none);
    }

    #[test]
    fn rerun_requests_read_from_dg() {
        let v = serde_json::json!([{
            "id": "E1", "targetId": "T", "number": 4, "sha": "ab".repeat(20),
            "check": null, "requester": "W", "createdAt": 5, "counts": true
        }, {
            "id": "E2", "targetId": "T", "number": 4, "sha": "ab".repeat(20),
            "check": "CI / build", "requester": "X", "createdAt": 6, "counts": false
        }]);
        let rows: Vec<RerunRow> = serde_json::from_value(v).unwrap();
        assert_eq!(rows[0].check, None);
        assert!(rows[0].counts && !rows[1].counts);
        assert_eq!(rows[1].check.as_deref(), Some("CI / build"));
    }

    /// Hiding is display only: the runner lists every PR, hidden ones too, so a hidden PR still
    /// gets its required checks.
    #[test]
    fn the_runner_lists_hidden_pull_requests_too() {
        let args = list_pulls_args("a/b", "50");
        assert!(args.contains(&"--include-hidden"), "{args:?}");
        assert_eq!(&args[..3], ["pr", "list", "a/b"]);
    }

    #[test]
    fn a_completed_report_carries_the_log_only_with_a_storage_profile() {
        let r = Report {
            repo: "a/b",
            oid: "abc",
            name: "ci / build".into(),
            external_id: "x".into(),
            status: "completed",
            conclusion: Some("success"),
            summary: Some("ok".into()),
            log: Some("/l/build.log".into()),
            artifacts: vec!["/a/dist.zip".into()],
            members_branch: None,
        };
        let without = report_args(&cfg(""), &r);
        assert!(!without.contains(&"--log".to_string()));
        assert!(without.windows(2).any(|w| w == ["--conclusion", "success"]));
        assert!(without.windows(2).any(|w| w == ["--external-id", "x"]));
        let with = report_args(&cfg("log_storage = \"logs\"\npublic_log = true"), &r);
        assert!(with.windows(2).any(|w| w == ["--log", "/l/build.log"]));
        assert!(with.windows(2).any(|w| w == ["--storage", "logs"]));
        // A private repository's run cannot carry a log URL any more: `public_log` is inert.
        assert!(!with.contains(&"--public-log".to_string()));
    }

    #[test]
    fn run_ids_are_fixed_length_and_never_collide_on_long_names() {
        let f = Path::new(".forge/workflows/ci.yml");
        let id = external_id("a/b", &push(), f, "build", 1);
        assert!(id.starts_with("forge-runner:") && id.len() == 13 + 40);
        assert_eq!(id, external_id("a/b", &push(), f, "build", 1), "stable");
        assert_ne!(
            id,
            external_id(
                "a/b",
                &push(),
                Path::new(".forge/workflows/other.yml"),
                "build",
                1
            ),
            "the file is part of it"
        );
        // QW4-011: a re-run of the same commit is a check run of its own, never a report that
        // would change the completed one under its id.
        assert_ne!(
            id,
            external_id("a/b", &push(), f, "build", 2),
            "the attempt"
        );
        let long = |s: &str| Push {
            refname: format!("refs/heads/{}{s}", "x".repeat(200)),
            ..push()
        };
        assert_ne!(
            external_id("a/b", &long("1"), f, "b", 1),
            external_id("a/b", &long("2"), f, "b", 1)
        );
    }

    fn pull(fork: bool, source: &str) -> PullEvent {
        PullEvent {
            action: "synchronize",
            before: Some("aa".repeat(20)),
            pr: PullRow {
                number: 7,
                title: "Add $(evil)".into(),
                author: "MEMBER".into(),
                state: "open".into(),
                base_ref: "refs/heads/main".into(),
                retargeted_to: None,
                base_tip: None,
                head_oid: "cd".repeat(20),
                repo_id: "REPO".into(),
                source_repo_id: if fork { "FORK" } else { "REPO" }.into(),
                source_ref_name: Some(source.into()),
                draft: true,
                audience: None,
                real_head_oid: None,
            },
        }
    }

    fn trusting() -> RepoConfig {
        Config::parse(
            "state_dir = \"/s\"\n[[repo]]\nrepo = \"a/b\"\ntrusted_refs = [\"refs/heads/release/*\"]\nsecrets_file = \"/sec\"",
        )
        .unwrap()
        .repos
        .remove(0)
    }

    #[test]
    fn a_pull_request_gets_secrets_only_from_a_trusted_branch_here_by_a_maintainer() {
        use Author::{Maintainer, Stranger, Writer};
        let r = trusting();
        let here = pull(false, "refs/heads/release/1");
        assert!(
            pull_trusted(&r, &here.pr, Maintainer),
            "trusted branch here, maintainer"
        );
        assert!(
            !pull_trusted(&r, &here.pr, Writer),
            "a writer who cannot push the trusted branch cannot pick a secrets run's event"
        );
        assert!(
            !pull_trusted(&r, &here.pr, Stranger),
            "a stranger's PR: no secrets"
        );
        let fork = pull(true, "refs/heads/release/1");
        assert!(
            !pull_trusted(&r, &fork.pr, Maintainer),
            "a fork's head never gets secrets, even a maintainer's, even from a trusted name"
        );
        let feature = pull(false, "refs/heads/feature");
        assert!(
            !pull_trusted(&r, &feature.pr, Maintainer),
            "an untrusted branch"
        );
        let short = pull(false, "release/1");
        assert!(
            !pull_trusted(&r, &short.pr, Maintainer),
            "patterns match full ref names"
        );
        let t = Trigger::Pull {
            event: Box::new(fork),
            author: Maintainer,
        };
        assert!(!t.trusted(&r));
        let default = Config::parse("state_dir = \"/s\"\n[[repo]]\nrepo = \"a/b\"")
            .unwrap()
            .repos
            .remove(0);
        assert!(
            !pull_trusted(&default, &here.pr, Maintainer),
            "no trusted_refs: nothing gets secrets"
        );
    }

    #[test]
    fn container_options_never_reach_a_fork_or_a_strangers_pull_request() {
        let r = Config::parse(
            "state_dir = \"/s\"\n[[repo]]\nrepo = \"a/b\"\nallow_container_options = true",
        )
        .unwrap()
        .repos
        .remove(0);
        let pr = |fork, author| Trigger::Pull {
            event: Box::new(pull(fork, "refs/heads/x")),
            author,
        };
        assert!(Trigger::Push(push()).allows_container_options(&r));
        assert!(pr(false, Author::Writer).allows_container_options(&r));
        assert!(
            !pr(true, Author::Maintainer).allows_container_options(&r),
            "a fork"
        );
        assert!(
            !pr(false, Author::Stranger).allows_container_options(&r),
            "a stranger"
        );
        assert!(
            !pr(false, Author::Writer).allows_container_options(&trusting()),
            "off"
        );
    }

    #[test]
    fn members_come_with_their_roles_and_the_owner() {
        let v = serde_json::json!({
            "members": [
                {"identityId": "M", "role": "maintainer"},
                {"identityId": "W", "role": "writer"},
                {"identityId": "B", "role": "writer"},
                {"identityId": "B", "role": "maintainer"},
                {"identityId": "T", "role": "triage"},
                {"identityId": "R", "role": "reader"},
            ],
            "ownerId": "O",
            "roles": true,
        });
        let m = members_of(&v).unwrap();
        // RC2 member roles: triage members and readers cannot push, so a PR of theirs is a
        // stranger's to the runner (no trusted-branch run, no secrets).
        assert_eq!(author_of(&m, "T"), Author::Stranger);
        assert_eq!(author_of(&m, "R"), Author::Stranger);
        assert_eq!(author_of(&m, "M"), Author::Maintainer);
        assert_eq!(author_of(&m, "W"), Author::Writer);
        assert_eq!(
            author_of(&m, "B"),
            Author::Maintainer,
            "the higher role wins"
        );
        assert_eq!(
            author_of(&m, "O"),
            Author::Maintainer,
            "the owner, without a document"
        );
        assert_eq!(author_of(&m, "X"), Author::Stranger);
        assert!(
            members_of(&serde_json::json!({"members": [], "roles": true})).is_err(),
            "a dg without ownerId is refused, not read as 'no owner'"
        );
        // A dg older than member roles lists triage members and readers as "writer": its list
        // is refused rather than trusted.
        let old = serde_json::json!({
            "members": [{"identityId": "T", "role": "writer"}],
            "ownerId": "O",
        });
        let e = members_of(&old).unwrap_err().to_string();
        assert!(e.contains("upgrade dg"), "{e}");
    }

    #[test]
    fn a_pull_requests_checks_are_named_and_keyed_apart_from_pushes() {
        let t = Trigger::Pull {
            event: Box::new(pull(false, "refs/heads/feature")),
            author: Author::Writer,
        };
        let stranger = Trigger::Pull {
            event: Box::new(pull(true, "refs/heads/feature")),
            author: Author::Stranger,
        };
        assert_eq!(
            stranger.check_name("ci / build"),
            "ci / build (pull_request, non-member)",
            "a stranger's run can never be the one a member's required check reads"
        );
        assert_eq!(t.event_name(), "pull_request");
        assert_eq!(t.check_name("ci / build"), "ci / build (pull_request)");
        let long = t.check_name(&"x".repeat(200));
        assert_eq!(long.chars().count(), 100);
        assert!(long.ends_with(" (pull_request)"));
        let k = t.key();
        assert_eq!(k.refname, "refs/pull/7/head");
        assert_eq!(k.oid, "cd".repeat(20));
        let f = Path::new(".forge/workflows/ci.yml");
        let as_push = Push {
            refname: "refs/heads/feature".into(),
            ..k.clone()
        };
        assert_ne!(
            external_id("a/b", &k, f, "build", 1),
            external_id("a/b", &as_push, f, "build", 1),
            "a PR run and the branch's push run are separate check runs"
        );
        let p = Trigger::Push(push());
        assert_eq!(
            (p.event_name(), p.check_name("ci / build").as_str()),
            ("push", "ci / build")
        );
    }

    #[test]
    fn the_pull_request_event_has_the_shape_act_reads() {
        let ev = pull(true, "refs/heads/feature");
        let e = pull_event_json("alice/p", &ev, Some(&"bb".repeat(20)), "dash://FORK", false);
        assert_eq!(e["action"], "synchronize");
        assert_eq!(e["number"], 7, "act: github.ref = refs/pull/<number>/merge");
        assert_eq!(
            e["pull_request"]["head"]["ref"], "feature",
            "github.head_ref"
        );
        assert_eq!(e["pull_request"]["base"]["ref"], "main", "github.base_ref");
        assert_eq!(e["pull_request"]["head"]["sha"], "cd".repeat(20));
        assert_eq!(e["pull_request"]["base"]["sha"], "bb".repeat(20));
        assert_eq!(e["pull_request"]["draft"], true);
        assert_eq!(e["pull_request"]["head"]["repo"]["fork"], true);
        assert_eq!(e["pull_request"]["base"]["repo"]["full_name"], "alice/p");
        assert_eq!(e["before"], "aa".repeat(20));
        assert_eq!(e["after"], "cd".repeat(20));
        assert_eq!(e["forge"]["trusted"], false);
        let opened = PullEvent {
            action: "opened",
            before: None,
            ..pull(false, "refs/heads/feature")
        };
        let e = pull_event_json("alice/p", &opened, None, "dash://alice/p", true);
        assert!(e.get("before").is_none());
        assert_eq!(e["pull_request"]["base"]["sha"], "0".repeat(40));
        assert_eq!(e["pull_request"]["head"]["repo"]["fork"], false);
    }

    #[test]
    fn a_forks_head_is_fetched_from_the_fork() {
        let r = trusting();
        assert_eq!(
            r.pull_source_url(&pull(false, "refs/heads/x").pr),
            "dash://a/b"
        );
        assert_eq!(
            r.pull_source_url(&pull(true, "refs/heads/x").pr),
            "dash://FORK"
        );
        let mut t = r.clone();
        t.fork_url = Some("/tmp/forks/{id}".into());
        assert_eq!(
            t.pull_source_url(&pull(true, "refs/heads/x").pr),
            "/tmp/forks/FORK"
        );
    }

    #[test]
    fn the_event_is_a_push_payload() {
        let e = event_json("alice/p", &push());
        assert_eq!(e["ref"], "refs/heads/main");
        assert_eq!(e["after"], "ab".repeat(20));
        assert_eq!(e["before"], "0".repeat(40));
        assert_eq!(e["repository"]["name"], "p");
    }

    #[test]
    fn secret_values_never_reach_a_log() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("s");
        std::fs::write(
            &f,
            "# comment\nTOKEN=abcd1234\nSHORT=ab\nQUOTED=\"xyz789\"\n",
        )
        .unwrap();
        let v = read_secret_values(&f).unwrap();
        assert_eq!(v[0], ("TOKEN".to_string(), "abcd1234".to_string()));
        let values: Vec<String> = v.into_iter().map(|(_, v)| v).collect();
        assert_eq!(
            redact("t=abcd1234 q=xyz789 ab", &values),
            "t=*** q=*** ab",
            "too-short values are left"
        );
    }

    /// A workflow's `paths` filter reads this list: user config (`diff.ignoreSubmodules`,
    /// `diff.relative`) must not hide a path from it, or a required workflow is skipped.
    #[test]
    fn the_changed_paths_ignore_the_diff_config_that_would_hide_a_submodule() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let git = |args: &[&str]| -> String {
            let out = Command::new("git")
                // A hook or caller may point git at another repository.
                .env_remove("GIT_DIR")
                .env_remove("GIT_WORK_TREE")
                .env_remove("GIT_OBJECT_DIRECTORY")
                .env_remove("GIT_INDEX_FILE")
                .arg("-C")
                .arg(dir)
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q", "-b", "main"]);
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::write(dir.join("docs/a.md"), "1").unwrap();
        git(&["add", "docs/a.md"]);
        git(&["commit", "-q", "-m", "one"]);
        let base = git(&["rev-parse", "HEAD"]);
        // The user's config says not to show submodules; the PR also writes a .gitmodules that
        // says `ignore = all`.
        git(&["config", "diff.ignoreSubmodules", "all"]);
        git(&["config", "diff.relative", "true"]);
        std::fs::write(dir.join(".gitmodules"), "[submodule \"sub\"]\n\tpath = vendor/sub\n\turl = https://example.com/s.git\n\tignore = all\n").unwrap();
        std::fs::write(dir.join("docs/a.md"), "2").unwrap();
        git(&["add", ".gitmodules", "docs/a.md"]);
        git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{base},vendor/sub"),
        ]);
        git(&["commit", "-q", "-m", "two"]);
        let head = git(&["rev-parse", "HEAD"]);
        let c = cfg("");
        let cache = dir.join(".git");
        let mut push = changed_paths(&c, &cache, &base, &head, false).unwrap();
        push.sort();
        assert_eq!(push, [".gitmodules", "docs/a.md", "vendor/sub"]);
        // A PR's `base...head` lists the same from the merge base.
        let mut pr = changed_paths(&c, &cache, &base, &head, true).unwrap();
        pr.sort();
        assert_eq!(pr, push);
        // An unreadable range is no list, so no path filter is applied (the caller says so).
        assert_eq!(
            changed_paths(&c, &cache, &"0".repeat(40), &head, false),
            None
        );
    }

    #[test]
    fn a_github_token_in_the_secrets_file_is_found_whatever_its_case() {
        let pairs = |p: &[(&str, &str)]| -> Vec<(String, String)> {
            p.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        let with = pairs(&[("A", "b"), ("GITHUB_TOKEN", "ghs_FAKE")]);
        assert_eq!(github_token(&with), "ghs_FAKE");
        assert_eq!(
            github_token(&pairs(&[("github_token", "ghs_FAKE")])),
            "ghs_FAKE"
        );
        assert_eq!(github_token(&pairs(&[("GITHUB_TOKEN", "")])), "");
        assert_eq!(github_token(&pairs(&[("GH_TOKEN", "ghs_FAKE")])), "");
    }

    /// A job that prints a secret base64-encoded (a `Basic` credential, at any alignment) or
    /// URL-encoded is masked too.
    #[test]
    fn encoded_secret_values_never_reach_a_log() {
        use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
        use base64::Engine as _;
        let secret = "ghs_FAKE+tok/en=Value?1".to_string();
        let values = std::slice::from_ref(&secret);
        for prefix in ["", "x", "xy", "x-access-token:"] {
            // The characters holding only the secret's bits run from the first character that
            // starts at or after its first bit to the last one that ends by its last bit: all
            // of them go, and at most one character on each side (4 bits of it) is left.
            let (from, to) = (prefix.len() * 8, (prefix.len() + secret.len()) * 8);
            let (first, last) = (from.div_ceil(6), to / 6);
            for encoded in [
                STANDARD.encode(format!("{prefix}{secret}")),
                URL_SAFE_NO_PAD.encode(format!("{prefix}{secret}:suffix")),
            ] {
                let log = format!("Authorization: Basic {encoded}\n");
                let want = format!(
                    "Authorization: Basic {}***{}\n",
                    &encoded[..first],
                    &encoded[last..]
                );
                assert_eq!(redact(&log, values), want, "{prefix:?}");
            }
        }
        let url = "https://h/?t=ghs_FAKE%2Btok%2Fen%3DValue%3F1&x=1";
        assert_eq!(redact(url, values), "https://h/?t=***&x=1");
        assert_eq!(
            redact("plain ghs_FAKE+tok/en=Value?1.", values),
            "plain ***."
        );
    }

    /// End to end through a real process: act gets the token in its environment and a bare
    /// `-s GITHUB_TOKEN`; its argv never holds the value.
    #[cfg(unix)]
    #[test]
    fn act_gets_the_token_in_its_environment_not_its_argv() {
        use std::os::unix::fs::PermissionsExt as _;
        let d = tempfile::tempdir().unwrap();
        let (argv_file, env_file) = (d.path().join("argv"), d.path().join("env"));
        let fake = d.path().join("act");
        std::fs::write(
            &fake,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\nprintf '%s|%s' \"$GITHUB_TOKEN\" \"$FORGE_ENV_N_0\" > '{}'\n",
                argv_file.display(),
                env_file.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o700)).unwrap();
        let c = cfg(&format!("[bin]\nact = \"{}\"", fake.display()));
        let token = "ghs_FAKEtokenFAKEtoken";
        let env = [("FORGE_ENV_N_0".to_string(), "FAKE env value".to_string())];
        let env_names = ["FORGE_ENV_N_0".to_string()];
        let act_args = act::run_args(
            &c,
            &Invocation {
                event_name: "push",
                checkout: d.path(),
                workflow: d.path(),
                event: d.path(),
                secrets: Some(d.path()),
                github_token: token,
                env_secrets: &env_names,
                action_cache: d.path(),
                artifacts: None,
            },
        );
        run_act(&c, &act_args, token, &env, &[], Duration::from_secs(10));
        let argv = std::fs::read_to_string(argv_file).unwrap();
        assert!(!argv.contains("FAKE"), "{argv}");
        assert!(argv.lines().any(|l| l == "GITHUB_TOKEN"), "{argv}");
        assert!(argv.lines().any(|l| l == "FORGE_ENV_N_0"), "{argv}");
        assert_eq!(
            std::fs::read_to_string(env_file).unwrap(),
            format!("{token}|FAKE env value")
        );
    }

    /// A key of several lines is masked whole and line by line, as a job may print one line.
    #[test]
    fn every_line_of_a_multi_line_value_is_masked() {
        let key = "-----BEGIN KEY-----\nFAKEline1FAKE\r\nFAKEline2FAKE\n-----END KEY-----\n";
        let m = masks(["short", key].into_iter());
        let log = format!("whole: {key}\nline: FAKEline2FAKE\nshort");
        let out = redact(&log, &m);
        assert!(!out.contains("FAKE"), "{out}");
        assert!(!out.contains("short"), "{out}");
    }

    #[test]
    fn a_hung_act_is_stopped_and_a_missing_act_is_a_crash() {
        let c = cfg("[bin]\nact = \"sleep\"");
        let (_, timed_out, _) =
            run_act(&c, &["5".into()], "", &[], &[], Duration::from_millis(600));
        assert!(timed_out);
        let c = cfg("[bin]\nact = \"/nonexistent/act\"");
        let (_, timed_out, crashed) = run_act(&c, &[], "", &[], &[], Duration::from_secs(5));
        assert!(!timed_out && crashed);
        let c = cfg("[bin]\nact = \"false\"");
        let (_, _, crashed) = run_act(&c, &[], "", &[], &[], Duration::from_secs(5));
        assert!(!crashed, "a non-zero exit (a failed job) is not a crash");
    }

    fn members_cfg(extra: &str) -> Config {
        Config::parse(&format!(
            "state_dir = \"/s\"\nlog_storage = \"logs\"\n[[repo]]\nrepo = \"a/b\"\n{extra}"
        ))
        .unwrap()
    }

    fn audiences() -> RefAudiences {
        ref_audiences_of(&json!({
            "membersView": true,
            "refs": [
                { "ref": "refs/heads/main", "tip": "AA".repeat(20), "audience": "public" },
                { "ref": "refs/heads/sec/fix", "tip": "bb".repeat(20), "audience": "members" },
            ],
        }))
        .unwrap()
    }

    #[test]
    fn dg_ci_refs_tells_members_only_refs() {
        let a = audiences();
        assert!(a.members_view);
        assert!(a.is_members_only("refs/heads/sec/fix"));
        assert!(!a.is_members_only("refs/heads/main"));
        assert_eq!(a.refs["refs/heads/main"].0, "aa".repeat(20), "lower-cased");
        assert_eq!(
            a.members_tips().into_iter().collect::<Vec<_>>(),
            [("refs/heads/sec/fix".to_string(), "bb".repeat(20))]
        );
        assert!(ref_audiences_of(&json!({})).is_err());
        assert!(!a.private);
        assert_eq!(a.public_branches().collect::<Vec<_>>(), ["refs/heads/main"]);
    }

    #[test]
    fn a_members_only_branch_runs_only_where_members_branches_is_on() {
        let push = |r: &str| {
            Trigger::Push(Push {
                refname: r.into(),
                oid: "bb".repeat(20),
                before: None,
            })
        };
        let on = members_cfg("members_branches = true");
        let off = members_cfg("");
        let (on, off) = (&on.repos[0], &off.repos[0]);
        let a = audiences();
        assert_eq!(
            members_run(on, &push("refs/heads/sec/fix"), &a),
            MembersRun::Branch {
                branch: "refs/heads/sec/fix".into(),
                commit: "bb".repeat(20)
            }
        );
        assert!(matches!(
            members_run(off, &push("refs/heads/sec/fix"), &a),
            MembersRun::Skip(w) if w.contains("members_branches = false")
        ));
        assert_eq!(
            members_run(off, &push("refs/heads/main"), &a),
            MembersRun::Public
        );
        // a ref `dg ci refs` does not list: never run as public, with or without a members view
        assert!(matches!(
            members_run(on, &push("refs/heads/gone"), &a),
            MembersRun::Skip(_)
        ));
        let public_only = ref_audiences_of(&json!({
            "membersView": false, "visibility": "public",
            "refs": [{ "ref": "refs/heads/main", "tip": "aa".repeat(20), "audience": "public" }],
        }))
        .unwrap();
        assert!(matches!(
            members_run(off, &push("refs/heads/sec/fix"), &public_only),
            MembersRun::Skip(_)
        ));
        assert_eq!(
            members_run(off, &push("refs/heads/main"), &public_only),
            MembersRun::Public
        );
        // members_branches with no members view: the identity can't tell them apart, so nothing runs
        assert!(matches!(
            members_run(on, &push("refs/heads/main"), &public_only),
            MembersRun::Unknown(_)
        ));
        // a private repository has no members-only branches to tell apart
        let private = ref_audiences_of(&json!({
            "membersView": false, "visibility": "private",
            "refs": [{ "ref": "refs/heads/main", "tip": "aa".repeat(20), "audience": "private" }],
        }))
        .unwrap();
        assert!(private.private);
        assert_eq!(
            members_run(off, &push("refs/heads/main"), &private),
            MembersRun::Public
        );
    }

    #[test]
    fn a_members_only_pr_runs_its_real_head_only_from_a_members_only_branch() {
        let on = members_cfg("members_branches = true");
        let off = members_cfg("");
        let (on, off) = (&on.repos[0], &off.repos[0]);
        let a = audiences();
        let pr = |source: &str, audience: Option<&str>, real: Option<&str>, fork: bool| {
            let mut ev = pull(fork, source);
            ev.pr.audience = audience.map(str::to_string);
            ev.pr.real_head_oid = real.map(str::to_string);
            Trigger::Pull {
                event: Box::new(ev),
                author: Author::Writer,
            }
        };
        let real = "BB".repeat(20);
        let t = pr("refs/heads/sec/fix", Some("members"), Some(&real), false);
        assert_eq!(
            members_run(on, &t, &a),
            MembersRun::Branch {
                branch: "refs/heads/sec/fix".into(),
                commit: "bb".repeat(20)
            }
        );
        // the run is reported on the PR's head as written (the blind), checked out at the real one
        assert_eq!(t.key().oid, "cd".repeat(20));
        assert!(matches!(members_run(off, &t, &a), MembersRun::Skip(_)));
        // no real head read: not run
        let t = pr("refs/heads/sec/fix", Some("members"), None, false);
        assert!(matches!(members_run(on, &t, &a), MembersRun::Skip(_)));
        // from a public branch, or a fork: its members-only text never reaches a run
        let t = pr("refs/heads/main", Some("members"), None, false);
        assert!(
            matches!(members_run(on, &t, &a), MembersRun::Skip(w) if w.contains("public branch"))
        );
        let t = pr(
            "refs/heads/sec/fix",
            Some("specificPeople"),
            Some(&real),
            true,
        );
        assert!(matches!(members_run(on, &t, &a), MembersRun::Skip(_)));
        // a public PR is public, and an old dg names no audience
        assert_eq!(
            members_run(off, &pr("refs/heads/main", Some("public"), None, false), &a),
            MembersRun::Public
        );
        assert_eq!(
            members_run(off, &pr("refs/heads/main", None, None, false), &a),
            MembersRun::Public
        );
        // a "public" PR whose source is members-only is treated as members-only
        assert!(matches!(
            members_run(
                off,
                &pr("refs/heads/sec/fix", Some("public"), Some(&real), false),
                &a
            ),
            MembersRun::Skip(_)
        ));
    }

    #[test]
    fn a_members_only_run_reports_no_text_and_always_a_log() {
        let c = members_cfg("members_branches = true");
        let r = Report {
            repo: "a/b",
            oid: "abc",
            name: "ci / build".into(),
            external_id: "x".into(),
            status: "queued",
            conclusion: None,
            summary: Some("leak".into()),
            log: None,
            artifacts: vec!["/a/dist.zip".into()],
            members_branch: Some("refs/heads/sec/fix"),
        };
        let a = report_args(&c, &r);
        assert!(a
            .windows(2)
            .any(|w| w == ["--members-branch", "refs/heads/sec/fix"]));
        assert!(a.windows(2).any(|w| w == ["--storage", "logs"]), "{a:?}");
        assert!(!a.iter().any(|x| {
            x == "--summary" || x.starts_with("--summary=") || x == "--artifact" || x == "--log"
        }));
        let a = report_args(
            &c,
            &Report {
                log: Some("/l/b.log".into()),
                ..r
            },
        );
        assert!(a.windows(2).any(|w| w == ["--log", "/l/b.log"]));
    }

    #[test]
    fn unreadable_members_only_rows_are_left_out() {
        let row = |n: u64| {
            json!({
                "number": n, "title": "t", "author": "A", "state": "open",
                "baseRef": "refs/heads/main", "headOid": "ab".repeat(20), "repoId": "R",
                "sourceRepoId": "R", "sourceRefName": "refs/heads/x", "audience": "public",
                "readable": true,
            })
        };
        let v = json!({ "prs": [row(1), {
            "number": 2, "title": null, "author": "B", "state": "open",
            "audience": "members", "readable": false, "why": "notAMember",
        }, row(3)] });
        let rows = pull_rows(&v).unwrap();
        assert_eq!(rows.iter().map(|r| r.number).collect::<Vec<_>>(), [1, 3]);
        assert!(rows[0].is_public());
    }

    #[test]
    fn oid_validation_accepts_only_40_or_64_lowercase_hex() {
        assert!(is_valid_oid(&"a".repeat(40)));
        assert!(is_valid_oid(&"0123456789abcdef".repeat(4)));
        for bad in [
            "",
            "abc",
            &"A".repeat(40),
            &"a".repeat(39),
            &"a".repeat(41),
            &"a".repeat(63),
            &"a".repeat(65),
            &"g".repeat(40),
            "--upload-pack=evil",
            "-q",
            "HEAD",
        ] {
            assert!(!is_valid_oid(bad), "{bad:?}");
            assert!(validate_oid(bad, "test").is_err(), "{bad:?}");
        }
    }

    #[test]
    fn checkout_and_changed_paths_reject_invalid_oids_before_git() {
        let c = cfg("[bin]\ngit = \"/nonexistent/git\"");
        let err = checkout(&c, Path::new("/c"), "--exec=evil", Path::new("/d")).unwrap_err();
        assert!(err.to_string().contains("lowercase hex commit id"), "{err}");
        assert_eq!(
            changed_paths(&c, Path::new("/c"), "--flag", &"a".repeat(40), false),
            None
        );
        assert_eq!(
            changed_paths(&c, Path::new("/c"), &"a".repeat(40), "--flag", true),
            None
        );
    }

    #[test]
    fn report_args_binds_name_and_summary_with_equals() {
        let r = Report {
            repo: "a/b",
            oid: &"a".repeat(40),
            name: "--injected-flag".into(),
            external_id: "x".into(),
            status: "completed",
            conclusion: Some("failure"),
            summary: Some("--summary-flag".into()),
            log: None,
            artifacts: Vec::new(),
            members_branch: None,
        };
        let a = report_args(&cfg(""), &r);
        assert!(a.contains(&"--name=--injected-flag".to_string()), "{a:?}");
        assert!(a.contains(&"--summary=--summary-flag".to_string()), "{a:?}");
        assert!(!a.contains(&"--name".to_string()), "{a:?}");
        assert!(!a.contains(&"--summary".to_string()), "{a:?}");
    }

    #[cfg(unix)]
    #[test]
    fn reset_toolcache_runs_by_default_without_sweep_after_timeout() {
        use std::os::unix::fs::PermissionsExt as _;
        let d = tempfile::tempdir().unwrap();
        let log = d.path().join("docker.log");
        let fake = d.path().join("docker");
        std::fs::write(
            &fake,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nexit 0\n",
                log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o700)).unwrap();

        // Default config: sweep_after_timeout = false, reset_toolcache = true.
        let c = cfg(&format!("[bin]\ndocker = \"{}\"", fake.display()));
        assert!(!c.sweep_after_timeout && c.reset_toolcache);
        reset_toolcache(&c).unwrap();
        assert_eq!(
            std::fs::read_to_string(&log).unwrap().trim(),
            "volume rm -f act-toolcache"
        );

        // Explicitly disabled: docker is not invoked.
        std::fs::remove_file(&log).unwrap();
        let off = cfg(&format!(
            "reset_toolcache = false\n[bin]\ndocker = \"{}\"",
            fake.display()
        ));
        reset_toolcache(&off).unwrap();
        assert!(!log.exists());

        // "No such volume" on older docker versions is treated as clean.
        let missing = d.path().join("docker-missing");
        std::fs::write(
            &missing,
            "#!/bin/sh\necho 'Error: No such volume: act-toolcache' >&2\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&missing, std::fs::Permissions::from_mode(0o700)).unwrap();
        let cm = cfg(&format!("[bin]\ndocker = \"{}\"", missing.display()));
        reset_toolcache(&cm).unwrap();

        // A busy volume fails closed instead of silently running against poisoned cache.
        let busy = d.path().join("docker-busy");
        std::fs::write(
            &busy,
            "#!/bin/sh\necho 'Error: volume is in use' >&2\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&busy, std::fs::Permissions::from_mode(0o700)).unwrap();
        let cb = cfg(&format!("[bin]\ndocker = \"{}\"", busy.display()));
        assert!(reset_toolcache(&cb).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn workflow_dir_rejects_parent_symlink_traversal() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(outside.path().join("workflows")).unwrap();
        let co = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), co.path().join(".forge")).unwrap();
        assert_eq!(workflow_dir(&cfg(""), co.path()), None);

        let co2 = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(co2.path().join(".forge/workflows")).unwrap();
        assert_eq!(
            workflow_dir(&cfg(""), co2.path()),
            Some(co2.path().join(".forge/workflows"))
        );
    }

    #[test]
    fn read_secret_values_handles_single_quotes_and_godotenv_syntax() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("secrets");
        std::fs::write(
            &f,
            "\u{feff}# leading comment\r\n\
             SINGLE='single_secret_123' # trailing comment\r\n\
             export EXPORTED='exp_secret_456'\n\
             DOUBLE=\"esc\\\"quote\\\\slash\\nsecond_line\" # note\n\
             MULTI=\"line_one\nline_two\"\n\
             UNQUOTED=plain_secret_789 # comment\n\
             COLON_KEY: colon_secret_321 # yaml style\n\
             HASH_VAL=abc#1234\n\
             GITHUB_TOKEN='ghs_single_quoted_token'\n",
        )
        .unwrap();
        let pairs = read_secret_values(&f).unwrap();
        let map: BTreeMap<String, String> = pairs.iter().cloned().collect();
        assert_eq!(map["SINGLE"], "single_secret_123");
        assert_eq!(map["EXPORTED"], "exp_secret_456");
        assert_eq!(map["DOUBLE"], "esc\"quote\\slash\nsecond_line");
        assert_eq!(map["MULTI"], "line_one\nline_two");
        assert_eq!(map["UNQUOTED"], "plain_secret_789");
        assert_eq!(map["COLON_KEY"], "colon_secret_321");
        assert_eq!(map["HASH_VAL"], "abc#1234");
        assert_eq!(github_token(&pairs), "ghs_single_quoted_token");

        let m = masks(pairs.iter().map(|(_, v)| v.as_str()));
        let out = redact(
            "s=single_secret_123 e=exp_secret_456 l=second_line m=line_two c=colon_secret_321 g=ghs_single_quoted_token",
            &m,
        );
        assert_eq!(out, "s=*** e=*** l=*** m=*** c=*** g=***");
    }

    #[test]
    fn act_stderr_redacts_secrets_and_encoded_forms() {
        use base64::Engine as _;
        let secret = "super_secret_token_999".to_string();
        let b64 = base64::engine::general_purpose::STANDARD.encode(&secret);
        let forms = redact_forms(std::slice::from_ref(&secret));
        let raw_stderr = format!("error: token={secret}\nauth: Basic {b64}\n");
        let mut captured = Vec::new();
        forward_redacted_stderr(raw_stderr.as_bytes(), &mut captured, &forms);
        let text = String::from_utf8(captured).unwrap();
        assert!(!text.contains(&secret), "{text}");
        assert!(!text.contains(&b64), "{text}");
        assert!(text.contains("token=***"), "{text}");
    }
}
