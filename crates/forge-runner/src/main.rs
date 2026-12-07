//! `forge-runner` — a self-hosted CI runner for Dash Forge, built on nektos/act.
//!
//! It watches repositories (`git ls-remote dash://…` every `interval_secs`, and at once when the
//! owner's own relay wakes it, [`relay`]; cursors in the state dir), and on a push, a pull
//! request's activity or a member's CI re-run request (`dg ci reruns`, [`poll_reruns`]) it checks the
//! commit out, runs `.forge/workflows/*.yml` (GitHub Actions syntax) with
//! [act](https://github.com/nektos/act) in Docker, and reports each job as a Forge check run
//! through `dg ci report`, uploading the job's log to a storage profile with its SHA-256. It
//! signs with DASH_FORGE_KEY: a runner key from `dg ci runner new`, which can write check runs
//! and nothing else.
//!
//! What the runner enforces (docs/guides/self-host-runner.md §Security): job containers get no
//! Docker socket and join the `bridge` network; a job that sets docker options or mounts
//! (`container.options` / `.volumes`, the same on services) or calls a reusable workflow is
//! refused unless the repository allows it; secrets and a `GITHUB_TOKEN` go only to
//! `trusted_refs`, and so do the values of an environment a job names, when its audience names
//! the runner's identity ([`envs`]); act runs with a cleared environment and never reads the
//! checkout's `.actrc`, `.env`, `.secrets`, `.vars` or `.input`; no cache server is shared
//! between runs. Pull
//! requests run as `pull_request` on their head, by default only members' (`pull_requests`), and
//! with the secrets only from a trusted branch of the repository itself by the owner or a maintainer
//! ([`run::pull_trusted`]): a fork's or a stranger's head never gets them. It does NOT isolate
//! jobs from the Docker daemon it drives: give it a daemon of its own.
//!
//! With `agents = true` the runner's identity is also a bot people ask to work on an issue or a
//! pull request (`dg bot ask`): [`agents`] works on each request its access allows, the agent in a
//! container whose only way out is the [`egress`] proxy (mixed-visibility DESIGN §4.9).
//!
//! Module map: [`config`] (runner.toml), [`watch`] (refs, cursors), [`relay`] (wake-ups),
//! [`workflow`] (the YAML the runner reads before act), [`envs`] (environments' values for the
//! jobs that name them), [`act`] (act's CLI and JSON log),
//! [`run`] (one run end to end), [`artifacts`] (upload-artifact's uploads, zipped per artifact).

mod act;
mod agents;
mod artifacts;
mod config;
mod cron;
mod egress;
mod envs;
mod pending;
mod push;
mod relay;
mod run;
mod watch;
mod workflow;

use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result};
use clap::{Parser, Subcommand};

use crate::config::{Config, PullPolicy};
use crate::watch::{default_branch, parse_ls_remote, pull_events, pushes, state_path, RepoState};

/// forge-runner command line.
#[derive(Debug, Parser)]
#[command(
    name = "forge-runner",
    version = env!("DASH_FORGE_VERSION"),
    about = "Run Dash Forge workflows with act and report check runs"
)]
struct Cli {
    /// The runner configuration (TOML).
    #[arg(long, short = 'c', default_value = "runner.toml", global = true)]
    config: PathBuf,
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Debug, Subcommand)]
enum Cmd {
    /// Watch the configured repositories and run every push (the default service).
    Watch {
        /// Poll once and exit (cron, tests).
        #[arg(long)]
        once: bool,
    },
    /// Run one commit or one pull request now, without watching (a manual re-run, or a PR the
    /// `pull_requests` policy skipped).
    Run {
        /// The repository (`owner/name`, as configured).
        repo: String,
        /// The ref it was pushed to (`refs/heads/main`).
        #[arg(long = "ref", requires = "sha", conflicts_with = "pr")]
        refname: Option<String>,
        /// The commit.
        #[arg(long, requires = "refname")]
        sha: Option<String>,
        /// A pull request: its current head runs as `pull_request` (`opened`), with the secrets
        /// only if its head is a trusted branch here and its author the owner or a maintainer.
        #[arg(long, required_unless_present = "refname")]
        pr: Option<u64>,
        /// Only the workflows that report this check, as it is named on the commit
        /// (`CI / build`, `CI / build (pull_request)`).
        #[arg(long, value_name = "NAME")]
        check: Option<String>,
    },
    /// Push a commit to one branch as the bot (`DASH_FORGE_KEY`), as a job's output is pushed:
    /// only to a branch its push access covers, never to a public branch after reading
    /// members-only content, fast-forward only unless its access says otherwise.
    Push {
        /// The repository (`owner/name`, as configured).
        repo: String,
        /// The one branch to push to.
        #[arg(long)]
        branch: String,
        /// The commit.
        #[arg(long)]
        commit: String,
        /// The git directory holding the commit.
        #[arg(long, default_value = ".git")]
        git_dir: PathBuf,
        /// The job read members-only content of the repository (readable by all its members).
        #[arg(long, conflicts_with = "members_input_people")]
        members_input: bool,
        /// The job read members-only content readable only by these people (identity ids).
        #[arg(long, value_delimiter = ',', value_name = "IDS")]
        members_input_people: Vec<String>,
        /// The request came from a fork's pull request or from outside the members.
        #[arg(long)]
        not_member: bool,
    },
}

fn main() {
    let cli = Cli::parse();
    if let Err(e) = real_main(&cli) {
        eprintln!("forge-runner: {e:#}");
        std::process::exit(1);
    }
}

