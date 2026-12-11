//! `git-remote-dash` — the git remote helper for `dash://<owner>/<repo>` URLs.
//!
//! git invokes this binary as `git-remote-dash <remote> <url>` and speaks the remote
//! helper protocol over stdin/stdout (Radicle's helper is the reference for the
//! mechanics). This helper advertises the **connect-less** capability set
//! `fetch`/`push`/`option` (S0.9): git never hands it a live packfile socket, so it owns
//! want-set → pack transport itself and cannot serve shallow (`--depth`) — which therefore
//! fails loudly instead of silently cloning full history.
//!
//! - `capabilities` → advertise `fetch push option`.
//! - `option`      → recorded via [`options::handle_option`]; shallow refused loudly.
//! - `list` / `list for-push` → resolve the repo and emit refs + HEAD symref.
//! - `fetch`       → download + index packs (full clone; `--filter` partial clone).
//! - `push`        → build a self-contained pack, store it per the repo's storage policy
//!   (`dash.storage` / `dash.replicas`), write the manifest, then the ref updates.
//!
//! A `--`-prefixed first argument switches to admin mode (`--create-repo`, `--dump-refs`,
//! `--balance`, `--version`, `--check-key`) used to provision/inspect repos outside the git
//! protocol. `--help` / `-h` print the usage.
//!
//! **The signing key.** A key `dg` handed over on an inherited pipe
//! ([`forge_core::key_handoff`]) is read first thing. Otherwise the key source is
//! `DASH_FORGE_KEY` or the default `dg` recorded; a passphrase-sealed file asks for its
//! passphrase on `/dev/tty` (git owns stdin and stdout), or reads `DASH_FORGE_PASSPHRASE`, and
//! with neither (no terminal, or `GIT_TERMINAL_PROMPT=0`) fails with E303 naming the ways out.
//!
//! **The repository pin.** A named URL's resolution (repo id, owner id, network) is recorded
//! in the clone's git config the first time a fetch or push resolves it there, and a later
//! resolution to another repository is refused (E504) unless `dash.allowRepin` is set: see
//! [`pin`].
//!
//! **Only a clone.** The helper keeps its pin, ledger, `pre-push` hook and fetch records only in
//! a clone of the dash remote it serves ([`git::LocalRepo::is_clone_of`]; a push from elsewhere
//! keeps only what it needs to retry), and a `list` alone (which may be `git ls-remote`) installs
//! nothing in a clone that already has refs.
//!
//! **Errors.** Any failure is rendered once, as the `dash: error: … [Ennn]` block of
//! [`forge_core::user_error`] on stderr (git shows it verbatim), and the process exits with
//! the code's class digit — always non-zero, so git reports the operation as failed.
//!
//! The network comes from `DASH_FORGE_NETWORK` / `DASH_FORGE_DEVNET_NAME` /
//! `DASH_FORGE_DAPI_ADDRESSES`, else git config `dash.network` / `dash.devnetName` /
//! `dash.dapiAddresses` (e.g. `git clone -c dash.network=devnet -c dash.devnetName=sakura
//! dash://…`), else the network `dg auth` saved in `config.toml`, else mainnet. See
//! `helper::network_target`.

mod admin;
mod bot_push;
mod catalog;
mod fetched;
mod git;
mod helper;
mod journal;
mod ledger;
mod members;
mod options;
mod pin;
mod policy;
mod pr_sync;
mod progress;
mod secret_scan;
mod url;

use std::io::{self, BufRead, Write};

use anyhow::{Context, Result};
use forge_core::user_error::{self, codes, ErrorContext, UserError};
use tokio::runtime::Runtime;

use helper::{Helper, PushSpec, Want};
use options::{handle_option, OptionState};
use url::DashUrl;

/// Advertised capabilities. `\n\n` terminates the capabilities block per protocol. Note
/// `list` is a *command* implied by `fetch`/`push`, not an advertised capability, and
/// `connect`/`stateless-connect` are deliberately absent (S0.9: connect-less helper).
const CAPABILITIES: &str = "fetch\npush\noption\n\n";

