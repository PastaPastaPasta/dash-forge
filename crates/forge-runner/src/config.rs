//! `runner.toml`: which repositories to watch, how to run their workflows, and where logs go.
//!
//! ```toml
//! network = "devnet"            # passed to dg / git-remote-dash as DASH_FORGE_NETWORK
//! devnet_name = "sakura"
//! state_dir = "/var/lib/forge-runner"
//! interval_secs = 120           # poll period (ls-remote per repo); at least 30
//! log_storage = "r2-logs"       # a `dg storage add` profile for job logs (optional)
//!
//! [[repo]]
//! repo = "alice/project"        # owner/name, as dg takes it
//! refs = ["refs/heads/**"]      # which refs run (`*` stays within a path segment, `**` does not)
//! trusted_refs = ["refs/heads/main"]   # only these get secrets and environments' values
//! secrets_file = "/etc/forge-runner/alice-project.secrets"   # KEY=value lines (act --secret-file)
//! schedule = true               # run `on.schedule` crons on the default branch (off by default)
//!
//! [relay]                       # optional: the owner's relay wakes the runner (crate::relay)
//! url = "http://relay:8080"
//! secret_file = "/etc/forge-runner/relay.secret"
//! ```

use std::collections::BTreeMap;
use std::path::PathBuf;

use anyhow::{bail, Context as _, Result};
use serde::Deserialize;

/// The smallest poll period: an `ls-remote` costs a few DAPI requests per repo, and the gateway
/// allows 150 a minute per IP (platform-parity-spec §2.4).
pub const MIN_INTERVAL_SECS: u64 = 30;

/// The default job image: small, and it has bash (act runs `run:` steps with `bash -e`).
pub const DEFAULT_IMAGE: &str = "node:20-bookworm-slim";

/// The default agent egress relay image (pinned release tag, never mutable `:latest`).
pub const DEFAULT_RELAY_IMAGE: &str = "alpine/socat:1.8.0.3";

/// Maximum byte length of a ref or workflow filter glob pattern.
pub const MAX_GLOB_PATTERN_BYTES: usize = 512;

/// Maximum wildcard tokens (`*`, `**`, `?`) in a ref or workflow filter glob pattern.
pub const MAX_GLOB_WILDCARDS: usize = 64;

/// Maximum input length matched by a glob (prevents excessive CPU on pathological inputs).
const MAX_GLOB_INPUT_BYTES: usize = 65_536;

/// The whole runner configuration.
// Its flags are independent operator switches, as runner.toml spells them.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// `testnet`, `mainnet` or `devnet` (DASH_FORGE_NETWORK for dg and git-remote-dash).
    #[serde(default)]
    pub network: Option<String>,
    /// The devnet name, with `network = "devnet"`.
    #[serde(default)]
    pub devnet_name: Option<String>,
    /// Where tip cursors, repo caches and job logs live.
    pub state_dir: PathBuf,
    /// Seconds between polls.
    #[serde(default = "default_interval")]
    pub interval_secs: u64,
    /// Workflow directories tried in order; the first that exists in the commit runs.
    #[serde(default = "default_workflow_dirs")]
    pub workflow_dirs: Vec<String>,
    /// `runs-on` label → image (act `-P`). Default: `ubuntu-latest` → [`DEFAULT_IMAGE`].
    #[serde(default)]
    pub platforms: BTreeMap<String, String>,
    /// The docker network job containers join (act `--network`). Default `bridge`: act's own
    /// default is `host`, which would put jobs on the runner's network namespace.
    #[serde(default = "default_network")]
    pub container_network: String,
    /// Mount the Docker socket into job containers (act `--container-daemon-socket`). Off by
    /// default: a job with the socket controls the Docker host.
    #[serde(default)]
    pub mount_docker_socket: bool,
    /// Extra `docker run` options for job containers (act `--container-options`). The runner
    /// owner's own setting (for example `--memory 4g --cpus 2 --read-only`); a workflow cannot
    /// set it.
    #[serde(default)]
    pub container_options: Option<String>,
    /// The runner owns its Docker daemon (a rootless or sysbox daemon, or a DinD sidecar used by
    /// nothing else): after a timed-out or crashed run it removes every `act-*` container,
    /// volume and network there (and `forge-agent-*` on start). Leave it off on a daemon
    /// anything else uses.
    #[serde(default)]
    pub sweep_after_timeout: bool,
    /// Remove act's shared `act-toolcache` Docker volume before and after every run so an
    /// untrusted PR or branch job cannot poison binaries executed by later `trusted_refs` jobs.
    /// On by default (independent of `sweep_after_timeout`). Turn off only on a shared Docker
    /// daemon where another workload owns `act-toolcache` and this runner never mixes untrusted
    /// runs with secrets or `members_branches`.
    #[serde(default = "default_true")]
    pub reset_toolcache: bool,
    /// How many polls retry a push whose checkout or run could not start (a network error).
    #[serde(default = "default_attempts")]
    pub attempts: u32,
    /// How long one push's workflows may run.
    #[serde(default = "default_timeout")]
    pub job_timeout_secs: u64,
    /// The storage profile job logs are uploaded to (`dg ci report --log --storage`). Without
    /// it, reports carry no log.
    #[serde(default)]
    pub log_storage: Option<String>,
    /// Start act's artifact server, so `actions/upload-artifact` (v3 and v4) works, and upload
    /// each job's artifacts to `log_storage` with its completed report. Off by default: an
    /// upload step then fails, as on a runner with no artifact storage.
    #[serde(default)]
    pub artifacts: bool,
    /// The address act's artifact server listens on (`--artifact-server-addr`), which job
    /// containers must reach. Default: act's, this host's outbound address. Anyone who can
    /// reach it during a run can add to that run's artifacts: bind it where only the job
    /// network reaches, such as the Docker bridge's gateway.
    #[serde(default)]
    pub artifact_server_addr: Option<String>,
    /// Its port (`--artifact-server-port`).
    #[serde(default = "default_artifact_port")]
    pub artifact_server_port: u16,
    /// The URL jobs are told to reach it at (`ACTIONS_RUNTIME_URL`), when that is not
    /// `http://<addr>:<port>/`: `http://host.docker.internal:<port>/` under Docker Desktop or
    /// OrbStack, whose containers reach the host by that name.
    #[serde(default)]
    pub artifact_server_url: Option<String>,
    /// No longer has any effect (kept so existing configs still load): a private repository's
    /// check run cannot carry a log URL, so `dg` never uploads its logs.
    #[serde(default)]
    pub public_log: bool,
    /// The `dg`, `git` and `act` binaries (default: from PATH).
    #[serde(default)]
    pub bin: Bins,
    /// The owner's relay, to be woken by (`[relay]`): a push then runs within
    /// seconds instead of at the next poll. Without it the runner only polls.
    #[serde(default)]
    pub relay: Option<Relay>,
    /// Agents mode (`[agents]`): how requests to the runner's identity (`dg bot ask`) are
    /// worked on, for the repositories with `agents = true`.
    #[serde(default)]
    pub agents: Option<Agents>,
    /// The repositories to watch.
    #[serde(rename = "repo")]
    pub repos: Vec<RepoConfig>,
}