fn real_main(cli: &Cli) -> Result<()> {
    let cfg = Config::load(&cli.config)?;
    if std::env::var_os("DASH_FORGE_KEY").is_none() {
        eprintln!(
            "forge-runner: warning: DASH_FORGE_KEY is not set; reports use dg's default identity"
        );
    }
    if cfg.public_log {
        eprintln!(
            "forge-runner: warning: public_log has no effect any more: a private repository's \
             check run cannot carry a log, so its logs are never uploaded"
        );
    }
    if !cfg.reset_toolcache && cfg.repos.iter().any(|r| !r.trusted_refs.is_empty()) {
        eprintln!(
            "forge-runner: warning: reset_toolcache = false while trusted_refs is set; untrusted \
             runs can poison act-toolcache for later trusted runs"
        );
    }
    match &cli.command {
        Cmd::Watch { once } => watch(&cfg, *once),
        Cmd::Run {
            repo,
            refname,
            sha,
            pr,
            check,
        } => cmd_run(
            &cfg,
            &cli.config,
            repo,
            refname.as_deref(),
            sha.as_deref(),
            *pr,
            check.as_deref(),
        ),
        Cmd::Push {
            repo,
            branch,
            commit,
            git_dir,
            members_input,
            members_input_people,
            not_member,
        } => {
            let r = cfg
                .repos
                .iter()
                .find(|r| &r.repo == repo)
                .with_context(|| format!("{repo} is not in {}", cli.config.display()))?;
            push::cli(
                &cfg,
                r,
                &push::CliArgs {
                    branch,
                    commit,
                    git_dir,
                    members_input: *members_input,
                    members_input_people,
                    not_member: *not_member,
                },
            )
        }
    }
}

/// Handle `forge-runner run` for a manual commit or pull request run.
fn cmd_run(
    cfg: &Config,
    config_path: &std::path::Path,
    repo: &str,
    refname: Option<&str>,
    sha: Option<&str>,
    pr: Option<u64>,
    check: Option<&str>,
) -> Result<()> {
    let r = cfg
        .repos
        .iter()
        .find(|r| r.repo == repo)
        .with_context(|| format!("{repo} is not in {}", config_path.display()))?;
    let trig = match (refname, sha, pr) {
        (Some(refname), Some(sha), _) => {
            let oid = sha.to_ascii_lowercase();
            run::validate_oid(&oid, "--sha")?;
            run::Trigger::Push(watch::Push {
                refname: refname.to_string(),
                oid,
                before: None,
            })
        }
        (_, _, Some(n)) => {
            let mut pr = run::view_pull(cfg, r, n)?;
            anyhow::ensure!(pr.state == "open", "PR #{n} is {}, not open", pr.state);
            pr.head_oid = pr.head_oid.to_ascii_lowercase();
            run::validate_oid(&pr.head_oid, "PR head_oid")?;
            if let Some(real) = pr.real_head_oid.as_mut() {
                *real = real.to_ascii_lowercase();
                run::validate_oid(real, "PR real_head_oid")?;
            }
            let members = run::list_members(cfg, r)?;
            run::Trigger::Pull {
                author: run::author_of(&members, &pr.author),
                event: Box::new(watch::PullEvent {
                    action: "opened",
                    before: None,
                    pr,
                }),
            }
        }
        _ => anyhow::bail!("give --ref and --sha, or --pr"),
    };
    let opts = run::RunOpts {
        only: check.map(str::to_string),
        requested_by: None,
        rerun: pr.is_some() && check.is_some(),
    };
    let ran = run_locked(cfg, r, &trig, &opts)?;
    for (name, conclusion) in &ran.checks {
        println!("{name}\t{conclusion}");
    }
    // A report kept undelivered is resent only by a runner polling this state_dir.
    let kept = pending::count(&cfg.state_dir, &r.repo);
    if kept > 0 {
        anyhow::bail!(
            "{kept} check report(s) of {} could not be delivered; they are kept in {} and resent by `forge-runner` polling this state_dir",
            r.repo,
            pending::path(&cfg.state_dir, &r.repo).display()
        );
    }
    Ok(())
}

/// A repository is never polled for a wake within this long of its last poll.
const WAKE_GAP: Duration = Duration::from_secs(10);

/// A woken repository is polled once more this long after the wake: the runner's DAPI node may
/// not have the block the relay saw yet.
const FOLLOW_UP: Duration = Duration::from_secs(20);

/// The polls wakes add, per repository: the wake's own poll and its follow-up, neither within
/// [`WAKE_GAP`] of the repository's last poll. Two times per repository, however many wakes.
#[derive(Debug)]
struct Schedule(Vec<RepoTimes>);

/// One repository's times in a [`Schedule`].
#[derive(Debug, Clone, Default)]
struct RepoTimes {
    /// When its last poll ended.
    last: Option<Instant>,
    /// The earliest wake not yet served.
    next: Option<Instant>,
    /// The follow-up poll of the latest wake.
    follow: Option<Instant>,
}

impl Schedule {
    fn new(repos: usize) -> Self {
        Self(vec![RepoTimes::default(); repos])
    }

    /// Repository `i` was woken at `now`.
    fn wake(&mut self, i: usize, now: Instant) {
        let r = &mut self.0[i];
        r.next = Some(r.next.map_or(now, |t| t.min(now)));
        r.follow = Some(now + FOLLOW_UP);
    }

    /// When repository `i` is due for a wake's poll, if it is.
    fn due_at(&self, i: usize) -> Option<Instant> {
        let r = &self.0[i];
        let t = r.next.into_iter().chain(r.follow).min()?;
        Some(r.last.map_or(t, |l| t.max(l + WAKE_GAP)))
    }

    /// Repository `i` was polled, ending at `now`: every wake up to then is served.
    fn polled(&mut self, i: usize, now: Instant) {
        let r = &mut self.0[i];
        r.last = Some(now);
        r.next = r.next.filter(|t| *t > now);
        r.follow = r.follow.filter(|t| *t > now);
    }
}

