//! `forge-import`: mirror a GitHub repository or a GitLab project into Dash Forge (once, or
//! incrementally from CI), or run the gist author-claim check.

use std::io::IsTerminal as _;
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};

use forge_core::network::{NetworkSettings, NetworkTarget};
use forge_import::budget::dash_to_credits;
use forge_import::importer::{self, ImportConfig};
use forge_import::source::{self, Classes};
use forge_import::summary::{Status, Summary};

/// forge-import CLI.
#[derive(Debug, Parser)]
#[command(
    name = "forge-import",
    version = env!("DASH_FORGE_VERSION"),
    about = "Mirror a GitHub repository or a GitLab project into Dash Forge",
    args_conflicts_with_subcommands = true
)]
struct Cli {
    /// The source. GitHub: `owner/repo`, `github.com/owner/repo` or its https URL (read with
    /// `gh`). GitLab: `gitlab.com/group/project` or its https URL, or `group/project` with
    /// `--gitlab-url` (read with `GITLAB_TOKEN`, a token with the `read_api` scope).
    source: Option<String>,

    #[command(flatten)]
    run: RunArgs,

    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Debug, clap::Args)]
#[allow(clippy::struct_excessive_bools)] // independent command-line flags
struct RunArgs {
    /// Destination Dash Forge repository: `owner/name`, `dash://owner/name`, a repo id, or a
    /// bare name (yours). Created when missing and you are the owner. Default: the source's
    /// name.
    #[arg(long, alias = "repo-name")]
    repo: Option<String>,

    /// What to mirror: comma list of code, issues, prs, releases, labels (or all). `prs`
    /// means merge requests for GitLab (`mrs` works too).
    #[arg(long, default_value = "all")]
    sync: String,

    #[command(flatten)]
    gitlab: source::GitlabOptions,

    /// Incremental state file: only items updated at the source since the last successful
    /// run are read. Optional; what is already mirrored is always checked on Dash Platform. The
    /// source read is also kept beside it (`<state>.source.json`, up to a day) until a run
    /// completes, so a restarted run reads only what changed since instead of everything.
    #[arg(long)]
    state: Option<PathBuf>,

    /// Keep the bare git mirror here between runs (default: a temporary directory).
    #[arg(long)]
    work_dir: Option<PathBuf>,

    /// Hard cap for this run, in DASH: refused up front when the estimate exceeds it, and
    /// checked again before every write against what the run has spent so far. Default: the
    /// run's estimate, the figure it shows (and asks you to confirm without `--yes`).
    #[arg(long, value_name = "DASH")]
    max_spend: Option<f64>,

    /// Read, diff and price only; write nothing.
    #[arg(long)]
    dry_run: bool,

    /// A private destination: mirror the label definitions too. Their names, colours and
    /// descriptions are not encrypted, so by default they are left out (the labels set on
    /// issues and PRs are encrypted either way).
    #[arg(long)]
    include_label_definitions: bool,

    /// Do not ask for confirmation of the cost.
    #[arg(long, short = 'y')]
    yes: bool,

    /// Confirm you may publish the source's content: that you own it, or its licence or its
    /// owners allow it. A mirror is permanent on Dash Platform and carries other people's
    /// commits (names and emails), comments and logins, and later edits or deletions at the
    /// source are not carried over. Required for a real run; without it the run asks at a
    /// terminal and refuses elsewhere. A dry run needs nothing.
    #[arg(long)]
    i_have_the_rights: bool,

    /// Mirror at most this many issues and PRs (0 = all); for cheap trials.
    #[arg(long, default_value_t = 0)]
    limit: usize,

    /// Parallel lanes for each issue's and PR's comments, reviews, labels and state, written
    /// behind its create (issues and PRs themselves are always created one at a time, in
    /// upstream order). 1 writes one document at a time.
    #[arg(
        long,
        value_name = "N",
        default_value_t = forge_import::pipeline::DEFAULT_LANES,
        value_parser = forge_import::pipeline::parse_lanes
    )]
    concurrency: usize,

    /// Write the run summary as JSON here (the Mirror Action reads it).
    #[arg(long)]
    summary_json: Option<PathBuf>,

    #[command(flatten)]
    net: NetArgs,
}