/// `[agents]` (mixed-visibility DESIGN §4.9, "The runner"): the agent each request runs, the AI
/// services it may reach, and the caps on what it posts. The runner's identity is the bot: it
/// reads the request and the thread (and, when it was given them, the members-only posts and
/// code) itself, and the agent gets plaintext only, in a container whose only way out is the
/// runner's egress proxy, which lets through the endpoints of the AI service the bot's access
/// names and nothing else.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Agents {
    /// The agent's image. It reads the job from `/in/job.json`, works in `/work` (the code,
    /// when the job has any) and writes `/out/result.json` (docs/guides/self-host-runner.md).
    pub image: String,
    /// The command it runs (default: the image's own).
    #[serde(default)]
    pub command: Vec<String>,
    /// AI services by the name an access notice gives as what processes the content: the
    /// endpoints the agent may reach, and its credentials for them.
    #[serde(default)]
    pub services: BTreeMap<String, AgentService>,
    /// How long one job's agent may run.
    #[serde(default = "default_agent_timeout")]
    pub timeout_secs: u64,
    /// The largest reply posted, in bytes (a longer one is cut). Default 4,000: a bot's
    /// members-only post fits one document, as does a public comment.
    #[serde(default = "default_reply_bytes")]
    pub max_reply_bytes: usize,
    /// How many suggested changes one job posts at most.
    #[serde(default = "default_suggestions")]
    pub max_suggestions: usize,
    /// Where the egress proxy listens (`addr:port`; port 0 picks one). Under Docker Desktop or
    /// OrbStack 127.0.0.1 works; on Linux, the Docker bridge's gateway (`172.17.0.1:0`).
    #[serde(default = "default_proxy_listen")]
    pub proxy_listen: String,
    /// The host the relay container reaches the proxy at.
    #[serde(default = "default_proxy_host")]
    pub proxy_host: String,
    /// The relay's image: socat, joined to the agent's internal network and the bridge.
    #[serde(default = "default_relay_image")]
    pub relay_image: String,
    /// `docker`.
    #[serde(default = "default_docker")]
    pub docker: String,
    /// The agent container's memory limit (`docker run --memory`).
    #[serde(default = "default_agent_memory")]
    pub memory: String,
    /// Its CPU limit (`docker run --cpus`).
    #[serde(default = "default_agent_cpus")]
    pub cpus: String,
}

/// One AI service an agent may reach (`[agents.services."<name>"]`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentService {
    /// `host:port` endpoints (`api.example.com:443`): the only places the agent connects to.
    pub endpoints: Vec<String>,
    /// `KEY=value` lines the agent gets in its environment (its API key for the service).
    #[serde(default)]
    pub env_file: Option<PathBuf>,
}

/// Paths of the tools the runner drives.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bins {
    /// `dg` (with `dg ci report`).
    #[serde(default = "default_dg")]
    pub dg: String,
    /// `git` (with `git-remote-dash` on its PATH for `dash://`).
    #[serde(default = "default_git")]
    pub git: String,
    /// nektos/act.
    #[serde(default = "default_act")]
    pub act: String,
    /// `docker` (used to reset `act-toolcache` and sweep timed-out `act-*` containers).
    #[serde(default = "default_docker")]
    pub docker: String,
}