/// The watch loop: every repository every `interval_secs`, and, with a `[relay]`, a woken one
/// as soon as the relay says ([`Schedule`]). Without a relay, or while it is unreachable, the
/// interval alone drives the runner.
fn watch(cfg: &Config, once: bool) -> Result<()> {
    // what a crashed run left on a daemon the runner owns
    if let (Some(a), true) = (&cfg.agents, cfg.sweep_after_timeout) {
        if cfg.repos.iter().any(|r| r.agents) {
            agents::sweep(a);
        }
    }
    let mut wakes = match (&cfg.relay, once) {
        (Some(r), false) => {
            let secret = relay::read_secret(&r.secret_file)?;
            let (tx, rx) = std::sync::mpsc::channel();
            relay::spawn(r.url.clone(), secret, tx);
            Some(rx)
        }
        _ => None,
    };
    let n = cfg.repos.len();
    let interval = Duration::from_secs(cfg.interval_secs);
    let mut sched = Schedule::new(n);
    let mut next_all = Instant::now();
    let mut told_unmatched = false;
    let poll_one = |i: usize, sched: &mut Schedule| {
        let repo = &cfg.repos[i];
        if let Err(e) = poll(cfg, repo) {
            eprintln!("forge-runner: {}: {e:#}", repo.repo);
        }
        sched.polled(i, Instant::now());
    };
    loop {
        if Instant::now() >= next_all {
            for i in 0..n {
                poll_one(i, &mut sched);
            }
            if once {
                return Ok(());
            }
            next_all = Instant::now() + interval;
            continue;
        }
        let now = Instant::now();
        if let Some(i) = (0..n).find(|i| sched.due_at(*i).is_some_and(|t| t <= now)) {
            poll_one(i, &mut sched);
            continue;
        }
        let until = (0..n)
            .filter_map(|i| sched.due_at(i))
            .fold(next_all, Instant::min);
        let wait = until.saturating_duration_since(now);
        let Some(rx) = &wakes else {
            std::thread::sleep(wait);
            continue;
        };
        let first = match rx.recv_timeout(wait) {
            Ok(w) => w,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                wakes = None;
                continue;
            }
        };
        for w in std::iter::once(first).chain(rx.try_iter()) {
            let hit = woken(cfg, &w);
            if hit.is_empty() && !told_unmatched {
                told_unmatched = true;
                eprintln!(
                    "forge-runner: the relay woke {w:?}, none of which is a configured `repo` \
                     (spell it as the relay's [wake] repos entry or <owner id>/<name>); \
                     said once"
                );
            }
            for i in hit {
                sched.wake(i, Instant::now());
            }
        }
    }
}

/// The configured repositories (by index) a wake names.
fn woken(cfg: &Config, w: &relay::Wake) -> Vec<usize> {
    match w {
        relay::Wake::All => (0..cfg.repos.len()).collect(),
        relay::Wake::Repos(names) => cfg
            .repos
            .iter()
            .enumerate()
            .filter(|(_, r)| names.iter().flatten().any(|n| *n == r.repo))
            .map(|(i, _)| i)
            .collect(),
    }
}

/// Run one push or pull request in its own directory (`<repo dir>/runs/<n>`), holding the repo's
/// lock so two runners on one state dir never share a checkout. The run directory is removed
/// afterwards; the logs were uploaded.
fn run_locked(
    cfg: &Config,
    repo: &config::RepoConfig,
    trig: &run::Trigger,
    opts: &run::RunOpts,
) -> Result<run::Ran> {
    locked(cfg, repo, |dir| {
        run::reset_toolcache(cfg)?;
        let run_dir = dir
            .join("runs")
            .join(format!("{}-{}", std::process::id(), run::now_ms()));
        std::fs::create_dir_all(&run_dir)?;
        let result = run::run(cfg, repo, trig, opts, &run_dir);
        if let Err(e) = run::reset_toolcache(cfg) {
            eprintln!("forge-runner: warning: post-run toolcache reset failed: {e:#}");
        }
        let _ = std::fs::remove_dir_all(&run_dir);
        result
    })
}

/// Run `f` on the repository's work directory while holding its lock (see [`run_locked`]).
fn locked<T>(
    cfg: &Config,
    repo: &config::RepoConfig,
    f: impl FnOnce(&std::path::Path) -> Result<T>,
) -> Result<T> {
    let dir = run::repo_dir(cfg, repo);
    std::fs::create_dir_all(&dir)?;
    let lock_path = dir.join("lock");
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .with_context(|| format!("opening {}", lock_path.display()))?;
    lock.try_lock().map_err(|_| {
        anyhow::anyhow!(
            "another forge-runner is running {} ({} is locked)",
            repo.repo,
            lock_path.display()
        )
    })?;
    let result = f(&dir);
    drop(lock);
    result
}

/// How many of a repository's newest pull requests a poll reads (dg's page).
const PULL_LIMIT: u32 = 100;

/// How many members' open PRs that fell out of the newest [`PULL_LIMIT`] a poll still reads, one
/// read each, in turn ([`watch::RepoState::to_follow`]).
const FOLLOW_BEYOND: usize = 10;