fn main() {
    let mut goal = Goal::default();
    if let Err(err) = run(&mut goal) {
        let ctx = ErrorContext {
            goal: Some(goal.lead),
            rejected: goal.rejected,
            repo: goal.repo.as_deref(),
            retry_is_idempotent: goal.idempotent,
            via_git: true,
            network: None,
            network_is_default: false,
        };
        let u = user_error::classify(err.chain(), &ctx);
        u.eprint("dash: ");
        let mut event = u.to_json();
        event["event"] = serde_json::json!("error");
        progress::report(&event);
        std::process::exit(u.exit_code());
    }
}

/// What the helper was doing when it failed: the headline lead and the repo.
struct Goal {
    lead: &'static str,
    rejected: Option<&'static str>,
    repo: Option<String>,
    idempotent: bool,
}

impl Default for Goal {
    fn default() -> Self {
        Self {
            lead: "git-remote-dash failed",
            rejected: None,
            repo: None,
            idempotent: false,
        }
    }
}

impl Goal {
    /// Record what git asked for. Fetches and pushes are both safe to re-run.
    fn set(&mut self, pushing: bool, opts: &OptionState) {
        self.idempotent = true;
        (self.lead, self.rejected) = if pushing {
            ("push failed", Some("push rejected"))
        } else if opts.cloning {
            ("clone failed", None)
        } else {
            ("fetch failed", None)
        };
    }
}

fn run(goal: &mut Goal) -> Result<()> {
    forge_core::logging::init_cli();
    // Next, before any thread starts (it edits the environment): the key `dg` handed over on
    // an inherited pipe, if any. A sealed key file is otherwise opened with a passphrase
    // asked on /dev/tty (git owns stdin and stdout), or DASH_FORGE_PASSPHRASE.
    if let Some(key) = forge_core::key_handoff::take()? {
        helper::set_handed_key(key);
    }

    let args: Vec<String> = std::env::args().collect();

    // git always passes two arguments, so a flag alone is never a remote named `-h` or `-V`.
    let alone = args.len() == 2;
    match args.get(1).map(String::as_str) {
        // `--version` / `-V`: what `dg doctor` compares against its own version. Checked
        // before admin mode, whose `--` prefix it shares.
        Some("--version" | "-V") if alone => {
            println!("{}", version_line());
            return Ok(());
        }
        Some("--help" | "-h") if alone => {
            print!("{}", help_text());
            return Ok(());
        }
        // `--check-key`: `dg`'s check, before it pays for a repository, that a push can sign.
        Some("--check-key") => return helper::check_key(),
        // `--pre-push <remote> <url>`: the clone's `pre-push` hook (E810), with git's input on
        // stdin. Its exit code is the hook's.
        Some("--pre-push") => {
            let code = members::pre_push(&args[2..], &mut io::stdin().lock())?;
            std::process::exit(code);
        }
        // `--install-hook`: install the `pre-push` hook where git looks for it, `core.hooksPath`
        // included (what `dg doctor --install-hook` runs, after the user agreed).
        Some("--install-hook") => return ledger::install_hook(),
        // `--init-ledger`: start the sealed-object ledger of a clone that never fetched
        // members-only branches (`dg doctor --init-ledger`, after the user confirmed it).
        Some("--init-ledger") => return ledger::init(),
        // Admin mode: `git-remote-dash --create-repo <name>` etc. (outside the git protocol).
        Some(first) if first.starts_with("--") => {
            let rt = runtime()?;
            return admin::run(&rt, &args[1..]);
        }
        _ => {}
    }

    // Remote-helper mode: git passes `<remote-name> <url>`. When a bare URL is used
    // (`git clone dash://…` with no named remote), both args are the URL.
    let url_arg = args.get(2).or_else(|| args.get(1)).ok_or_else(|| {
        UserError::new(codes::USAGE, "git-remote-dash is run by git, not by hand")
            .cause("usage: git-remote-dash <remote-name> <url>")
            .fix("use it through git: `git clone dash://<owner>/<repo>`")
    })?;
    let dash_url = DashUrl::parse(url_arg).map_err(|e| {
        UserError::new(codes::INVALID_REPO_REF, "invalid dash:// URL")
            .cause(e.to_string())
            .fix("use dash://<owner>/<repo> (the owner's identity id or DPNS name), or dash://<repo id>")
    })?;
    goal.repo = Some(dash_url.to_string());

    // git invokes the helper with a *relative* `GIT_DIR=.git` and cwd = the worktree.
    // We shell out to `git -C <other-dir> …` (in forge-core's pack builder and in scratch
    // repos), where a relative `GIT_DIR` would resolve against the wrong directory. Pin it
    // to an absolute path once so every child agrees on the repository.
    normalize_git_dir_env();

    // A named remote (`git push origin`) selects its `remote.<name>.dash*` storage
    // settings; a bare URL has no remote name (git passes the URL twice).
    let remote_name = args
        .get(1)
        .filter(|a| !a.contains("://") && args.get(2).is_some_and(|u| u != *a))
        .cloned();

    // The helper keeps its pin, ledger, `pre-push` hook and fetch records only in a clone of this
    // remote: a bare `git ls-remote dash://…` run in some other repository leaves it alone.
    let in_clone = git::LocalRepo::is_clone_of(remote_name.as_deref(), url_arg);
    let rt = runtime()?;
    let mut helper = Helper::new(dash_url, remote_name, in_clone)?;
    forge_core::user_error::set_network_target(helper.target());
    forge_core::fiat::initialize(helper.network(), None, forge_core::fiat::Mode::Ready);
    let stdin = io::stdin();
    let stdout = io::stdout();
    protocol_loop(&rt, &mut helper, stdin.lock(), stdout.lock(), goal)
}