impl Default for Bins {
    fn default() -> Self {
        Self {
            dg: default_dg(),
            git: default_git(),
            act: default_act(),
            docker: default_docker(),
        }
    }
}

/// `[relay]`: where the relay's listener is and the secret shared with it (its `[wake]`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Relay {
    /// `http://host:port` or `https://host[:port]`: the relay's `--listen` address, with no
    /// path.
    pub url: String,
    /// A file holding the shared secret (32 to 96 printable ASCII characters).
    pub secret_file: PathBuf,
}

/// One watched repository.
// Its flags are independent operator switches, as runner.toml spells them.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RepoConfig {
    /// `owner/name` as dg takes it.
    pub repo: String,
    /// The git URL to fetch (default `dash://<repo>`); tests point it at a local repository.
    #[serde(default)]
    pub url: Option<String>,
    /// Ref globs that run.
    #[serde(default = "default_refs")]
    pub refs: Vec<String>,
    /// Ref globs whose runs get the secrets file and the values of the environments their jobs
    /// name (when shared with this runner). Everything else runs without either.
    #[serde(default)]
    pub trusted_refs: Vec<String>,
    /// act secrets (`KEY=value` lines), given only to trusted refs.
    #[serde(default)]
    pub secrets_file: Option<PathBuf>,
    /// Run jobs that set `container.options` / `container.volumes`, the same on `services.*`,
    /// or call a reusable workflow (`uses:`). Off by default: each reaches past the job
    /// container (`--privileged`, a mounted socket, a host path). Turn it on only for a
    /// repository whose every pusher you trust with the Docker daemon.
    #[serde(default)]
    pub allow_container_options: bool,
    /// Which pull requests run their `pull_request` workflows (see [`PullPolicy`]).
    #[serde(default)]
    pub pull_requests: PullPolicy,
    /// Where a fork's PR head is fetched from, `{id}` standing for the fork's repo id. Default
    /// `dash://{id}`; the local end-to-end test points it at a directory.
    #[serde(default)]
    pub fork_url: Option<String>,
    /// Honour CI re-run requests (event kind 26 from the web's Checks tab or `dg ci rerun`;
    /// `dg ci reruns` reads them) from the owner, maintainers and writers. On by default. A
    /// request runs only what a poll would have run: the PR's current head, under the same
    /// `pull_requests` policy and secrets rules.
    #[serde(default = "default_true")]
    pub reruns: bool,
    /// Run the workflows' `on.schedule` cron expressions (UTC) on the default branch's tip, as
    /// GitHub does. Off by default: every scheduled job posts check runs, and each costs
    /// credits however often the expression fires.
    #[serde(default)]
    pub schedule: bool,
    /// Run members-only branches (mixed-visibility DESIGN §4.3): a push to one, and a members-only
    /// pull request from one, run as other pushes and PRs do, and are reported so the public sees
    /// only each check's status and conclusion, under a name only members can read, and members
    /// alone read its log (`dg ci report --members-branch`). The runner's identity must be a
    /// member that holds its encryption key (`DASH_FORGE_KEY` an identity file, not a runner
    /// key). Off by default: members-only branches and pull requests are not run (a log line
    /// says so). An identity that reads members-only content never runs a stranger's code or
    /// lets a job reach the Docker daemon, so this needs `pull_requests` other than `"all"`,
    /// `allow_container_options` and `mount_docker_socket` off, and `log_storage` (where
    /// members read the names and logs).
    #[serde(default)]
    pub members_branches: bool,
    /// Work on the requests addressed to the runner's identity, a bot (`dg bot ask`), as
    /// `[agents]` says (mixed-visibility DESIGN §4.9). Off by default.
    #[serde(default)]
    pub agents: bool,
}

/// Which pull requests a repository's runner runs. None ever gets the secrets unless its head
/// is a trusted branch of the repository itself and its author a member (`run::pull_trusted`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PullPolicy {
    /// No pull request runs.
    Off,
    /// Pull requests whose author is a current member (owner, maintainer or writer), from a
    /// branch here or from a fork. Others are skipped with a log line; `forge-runner run
    /// --pr <n>` runs one by hand.
    #[default]
    Members,
    /// Also strangers' PRs from forks: a stranger's code runs on your Docker daemon (without
    /// secrets or container options), as a fork's PR does on GitHub without the approval step.
    All,
}

fn default_interval() -> u64 {
    120
}
fn default_workflow_dirs() -> Vec<String> {
    vec![".forge/workflows".into()]
}
fn default_network() -> String {
    "bridge".into()
}
fn default_timeout() -> u64 {
    3600
}
fn default_artifact_port() -> u16 {
    34567
}
fn default_attempts() -> u32 {
    3
}
fn default_refs() -> Vec<String> {
    vec!["refs/heads/**".into()]
}
fn default_true() -> bool {
    true
}
fn default_agent_timeout() -> u64 {
    900
}
fn default_reply_bytes() -> usize {
    4000
}
fn default_suggestions() -> usize {
    5
}
fn default_proxy_listen() -> String {
    "127.0.0.1:0".into()
}
fn default_proxy_host() -> String {
    "host.docker.internal".into()
}
fn default_relay_image() -> String {
    DEFAULT_RELAY_IMAGE.into()
}
fn default_docker() -> String {
    "docker".into()
}
fn default_agent_memory() -> String {
    "2g".into()
}
fn default_agent_cpus() -> String {
    "2".into()
}
fn default_dg() -> String {
    "dg".into()
}
fn default_git() -> String {
    "git".into()
}
fn default_act() -> String {
    "act".into()
}