/// One poll of one repository: list its refs, run the pushes to watched refs, then its pull
/// requests' activity (unless `pull_requests = "off"`), and save what was handled. A run that
/// could not start (fetch, checkout) is retried on the next polls, up to `attempts`; one whose
/// jobs ran is never re-run (`forge-runner run` does that by hand); a report such a run could not
/// deliver is resent first ([`pending::resend`]).
fn poll(cfg: &Config, repo: &config::RepoConfig) -> Result<()> {
    // under the repository's lock, as every report kept is (a busy lock: the next poll resends)
    if let Err(e) = locked(cfg, repo, |_| pending::resend(cfg, &repo.repo)) {
        eprintln!("forge-runner: {}: kept reports: {e:#}", repo.repo);
    }
    let path = state_path(&cfg.state_dir, &repo.repo);
    let mut state = RepoState::load(&path)?;
    let listing = run::ls_remote(cfg, repo)?;
    let mut now = parse_ls_remote(&listing);
    if repo.members_branches {
        // members-only branches by their real names and commits (the public listing has none)
        now.extend(run::ref_audiences(cfg, repo)?.members_tips());
    }
    let head = default_branch(&listing, &now);
    if !state.primed {
        // The first poll records where the repository is; it does not run its history.
        eprintln!("forge-runner: watching {} ({} refs)", repo.repo, now.len());
        state.tips = now;
        state.primed = true;
        state.save(&path)?;
        let pulls = poll_pulls(cfg, repo, &mut state, &path);
        let reruns = poll_reruns(cfg, repo, &mut state, &path);
        let schedule = poll_schedule(cfg, repo, &mut state, &path, head.as_ref());
        let agents = poll_agents(cfg, repo, &mut state, &path);
        return pulls.and(reruns).and(schedule).and(agents);
    }
    for push in pushes(&state.tips, &now) {
        let key = format!("{} {}", push.refname, push.oid);
        let mut done = true;
        if repo.runs(&push.refname) {
            eprintln!(
                "forge-runner: {} {} → {}",
                repo.repo,
                push.refname,
                &push.oid[..12]
            );
            let trig = run::Trigger::Push(push.clone());
            if let Err(e) = run_locked(cfg, repo, &trig, &run::RunOpts::default()) {
                let tries = state.failed.entry(key.clone()).or_insert(0);
                *tries += 1;
                eprintln!(
                    "forge-runner: {} {} (attempt {tries} of {}): {e:#}",
                    repo.repo, push.refname, cfg.attempts
                );
                done = *tries >= cfg.attempts;
            }
        }
        if done {
            state.failed.remove(&key);
            state.tips.insert(push.refname.clone(), push.oid.clone());
        }
        state.save(&path)?;
    }
    // Deleted refs leave the cursor too, and so do retries of refs that moved on.
    state.tips.retain(|r, _| now.contains_key(r));
    // (re-run and agent requests keep their counts: their own halves of the poll judge them)
    state.failed.retain(|k, _| {
        k.starts_with("pull/")
            || k.starts_with("rerun/")
            || k.starts_with("agent/")
            || k.split_once(' ')
                .is_some_and(|(r, o)| now.get(r).is_some_and(|t| t == o))
    });
    state.save(&path)?;
    let pulls = poll_pulls(cfg, repo, &mut state, &path);
    // Re-run requests and schedules are judged even when the pull requests could not be read.
    let reruns = poll_reruns(cfg, repo, &mut state, &path);
    let schedule = poll_schedule(cfg, repo, &mut state, &path, head.as_ref());
    let agents = poll_agents(cfg, repo, &mut state, &path);
    pulls.and(reruns).and(schedule).and(agents)
}

/// The agents half of a poll (`agents = true`, [`agents`]): read the requests to the runner's
/// identity written since the last poll (`dg bot jobs`, the `addressee` index) and work on each,
/// oldest first, in its own directory under the repository's (removed afterwards: it held what the
/// job read). The first poll only sets the cursor, [`RERUN_SLACK_MS`] before the runner's clock. A
/// request is handled once, whatever came of it; one that could not be read is tried again on the
/// next polls, up to `attempts`, and the requests after it wait.
fn poll_agents(
    cfg: &Config,
    repo: &config::RepoConfig,
    state: &mut RepoState,
    path: &std::path::Path,
) -> Result<()> {
    if !repo.agents {
        return Ok(());
    }
    let Some(since) = state.agents_since else {
        state.agents_since = Some(run::now_ms().saturating_sub(RERUN_SLACK_MS));
        return state.save(path);
    };
    let (bot, rows) = agents::list_jobs(cfg, repo, since)?;
    for row in agents::fresh(rows, since, &state.agents_seen) {
        let failed_key = format!("agent/{}", row.id);
        let worked = locked(cfg, repo, |dir| {
            let job_dir = dir.join("agents").join(agents::safe_id(&row.id));
            let _ = std::fs::remove_dir_all(&job_dir);
            std::fs::create_dir_all(&job_dir)?;
            restrict(&job_dir);
            let result = agents::work(cfg, repo, &bot, &row, &job_dir);
            if let Ok(o) = &result {
                agents::record(cfg, repo, &row, &job_dir, o);
            }
            let _ = std::fs::remove_dir_all(&job_dir);
            result
        });
        if let Err(e) = worked {
            let tries = state.failed.entry(failed_key.clone()).or_insert(0);
            *tries += 1;
            eprintln!(
                "forge-runner: {} job {} (attempt {tries} of {}): {e:#}",
                repo.repo, row.id, cfg.attempts
            );
            if *tries < cfg.attempts {
                return state.save(path);
            }
        }
        state.failed.remove(&failed_key);
        state.handled_agent_job(&row.id, row.at);
        state.save(path)?;
    }
    Ok(())
}