#[derive(Debug, clap::Args)]
struct NetArgs {
    /// Signing identity: a bridge identity file, or `dfk1:<network>:<id>:<keyId>:<wif>`.
    /// Default: `DASH_FORGE_KEY`.
    #[arg(long, global = true)]
    identity: Option<PathBuf>,

    /// Network (default: `DASH_FORGE_NETWORK`, else testnet).
    #[arg(long, global = true, value_parser = ["testnet", "mainnet", "devnet"])]
    network: Option<String>,

    /// Devnet name (e.g. `my-devnet`); implies `--network devnet`.
    #[arg(long, global = true)]
    devnet_name: Option<String>,

    /// Testnet/devnet DAPI addresses, comma-separated.
    #[arg(long, global = true)]
    dapi_addresses: Option<String>,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Disabled until cryptographic on-chain author-claim verification is implemented (issue #915).
    Claim {
        /// The GitHub login being claimed.
        login: String,
        /// The gist URL (or id) carrying the signed challenge.
        #[arg(long)]
        gist: String,
    },
}

fn target(net: &NetArgs) -> Result<NetworkTarget> {
    Ok(NetworkSettings::from_flags(
        net.network.clone(),
        net.devnet_name.clone(),
        net.dapi_addresses.clone(),
    )
    .overlay(NetworkSettings::from_env())
    .resolve()?)
}

fn key(net: &NetArgs) -> Option<PathBuf> {
    if net
        .identity
        .as_deref()
        .is_some_and(forge_core::keystore::is_inline_key)
    {
        eprintln!(
            "forge-import: warning: {}",
            forge_core::keystore::INLINE_KEY_ON_ARGV
        );
    }
    net.identity.clone().or_else(|| {
        std::env::var_os("DASH_FORGE_KEY")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    })
}

fn finish(summary: &Summary, json: Option<&PathBuf>) -> ExitCode {
    summary.print();
    if let Some(p) = json {
        if let Err(e) = summary.write_json(p) {
            eprintln!("forge-import: writing {}: {e}", p.display());
            return ExitCode::FAILURE;
        }
    }
    match summary.status {
        Status::Ok | Status::DryRun => ExitCode::SUCCESS,
        Status::CapExceeded => ExitCode::from(3),
        Status::Partial => ExitCode::from(4),
        Status::Error => ExitCode::FAILURE,
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    // Unattended/CI runs (no interactive terminal, or CI env set) must never block on a
    // passphrase prompt: a sealed key file needs DASH_FORGE_PASSPHRASE there. Interactive
    // terminal runs may prompt cleanly.
    if !std::io::stdin().is_terminal() || std::env::var_os("CI").is_some() {
        forge_core::sealed::forbid_prompts();
    }
    forge_core::logging::init_cli();
    match Box::pin(run(Cli::parse())).await {
        Ok(code) => code,
        Err(e) => {
            eprintln!(
                "forge-import: {}",
                forge_core::user_error::redact(&format!("{e:#}"))
            );
            ExitCode::FAILURE
        }
    }
}

async fn run(cli: Cli) -> Result<ExitCode> {
    match cli.command {
        Some(Command::Claim { login, gist }) => {
            let Err(err) = forge_import::claim::verify(&login, &gist) else {
                anyhow::bail!("{}", forge_import::claim::DISABLED_REASON);
            };
            Err(err)
        }
        None => {
            let spec = cli.source.context(
                "missing the source (owner/repo, or gitlab.com/group/project); see --help",
            )?;
            let r = cli.run;
            let cfg = ImportConfig {
                source: source::parse(&spec, &r.gitlab)?,
                dest: r.repo.clone(),
                classes: Classes {
                    include_label_definitions: r.include_label_definitions,
                    ..Classes::parse(&r.sync)?
                },
                state_path: r.state.clone(),
                work_dir: r.work_dir.clone(),
                max_spend: r.max_spend.map(dash_to_credits).transpose()?,
                dry_run: r.dry_run,
                yes: r.yes,
                acknowledge_rights: r.i_have_the_rights,
                limit: r.limit,
                network: target(&r.net)?,
                key: key(&r.net),
                concurrency: r.concurrency,
            };
            forge_core::user_error::set_network(&cfg.network.network);
            forge_core::fiat::initialize(&cfg.network.network, None, forge_core::fiat::Mode::Wait);
            Ok(finish(&importer::run(&cfg).await, r.summary_json.as_ref()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn cli_is_consistent() {
        Cli::command().debug_assert();
    }

    #[test]
    fn parses_the_action_invocation() {
        let cli = Cli::try_parse_from([
            "forge-import",
            "o/r",
            "--repo",
            "mirror",
            "--sync",
            "code,issues",
            "--state",
            "/tmp/s.json",
            "--max-spend",
            "0.05",
            "--yes",
            "--i-have-the-rights",
            "--summary-json",
            "/tmp/sum.json",
            "--network",
            "devnet",
            "--devnet-name",
            "moutai",
        ])
        .unwrap();
        assert!(cli.run.i_have_the_rights && cli.run.yes);
        assert_eq!(cli.source.as_deref(), Some("o/r"));
        assert_eq!(cli.run.max_spend, Some(0.05));
        assert!(cli.command.is_none());
        assert_eq!(cli.run.concurrency, forge_import::pipeline::DEFAULT_LANES);
    }

    #[test]
    fn the_acknowledgement_is_its_own_flag_and_off_by_default() {
        // `--yes` confirms the cost; it is not the acknowledgement.
        let cli = Cli::try_parse_from(["forge-import", "o/r", "--yes"]).unwrap();
        assert!(cli.run.yes && !cli.run.i_have_the_rights);
        let cli = Cli::try_parse_from(["forge-import", "o/r", "--i-have-the-rights"]).unwrap();
        assert!(cli.run.i_have_the_rights && !cli.run.yes);
    }

    #[test]
    fn concurrency_is_bounded() {
        let parse = |n: &str| Cli::try_parse_from(["forge-import", "o/r", "--concurrency", n]);
        assert_eq!(parse("1").unwrap().run.concurrency, 1);
        assert_eq!(parse("16").unwrap().run.concurrency, 16);
        assert!(parse("0").is_err());
        assert!(parse("17").is_err());
        assert!(parse("x").is_err());
    }

    #[test]
    fn parses_a_gitlab_invocation() {
        let cli = Cli::try_parse_from([
            "forge-import",
            "team/app",
            "--gitlab-url",
            "https://git.example.org",
            "--sync",
            "code,issues,mrs",
        ])
        .unwrap();
        let src = source::parse(cli.source.as_deref().unwrap(), &cli.run.gitlab).unwrap();
        assert_eq!(src.display(), "git.example.org/team/app");
        assert!(Classes::parse(&cli.run.sync).unwrap().prs);
        let none = source::GitlabOptions::default();
        assert_eq!(
            source::parse("gitlab.com/g/p", &none).unwrap().display(),
            "gitlab.com/g/p"
        );
        assert_eq!(
            source::parse("o/r", &none).unwrap().display(),
            "github.com/o/r"
        );
        // GitLab-only flags on a GitHub source are a mistake worth saying.
        let members = source::GitlabOptions {
            include_members_only: true,
            ..Default::default()
        };
        assert!(source::parse("o/r", &members).is_err());
        // http:// needs --allow-http.
        let http =
            Cli::try_parse_from(["forge-import", "a/b", "--gitlab-url", "http://lab"]).unwrap();
        assert!(source::parse("a/b", &http.run.gitlab).is_err());
        let allowed = Cli::try_parse_from([
            "forge-import",
            "a/b",
            "--gitlab-url",
            "http://lab",
            "--allow-http",
        ])
        .unwrap();
        assert!(source::parse("a/b", &allowed.run.gitlab).is_ok());
    }

    #[tokio::test]
    async fn claim_subcommand_refuses_and_never_succeeds() {
        let cli =
            Cli::try_parse_from(["forge-import", "claim", "octocat", "--gist", "abc123"]).unwrap();
        let err = run(cli).await.unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("disabled"), "{msg}");
        assert!(
            msg.contains("https://github.com/PastaPastaPasta/dash-forge/issues/915"),
            "{msg}"
        );
    }
}