impl Config {
    /// Read and check `path`.
    pub fn load(path: &std::path::Path) -> Result<Self> {
        let text =
            std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        Self::parse(&text).with_context(|| format!("in {}", path.display()))
    }

    /// Parse and check a config text.
    pub fn parse(text: &str) -> Result<Self> {
        let mut c: Config = toml::from_str(text)?;
        if c.interval_secs < MIN_INTERVAL_SECS {
            bail!("interval_secs must be at least {MIN_INTERVAL_SECS}");
        }
        if c.repos.is_empty() {
            bail!("no [[repo]] to watch");
        }
        for r in &c.repos {
            let ok = r.repo.split_once('/').is_some_and(|(o, n)| {
                !o.is_empty()
                    && !n.is_empty()
                    && !n.contains('/')
                    && r.repo
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || "/._-".contains(ch))
            });
            if !ok {
                bail!("repo {:?} is not owner/name", r.repo);
            }
            for g in r.refs.iter().chain(&r.trusted_refs) {
                if !g.starts_with("refs/") {
                    bail!("ref pattern {g:?} must start with refs/");
                }
                if !valid_glob_pattern(g, false) {
                    bail!(
                        "ref pattern {g:?} exceeds limits (at most {MAX_GLOB_PATTERN_BYTES} bytes and {MAX_GLOB_WILDCARDS} wildcards)"
                    );
                }
            }
            // act resolves a relative --secret-file against the checkout (-C), which the pushed
            // repository controls; the runner would read another file from its own directory.
            if r.secrets_file.as_ref().is_some_and(|p| !p.is_absolute()) {
                bail!("{}: secrets_file must be an absolute path", r.repo);
            }
            check_members_branches(&c, r)?;
            if r.agents && c.agents.is_none() {
                bail!("{}: agents = true needs an [agents] section", r.repo);
            }
        }
        if let Some(a) = &c.agents {
            check_agents(a)?;
            // job directories are bind-mounted by path, where a comma would end the option
            if c.state_dir.to_string_lossy().contains(',') {
                bail!("state_dir must not contain a comma when [agents] is set");
            }
        }
        check_workflow_dirs(&c.workflow_dirs)?;
        for (label, image) in &c.platforms {
            // `-self-hosted` makes act run the job directly on the runner's host, outside
            // Docker.
            if image.trim() == "-self-hosted" || image.trim().is_empty() {
                bail!("platforms.{label} = {image:?}: jobs run in a container image, never on the host");
            }
        }
        if let Some(r) = &c.relay {
            let rest = r
                .url
                .strip_prefix("http://")
                .or_else(|| r.url.strip_prefix("https://"));
            let host_only = rest.is_some_and(|h| {
                let h = h.trim_end_matches('/');
                !h.is_empty() && !h.contains(['/', '?', '#', '@'])
            });
            if !host_only {
                bail!(
                    "relay.url {:?} must be http(s)://host[:port], with no path or user:password@",
                    shown_url(&r.url)
                );
            }
        }
        if c.artifacts && c.artifact_server_addr.is_none() {
            bail!(
                "artifacts = true needs artifact_server_addr: act's artifact server has no \
                 authentication, so bind it where only the job network reaches (the Docker \
                 bridge's gateway, or 127.0.0.1 with artifact_server_url under Docker Desktop)"
            );
        }
        if c.artifacts && c.log_storage.is_none() {
            bail!("artifacts = true needs log_storage: artifacts are uploaded where logs are");
        }
        if let Some(u) = &c.artifact_server_url {
            if !(u.starts_with("http://") || u.starts_with("https://")) {
                bail!("artifact_server_url {:?} must be http(s)://…", shown_url(u));
            }
        }
        if c.network.as_deref() == Some("devnet") && c.devnet_name.is_none() {
            bail!("network = \"devnet\" needs devnet_name");
        }
        c.platforms
            .entry("ubuntu-latest".into())
            .or_insert_with(|| DEFAULT_IMAGE.into());
        Ok(c)
    }
}

/// Every configured workflow directory must be a non-empty relative path inside the checkout
/// (no leading `/`, no `..`, no prefix).
fn check_workflow_dirs(dirs: &[String]) -> Result<()> {
    for d in dirs {
        let p = std::path::Path::new(d);
        let mut has_normal = false;
        let safe = !p.is_absolute()
            && p.components().all(|comp| match comp {
                std::path::Component::Normal(_) => {
                    has_normal = true;
                    true
                }
                std::path::Component::CurDir => true,
                _ => false,
            })
            && has_normal;
        if !safe {
            bail!("workflow_dirs entry {d:?} must be a relative path inside the checkout");
        }
    }
    Ok(())
}