/// `git-remote-dash <version> (<sha> <target>)` — the same shape as `dg --version`.
fn version_line() -> String {
    format!("git-remote-dash {}", env!("DASH_FORGE_VERSION"))
}

/// `--help`: what the helper is and how git uses it.
fn help_text() -> String {
    format!(
        "{}
The git remote helper for dash:// URLs. git runs it; you don't run it by hand:

  git clone dash://<owner>/<repo>     <owner> is an identity id or a DPNS name
  git fetch, git pull, git push       in that clone

Network: DASH_FORGE_NETWORK, else git config dash.network (a clone made by dg records it),
else the default dg recorded (mainnet when none).
Signing key for a push: DASH_FORGE_KEY, else identities/<owner id>.identity.json in dg's
config directory if it exists, else the default dg recorded (`dg auth login`).

Options:
  -V, --version   print the version
  -h, --help      print this help

dg is the command for everything else (dg --help). Install and setup:
https://github.com/PastaPastaPasta/dash-forge/blob/master/docs/INSTALL.md
",
        version_line()
    )
}

/// Rewrite a relative `GIT_DIR` to an absolute path (no-op when unset or already absolute).
fn normalize_git_dir_env() {
    if let Some(raw) = std::env::var_os("GIT_DIR") {
        match std::fs::canonicalize(&raw) {
            Ok(abs) => std::env::set_var("GIT_DIR", abs),
            Err(e) => tracing::warn!(
                git_dir = %std::path::Path::new(&raw).display(),
                error = %e,
                "could not canonicalize GIT_DIR to an absolute path; leaving it as-is (git subprocesses run with -C may misresolve it)"
            ),
        }
    }
}

/// Build the multi-threaded tokio runtime the rs-sdk paths run on.
fn runtime() -> Result<Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("building tokio runtime")
}

/// Parse a `fetch <sha> <name>` line into a [`Want`] (the object id is the first token).
fn parse_fetch_line(line: &str) -> Option<Want> {
    let mut it = line.split_whitespace();
    if it.next()? != "fetch" {
        return None;
    }
    let oid = it.next()?.to_string();
    Some(Want { oid })
}

/// Parse a `push [+]<src>:<dst>` line into a [`PushSpec`]. A leading `+` on the source is
/// the force flag; an empty source is a deletion.
fn parse_push_line(line: &str) -> Option<PushSpec> {
    let rest = line.strip_prefix("push ")?;
    let (src_raw, dst) = rest.split_once(':')?;
    let force = src_raw.starts_with('+');
    let src = src_raw.strip_prefix('+').unwrap_or(src_raw).to_string();
    Some(PushSpec {
        force,
        src,
        dst: dst.trim().to_string(),
    })
}