/// Make `dir` readable by the runner's user only: a job directory holds what the job read.
fn restrict(dir: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// The `schedule` half of a poll (`schedule = true`): run, on the default branch's tip, each
/// `on.schedule` cron expression whose time came since the last poll (UTC), once however many
/// of its times passed and at most every [`SCHEDULE_MIN_MS`], as `schedule` with checks named
/// `… (schedule)`; a workflow listing several due expressions runs once. The expressions are
/// read from the tip once per tip. The first poll only records the time; a missed time is not
/// run later, and a run that fails is not repeated (as on GitHub).
fn poll_schedule(
    cfg: &Config,
    repo: &config::RepoConfig,
    state: &mut RepoState,
    path: &std::path::Path,
    head: Option<&(String, String)>,
) -> Result<()> {
    if !repo.schedule {
        if state.schedule_since.is_some() || state.schedule_tip.is_some() {
            state.schedule_since = None;
            state.schedule_tip = None;
            state.schedule_crons.clear();
            state.schedule_ran.clear();
            state.save(path)?;
        }
        return Ok(());
    }
    let now = run::now_ms();
    let Some(since) = state.schedule_since else {
        state.schedule_since = Some(now);
        return state.save(path);
    };
    let Some((refname, tip)) = head else {
        eprintln!(
            "forge-runner: {}: no default branch to run schedules on",
            repo.repo
        );
        state.schedule_since = Some(now);
        return state.save(path);
    };
    let at = format!("{refname} {tip}");
    if state.schedule_tip.as_deref() != Some(at.as_str()) {
        // Once per branch and tip; a failed read is tried again at the next poll (the window
        // stays). `HEAD` names the first branch when the default one is missing: check it.
        let default = run::default_branch_name(cfg, repo)?;
        state.schedule_crons = if refname.strip_prefix("refs/heads/") == Some(default.as_str()) {
            let mut crons: Vec<String> = Vec::new();
            for (c, file) in locked(cfg, repo, |_| run::scheduled_crons(cfg, repo, refname, tip))? {
                match cron::Cron::parse(&c) {
                    Ok(_) => crons.push(workflow::normal_cron(&c)),
                    Err(e) => eprintln!(
                        "forge-runner: {} {file}: schedule {c:?} not run: {e}",
                        repo.repo
                    ),
                }
            }
            crons.sort();
            crons.dedup();
            crons
        } else {
            eprintln!(
                "forge-runner: {}: the default branch {default} is missing; no schedule runs",
                repo.repo
            );
            Vec::new()
        };
        state.schedule_tip = Some(at);
    }
    let due: Vec<String> = state
        .schedule_crons
        .iter()
        .filter(|c| {
            state
                .schedule_ran
                .get(*c)
                .is_none_or(|t| now.saturating_sub(*t) >= SCHEDULE_MIN_MS)
        })
        .filter(|c| cron::Cron::parse(c).is_ok_and(|c| c.fires_in(since, now)))
        .cloned()
        .collect();
    state.schedule_since = Some(now);
    let listed = state.schedule_crons.clone();
    state.schedule_ran.retain(|c, _| listed.contains(c));
    for c in &due {
        state.schedule_ran.insert(c.clone(), now);
    }
    state.save(path)?;
    for (i, cron) in due.iter().enumerate() {
        eprintln!(
            "forge-runner: {} schedule {cron:?} → {} at {}",
            repo.repo,
            refname,
            &tip[..12.min(tip.len())]
        );
        let trig = run::Trigger::Schedule {
            push: watch::Push {
                refname: refname.clone(),
                oid: tip.clone(),
                before: None,
            },
            cron: cron.clone(),
            earlier: due[..i].to_vec(),
        };
        if let Err(e) = run_locked(cfg, repo, &trig, &run::RunOpts::default()) {
            eprintln!("forge-runner: {} {}: {e:#}", repo.repo, trig.label());
        }
    }
    Ok(())
}

/// The shortest interval a cron expression runs at (ms): five minutes, GitHub's limit.
const SCHEDULE_MIN_MS: u64 = 5 * 60 * 1000;

/// The pull-request half of a poll: list the newest [`PULL_LIMIT`] PRs, and run each one that
/// was opened, reopened, marked ready or whose head moved since the last poll, as the
/// repository's `pull_requests` policy allows. The first read only records them.
///
/// The list is the newest PRs by creation, open or closed, and anyone may open PRs: members'
/// open ones that fall out of it are kept and read one by one, in turn, up to
/// [`FOLLOW_BEYOND`], so a burst of newer PRs cannot push them out of CI.
#[allow(clippy::too_many_lines)] // one pass over the listing: read, judge, run, record
fn poll_pulls(
    cfg: &Config,
    repo: &config::RepoConfig,
    state: &mut RepoState,
    path: &std::path::Path,
) -> Result<()> {
    if repo.pull_requests == PullPolicy::Off {
        // Forget them, so turning PRs back on starts afresh rather than replaying a backlog.
        if state.pulls_primed || !state.pulls.is_empty() {
            state.pulls.clear();
            state.pulls_primed = false;
            state.failed.retain(|k, _| !k.starts_with("pull/"));
            state.save(path)?;
        }
        return Ok(());
    }
    let mut rows = run::list_pulls(cfg, repo, PULL_LIMIT)?;
    for n in state.next_to_follow(&rows, FOLLOW_BEYOND) {
        match run::view_pull(cfg, repo, n) {
            Ok(r) => rows.push(r),
            Err(e) => eprintln!("forge-runner: {} PR #{n}: {e:#}", repo.repo),
        }
    }
    if !state.pulls_primed {
        let open = rows.iter().filter(|r| r.state == "open").count();
        eprintln!(
            "forge-runner: watching {}'s pull requests ({open} open)",
            repo.repo
        );
        let members = run::list_members(cfg, repo)?;
        for r in &rows {
            let member = run::author_of(&members, &r.author) != run::Author::Stranger;
            state.saw_pull(r, Some(member));
        }
        state.pulls_primed = true;
        return state.save(path);
    }
    // Read only when some PR has activity.
    let mut members: Option<run::Members> = None;
    let pull_key = |n: u64, head: &str| format!("pull/{n} {}", head.to_ascii_lowercase());
    let mut pending = Vec::new();
    for mut ev in pull_events(&state.pulls, &rows) {
        let n = ev.pr.number;
        let key = pull_key(n, &ev.pr.head_oid);
        let members = match &members {
            Some(m) => m,
            None => members.insert(run::list_members(cfg, repo)?),
        };
        let author = run::author_of(members, &ev.pr.author);
        let mut done = true;
        // a members-only PR's real head: the listing names only the blind
        let real = if repo.members_branches && !ev.pr.is_public() {
            run::view_pull(cfg, repo, n).map(|v| ev.pr.real_head_oid = v.real_head_oid)
        } else {
            Ok(())
        };
        if let Err(e) = real {
            // tried again on the next polls, as a run that could not start
            let tries = state.failed.entry(key.clone()).or_insert(0);
            *tries += 1;
            eprintln!(
                "forge-runner: {} PR #{n} (attempt {tries} of {}): its real head not read: {e:#}",
                repo.repo, cfg.attempts
            );
            done = *tries >= cfg.attempts;
        } else if let Some(why) = skip_reason(repo.pull_requests, &ev.pr, author) {
            eprintln!(
                "forge-runner: {} PR #{n} by {} not run: {why}",
                repo.repo, ev.pr.author
            );
        } else {
            eprintln!(
                "forge-runner: {} PR #{n} {} → {}",
                repo.repo,
                ev.action,
                &ev.pr.head_oid[..12]
            );
            let trig = run::Trigger::Pull {
                event: Box::new(ev.clone()),
                author,
            };
            if let Err(e) = run_locked(cfg, repo, &trig, &run::RunOpts::default()) {
                let tries = state.failed.entry(key.clone()).or_insert(0);
                *tries += 1;
                eprintln!(
                    "forge-runner: {} PR #{n} (attempt {tries} of {}): {e:#}",
                    repo.repo, cfg.attempts
                );
                done = *tries >= cfg.attempts;
            }
        }
        if done {
            state.failed.remove(&key);
            state.saw_pull(&ev.pr, Some(author != run::Author::Stranger));
        } else {
            pending.push(n);
        }
        state.save(path)?;
    }
    // Everything else read is as seen (closed, merged, unchanged). A PR not read this time is
    // forgotten, unless it is a member's open one: those are followed in turn, and a failed
    // read does not drop them. Retries of heads that moved on go too.
    for r in rows.iter().filter(|r| !pending.contains(&r.number)) {
        state.saw_pull(r, None);
    }
    state
        .pulls
        .retain(|n, s| (s.open && s.member) || rows.iter().any(|r| r.number == *n));
    state.failed.retain(|k, _| {
        !k.starts_with("pull/")
            || rows
                .iter()
                .any(|r| r.state == "open" && pull_key(r.number, &r.head_oid) == *k)
    });
    state.save(path)
}

/// The CI re-run half of a poll (`reruns = true`): read the requests written since the last
/// poll (`dg ci reruns`, one query on the `addressee` index) and run each that counts, once per
/// pull request, commit and check in a poll, a request for every check covering the named ones
/// ([`rerun_triggers`] decides what runs). The first poll only sets the cursor, [`RERUN_SLACK_MS`]
/// before the runner's clock. A request is handled once, whatever its runs came to (a failed run
/// is asked for again from the web or `dg ci rerun`); one whose pull request or members could
/// not be read is tried again on the next polls, up to `attempts`, and the requests after it wait.
fn poll_reruns(
    cfg: &Config,
    repo: &config::RepoConfig,
    state: &mut RepoState,
    path: &std::path::Path,
) -> Result<()> {
    if !repo.reruns {
        return Ok(());
    }
    let Some(since) = state.reruns_since else {
        state.reruns_since = Some(run::now_ms().saturating_sub(RERUN_SLACK_MS));
        return state.save(path);
    };
    let fresh: Vec<run::RerunRow> = run::list_reruns(cfg, repo, since)?
        .into_iter()
        .filter(|r| {
            r.created_at > since || (r.created_at == since && !state.reruns_seen.contains(&r.id))
        })
        .collect();
    let key = |r: &run::RerunRow| (r.number, r.sha.to_ascii_lowercase());
    let every: std::collections::BTreeSet<_> = fresh
        .iter()
        .filter(|r| r.counts && r.check.is_none())
        .map(key)
        .collect();
    let mut members: Option<run::Members> = None;
    let mut done = std::collections::BTreeSet::new();
    for req in fresh {
        let what = format!(
            "{} PR #{} re-run of {} on {} by {}",
            repo.repo,
            req.number,
            req.check.as_deref().unwrap_or("every check"),
            req.sha.get(..12).unwrap_or(&req.sha),
            req.requester
        );
        let failed_key = format!("rerun/{}", req.id);
        if !req.counts {
            eprintln!("forge-runner: {what} not run: the requester is not the owner, a maintainer or a writer");
        } else if req.check.is_some() && every.contains(&key(&req)) {
            eprintln!("forge-runner: {what}: covered by a request for every check in this poll");
        } else if done.contains(&(key(&req), req.check.clone())) {
            eprintln!("forge-runner: {what}: the same as an earlier request in this poll");
        } else {
            match rerun_triggers(cfg, repo, state, &req, &mut members) {
                Ok(Ok((triggers, only))) => {
                    eprintln!("forge-runner: {what}");
                    let opts = run::RunOpts {
                        only,
                        requested_by: Some(req.requester.clone()),
                        rerun: true,
                    };
                    for trig in &triggers {
                        if let Err(e) = run_locked(cfg, repo, trig, &opts) {
                            eprintln!("forge-runner: {what} ({}): {e:#}", trig.label());
                        }
                    }
                }
                Ok(Err(why)) => eprintln!("forge-runner: {what} not run: {why}"),
                Err(e) => {
                    let tries = state.failed.entry(failed_key.clone()).or_insert(0);
                    *tries += 1;
                    eprintln!(
                        "forge-runner: {what} (attempt {tries} of {}): {e:#}",
                        cfg.attempts
                    );
                    if *tries < cfg.attempts {
                        // Not handled: the cursor stays before it, and the next poll reads it again.
                        return state.save(path);
                    }
                }
            }
            done.insert((key(&req), req.check.clone()));
        }
        state.failed.remove(&failed_key);
        state.handled_rerun(&req.id, req.created_at);
        state.save(path)?;
    }
    Ok(())
}

/// How far before the runner's clock its first poll starts reading re-run requests: a request
/// carries Platform's block time, and a host clock running ahead must not hide the first ones.
const RERUN_SLACK_MS: u64 = 300_000;

/// What a counted re-run request runs: the triggers, and the one check to re-run if the request
/// names one ([`rerun_triggers`]).
type RerunPlan = (Vec<run::Trigger>, Option<String>);

/// What a counted re-run request runs (`Ok(Ok)`: the triggers, and the one check to re-run if the
/// request names one), or why it runs nothing (`Ok(Err)`); `Err` when the pull request or the
/// members could not be read (tried again). Only the PR's current head runs, and only what a poll
/// would run for it:
///
/// * a check of the PR's own runs (` (pull_request)` or ` (pull_request, non-member)`): the PR as
///   `pull_request`, under the repository's `pull_requests` policy ([`skip_reason`]);
/// * any other check (a push run's): the push of the branch at that commit, the PR's own source
///   branch here first, then any watched branch of the repository that is at it;
/// * every check (no name): both, each where it applies.
fn rerun_triggers(
    cfg: &Config,
    repo: &config::RepoConfig,
    state: &RepoState,
    req: &run::RerunRow,
    members: &mut Option<run::Members>,
) -> Result<std::result::Result<RerunPlan, String>> {
    let sha = req.sha.to_ascii_lowercase();
    if !run::is_valid_oid(&sha) {
        return Ok(Err(format!(
            "re-run request has invalid commit id {:?}",
            req.sha
        )));
    }
    let mut pr = match run::view_pull(cfg, repo, req.number) {
        Ok(pr) => pr,
        // a members-only PR this identity cannot read: it never runs here, so nothing waits on it
        Err(e) if e.downcast_ref::<run::UnreadablePull>().is_some() => {
            return Ok(Err(format!("{e}")));
        }
        Err(e) => return Err(e),
    };
    pr.head_oid = pr.head_oid.to_ascii_lowercase();
    if !run::is_valid_oid(&pr.head_oid) {
        return Ok(Err(format!(
            "pull request has invalid head_oid {:?}",
            pr.head_oid
        )));
    }
    if pr.state != "open" {
        return Ok(Err(format!("the pull request is {}", pr.state)));
    }
    if pr.head_oid != sha {
        return Ok(Err(format!(
            "its head moved to {} since (the new head runs by itself)",
            &pr.head_oid[..12.min(pr.head_oid.len())]
        )));
    }
    if req.check.as_deref().is_some_and(is_schedule_check) {
        return Ok(Err(
            "a scheduled check is not re-run on request; it runs again at its next time".into(),
        ));
    }
    // A members-only branch's PR: its head is a blind, and its checks have opaque names, which
    // this runner cannot tell apart, so a request for one re-runs every check of the head (its
    // push runs on the branch's real commit and its PR runs).
    let real = pr.real_head_oid.as_deref().map(str::to_ascii_lowercase);
    let check = if real.is_some() {
        if req.check.is_some() {
            eprintln!(
                "forge-runner: {} PR #{}: a members-only pull request's checks are re-run together",
                repo.repo, req.number
            );
        }
        None
    } else {
        req.check.as_deref()
    };
    let at = real.as_deref().unwrap_or(&sha);
    let (pull, push) = match check {
        None => (true, true),
        Some(c) => (is_pull_check(c), !is_pull_check(c)),
    };
    let mut out = Vec::new();
    let mut why = Vec::new();
    if push {
        match branch_at(repo, state, &pr, at) {
            Ok(refname) => out.push(run::Trigger::Push(watch::Push {
                refname,
                oid: at.to_string(),
                before: None,
            })),
            Err(e) => why.push(e),
        }
    }
    if pull {
        let members = match members {
            Some(m) => m,
            None => members.insert(run::list_members(cfg, repo)?),
        };
        match pull_rerun(repo, pr, members) {
            Ok(t) => out.push(t),
            Err(e) => why.push(e),
        }
    }
    if out.is_empty() {
        return Ok(Err(why.join("; ")));
    }
    Ok(Ok((out, check.map(str::to_string))))
}

/// The watched branch of the repository a push check on `sha` re-runs as: the PR's own source
/// branch when it is here and at `sha`, else any branch at it.
fn branch_at(
    repo: &config::RepoConfig,
    state: &RepoState,
    pr: &watch::PullRow,
    sha: &str,
) -> std::result::Result<String, String> {
    let at = |r: &str| {
        r.starts_with("refs/heads/") && state.tips.get(r).is_some_and(|t| t == sha) && repo.runs(r)
    };
    let own = pr
        .source_ref_name
        .as_deref()
        .filter(|r| !pr.is_fork() && at(r));
    own.map(str::to_string)
        .or_else(|| state.tips.keys().find(|r| at(r)).cloned())
        .ok_or_else(|| {
            format!(
                "no watched branch of this repository is at {}",
                &sha[..12.min(sha.len())]
            )
        })
}

/// The PR's re-run as `pull_request` (`opened`), when the repository's policy runs it.
fn pull_rerun(
    repo: &config::RepoConfig,
    pr: watch::PullRow,
    members: &run::Members,
) -> std::result::Result<run::Trigger, String> {
    if repo.pull_requests == PullPolicy::Off {
        return Err("this runner does not run pull requests (pull_requests = \"off\")".into());
    }
    if pr.source_ref_name.is_none() {
        return Err("the pull request names no source branch (imported)".into());
    }
    let author = run::author_of(members, &pr.author);
    if let Some(why) = skip_reason(repo.pull_requests, &pr, author) {
        return Err(why);
    }
    Ok(run::Trigger::Pull {
        author,
        event: Box::new(watch::PullEvent {
            action: "opened",
            before: None,
            pr,
        }),
    })
}

/// Whether a check name is a pull request run's ([`run::Trigger::check_name`]'s suffixes).
fn is_pull_check(name: &str) -> bool {
    name.ends_with(" (pull_request)") || name.ends_with(" (pull_request, non-member)")
}

/// Whether check `name` is a scheduled run's (` (schedule)`).
fn is_schedule_check(name: &str) -> bool {
    name.ends_with(" (schedule)")
}

/// Why a poll does not run a PR's activity, if it does not:
///
/// * `pull_requests = "members"` runs members' PRs only;
/// * a stranger's PR whose head is a branch of the repository itself never runs by itself:
///   members pushed that code and its push run tested it, and running it again would only let
///   a stranger pick the event (base, title) of a run on a member's commit.
///
/// `forge-runner run --pr` runs either by hand.
fn skip_reason(policy: PullPolicy, pr: &watch::PullRow, author: run::Author) -> Option<String> {
    let hint = format!("`forge-runner run <repo> --pr {}` runs it", pr.number);
    if author != run::Author::Stranger {
        None
    } else if policy == PullPolicy::Members {
        Some(format!(
            "not a member (pull_requests = \"members\"); {hint}, without secrets"
        ))
    } else if !pr.is_fork() {
        Some(format!(
            "not a member, and its head is a branch of this repository, which its push runs \
             test; {hint}"
        ))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strangers_pull_requests_run_only_from_forks_and_only_when_all_are_allowed() {
        use run::Author::{Maintainer, Stranger, Writer};
        let row = |fork: bool| watch::PullRow {
            number: 4,
            title: String::new(),
            author: "A".into(),
            state: "open".into(),
            base_ref: "refs/heads/main".into(),
            retargeted_to: None,
            base_tip: None,
            head_oid: "ab".repeat(20),
            repo_id: "R".into(),
            source_repo_id: if fork { "F" } else { "R" }.into(),
            source_ref_name: Some("refs/heads/x".into()),
            draft: false,
            audience: None,
            real_head_oid: None,
        };
        for policy in [PullPolicy::Members, PullPolicy::All] {
            for fork in [false, true] {
                assert!(skip_reason(policy, &row(fork), Writer).is_none());
                assert!(skip_reason(policy, &row(fork), Maintainer).is_none());
            }
        }
        assert!(skip_reason(PullPolicy::Members, &row(true), Stranger).is_some());
        assert!(skip_reason(PullPolicy::All, &row(true), Stranger).is_none());
        assert!(
            skip_reason(PullPolicy::All, &row(false), Stranger).is_some(),
            "a stranger's PR from a branch here re-runs members' code under a stranger's event"
        );
    }

    #[test]
    fn pull_request_checks_are_told_from_push_checks_by_their_suffix() {
        assert!(is_pull_check("CI / build (pull_request)"));
        assert!(is_pull_check("CI / build (pull_request, non-member)"));
        assert!(!is_pull_check("CI / build"));
        assert!(!is_pull_check("CI / build (schedule)"));
        assert!(is_schedule_check("CI / build (schedule)") && !is_schedule_check("CI / build"));
    }

    #[test]
    fn a_wake_names_repositories_by_either_spelling() {
        let cfg = Config::parse(
            "state_dir = \"/s\"\n[[repo]]\nrepo = \"alice/one\"\n[[repo]]\nrepo = \"OwnerId/two\"",
        )
        .unwrap();
        let w = relay::Wake::Repos(vec![
            vec!["OwnerId/one".into(), "alice/one".into()],
            vec!["OwnerId/two".into(), "bob/two".into()],
            vec!["OwnerId/three".into()],
        ]);
        assert_eq!(woken(&cfg, &w), [0, 1]);
        assert_eq!(woken(&cfg, &relay::Wake::All), [0, 1]);
        assert!(woken(&cfg, &relay::Wake::Repos(vec![vec!["x/y".into()]])).is_empty());
    }

    #[test]
    fn wakes_poll_now_and_once_more_but_never_within_the_gap() {
        let t0 = Instant::now();
        let s = |secs: u64| t0 + Duration::from_secs(secs);
        let mut sc = Schedule::new(2);
        assert_eq!(sc.due_at(0), None, "no wake, no extra poll");
        sc.wake(0, s(0));
        assert_eq!(sc.due_at(0), Some(s(0)), "a wake is served at once");
        assert_eq!(sc.due_at(1), None);
        sc.polled(0, s(2));
        assert_eq!(sc.due_at(0), Some(s(20)), "then the follow-up");
        // A second wake right after the poll waits out the gap, and moves the follow-up.
        sc.wake(0, s(3));
        assert_eq!(
            sc.due_at(0),
            Some(s(12)),
            "not within 10 s of the last poll"
        );
        sc.polled(0, s(12));
        assert_eq!(sc.due_at(0), Some(s(23)));
        // However many wakes arrive, a repo holds two times.
        for k in 0..100 {
            sc.wake(0, s(13 + k));
        }
        sc.polled(0, s(200));
        assert_eq!(sc.due_at(0), None, "a long poll served them all");
    }
}