/// `members_branches = true` (DESIGN §4.3): refused with what would let a stranger's code or a job
/// reach the Docker daemon, since this runner's identity reads members-only content, and without
/// `log_storage`, where members read the names and logs.
fn check_members_branches(c: &Config, r: &RepoConfig) -> Result<()> {
    if r.members_branches {
        let why = |what: &str| {
            format!(
                "{}: members_branches = true with {what}: this runner's identity reads \
                 the repository's members-only content, so it never runs a stranger's \
                 code or gives a job the Docker daemon",
                r.repo
            )
        };
        if r.pull_requests == PullPolicy::All {
            bail!(why("pull_requests = \"all\""));
        }
        if r.allow_container_options {
            bail!(why("allow_container_options = true"));
        }
        if c.mount_docker_socket {
            bail!(why("mount_docker_socket = true"));
        }
        if !c.reset_toolcache {
            bail!(why("reset_toolcache = false"));
        }
        if c.log_storage.is_none() {
            bail!(
                "{}: members_branches = true needs log_storage: members read a \
                 members-only check's name and log there",
                r.repo
            );
        }
    }
    Ok(())
}

/// Whether `image` is pinned to a specific release tag or digest (not empty, no whitespace,
/// not starting with `-`, and neither untagged nor `:latest`).
fn is_pinned_image(image: &str) -> bool {
    if image.is_empty() || image.starts_with('-') || image.chars().any(char::is_whitespace) {
        return false;
    }
    if let Some((name, digest)) = image.split_once('@') {
        return !name.is_empty()
            && digest
                .strip_prefix("sha256:")
                .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()));
    }
    let last = image.rsplit('/').next().unwrap_or(image);
    let Some((name, tag)) = last.split_once(':') else {
        return false;
    };
    !name.is_empty() && !tag.is_empty() && !tag.eq_ignore_ascii_case("latest")
}

/// `[agents]`: endpoints are `host:port`, a reply has room, and credentials come from absolute
/// paths.
fn check_agents(a: &Agents) -> Result<()> {
    if a.image.trim().is_empty() {
        bail!("agents.image is empty");
    }
    if !is_pinned_image(&a.relay_image) {
        bail!(
            "agents.relay_image {:?} must pin a version tag or @sha256 digest (not untagged or :latest)",
            a.relay_image
        );
    }
    if !(64..=crate::agents::MAX_REPLY_BYTES).contains(&a.max_reply_bytes) {
        bail!(
            "agents.max_reply_bytes must be 64 to {}",
            crate::agents::MAX_REPLY_BYTES
        );
    }
    for (name, s) in &a.services {
        if s.endpoints.is_empty() {
            bail!("agents.services.{name:?} lists no endpoints");
        }
        for e in &s.endpoints {
            if crate::egress::Endpoint::parse(e).is_none() {
                bail!("agents.services.{name:?}: endpoint {e:?} must be host:port");
            }
        }
        if s.env_file.as_ref().is_some_and(|p| !p.is_absolute()) {
            bail!("agents.services.{name:?}: env_file must be an absolute path");
        }
    }
    Ok(())
}

impl RepoConfig {
    /// The git URL the runner fetches.
    pub fn url(&self) -> String {
        self.url
            .clone()
            .unwrap_or_else(|| format!("dash://{}", self.repo))
    }

    /// Whether pushes to `refname` run.
    pub fn runs(&self, refname: &str) -> bool {
        self.refs.iter().any(|g| glob_match(g, refname))
    }

    /// Where a pull request's head is fetched from: this repository, or the fork holding it.
    pub fn pull_source_url(&self, pr: &crate::watch::PullRow) -> String {
        if !pr.is_fork() {
            return self.url();
        }
        match &self.fork_url {
            Some(t) => t.replace("{id}", &pr.source_repo_id),
            None => format!("dash://{}", pr.source_repo_id),
        }
    }

    /// Whether a run of `refname` gets the secrets file (when there is one) and environments'
    /// values.
    pub fn trusted(&self, refname: &str) -> bool {
        self.trusted_refs.iter().any(|g| glob_match(g, refname))
    }
}

/// `url` for an error message: `user:password@` and any query or fragment (tokens) replaced by
/// `[redacted]`, the scheme, host and path kept so the mistake is still visible.
fn shown_url(url: &str) -> String {
    let (scheme, rest) = url.split_once("://").map_or(("", url), |(s, r)| (s, r));
    let sep = if scheme.is_empty() { "" } else { "://" };
    // Everything before the last `@` goes, even across a `/`, `?` or `#`: a password with one
    // of those unescaped is exactly the malformed URL that gets here.
    let (user, rest) = rest
        .rfind('@')
        .map_or(("", rest), |at| ("[redacted]@", &rest[at + 1..]));
    let rest = rest.find(['?', '#']).map_or(rest.to_string(), |q| {
        format!("{}{}[redacted]", &rest[..q], &rest[q..=q])
    });
    format!("{scheme}{sep}{user}{rest}")
}