/// Drive the remote-helper line loop against arbitrary reader/writer streams.
fn protocol_loop<R: BufRead, W: Write>(
    rt: &Runtime,
    helper: &mut Helper,
    reader: R,
    mut writer: W,
    goal: &mut Goal,
) -> Result<()> {
    let mut opts = OptionState::default();
    let mut lines = reader.lines();

    while let Some(line) = lines.next() {
        let line = line?;
        let command = line.split_whitespace().next().unwrap_or("");
        match command {
            // A blank line at the top level ends the session.
            "" => break,
            "capabilities" => {
                writer.write_all(CAPABILITIES.as_bytes())?;
                writer.flush()?;
            }
            "option" => {
                let rest = line.strip_prefix("option ").unwrap_or("");
                let reply = handle_option(&mut opts, rest);
                // git does not print an option's error text (and ignores it for `cas`): say it.
                if let options::OptionReply::Error(msg) = &reply {
                    eprintln!("error: {msg}");
                }
                writeln!(writer, "{}", reply.wire())?;
                writer.flush()?;
            }
            "list" => {
                goal.set(line.contains("for-push"), &opts);
                fail_if_shallow(&opts)?;
                let for_push = line.split_whitespace().nth(1) == Some("for-push");
                // git sends `option cloning` only before a fetch, and a clone of an empty
                // repository never fetches: a clone with no refs gets its ledger here (only a
                // clone of this remote: never a repository a bare URL is listed in).
                if !for_push && helper.in_clone() {
                    ledger::ensure_for_new_clone(false);
                }
                let out = step(rt.block_on(helper.list(for_push)), "list refs")?;
                for l in &out {
                    writeln!(writer, "{l}")?;
                }
                writeln!(writer)?; // terminating blank
                writer.flush()?;
            }
            "fetch" => {
                goal.set(false, &opts);
                fail_if_shallow(&opts)?;
                let mut wants = Vec::new();
                if let Some(w) = parse_fetch_line(&line) {
                    wants.push(w);
                }
                // Collect the rest of the fetch batch up to the terminating blank line.
                for next in lines.by_ref() {
                    let next = next?;
                    if next.is_empty() {
                        break;
                    }
                    if let Some(w) = parse_fetch_line(&next) {
                        wants.push(w);
                    }
                }
                step(rt.block_on(helper.fetch(&wants, &opts)), "fetch objects")?;
                writeln!(writer)?; // end-of-batch
                writer.flush()?;
            }
            "push" => {
                forge_core::fiat::start_background();
                goal.set(true, &opts);
                let mut specs = Vec::new();
                if let Some(s) = parse_push_line(&line) {
                    specs.push(s);
                }
                for next in lines.by_ref() {
                    let next = next?;
                    if next.is_empty() {
                        break;
                    }
                    if let Some(s) = parse_push_line(&next) {
                        specs.push(s);
                    }
                }
                let outcomes = step(rt.block_on(helper.push(&specs, &opts)), "push refs")?;
                for o in &outcomes {
                    writeln!(writer, "{}", o.wire())?;
                }
                // A refused ref (non-fast-forward, …) for a caller reading the report file;
                // a refusal the helper explained itself was reported already.
                if let Some(helper::PushOutcome::Error(dst, why)) = outcomes
                    .iter()
                    .find(|o| matches!(o, helper::PushOutcome::Error(..)))
                {
                    progress::report(&serde_json::json!({
                        "event": "rejected",
                        "ref": dst,
                        "reason": why,
                    }));
                }
                writeln!(writer)?; // end-of-batch
                writer.flush()?;
            }
            other => {
                tracing::warn!(
                    command = other,
                    "unrecognized remote-helper command; ignoring"
                );
            }
        }
    }
    Ok(())
}

/// `r` with the protocol step it failed in (`list refs`) as context, unless the error is
/// already phrased for a person (a [`UserError`], or forge-core's `Error::User`): the step is
/// then nothing the reader can use, and it printed as a raw `note: list refs` (QW4-065).
fn step<T>(r: Result<T>, what: &'static str) -> Result<T> {
    r.map_err(|e| {
        let phrased = e.chain().any(|l| {
            l.downcast_ref::<UserError>().is_some()
                || matches!(
                    l.downcast_ref::<forge_core::Error>(),
                    Some(forge_core::Error::User(_))
                )
        });
        if phrased {
            e
        } else {
            e.context(what)
        }
    })
}

/// Abort loudly if a shallow request was latched (`--depth`/`--shallow-*`), rather than
/// letting git silently produce a full clone (S0.9).
fn fail_if_shallow(opts: &OptionState) -> Result<()> {
    if let Some(msg) = &opts.fatal {
        return Err(UserError::new(
            codes::UNSUPPORTED,
            "shallow clone is not supported by dash://",
        )
        .cause(msg.as_str())
        .fix("use a partial clone instead: `git clone --filter=blob:none dash://…`")
        .into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        fail_if_shallow, parse_fetch_line, parse_push_line, step, version_line, ErrorContext,
        CAPABILITIES,
    };
    use crate::options::{handle_option, OptionState};

    /// QW4-065: a phrased error (E307 on a clone of a private repository) carries no
    /// `note: list refs`; an unphrased one keeps the step, which says where it failed.
    #[test]
    fn a_phrased_error_carries_no_protocol_step() {
        let phrased = forge_core::user_error::UserError::new(
            "E307",
            "private repo a/b: you hold no key for it",
        );
        let e = step::<()>(Err(forge_core::Error::from(phrased).into()), "list refs").unwrap_err();
        let u = forge_core::user_error::classify(e.chain(), &ErrorContext::default());
        assert_eq!(u.code, "E307");
        assert_eq!(u.note, None);
        let raw = step::<()>(Err(anyhow::anyhow!("boom")), "list refs").unwrap_err();
        assert_eq!(raw.to_string(), "list refs");
    }

    #[test]
    fn version_line_names_version_commit_and_target() {
        let v = version_line();
        assert!(
            v.starts_with(concat!("git-remote-dash ", env!("CARGO_PKG_VERSION"), " (")),
            "{v}"
        );
        assert!(v.contains(env!("DASH_FORGE_GIT_SHA")), "{v}");
        assert!(
            v.ends_with(concat!(" ", env!("DASH_FORGE_TARGET"), ")")),
            "{v}"
        );
    }

    #[test]
    fn shallow_fails_with_its_own_code_and_the_e2e_wording() {
        let mut opts = OptionState::default();
        handle_option(&mut opts, "depth 1");
        let err = fail_if_shallow(&opts).unwrap_err();
        let u = forge_core::user_error::classify(err.chain(), &ErrorContext::default());
        assert_eq!((u.code, u.exit_code()), ("E205", 2));
        // e2e 07 recognizes the refusal by these words.
        let text = u.render("dash: ", false);
        assert!(text.contains("shallow clone"), "{text}");
        assert!(text.contains("--filter=blob:none"), "{text}");
    }

    #[test]
    fn capabilities_advertise_connectless_set() {
        assert_eq!(CAPABILITIES, "fetch\npush\noption\n\n");
        assert!(!CAPABILITIES.contains("connect"));
    }

    #[test]
    fn fetch_line_yields_oid() {
        let w = parse_fetch_line("fetch 34dfa99abc refs/heads/main").unwrap();
        assert_eq!(w.oid, "34dfa99abc");
        // Lazy promisor fetch: name == oid.
        let w = parse_fetch_line("fetch f1f36270 f1f36270").unwrap();
        assert_eq!(w.oid, "f1f36270");
        assert!(parse_fetch_line("list").is_none());
    }

    #[test]
    fn push_line_parses_force_and_delete() {
        let p = parse_push_line("push refs/heads/main:refs/heads/main").unwrap();
        assert!(!p.force);
        assert_eq!(p.src, "refs/heads/main");
        assert_eq!(p.dst, "refs/heads/main");

        let p = parse_push_line("push +refs/heads/main:refs/heads/main").unwrap();
        assert!(p.force);
        assert_eq!(p.src, "refs/heads/main");

        // Deletion: empty source.
        let p = parse_push_line("push :refs/heads/gone").unwrap();
        assert!(p.src.is_empty());
        assert_eq!(p.dst, "refs/heads/gone");

        assert!(parse_push_line("list for-push").is_none());
    }
}