/// Whether `pattern` respects [`MAX_GLOB_PATTERN_BYTES`] and [`MAX_GLOB_WILDCARDS`].
pub(crate) fn valid_glob_pattern(pattern: &str, allow_qmark: bool) -> bool {
    if pattern.len() > MAX_GLOB_PATTERN_BYTES {
        return false;
    }
    let b = pattern.as_bytes();
    let mut i = 0;
    let mut wildcards = 0usize;
    while i < b.len() {
        if b[i] == b'*' {
            wildcards += 1;
            if wildcards > MAX_GLOB_WILDCARDS {
                return false;
            }
            i += if b.get(i + 1) == Some(&b'*') { 2 } else { 1 };
        } else if allow_qmark && b[i] == b'?' {
            wildcards += 1;
            if wildcards > MAX_GLOB_WILDCARDS {
                return false;
            }
            i += 1;
        } else {
            i += 1;
        }
    }
    true
}

/// Non-backtracking linear-time DP glob matcher:
///
/// * `**` matches zero or more bytes (including `/`).
/// * `*` matches zero or more bytes except `/`.
/// * `?` (only when `allow_qmark` is true) matches one byte except `/`.
/// * Patterns exceeding [`MAX_GLOB_PATTERN_BYTES`] or [`MAX_GLOB_WILDCARDS`], or inputs
///   exceeding [`MAX_GLOB_INPUT_BYTES`], fail closed (`false`).
pub(crate) fn glob_match_impl(pattern: &str, name: &str, allow_qmark: bool) -> bool {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Tok {
        AnyStar,
        SegStar,
        SegAny,
        Lit(u8),
    }

    if pattern.len() > MAX_GLOB_PATTERN_BYTES || name.len() > MAX_GLOB_INPUT_BYTES {
        return false;
    }

    let p = pattern.as_bytes();
    let mut toks: Vec<Tok> = Vec::with_capacity(p.len());
    let mut i = 0;
    let mut wildcards = 0usize;
    while i < p.len() {
        if p[i] == b'*' {
            wildcards += 1;
            if wildcards > MAX_GLOB_WILDCARDS {
                return false;
            }
            let tok = if p.get(i + 1) == Some(&b'*') {
                i += 2;
                Tok::AnyStar
            } else {
                i += 1;
                Tok::SegStar
            };
            match (toks.last_mut(), tok) {
                (Some(prev @ Tok::AnyStar), Tok::AnyStar | Tok::SegStar)
                | (Some(prev @ Tok::SegStar), Tok::AnyStar) => {
                    *prev = Tok::AnyStar;
                }
                (Some(Tok::SegStar), Tok::SegStar) => {}
                _ => toks.push(tok),
            }
        } else if allow_qmark && p[i] == b'?' {
            wildcards += 1;
            if wildcards > MAX_GLOB_WILDCARDS {
                return false;
            }
            toks.push(Tok::SegAny);
            i += 1;
        } else {
            toks.push(Tok::Lit(p[i]));
            i += 1;
        }
    }

    let m = toks.len();
    let mut cur = [false; MAX_GLOB_PATTERN_BYTES + 1];
    let mut next = [false; MAX_GLOB_PATTERN_BYTES + 1];
    cur[0] = true;
    for k in 0..m {
        if cur[k] && matches!(toks[k], Tok::AnyStar | Tok::SegStar) {
            cur[k + 1] = true;
        }
    }

    for &c in name.as_bytes() {
        next[..=m].fill(false);
        for k in 0..m {
            if !cur[k] {
                continue;
            }
            match toks[k] {
                Tok::AnyStar => next[k] = true,
                Tok::SegStar => {
                    if c != b'/' {
                        next[k] = true;
                    }
                }
                Tok::SegAny => {
                    if c != b'/' {
                        next[k + 1] = true;
                    }
                }
                Tok::Lit(b) => {
                    if c == b {
                        next[k + 1] = true;
                    }
                }
            }
        }
        let mut any = false;
        for k in 0..m {
            if next[k] {
                any = true;
                if matches!(toks[k], Tok::AnyStar | Tok::SegStar) {
                    next[k + 1] = true;
                }
            }
        }
        any |= next[m];
        if !any {
            return false;
        }
        std::mem::swap(&mut cur, &mut next);
    }

    cur[m]
}

/// A ref glob: `*` matches any run of characters within one path segment (never a `/`), and
/// `**` matches anything, slashes included. So `refs/heads/*` covers `refs/heads/main` but not
/// `refs/heads/feat/x`, `refs/heads/**` covers both, and `refs/heads/release-*` does not reach
/// into `refs/heads/release-1/hotfix`: a trusted-ref pattern never grows to cover more than it
/// says.
pub fn glob_match(pattern: &str, name: &str) -> bool {
    glob_match_impl(pattern, name, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn members_branches_refuse_strangers_code_and_the_daemon() {
        let parse = |top: &str, repo: &str| {
            Config::parse(&format!(
                "state_dir = \"/s\"\n{top}\n[[repo]]\nrepo = \"a/b\"\nmembers_branches = true\n{repo}"
            ))
        };
        assert!(parse("log_storage = \"l\"", "").is_ok());
        for (top, repo, says) in [
            (
                "log_storage = \"l\"",
                "pull_requests = \"all\"",
                "pull_requests",
            ),
            (
                "log_storage = \"l\"",
                "allow_container_options = true",
                "allow_container_options",
            ),
            (
                "log_storage = \"l\"\nmount_docker_socket = true",
                "",
                "mount_docker_socket",
            ),
            (
                "log_storage = \"l\"\nreset_toolcache = false",
                "",
                "reset_toolcache",
            ),
            ("", "", "log_storage"),
        ] {
            let e = format!("{:#}", parse(top, repo).unwrap_err());
            assert!(e.contains(says), "{e}");
        }
    }

    const MIN: &str = r#"
state_dir = "/tmp/x"
[[repo]]
repo = "alice/project"
"#;

    #[test]
    fn defaults_are_the_safe_ones() {
        let c = Config::parse(MIN).unwrap();
        assert!(
            !c.mount_docker_socket,
            "no Docker socket in jobs by default"
        );
        assert_eq!(c.container_network, "bridge");
        assert_eq!(c.platforms["ubuntu-latest"], DEFAULT_IMAGE);
        assert_eq!(c.workflow_dirs, [".forge/workflows"]);
        let r = &c.repos[0];
        assert_eq!(r.url(), "dash://alice/project");
        assert!(r.runs("refs/heads/main") && r.runs("refs/heads/feat/x"));
        assert!(!r.runs("refs/tags/v1"));
        assert!(
            !r.trusted("refs/heads/main"),
            "no secrets unless configured"
        );
        assert!(
            !r.allow_container_options,
            "workflow docker options refused by default"
        );
        assert!(
            !c.sweep_after_timeout,
            "no daemon-wide sweep unless the daemon is the runner's"
        );
        assert!(
            c.reset_toolcache,
            "act-toolcache is cleared between runs by default"
        );
        assert_eq!(
            r.pull_requests,
            PullPolicy::Members,
            "strangers' pull requests do not run by default"
        );
    }

    #[test]
    fn pull_request_policies() {
        let p = |v: &str| {
            Config::parse(&format!(
                "state_dir = \"/x\"\n[[repo]]\nrepo = \"a/b\"\npull_requests = \"{v}\""
            ))
            .map(|c| c.repos[0].pull_requests)
        };
        assert_eq!(p("off").unwrap(), PullPolicy::Off);
        assert_eq!(p("members").unwrap(), PullPolicy::Members);
        assert_eq!(p("all").unwrap(), PullPolicy::All);
        assert!(p("yes").is_err());
    }

    #[test]
    fn refuses_what_would_surprise() {
        for bad in [
            "state_dir = \"/x\"\ninterval_secs = 5\n[[repo]]\nrepo = \"a/b\"",
            "state_dir = \"/x\"\n[[repo]]\nrepo = \"a/b/c\"",
            "state_dir = \"/x\"\n[[repo]]\nrepo = \"a/b\"\nrefs = [\"main\"]",
            "state_dir = \"/x\"\nnetwork = \"devnet\"\n[[repo]]\nrepo = \"a/b\"",
            "state_dir = \"/x\"\nsocket = true\n[[repo]]\nrepo = \"a/b\"",
            "state_dir = \"/x\"\n[platforms]\nubuntu-latest = \"-self-hosted\"\n[[repo]]\nrepo = \"a/b\"",
            "state_dir = \"/x\"",
            "state_dir = \"/x\"\n[relay]\nurl = \"http://r:8080/v1\"\nsecret_file = \"/s\"\n[[repo]]\nrepo = \"a/b\"",
            "state_dir = \"/x\"\n[relay]\nurl = \"ftp://r\"\nsecret_file = \"/s\"\n[[repo]]\nrepo = \"a/b\"",
            "state_dir = \"/x\"\n[relay]\nurl = \"http://r:8080\"\n[[repo]]\nrepo = \"a/b\"",
        ] {
            assert!(Config::parse(bad).is_err(), "{bad}");
        }
    }

    /// A URL with credentials in it is refused without printing them.
    #[test]
    fn url_errors_never_print_credentials() {
        for (key, url) in [
            ("relay", "https://user:FAKEpass@relay.example"),
            ("relay", "http://r:8080/v1?token=FAKEtoken"),
            ("artifact", "FAKEuser:FAKEpass@host:1234"),
        ] {
            let cfg = if key == "relay" {
                format!("state_dir = \"/x\"\n[relay]\nurl = \"{url}\"\nsecret_file = \"/s\"\n[[repo]]\nrepo = \"a/b\"")
            } else {
                format!(
                    "state_dir = \"/x\"\nartifact_server_url = \"{url}\"\n[[repo]]\nrepo = \"a/b\""
                )
            };
            let e = format!("{:#}", Config::parse(&cfg).unwrap_err());
            assert!(!e.contains("FAKE"), "{e}");
            assert!(e.contains("[redacted]"), "{e}");
        }
        assert_eq!(
            shown_url("https://u:p@h:1/x?t=1#f"),
            "https://[redacted]@h:1/x?[redacted]"
        );
        assert_eq!(shown_url("ftp://r"), "ftp://r");
        assert_eq!(shown_url("https://u:pa/ss@h"), "https://[redacted]@h");
        assert_eq!(shown_url("http://h/p#frag"), "http://h/p#[redacted]");
    }

    /// act would read a relative secrets file from the pushed checkout.
    #[test]
    fn a_relative_secrets_file_is_refused() {
        let e = Config::parse(
            "state_dir = \"/x\"\n[[repo]]\nrepo = \"a/b\"\ntrusted_refs = [\"refs/heads/main\"]\nsecrets_file = \"secrets\"",
        )
        .unwrap_err();
        assert!(e.to_string().contains("absolute"), "{e}");
    }

    #[test]
    fn secrets_go_only_to_trusted_refs() {
        let c = Config::parse(
            "state_dir = \"/x\"\n[[repo]]\nrepo = \"a/b\"\ntrusted_refs = [\"refs/heads/main\", \"refs/heads/release-*\"]\nsecrets_file = \"/s\"",
        )
        .unwrap();
        let r = &c.repos[0];
        assert!(r.trusted("refs/heads/main"));
        assert!(r.trusted("refs/heads/release-1"));
        assert!(!r.trusted("refs/heads/release-1/hotfix"));
        assert!(!r.trusted("refs/heads/feature"));
        assert!(!r.trusted("refs/heads/mainline"));
        // Without a secrets file, trusted refs still get environments' values.
        let c = Config::parse(
            "state_dir = \"/x\"\n[[repo]]\nrepo = \"a/b\"\ntrusted_refs = [\"refs/heads/main\"]",
        )
        .unwrap();
        assert!(c.repos[0].trusted("refs/heads/main"));
        assert!(c.repos[0].secrets_file.is_none());
    }

    #[test]
    fn globs() {
        assert!(!glob_match("refs/heads/*", "refs/heads/a/b"));
        assert!(glob_match("refs/heads/*", "refs/heads/a"));
        assert!(glob_match("refs/heads/**", "refs/heads/a/b"));
        assert!(glob_match("refs/*/main", "refs/heads/main"));
        assert!(!glob_match("refs/*/main", "refs/a/b/main"));
        assert!(glob_match("refs/heads/main", "refs/heads/main"));
        assert!(!glob_match("refs/heads/main", "refs/heads/main2"));
        assert!(!glob_match("refs/heads/a?b", "refs/heads/axb"));
        assert!(glob_match("refs/heads/a?b", "refs/heads/a?b"));
    }

    #[test]
    fn globs_are_linear_time_and_enforce_limits() {
        let pat = format!("{}b", "a*".repeat(30));
        let input = "a".repeat(80);
        let t0 = std::time::Instant::now();
        assert!(!glob_match(&pat, &input));
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(200),
            "pathological glob took {:?}",
            t0.elapsed()
        );
        assert!(glob_match(&pat, &format!("{}b", "a".repeat(30))));

        let pat_star2 = format!("{}b", "a**".repeat(30));
        let input_slash = "a/".repeat(40);
        let t1 = std::time::Instant::now();
        assert!(!glob_match(&pat_star2, &input_slash));
        assert!(
            t1.elapsed() < std::time::Duration::from_millis(200),
            "pathological ** glob took {:?}",
            t1.elapsed()
        );

        let too_many_wildcards = format!("refs/heads/{}", "a*".repeat(MAX_GLOB_WILDCARDS + 1));
        assert!(!glob_match(&too_many_wildcards, "refs/heads/aaaa"));
        assert!(Config::parse(&format!(
            "state_dir = \"/x\"\n[[repo]]\nrepo = \"a/b\"\nrefs = [\"{too_many_wildcards}\"]"
        ))
        .is_err());

        let too_long = format!("refs/heads/{}", "a".repeat(MAX_GLOB_PATTERN_BYTES));
        assert!(!glob_match(&too_long, &too_long));
    }

    #[test]
    fn relay_image_is_pinned_by_default_and_rejects_mutable_latest() {
        let base = |extra: &str| {
            Config::parse(&format!(
                "state_dir = \"/s\"\n[agents]\nimage = \"agent:1\"\n{extra}\n[[repo]]\nrepo = \"a/b\"\nagents = true"
            ))
        };
        let default = base("").unwrap();
        let relay = &default.agents.unwrap().relay_image;
        assert_eq!(relay, DEFAULT_RELAY_IMAGE);
        assert!(!relay.ends_with(":latest"));
        assert!(base("relay_image = \"registry:5000/alpine/socat:1.8.0.3\"").is_ok());
        assert!(base(&format!(
            "relay_image = \"alpine/socat@sha256:{}\"",
            "a".repeat(64)
        ))
        .is_ok());
        for bad in [
            "alpine/socat:latest",
            "alpine/socat:LATEST",
            "alpine/socat",
            "registry:5000/alpine/socat",
            "",
            "-evil:1",
            "alpine/socat:1.8 bad",
            "alpine/socat@sha256:short",
        ] {
            assert!(base(&format!("relay_image = \"{bad}\"")).is_err(), "{bad}");
        }
    }

    #[test]
    fn workflow_dirs_reject_traversal_and_absolute_paths() {
        for bad in ["/etc", "../outside", ".forge/../../etc", "", "."] {
            let err = Config::parse(&format!(
                "state_dir = \"/s\"\nworkflow_dirs = [\"{bad}\"]\n[[repo]]\nrepo = \"a/b\""
            ));
            assert!(err.is_err(), "{bad}");
        }
        assert!(Config::parse(
            "state_dir = \"/s\"\nworkflow_dirs = [\".forge/workflows\", \".github/workflows\"]\n[[repo]]\nrepo = \"a/b\""
        )
        .is_ok());
    }
}
