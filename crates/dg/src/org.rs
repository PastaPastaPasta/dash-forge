//! `dg org` — organizations: repository owners that are N-of-M multisig identities made in
//! multisig.dashhq.org (docs/design/organizations.md). A member connects one, reviews and signs
//! the requests its members make, and the last signature puts a request on Platform.
//!
//! Requests, signatures, declines and broadcast records are `forge-org` documents on Platform
//! (§10), written by the member's own signed-in identity. The relay is read only for the key
//! ceremony when connecting.
//!
//! The recovery phrase comes from `--phrase-file`, `DG_ORG_PHRASE` or a hidden prompt, and is
//! never stored. Connected organizations are kept in `orgs.json` beside `config.toml`, public
//! values only, and each one's key ceremony in `org-ceremonies/`.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use clap::Subcommand;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use forge_core::org::owner::OwnerKind;
use forge_core::org::request::{self, Request, RequestStatus, Summary};
use forge_core::org::session::Discovered;
use forge_core::org::{self as core_org, MemberKeys, Org, OrgRecord, Seed};
use forge_core::platform::{LoadedIdentity, PlatformClient, WriteEngine};
use forge_core::rules::v2::Role;
use forge_core::user_error::{codes, UserError};

use crate::context::Ctx;

/// Where the organization key (the member phrase) comes from.
#[derive(Debug, Clone, Default, clap::Args)]
pub struct PhraseArgs {
    /// Read your organization key from this file: the words Forge shows under "Back up your
    /// organization key" (or `dg org key backup` prints), or your multisig.dashhq.org recovery
    /// phrase. Else DG_ORG_PHRASE, else a hidden prompt. It is never stored.
    #[arg(long, value_name = "FILE")]
    pub phrase_file: Option<PathBuf>,
    /// Read the phrase's passphrase from this file (else DG_ORG_PASSPHRASE; none by default).
    #[arg(long, value_name = "FILE")]
    pub passphrase_file: Option<PathBuf>,
}

mod cost;
mod grow;

/// `dg org key …`.
#[derive(Debug, Subcommand)]
pub enum KeyCommand {
    /// Show your organization key (the member phrase every organization of yours uses), to back
    /// it up. With it, multisig.dashhq.org recovers your shares.
    Backup {
        /// Print it even when stdout is not a terminal.
        #[arg(long)]
        reveal: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum OrgCommand {
    /// Create an organization with you as its only signer (1 of 1). Grow it later with
    /// `dg org add`.
    ///
    /// Funding is one deposit (on testnet, from the faucet). The organization's keys come from
    /// your organization key, kept in your synced settings.
    Create {
        /// The organization's name.
        name: String,
        /// How much to deposit, in DASH (becomes the organization's credits).
        #[arg(long, default_value_t = 0.05, value_name = "DASH")]
        amount: f64,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Add a signer to an organization. It joins with `dg org join`; then the members' keys
    /// change and the organization stays the same.
    Add {
        /// The organization (its identity id or name).
        org: String,
        /// The new signer: a Forge name or identity id.
        member: String,
        /// Signatures needed afterwards (default: as now).
        #[arg(long, value_name = "N")]
        threshold: Option<usize>,
        /// Start over when a change is under way (one a member never joined, say); it is set aside.
        #[arg(long)]
        replace: bool,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Change how many signatures an organization needs.
    Threshold {
        /// The organization (its identity id or name).
        org: String,
        /// Signatures needed.
        n: usize,
        /// Start over when a change is under way; it is set aside.
        #[arg(long)]
        replace: bool,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Join an organization a member added you to.
    Join {
        /// The organization's identity id (or name, once known here).
        org: String,
        /// The change that adds you (default: the one under way that names you).
        change: Option<String>,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Pick up an organization's creation or change of signers where it stopped.
    Continue {
        /// The organization (its identity id or name).
        org: String,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Your organization key.
    Key {
        #[command(subcommand)]
        cmd: KeyCommand,
    },
    /// Connect an organization you are a member of, from its group invite.
    ///
    /// The group id (or invite link) comes from multisig.dashhq.org. dg reads the group's
    /// messages, checks its key ceremony and finds the organization's identity.
    Connect {
        /// The group id, or the invite link that holds it.
        group: String,
        /// The group's relay (default: the hosted one at multisig.dashhq.org).
        #[arg(long, value_name = "URL")]
        relay: Option<String>,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// List the organizations connected on this computer.
    List {
        /// Look up again the organizations your memberships name that gave no record lately
        /// (connect again, not readable, group on another relay).
        #[arg(long)]
        refresh: bool,
    },
    /// Open requests in your organizations, and which wait for your signature.
    Requests {
        /// Only this organization (its identity id or name).
        #[arg(long, value_name = "ORG")]
        org: Option<String>,
    },
    /// Show what a request does, who signed it and what is left.
    Show {
        /// The request id (`dg org requests` lists them).
        request: String,
    },
    /// Sign a request after checking what it writes. The last signature puts it on Platform.
    Sign {
        /// The request id.
        request: String,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Decline a request. It stays open for the others; it never completes without enough
    /// signatures.
    Decline {
        /// The request id.
        request: String,
        /// Why, for the other members.
        #[arg(long)]
        reason: Option<String>,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Put a fully signed request on Platform, or finish one that stopped part way.
    Finish {
        /// The request id.
        request: String,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Publish the organization on Platform: its roster (so members sign from Platform alone)
    /// and the "N of M" link in its profile (other profile fields kept). A request the members
    /// sign.
    Publish {
        /// The organization (its identity id or name).
        org: String,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
    /// Hide a request on this computer (free; nothing is written). For a request Forge won't
    /// sign; decline a valid request you disagree with instead.
    Dismiss {
        /// The request id.
        request: String,
    },
    /// Copy your own messages in the relay's open requests to Platform (once per member, after
    /// upgrading dg). Of the requests Forge made there, multisig.dashhq.org can finish only access
    /// removals; copy the others.
    Migrate {
        /// The organization (its identity id or name).
        org: String,
        #[command(flatten)]
        phrase: PhraseArgs,
    },
}

pub async fn run(ctx: &Ctx, cmd: &OrgCommand) -> Result<()> {
    require_enabled(ctx)?;
    if let Some(what) = cmd.spends() {
        cost::require_confirmable(ctx, &format!("`dg org {what}`"))?;
    }
    match cmd {
        OrgCommand::Create {
            name,
            amount,
            phrase,
        } => Box::pin(grow::create(ctx, name, *amount, phrase)).await,
        OrgCommand::Add {
            org,
            member,
            threshold,
            replace,
            phrase,
        } => {
            Box::pin(grow::change(
                ctx,
                org,
                Some(member),
                *threshold,
                *replace,
                phrase,
            ))
            .await
        }
        OrgCommand::Threshold {
            org,
            n,
            replace,
            phrase,
        } => Box::pin(grow::change(ctx, org, None, Some(*n), *replace, phrase)).await,
        OrgCommand::Join {
            org,
            change,
            phrase,
        } => Box::pin(grow::join(ctx, org, change.as_deref(), phrase)).await,
        OrgCommand::Continue { org, phrase } => Box::pin(grow::resume(ctx, org, phrase)).await,
        OrgCommand::Key {
            cmd: KeyCommand::Backup { reveal },
        } => grow::key_backup(ctx, *reveal).await,
        OrgCommand::Connect {
            group,
            relay,
            phrase,
        } => connect(ctx, group, relay.as_deref(), phrase).await,
        OrgCommand::List { refresh } => {
            let (mut found, client) = match ctx.connect().await {
                Ok(c) => (known_all(ctx, &c, *refresh).await, Some(c)),
                Err(e) => (
                    Known {
                        orgs: connected(ctx),
                        problems: vec![format!(
                            "Couldn't check Platform for your organizations: {}",
                            line(&e.to_string())
                        )],
                        ..Known::default()
                    },
                    None,
                ),
            };
            let unchecked = match &client {
                Some(c) => refresh_signers(ctx, c, &mut found).await,
                None => found.orgs.iter().map(|r| r.org_id.clone()).collect(),
            };
            found.note(ctx);
            list(ctx, &found.orgs, &found.stale, &found.problems, &unchecked);
            Ok(())
        }
        OrgCommand::Requests { org } => requests(ctx, org.as_deref()).await,
        OrgCommand::Show { request } => show(ctx, request).await,
        OrgCommand::Sign { request, phrase } => Box::pin(sign(ctx, request, phrase)).await,
        OrgCommand::Decline {
            request,
            reason,
            phrase,
        } => decline(ctx, request, reason.as_deref().unwrap_or(""), phrase).await,
        OrgCommand::Finish { request, phrase } => finish(ctx, request, phrase).await,
        OrgCommand::Publish { org, phrase } => publish(ctx, org, phrase).await,
        OrgCommand::Dismiss { request } => dismiss(ctx, request).await,
        OrgCommand::Migrate { org, phrase } => migrate(ctx, org, phrase).await,
    }
}

impl OrgCommand {
    /// The subcommand's name when it may spend (its member's messages, the organization's
    /// writes or a deposit), so that on mainnet it asks first.
    fn spends(&self) -> Option<&'static str> {
        Some(match self {
            Self::Create { .. } => "create",
            Self::Add { .. } => "add",
            Self::Threshold { .. } => "threshold",
            Self::Join { .. } => "join",
            Self::Continue { .. } => "continue",
            Self::Connect { .. } => "connect",
            Self::Sign { .. } => "sign",
            Self::Decline { .. } => "decline",
            Self::Finish { .. } => "finish",
            Self::Publish { .. } => "publish",
            Self::Migrate { .. } => "migrate",
            Self::Key { .. }
            | Self::List { .. }
            | Self::Requests { .. }
            | Self::Show { .. }
            | Self::Dismiss { .. } => return None,
        })
    }
}

/// Organizations are not on mainnet yet: one sentence, before anything else.
pub fn require_enabled(ctx: &Ctx) -> Result<()> {
    if core_org::enabled(ctx.network()) {
        Ok(())
    } else {
        Err(UserError::new(codes::UNSUPPORTED, core_org::NOT_ON_MAINNET).into())
    }
}

// --- the local record ------------------------------------------------------------------------

fn store_path() -> Result<PathBuf> {
    Ok(crate::config::config_dir()?.join(core_org::local::FILE))
}

fn load_all_from(path: &Path) -> Result<Vec<OrgRecord>> {
    core_org::local::load(path).with_context(|| format!("reading {}", path.display()))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
}

fn save_all_to(path: &Path, list: &[OrgRecord]) -> Result<()> {
    write_atomic(path, &serde_json::to_vec_pretty(list)?)
}

/// The organizations connected on this computer for `ctx`'s network.
pub fn connected(ctx: &Ctx) -> Vec<OrgRecord> {
    records_on(&ctx.network_label(), ctx.identity_id().as_deref())
}

/// The organizations `me` sees on `network` in `orgs.json`, read without a [`Ctx`]: those
/// connected here, and those found through `me`.
pub fn records_on(network: &str, me: Option<&str>) -> Vec<OrgRecord> {
    core_org::local::records_on(network, me)
}

fn remember(record: &OrgRecord) -> Result<()> {
    let path = store_path()?;
    let mut all = load_all_from(&path)?;
    let same = |r: &OrgRecord| {
        r.network == record.network && r.org_id == record.org_id && r.via == record.via
    };
    match all.iter().position(same) {
        Some(i) => record.clone_into(&mut all[i]),
        None => all.push(record.clone()),
    }
    save_all_to(&path, &all)
}

/// Save `record`'s threshold and members over its entry in `orgs.json`, leaving the rest of the
/// entry as it is there now (another dg may have changed it meanwhile).
fn remember_signers(record: &OrgRecord) -> Result<()> {
    let path = store_path()?;
    let mut all = load_all_from(&path)?;
    let Some(r) = all
        .iter_mut()
        .find(|r| r.network == record.network && r.org_id == record.org_id && r.via == record.via)
    else {
        return Ok(());
    };
    r.threshold = record.threshold;
    r.members.clone_from(&record.members);
    save_all_to(&path, &all)
}

/// Where an organization's key ceremony is kept: `org-ceremonies/<network>-<org id>.json`
/// beside `orgs.json` (public messages only).
fn ceremony_path_in(dir: &Path, record: &OrgRecord) -> PathBuf {
    dir.join("org-ceremonies")
        .join(format!("{}-{}.json", record.network, record.org_id))
}

fn save_ceremony_in(dir: &Path, record: &OrgRecord, messages: &[Value]) -> Result<()> {
    write_atomic(
        &ceremony_path_in(dir, record),
        &serde_json::to_vec(messages)?,
    )
}

fn load_ceremony_in(dir: &Path, record: &OrgRecord) -> Vec<Value> {
    std::fs::read(ceremony_path_in(dir, record))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// forge-org's id on this network, or why organizations can't be used here yet.
fn org_contract(ctx: &Ctx) -> Result<String> {
    ctx.target.require_v2()?.org.clone().ok_or_else(|| {
        UserError::new(
            codes::NOT_DEPLOYED,
            format!(
                "organizations need the forge-org contract, which is not registered on {} yet",
                ctx.network_label()
            ),
        )
        .into()
    })
}

/// The organizations connected here, and those the signed-in identity is bound to on Platform
/// (its `orgMember` documents), which a fresh computer then remembers (§10.5 "Inbox by
/// identity"). Signing still needs the phrase.
async fn known(ctx: &Ctx, client: &PlatformClient) -> Vec<OrgRecord> {
    let found = known_all(ctx, client, false).await;
    found.note(ctx);
    found.orgs
}

/// What looking for the organizations found: the records, the organizations whose current key
/// no longer includes the identity's member key (connect again), and what could not be read.
#[derive(Debug, Default, PartialEq)]
struct Known {
    orgs: Vec<OrgRecord>,
    stale: Vec<String>,
    problems: Vec<String>,
    /// The identity's id can't be told without opening its key, which a read doesn't do.
    locked: bool,
}

impl Known {
    /// Say what could not be read, one line each (on stderr, so JSON output stays whole).
    fn note(&self, ctx: &Ctx) {
        if !ctx.json {
            for p in &self.problems {
                eprintln!("{}", line(p));
            }
            if self.locked {
                eprintln!("{LOCKED}");
            }
        }
    }
}

/// Why the organizations found through a sealed identity don't show in a read.
const LOCKED: &str = "Organizations found through your identity show in commands that open its key (dg org sign, decline, finish); a read doesn't open it.";

/// What one membership gave.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
enum Found {
    Record(OrgRecord),
    NotInKey,
    NoCeremony { room: String, relay: String },
    Failed { reason: String },
}

/// How long a membership that gave no record is not looked up again, in seconds: a failed
/// read, and the others (`dg org list --refresh` looks again sooner).
const FAILED_TTL: u64 = 300;
const MISS_TTL: u64 = 3600;

/// A membership of `identity` that gave no record at `at` (unix seconds).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Miss {
    network: String,
    identity: String,
    org_id: String,
    auth_pub: String,
    room: String,
    at: u64,
    found: Found,
}

impl Miss {
    /// Still to be believed at `now` (a time ahead of `now` is not).
    fn is_fresh(&self, now: u64) -> bool {
        let ttl = if matches!(self.found, Found::Failed { .. }) {
            FAILED_TTL
        } else {
            MISS_TTL
        };
        self.at <= now && now - self.at < ttl
    }

    fn is(&self, network: &str, me: &str, m: &core_org::session::Membership) -> bool {
        self.network == network
            && self.identity == me
            && self.org_id == m.org_id
            && self.auth_pub == m.auth_pub
            && self.room == m.room
    }
}

fn misses_path(dir: &Path) -> PathBuf {
    dir.join("org-misses.json")
}

fn load_misses(dir: &Path) -> Vec<Miss> {
    std::fs::read(misses_path(dir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_misses(dir: &Path, misses: &[Miss]) -> Result<()> {
    write_atomic(
        &misses_path(dir),
        &serde_json::to_vec_pretty(misses).unwrap_or_default(),
    )
}

/// What membership `m` of `me` gave when it was looked up lately, if it gave no record.
fn fresh_miss(
    misses: &[Miss],
    network: &str,
    me: &str,
    m: &core_org::session::Membership,
    now: u64,
) -> Option<Found> {
    let miss = misses
        .iter()
        .find(|x| x.is(network, me, m) && x.is_fresh(now))?;
    let age = now - miss.at;
    Some(match &miss.found {
        Found::Failed { reason } => Found::Failed {
            reason: format!(
                "{reason} (checked {} min ago; `dg org list --refresh` checks again)",
                age / 60
            ),
        },
        f => f.clone(),
    })
}

/// Remember what membership `m` of `me` gave (a record is not kept here: it is in `orgs.json`).
fn note_miss(
    misses: &mut Vec<Miss>,
    network: &str,
    me: &str,
    m: &core_org::session::Membership,
    found: &Found,
    now: u64,
) {
    misses.retain(|x| !x.is(network, me, m) && x.is_fresh(now));
    if !matches!(found, Found::Record(_)) {
        misses.push(Miss {
            network: network.to_string(),
            identity: me.to_string(),
            org_id: m.org_id.clone(),
            auth_pub: m.auth_pub.clone(),
            room: m.room.clone(),
            at: now,
            found: found.clone(),
        });
    }
}

/// The relay a record on this computer names for `org_id` (any identity's), else the default.
/// A record made in Forge names none.
fn relay_for(all: &[OrgRecord], network: &str, org_id: &str) -> String {
    all.iter()
        .find(|r| r.network == network && r.org_id == org_id && !r.relay.is_empty())
        .map_or_else(|| core_org::DEFAULT_RELAY.to_string(), |r| r.relay.clone())
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Add what the identity `me`'s memberships gave to the `local` records: a connected record wins,
/// a found one is `me`'s.
fn merge_found(local: Vec<OrgRecord>, me: &str, found: Vec<(String, Found)>) -> Known {
    let mut out = Known {
        orgs: local,
        ..Known::default()
    };
    for (org_id, f) in found {
        if out.orgs.iter().any(|r| r.org_id == org_id) {
            continue;
        }
        match f {
            Found::Record(mut r) => {
                r.via = Some(me.to_string());
                out.stale.retain(|o| *o != org_id);
                out.orgs.push(r);
            }
            Found::NotInKey => {
                if !out.stale.contains(&org_id) {
                    out.stale.push(org_id);
                }
            }
            Found::NoCeremony { room, relay } => out.problems.push(format!(
                "The organization {org_id} has no roster on Platform yet, and {relay} has no finished key ceremony for its group: finish the ceremony there, or, if the group is on another relay, connect it once with `dg org connect {room} --relay <url>` (`dg org list --refresh` looks again)"
            )),
            Found::Failed { reason } => out.problems.push(format!(
                "Couldn't read the organization {org_id} on Platform: {reason}"
            )),
        }
    }
    out
}

async fn known_all(ctx: &Ctx, client: &PlatformClient, refresh: bool) -> Known {
    let local = connected(ctx);
    let Ok(contract) = org_contract(ctx) else {
        return Known {
            orgs: local,
            ..Known::default()
        };
    };
    let Some(me) = ctx.identity_id() else {
        return Known {
            orgs: local,
            locked: ctx.identity_path.is_some(),
            ..Known::default()
        };
    };
    let memberships = match core_org::session::memberships(client, &contract, &me).await {
        Ok(m) => m,
        Err(e) => {
            return Known {
                orgs: local,
                problems: vec![format!(
                    "Couldn't check Platform for your organizations: {e}"
                )],
                ..Known::default()
            }
        }
    };
    let dir = crate::config::config_dir().ok();
    let network = ctx.network_label();
    let all = store_path()
        .and_then(|p| load_all_from(&p))
        .unwrap_or_default();
    let mut misses = dir.as_deref().map(load_misses).unwrap_or_default();
    let mut before = misses.clone();
    let now = unix_now();
    let mut found = Vec::new();
    for m in memberships {
        if local.iter().any(|r| r.org_id == m.org_id) {
            continue;
        }
        if let Some(f) = fresh_miss(&misses, &network, &me, &m, now).filter(|_| !refresh) {
            found.push((m.org_id, f));
            continue;
        }
        let relay = relay_for(&all, &network, &m.org_id);
        let outcome = match core_org::session::discover(client, &contract, &m, &relay).await {
            Ok(Discovered::Found(record, ceremony)) => {
                if let (false, Some(d)) = (ceremony.is_empty(), dir.as_deref()) {
                    let _ = save_ceremony_in(d, &record, &ceremony);
                }
                Found::Record(*record)
            }
            Ok(Discovered::NotInKey) => Found::NotInKey,
            Ok(Discovered::NoCeremony { relay }) => Found::NoCeremony {
                room: m.room.clone(),
                relay,
            },
            Err(e) => Found::Failed {
                reason: e.to_string(),
            },
        };
        note_miss(&mut misses, &network, &me, &m, &outcome, now);
        if let (true, Some(d)) = (misses != before, dir.as_deref()) {
            let _ = save_misses(d, &misses);
            before.clone_from(&misses);
        }
        found.push((m.org_id, outcome));
    }
    let had: Vec<String> = local.iter().map(|r| r.org_id.clone()).collect();
    let known = merge_found(local, &me, found);
    for r in known.orgs.iter().filter(|r| !had.contains(&r.org_id)) {
        let _ = remember(r);
    }
    known
}

/// Read each organization's signers from Platform as they are now (an organization connected as 1
/// of 1 may since have grown), a few at a time, keeping what changed in `orgs.json`. Nothing is
/// written to Platform. One whose current key no longer holds this member's moves to
/// `found.stale` (connect again).
/// Returns the ids whose read failed: they keep the counts this computer last saw.
async fn refresh_signers(ctx: &Ctx, client: &PlatformClient, found: &mut Known) -> Vec<String> {
    use core_org::session::{current_record, Signers};
    use futures::stream::{self, StreamExt as _};
    let Ok(contract) = org_contract(ctx) else {
        return found.orgs.iter().map(|r| r.org_id.clone()).collect();
    };
    let dir = crate::config::config_dir().ok();
    let now: Vec<_> = stream::iter(&found.orgs)
        .map(|record| {
            let ceremony = dir
                .as_deref()
                .map(|d| load_ceremony_in(d, record))
                .unwrap_or_default();
            tokio::time::timeout(
                SIGNERS_WAIT,
                current_record(client, &contract, record, ceremony),
            )
        })
        .buffered(SIGNERS_WINDOW)
        .collect()
        .await;
    let mut unchecked = Vec::new();
    let mut kept = Vec::new();
    for (record, read) in std::mem::take(&mut found.orgs).into_iter().zip(now) {
        match read {
            Ok(Ok(Signers::Current(now))) => {
                if *now != record {
                    let _ = remember_signers(&now);
                }
                kept.push(*now);
            }
            Ok(Ok(Signers::NotInKey)) => {
                if !found.stale.contains(&record.org_id) {
                    found.stale.push(record.org_id);
                }
            }
            _ => {
                unchecked.push(record.org_id.clone());
                kept.push(record);
            }
        }
    }
    found.orgs = kept;
    unchecked
}

/// How many organizations `dg org list` reads at once.
const SIGNERS_WINDOW: usize = 4;

/// How long `dg org list` waits for one organization's signers.
const SIGNERS_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// Read `record`'s organization from Platform, and name the members its record only numbers
/// (the network part of that runs until the relay has answered once: what it found is kept
/// beside the record).
async fn load(ctx: &Ctx, client: &PlatformClient, record: OrgRecord) -> Result<Org> {
    let mut org = load_unnamed(ctx, client, record).await?;
    let dir = crate::config::config_dir().ok();
    let ask = dir
        .as_deref()
        .is_some_and(|d| !ceremony_path_in(d, &org.record).exists());
    let before = org.record.members.clone();
    if let (Some(kept), Some(d)) = (org.name_members(client, ask).await, dir.as_deref()) {
        let _ = save_ceremony_in(d, &org.record, &kept);
    }
    if org.record.members != before {
        let _ = remember(&org.record);
    }
    Ok(org)
}

/// Read `record`'s organization from Platform, as this computer knows it.
async fn load_unnamed(ctx: &Ctx, client: &PlatformClient, record: OrgRecord) -> Result<Org> {
    let contract = org_contract(ctx)?;
    let dir = crate::config::config_dir().ok();
    let ceremony = dir
        .as_deref()
        .map(|d| load_ceremony_in(d, &record))
        .unwrap_or_default();
    Ok(Org::load(client, &contract, record, ceremony).await?)
}

/// The signed-in identity, which writes this member's messages.
struct Member {
    bridge: forge_core::keystore::BridgeIdentity,
    identity: LoadedIdentity,
}

impl Member {
    async fn of(ctx: &Ctx, client: &PlatformClient) -> Result<Self> {
        let (bridge, identity) = ctx.signer_on(client).await?;
        Ok(Self { bridge, identity })
    }

    fn engine<'a>(&'a self, client: &'a PlatformClient) -> Result<WriteEngine<'a>> {
        Ok(WriteEngine::new(
            client,
            &self.identity,
            self.bridge.doc_op_key()?,
        )?)
    }
}

/// The organization `which` names: its id, or a label only one organization has.
fn pick<'a>(orgs: &'a [OrgRecord], which: &str) -> Option<&'a OrgRecord> {
    if let Some(r) = orgs.iter().find(|r| r.org_id == which) {
        return Some(r);
    }
    let mut named = orgs
        .iter()
        .filter(|r| forge_core::resolve::org_label_matches(&r.label, which));
    let first = named.next()?;
    named.next().is_none().then_some(first)
}

// --- the phrase ------------------------------------------------------------------------------

fn read_secret_file(path: &Path, what: &str) -> Result<Zeroizing<String>> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("reading the {what} from {}", path.display()))?;
    Ok(Zeroizing::new(
        text.trim_end_matches(['\r', '\n']).to_string(),
    ))
}

/// Derive the member's keys from their recovery phrase, read from the file, the environment or
/// a hidden prompt.
fn unlock(ctx: &Ctx, args: &PhraseArgs) -> Result<(Seed, MemberKeys)> {
    let env = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|v| !v.is_empty())
            .map(Zeroizing::new)
    };
    let (phrase, prompted) = if let Some(p) = &args.phrase_file {
        (read_secret_file(p, "organization key")?, false)
    } else if let Some(p) = env("DG_ORG_PHRASE") {
        (p, false)
    } else if ctx.stdin_tty {
        let p = crate::prompt::read_hidden(
            "Organization key (or multisig.dashhq.org recovery phrase): ".into(),
            "reading the organization key",
        )?;
        (Zeroizing::new(p), true)
    } else {
        return Err(UserError::new(codes::USAGE, "no organization key given")
            .fix("pass --phrase-file <file>, or set DG_ORG_PHRASE")
            .into());
    };
    let passphrase = if let Some(p) = &args.passphrase_file {
        read_secret_file(p, "passphrase")?
    } else if let Some(p) = env("DG_ORG_PASSPHRASE") {
        p
    } else if prompted {
        Zeroizing::new(crate::prompt::read_hidden(
            "Passphrase (Enter if none): ".into(),
            "reading the passphrase",
        )?)
    } else {
        Zeroizing::new(String::new())
    };
    let seed = Seed::from_phrase(&phrase, &passphrase)?;
    let keys = MemberKeys::derive(&seed);
    Ok((seed, keys))
}

/// The member keys `record` was connected with, or why this phrase is someone else's.
/// The synced member phrase (§12.2) is used when it is `record`'s and no phrase was typed.
async fn unlock_for(
    ctx: &Ctx,
    client: &PlatformClient,
    args: &PhraseArgs,
    record: &OrgRecord,
) -> Result<(Seed, MemberKeys)> {
    if let Some((seed, keys)) = grow::synced_keys(ctx, client, args).await {
        if keys.auth_pub == record.auth_pub {
            return Ok((seed, keys));
        }
    }
    let (seed, keys) = unlock(ctx, args)?;
    if keys.auth_pub != record.auth_pub {
        return Err(UserError::new(
            codes::KEY_MISMATCH,
            format!(
                "this organization key is not the one you connected {} with",
                record.label
            ),
        )
        .fix("check the phrase and its passphrase, or connect again with `dg org connect`")
        .into());
    }
    Ok((seed, keys))
}

// --- commands --------------------------------------------------------------------------------

async fn connect(ctx: &Ctx, group: &str, relay: Option<&str>, phrase: &PhraseArgs) -> Result<()> {
    let room = core_org::parse_group_id(group).ok_or_else(|| {
        crate::errors::usage(format!(
            "{group} is not a group id or invite link from multisig.dashhq.org"
        ))
    })?;
    let relay = relay.unwrap_or(core_org::DEFAULT_RELAY);
    let contract = org_contract(ctx)?;
    cost::confirm(
        ctx,
        &cost::Quote::connect(),
        "Connect it? Your identity writes your membership on Platform (when it is not there yet).",
    )?;
    let (seed, keys) = unlock(ctx, phrase)?;
    let client = ctx.connect().await?;
    let member = Member::of(ctx, &client).await?;
    let engine = member.engine(&client)?;
    let (mut record, ceremony) =
        core_org::connect(&client, &contract, relay, &room, &seed, &keys, &engine).await?;
    if let Some(old) = connected(ctx)
        .into_iter()
        .find(|r| r.org_id == record.org_id)
    {
        record.dismissed = old.dismissed;
    }
    save_ceremony_in(&crate::config::config_dir()?, &record, &ceremony)?;
    remember(&record)?;
    let members: Vec<Value> = record
        .members
        .iter()
        .map(|m| json!({ "index": m.index, "name": m.name, "authPub": m.auth_pub, "you": m.auth_pub == record.auth_pub }))
        .collect();
    ctx.emit(
        json!({
            "status": "connected",
            "orgId": record.org_id,
            "label": record.label,
            "threshold": record.threshold,
            "members": members,
            "network": record.network,
            "room": record.room,
            "relay": record.relay,
        }),
        || {
            println!(
                "Connected {} ({} of {}): {}",
                line(&record.label),
                record.threshold,
                record.members.len(),
                record.org_id
            );
            let names: Vec<String> = record
                .members
                .iter()
                .map(|m| {
                    if m.auth_pub == record.auth_pub {
                        format!("{} (you)", m.name)
                    } else {
                        m.name.clone()
                    }
                })
                .collect();
            println!("Members: {}", line(&names.join(", ")));
            println!("`dg org requests` shows what waits for your signature.");
        },
    );
    Ok(())
}

const NO_ORGS: [&str; 2] = [
    "No organizations yet. `dg org create <name>` makes one.",
    "Already have a multisig group? `dg org connect <group id>` connects it.",
];

/// `dg org show`'s pointer, printed only while a request is open as `dg org requests` counts them.
const OPEN_REQUESTS_HINT: &str = "`dg org requests` shows its open requests.";

/// The organizations' lines. `unchecked`: those whose signers could not be read from Platform
/// now, shown as this computer last saw them.
fn list(
    ctx: &Ctx,
    orgs: &[OrgRecord],
    stale: &[String],
    problems: &[String],
    unchecked: &[String],
) {
    ctx.emit(
        json!({ "network": ctx.network_label(), "orgs": orgs, "connectAgain": stale, "problems": problems, "unchecked": unchecked }),
        || {
            for o in stale {
                println!("{o}  your key is not in its current key: connect again with `dg org connect <group id>` (`dg org list --refresh` looks again)");
            }
            if orgs.is_empty() && stale.is_empty() && problems.is_empty() {
                for l in NO_ORGS {
                    println!("{l}");
                }
            }
            for r in orgs {
                println!("{}", org_line(r, unchecked.contains(&r.org_id)));
            }
        },
    );
}

/// An organization's line in `dg org list`: its name, N of M and id; `unchecked` when the counts
/// are this computer's last read, not Platform's now.
fn org_line(r: &OrgRecord, unchecked: bool) -> String {
    format!(
        "{}  {} of {}{}  {}",
        line(&r.label),
        r.threshold,
        r.members.len(),
        if unchecked {
            " (may be out of date)"
        } else {
            ""
        },
        r.org_id
    )
}

/// One request's row: who signed, its status (with Platform's view and the review when
/// `client` is given).
struct Row {
    org: OrgRecord,
    request: Request,
    summary: Summary,
    collected: usize,
    threshold: usize,
    signed: bool,
    declined: bool,
    dismissed: bool,
}

impl Row {
    async fn of(
        org: &Org,
        client: Option<(&PlatformClient, &forge_core::network::ForgeIds)>,
        req: Request,
    ) -> Self {
        let mut summary = org.summary(&req, None, &[]);
        if let (Some((client, forge)), true) = (
            client,
            summary.status.is_open() || summary.status == RequestStatus::Done,
        ) {
            let problems = org
                .review(client, forge, &req)
                .await
                .map(|r| Org::review_problems(&r))
                .unwrap_or_default();
            let view = org.chain_view(client, &req).await.ok();
            summary = org.summary(&req, view.as_ref(), &problems);
        }
        let (collected, threshold) = org.progress(&req);
        let me = &org.record.auth_pub;
        Self {
            signed: request::approved_by(&org.state, &req, me),
            declined: request::declined_by(&org.state, &req, me),
            dismissed: org.record.dismissed.contains(&req.id),
            org: org.record.clone(),
            summary,
            collected,
            threshold,
            request: req,
        }
    }

    fn status(&self) -> RequestStatus {
        self.summary.status
    }

    fn title(&self) -> &str {
        if self.request.forge {
            &self.request.title
        } else {
            "Made outside Forge"
        }
    }

    fn json(&self) -> Value {
        json!({
            "org": self.org.label,
            "orgId": self.org.org_id,
            "id": self.request.id,
            "title": self.title(),
            "forge": self.request.forge,
            "status": self.status(),
            "text": self.summary.text(),
            "problems": self.summary.problems,
            "parts": self.summary.parts,
            "collected": self.collected,
            "threshold": self.threshold,
            "signedByYou": self.signed,
            "declinedByYou": self.declined,
            "dismissed": self.dismissed,
        })
    }

    fn open(&self) -> bool {
        !self.dismissed && (self.status().is_open() || self.status() == RequestStatus::Invalid)
    }

    fn waits_for_you(&self) -> bool {
        self.status() == RequestStatus::Collecting && !self.signed && !self.declined
    }

    fn state_text(&self) -> String {
        if let Some(text) = self.summary.text() {
            return text;
        }
        match self.status() {
            RequestStatus::Collecting if self.waits_for_you() => format!(
                "{} of {} signed · waiting for you",
                self.collected, self.threshold
            ),
            RequestStatus::Collecting => format!("{} of {} signed", self.collected, self.threshold),
            RequestStatus::Ready => "signed, not on Platform yet".into(),
            other => other.label().into(),
        }
    }
}

async fn requests(ctx: &Ctx, which: Option<&str>) -> Result<()> {
    let client = ctx.connect().await?;
    let all = known(ctx, &client).await;
    let orgs: Vec<OrgRecord> = match which {
        Some(w) => vec![pick(&all, w).cloned().ok_or_else(|| not_connected(w))?],
        None => all,
    };
    if orgs.is_empty() {
        list(ctx, &orgs, &[], &[], &[]);
        return Ok(());
    }
    let forge = ctx.target.require_v2()?.clone();
    let mut rows = Vec::new();
    let mut changes: Vec<(String, String, Value)> = Vec::new();
    for record in orgs {
        let mut org = load(ctx, &client, record).await?;
        let (t, n) = org.quorum();
        org.record.threshold = t;
        if let Some(ch) = org.open_changes().first() {
            let text = format!(
                "{} ({t} of {n}): change to {} of {} under way; `dg org continue \"{}\"` picks it up",
                line(&org.record.label),
                ch.body.threshold,
                ch.body.members.len(),
                line(&org.record.label)
            );
            let value = json!({ "orgId": org.record.org_id, "change": ch.body.change, "threshold": ch.body.threshold, "members": ch.body.members });
            changes.push((org.record.org_id.clone(), text, value));
        }
        for req in org.requests() {
            rows.push(Row::of(&org, Some((&client, &forge)), req).await);
        }
    }
    let open: Vec<&Row> = rows.iter().filter(|r| r.open()).collect();
    ctx.emit(
        json!({
            "requests": rows.iter().map(Row::json).collect::<Vec<_>>(),
            "changes": changes.iter().map(|(_, _, v)| v.clone()).collect::<Vec<_>>(),
        }),
        || {
            for (_, text, _) in &changes {
                println!("{text}");
            }
            if open.is_empty() {
                if changes.is_empty() {
                    println!("No open requests.");
                }
                return;
            }
            let mut last_org = String::new();
            for r in &open {
                if r.org.org_id != last_org {
                    println!(
                        "{} ({} of {})",
                        line(&r.org.label),
                        r.org.threshold,
                        r.org.members.len()
                    );
                    last_org.clone_from(&r.org.org_id);
                }
                println!(
                    "  {}  {}  {}",
                    r.request.id,
                    line(r.title()),
                    line(&r.state_text())
                );
            }
            let listed: Vec<(&str, RequestStatus, bool)> = open
                .iter()
                .map(|r| (r.request.id.as_str(), r.status(), r.waits_for_you()))
                .collect();
            for step in next_steps(&listed) {
                println!("{step}");
            }
        },
    );
    Ok(())
}

/// What to run next for the open requests listed (id, status, waits for you): sign the first
/// that waits for you, else finish the first that is ready; and hide each one Forge refuses.
fn next_steps(open: &[(&str, RequestStatus, bool)]) -> Vec<String> {
    let mut out = Vec::new();
    if let Some((id, ..)) = open.iter().find(|(_, _, waits)| *waits) {
        out.push(format!(
            "Review and sign: dg org show {id}, then dg org sign {id}"
        ));
    } else if let Some((id, ..)) = open.iter().find(|(_, s, _)| *s == RequestStatus::Ready) {
        out.push(format!("Put it on Platform: dg org finish {id}"));
    }
    for (id, ..) in open.iter().filter(|(_, s, _)| *s == RequestStatus::Invalid) {
        out.push(format!("Hide it on this computer: dg org dismiss {id}"));
    }
    out
}

fn not_connected(which: &str) -> anyhow::Error {
    UserError::new(
        codes::NOT_FOUND,
        format!("{which} is not an organization connected on this computer"),
    )
    .fix("`dg org list` lists them; `dg org connect <group id>` connects one")
    .into()
}

/// The connected organization holding request `id` on this network.
async fn find_request(ctx: &Ctx, client: &PlatformClient, id: &str) -> Result<(Org, Request)> {
    let found = known_all(ctx, client, false).await;
    found.note(ctx);
    let orgs = found.orgs;
    if orgs.is_empty() && !found.problems.is_empty() {
        anyhow::bail!("{}", line(&found.problems.join("; ")));
    }
    if orgs.is_empty() {
        return Err(
            UserError::new(codes::NOT_FOUND, "no organization is connected")
                .fix("`dg org connect <group id>` connects one")
                .into(),
        );
    }
    let mut unread = Vec::new();
    for record in orgs {
        let label = record.label.clone();
        match load(ctx, client, record).await {
            Ok(org) => {
                if let Ok(req) = org.find(id) {
                    return Ok((org, req));
                }
            }
            Err(e) => unread.push(format!("{}: {}", line(&label), line(&e.to_string()))),
        }
    }
    if !unread.is_empty() {
        anyhow::bail!(
            "request {id} was not found, and these organizations could not be read: {}",
            unread.join("; ")
        );
    }
    Err(crate::errors::not_found(
        format!("no connected organization has a request {id}"),
        "`dg org requests` lists them",
    ))
}

/// `dg org show <org>`: the organization's signers (N of M, who) and any change under way.
async fn show_org(ctx: &Ctx, client: &PlatformClient, record: OrgRecord) -> Result<()> {
    let org = load(ctx, client, record).await?;
    let (t, n) = org.quorum();
    let members: Vec<String> = org
        .ceremony()
        .map(|c| {
            c.config
                .participants
                .iter()
                .map(|p| {
                    let name = if p.name.starts_with("member ") {
                        org.record.member_name(&p.auth_pub)
                    } else {
                        p.name.clone()
                    };
                    if p.auth_pub == org.record.auth_pub {
                        format!("{name} (you)")
                    } else {
                        name
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let change = org.open_changes().first().map(|ch| {
        json!({ "change": ch.body.change, "threshold": ch.body.threshold, "members": ch.body.members })
    });
    let mut any_open = false;
    if !ctx.json && org.open_changes().is_empty() {
        let forge = ctx.target.require_v2().ok().cloned();
        for req in org.requests() {
            if Row::of(&org, forge.as_ref().map(|f| (client, f)), req)
                .await
                .open()
            {
                any_open = true;
                break;
            }
        }
    }
    ctx.emit(
        json!({
            "orgId": org.record.org_id,
            "label": org.record.label,
            "threshold": t,
            "size": n,
            "members": members,
            "keyId": org.key_id,
            "openChange": change,
        }),
        || {
            println!(
                "{} ({t} of {n}): {}",
                line(&org.record.label),
                org.record.org_id
            );
            println!("Signers: {}", line(&members.join(", ")));
            if let Some(ch) = org.open_changes().first() {
                println!(
                    "A change to {} of {} is under way: `dg org continue \"{}\"` picks it up.",
                    ch.body.threshold,
                    ch.body.members.len(),
                    line(&org.record.label)
                );
            } else if any_open {
                println!("{OPEN_REQUESTS_HINT}");
            }
        },
    );
    Ok(())
}

async fn show(ctx: &Ctx, id: &str) -> Result<()> {
    let client = ctx.connect().await?;
    if let Some(record) = pick(&known(ctx, &client).await, id).cloned() {
        return show_org(ctx, &client, record).await;
    }
    let (mut org, req) = find_request(ctx, &client, id).await?;
    org.bind(&client).await?;
    let forge = ctx.target.require_v2()?.clone();
    let row = Row::of(&org, Some((&client, &forge)), req.clone()).await;
    let described = org.describe(&client, &req, row.status().is_open()).await;
    let name = |auth: &String| org.record.member_name(auth);
    let mut signers: Vec<String> = Vec::new();
    let mut declined: Vec<(String, String)> = Vec::new();
    for pid in &req.proposals {
        let p = &org.state.proposals[pid];
        for idx in p.requirements.iter().flat_map(|r| r.shares.keys()) {
            let who = org
                .record
                .members
                .iter()
                .find(|m| m.index == *idx)
                .map_or_else(|| format!("member {idx}"), |m| m.name.clone());
            if !signers.contains(&who) {
                signers.push(who);
            }
        }
        for (a, r) in &p.rejections {
            if !declined.iter().any(|(n, _)| *n == name(a)) {
                declined.push((name(a), r.reason.clone()));
            }
        }
    }
    let next = match row.status() {
        RequestStatus::Collecting if row.waits_for_you() => Some(format!("dg org sign {}", req.id)),
        RequestStatus::Ready => Some(format!("dg org finish {}", req.id)),
        RequestStatus::Invalid if !row.dismissed => Some(format!("dg org dismiss {}", req.id)),
        _ => None,
    };
    let mut value = row.json();
    value["writes"] = json!(described);
    value["signers"] = json!(signers);
    value["declined"] = json!(declined
        .iter()
        .map(|(by, reason)| json!({ "by": by, "reason": reason }))
        .collect::<Vec<_>>());
    value["next"] = json!(next);
    ctx.emit(value, || {
        println!("{}", line(row.title()));
        println!(
            "{} · request {} · {}",
            line(&org.record.label),
            req.id,
            line(&row.state_text())
        );
        for (i, d) in described.iter().enumerate() {
            println!("  {}. {}", i + 1, line(d));
        }
        if !signers.is_empty() {
            println!("Signed by: {}", line(&signers.join(", ")));
        }
        if let Some(l) = declined_line(&declined) {
            println!("{}", line(&l));
        }
        if let Some(n) = &next {
            println!("Next: {n}");
        }
    });
    Ok(())
}

async fn sign(ctx: &Ctx, id: &str, phrase: &PhraseArgs) -> Result<()> {
    let client = ctx.connect().await?;
    ctx.know_identity()?;
    let (mut org, req) = match find_request(ctx, &client, id).await {
        Ok(found) => found,
        Err(e) => {
            // a key change is a change's request (§12.4): signed through its change
            for record in known(ctx, &client).await {
                if Box::pin(grow::sign_key_change(ctx, &record.org_id, id, phrase)).await? {
                    return Ok(());
                }
            }
            return Err(e);
        }
    };
    let (seed, keys) = unlock_for(ctx, &client, phrase, &org.record).await?;
    let member = Member::of(ctx, &client).await?;
    let engine = member.engine(&client)?;
    let forge = ctx.target.require_v2()?.clone();
    let open = Row::of(&org, Some((&client, &forge)), req.clone())
        .await
        .status()
        .is_open();
    if !ctx.json && open {
        println!("Signing for {}:", line(&org.record.label));
        for (i, d) in org.describe(&client, &req, true).await.iter().enumerate() {
            println!("  {}. {}", i + 1, line(d));
        }
    }
    if open {
        cost::confirm(
            ctx,
            &cost::Quote::sign(&org, &req, &member.identity.id()),
            &format!("Sign {}?", line(&title_of(&req))),
        )?;
    }
    let signed = match org.sign(&client, &forge, &engine, &seed, &keys, &req).await {
        Ok(s) => s,
        Err(e) => {
            // Signed, but putting it on Platform failed: `dg org finish` does that part again.
            let all_in = org.find(&req.id).is_ok_and(|r| {
                let (c, t) = org.progress(&r);
                c >= t
            });
            if all_in && !ctx.json {
                eprintln!("{}", finish_hint(&req.id));
            }
            return Err(e.into());
        }
    };
    let req = org.find(&req.id)?;
    let (collected, threshold) = org.progress(&req);
    let done = signed.finished.is_some_and(|f| f.done);
    let status = if done {
        "done"
    } else if signed.posted == 0 {
        "alreadySigned"
    } else {
        "signed"
    };
    let mut value = json!({
        "status": status,
        "org": org.record.label,
        "id": req.id,
        "collected": collected,
        "threshold": threshold,
        "broadcast": signed.finished.map_or(0, |f| f.broadcast),
    });
    let made = if done {
        report_created(ctx, &org, &req, &forge, &mut value)
    } else {
        Vec::new()
    };
    ctx.emit(value, || {
        if done {
            println!(
                "Signed. That was the last signature: {} is on Platform.",
                title_of(&req)
            );
            for l in &made {
                println!("{l}");
            }
            return;
        }
        if signed.posted == 0 {
            println!("You already signed this request: {collected} of {threshold} collected.");
        } else {
            println!("Signed: {collected} of {threshold} collected.");
        }
    });
    Ok(())
}

/// When every signature is in but putting the request on Platform failed.
fn finish_hint(id: &str) -> String {
    format!("Every signature is in, but the request is not on Platform yet. Once the problem below is fixed, put it there: dg org finish {id}")
}

async fn decline(ctx: &Ctx, id: &str, reason: &str, phrase: &PhraseArgs) -> Result<()> {
    let client = ctx.connect().await?;
    ctx.know_identity()?;
    let (mut org, req) = find_request(ctx, &client, id).await?;
    let (seed, keys) = unlock_for(ctx, &client, phrase, &org.record).await?;
    let member = Member::of(ctx, &client).await?;
    cost::confirm(
        ctx,
        &cost::Quote::decline(&org, &req, &member.identity.id()),
        &format!("Decline {}?", line(&title_of(&req))),
    )?;
    let engine = member.engine(&client)?;
    let posted = org
        .decline(&client, &engine, &seed, &keys, &req, reason)
        .await?;
    ctx.emit(
        json!({ "status": "declined", "org": org.record.label, "id": req.id, "posted": posted }),
        || println!("Declined: {}.", title_of(&req)),
    );
    Ok(())
}

async fn finish(ctx: &Ctx, id: &str, phrase: &PhraseArgs) -> Result<()> {
    let client = ctx.connect().await?;
    ctx.know_identity()?;
    let (mut org, req) = find_request(ctx, &client, id).await?;
    let (_, keys) = unlock_for(ctx, &client, phrase, &org.record).await?;
    let member = Member::of(ctx, &client).await?;
    cost::confirm(
        ctx,
        &cost::Quote::finish(&org, &req),
        &format!("Finish {}?", line(&title_of(&req))),
    )?;
    let engine = member.engine(&client)?;
    let forge = ctx.target.require_v2()?.clone();
    let finished = org.finish(&client, &forge, &engine, &keys, &req).await?;
    let req = org.find(&req.id)?;
    let (collected, threshold) = org.progress(&req);
    if !finished.done {
        let err = UserError::new(
            codes::USAGE,
            format!("not ready: {collected} of {threshold} signatures collected"),
        )
        .fix(
            if request::approved_by(&org.state, &req, &org.record.auth_pub) {
                format!(
                    "ask another member to run `dg org sign {}`, or to sign it on the web",
                    req.id
                )
            } else {
                format!("sign it first: `dg org sign {}`", req.id)
            },
        );
        return Err(err.into());
    }
    let mut value = json!({
        "status": "done",
        "org": org.record.label,
        "id": req.id,
        "broadcast": finished.broadcast,
        "collected": collected,
        "threshold": threshold,
    });
    let made = report_created(ctx, &org, &req, &forge, &mut value);
    ctx.emit(value, || {
        println!("Done: {} is on Platform.", title_of(&req));
        for l in &made {
            println!("{l}");
        }
    });
    Ok(())
}

async fn dismiss(ctx: &Ctx, id: &str) -> Result<()> {
    let client = ctx.connect().await?;
    let (org, req) = find_request(ctx, &client, id).await?;
    let mut record = org.record.clone();
    if !record.dismissed.contains(&req.id) {
        record.dismissed.push(req.id.clone());
        remember(&record)?;
    }
    ctx.emit(
        json!({ "status": "dismissed", "org": record.label, "id": req.id }),
        || println!("Dismissed on this computer: {}.", title_of(&req)),
    );
    Ok(())
}

async fn migrate(ctx: &Ctx, which: &str, phrase: &PhraseArgs) -> Result<()> {
    let client = ctx.connect().await?;
    ctx.know_identity()?;
    let record = connected_named(ctx, &client, which).await?;
    let (seed, keys) = unlock_for(ctx, &client, phrase, &record).await?;
    let mut org = load(ctx, &client, record).await?;
    let relay = core_org::Relay::new(&org.record.relay)?;
    let room = relay.messages(&org.record.room).await?;
    let mine = Org::migratable(&room, &org.record.room, &org.cid, &keys.auth_pub);
    if mine.is_empty() {
        ctx.emit(
            json!({ "status": "nothing", "org": org.record.label, "posted": 0 }),
            || {
                println!(
                    "Nothing to copy: you have no messages in {}'s open requests on the relay.",
                    line(&org.record.label)
                );
            },
        );
        return Ok(());
    }
    let member = Member::of(ctx, &client).await?;
    let proposals = mine.iter().filter(|m| m["type"] == "proposal").count();
    cost::show(
        ctx,
        &cost::Quote::migrate(
            proposals,
            mine.len() - proposals,
            !org.is_bound(&keys.auth_pub, &member.identity.id()),
        ),
    );
    ctx.confirm_or_cancel(&format!(
        "Copy your {} message(s) in {}'s open requests from the relay to Platform? Your identity pays for each.",
        mine.len(),
        line(&org.record.label)
    ))?;
    let engine = member.engine(&client)?;
    let posted = org.migrate(&client, &engine, &seed, &keys, mine).await?;
    ctx.emit(
        json!({ "status": "migrated", "org": org.record.label, "posted": posted }),
        || {
            println!(
                "Copied {posted} message(s) to Platform. `dg org requests` lists the requests."
            );
        },
    );
    Ok(())
}

fn title_of(req: &Request) -> String {
    if req.title.is_empty() {
        format!("request {}", req.id)
    } else {
        line(&req.title)
    }
}

fn line(text: &str) -> String {
    core_org::one_line(text)
}

/// One `Declined by:` line for everyone who declined, each with their reason when they gave one.
fn declined_line(declined: &[(String, String)]) -> Option<String> {
    if declined.is_empty() {
        return None;
    }
    let names: Vec<String> = declined
        .iter()
        .map(|(by, reason)| {
            if reason.is_empty() {
                by.clone()
            } else {
                format!("{by} ({reason})")
            }
        })
        .collect();
    Some(format!("Declined by: {}", names.join(", ")))
}

// --- owner actions on an organization's repository -------------------------------------------

/// Post `planned` as a new request signed with this member's share, and say what to send the
/// co-signers. `extra` is merged into the JSON result.
#[allow(clippy::too_many_arguments)]
async fn post_request(
    ctx: &Ctx,
    client: &PlatformClient,
    engine: &WriteEngine<'_>,
    org: &mut Org,
    seed: &Seed,
    keys: &MemberKeys,
    planned: core_org::actions::Planned,
    extra: Value,
) -> Result<()> {
    if !ctx.json {
        eprintln!("This asks {} to:", line(&org.record.label));
        for (i, d) in org
            .describe_writes(client, &planned.writes)
            .await
            .iter()
            .enumerate()
        {
            eprintln!("  {}. {}", i + 1, line(d));
        }
    }
    let me = engine.owner_id();
    cost::show(
        ctx,
        &cost::Quote::request(&planned.writes, !org.is_bound(&keys.auth_pub, &me)),
    );
    ctx.confirm_or_cancel(&format!(
        "Ask {} ({} of {}) to: {}? It posts a request with your signature from your identity; the organization pays once enough members sign.",
        line(&org.record.label),
        org.quorum().0,
        org.quorum().1,
        line(&planned.title)
    ))?;
    let req = org
        .propose(client, engine, seed, keys, &planned.title, planned.writes)
        .await?;
    let (collected, threshold) = org.progress(&req);
    let sign_line = format!("dg org sign {}", req.id);
    let sign_url = request_url(ctx.network(), &org.record.org_id, &req.id);
    let mut value = json!({
        "status": "requested",
        "org": org.record.label,
        "orgId": org.record.org_id,
        "requestId": req.id,
        "title": req.title,
        "collected": collected,
        "threshold": threshold,
        "signCommand": sign_line,
    });
    if let (Some(v), Some(url)) = (value.as_object_mut(), &sign_url) {
        v.insert("signUrl".into(), json!(url));
    }
    if let (Some(v), Some(e)) = (value.as_object_mut(), extra.as_object()) {
        v.extend(e.clone());
    }
    ctx.emit(value, || {
        println!("Request {}: {}", req.id, line(&req.title));
        println!("{collected} of {threshold} collected. Send this to your co-signers:");
        println!("  {sign_line}");
        if let Some(url) = &sign_url {
            println!("  or on the web: {url}");
        }
    });
    Ok(())
}

/// An organization's page in the web app, opened on `request` (`forge-web/lib/org/service.ts`
/// `requestLink`): where co-signers who use Forge in a browser sign it. None on a devnet, which
/// has no web app of its own.
fn request_url(
    network: &forge_core::network::Network,
    org_id: &str,
    request: &str,
) -> Option<String> {
    use forge_core::backends::sigv4::uri_encode;
    if matches!(network, forge_core::network::Network::Devnet { .. }) {
        return None;
    }
    Some(format!(
        "{}/org/?id={}&request={}",
        network.web_origin(),
        uri_encode(org_id, false),
        uri_encode(request, false)
    ))
}

/// The repository a request creates, read from its forge-core `repo` create: `(owner id, name,
/// repo id)`. `None` for a request that creates none.
fn created_repo(
    org: &Org,
    req: &Request,
    forge: &forge_core::network::ForgeIds,
) -> Option<(String, String, String)> {
    req.proposals
        .iter()
        .filter_map(|p| org.decoded(p))
        .find(|w| {
            w.contract_id == forge.core
                && w.document_type == forge_core::resolve::DOC_REPO
                && w.action == "create"
        })
        .and_then(|w| {
            let name = w.properties.get("name")?.as_str()?.to_string();
            Some((w.owner_id, name, w.document_id))
        })
}

/// What a finished repository create reports, as `dg repo create` does: its id, `dash://` remote
/// and web page (an organization's repositories are public).
pub(crate) fn created_json(
    network: &forge_core::network::Network,
    owner: &str,
    name: &str,
    id: &str,
) -> Value {
    json!({
        "repoId": id,
        "ownerId": owner,
        "name": name,
        "remoteUrl": format!("dash://{owner}/{name}"),
        "webUrl": forge_core::user_error::repo_link(
            network,
            owner,
            name,
            forge_core::rules::v2::Visibility::Public,
        ),
    })
}

/// The human lines of [`created_json`].
fn created_lines(created: &Value) -> Vec<String> {
    [("remote", "remoteUrl"), ("web", "webUrl")]
        .into_iter()
        .filter_map(|(label, key)| {
            let url = created.get(key)?.as_str()?;
            Some(format!("  {:<8}{}", format!("{label}:"), line(url)))
        })
        .collect()
}

/// Merge what a finished request made (see [`created_repo`]) into `value`, and return the lines
/// that say so.
fn report_created(
    ctx: &Ctx,
    org: &Org,
    req: &Request,
    forge: &forge_core::network::ForgeIds,
    value: &mut Value,
) -> Vec<String> {
    let Some((owner, name, id)) = created_repo(org, req, forge) else {
        return Vec::new();
    };
    let created = created_json(ctx.network(), &owner, &name, &id);
    if let (Some(v), Some(c)) = (value.as_object_mut(), created.as_object()) {
        v.extend(c.clone());
    }
    created_lines(&created)
}

enum Kind {
    RunnerAdd,
    RunnerRemove,
    Other,
}

/// An owner action an organization's members sign.
pub enum Action<'a> {
    RepoCreate(&'a forge_core::create::CreateRepoOpts),
    Grant(&'a forge_core::scope::RepoRef, &'a str, &'a str, Role),
    Revoke(&'a forge_core::scope::RepoRef, &'a str, &'a str, Role),
    RunnerAdd(&'a forge_core::scope::RepoRef, &'a str, &'a str),
    RunnerRemove(&'a forge_core::scope::RepoRef, &'a str, &'a str),
    Profile(&'a forge_core::rules::profile::ProfileFields),
    Publish,
}

/// Build `action` as the organization `record`'s writes and post them as a request signed with
/// this member's share. `label` names what it acts on; `extra` is merged into the JSON result.
#[allow(clippy::too_many_lines)] // one arm per owner action
pub async fn request_action(
    ctx: &Ctx,
    client: &PlatformClient,
    record: OrgRecord,
    phrase: &PhraseArgs,
    label: &str,
    action: Action<'_>,
    mut extra: Value,
) -> Result<()> {
    use core_org::actions;
    let (seed, keys) = unlock_for(ctx, client, phrase, &record).await?;
    let mut org = load(ctx, client, record).await?;
    let identity = org.bind(client).await?;
    let member = Member::of(ctx, client).await?;
    let writer = forge_core::platform::org::OrgWriter::new(client, &identity, org.key_id)?;
    let mut nonces = actions::Nonces::new(&writer, org.held_nonces(client).await?);
    let owner = actions::Owner {
        client,
        org: &identity,
        writer: &writer,
        label,
    };
    let action_kind = match action {
        Action::RunnerAdd(..) => Kind::RunnerAdd,
        Action::RunnerRemove(..) => Kind::RunnerRemove,
        _ => Kind::Other,
    };
    let planned = match action {
        Action::RepoCreate(opts) => {
            let p = actions::repo_create(&owner, &mut nonces, opts).await?;
            extra["repoId"] = json!(p.writes[0].document_id);
            p
        }
        Action::Grant(repo, who, name, role) => {
            actions::grant(&owner, &mut nonces, repo, who, name, role).await?
        }
        Action::Revoke(repo, who, name, role) => {
            actions::revoke(&owner, &mut nonces, repo, who, name, role).await?
        }
        Action::RunnerAdd(repo, who, name) => {
            actions::runner_add(&owner, &mut nonces, repo, who, name).await?
        }
        Action::RunnerRemove(repo, who, name) => {
            actions::runner_remove(&owner, &mut nonces, repo, who, name).await?
        }
        Action::Profile(fields) => actions::profile_set(&owner, &mut nonces, fields).await?,
        Action::Publish => {
            let roster = org
                .ceremony()
                .and_then(|c| core_org::transport::Roster::of_ceremony(c, Some(&org.record.relay)))
                .ok_or_else(|| anyhow::anyhow!("{} has no key ceremony to publish", line(label)))?;
            actions::publish(&owner, &mut nonces, &org_contract(ctx)?, &roster).await?
        }
    };
    if planned.writes.is_empty() {
        let status = match action_kind {
            Kind::RunnerAdd => "exists",
            Kind::RunnerRemove => "not_a_runner",
            Kind::Other => "unchanged",
        };
        extra["status"] = json!(status);
        extra["org"] = json!(org.record.label);
        ctx.emit(extra, || {
            println!(
                "Nothing to ask {}: {}.",
                line(label),
                match status {
                    "exists" => "that runner is already enrolled",
                    "not_a_runner" => "that identity is not a runner",
                    _ => "it is already that way",
                }
            );
        });
        return Ok(());
    }
    let forge = ctx.target.require_v2()?.clone();
    let problems = org.review_writes(client, &forge, &planned.writes).await?;
    if !problems.is_empty() {
        return Err(
            UserError::new(codes::ORG_REFUSED, request::refused_text(&problems))
                .note("checked before posting: nothing was written")
                .into(),
        );
    }
    if org.quorum().0 == 1 {
        let creator = matches!(action_kind, Kind::Other)
            .then(|| {
                extra
                    .get("repoId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .flatten();
        return act_alone(
            ctx,
            client,
            &mut org,
            &member,
            (&seed, &keys),
            (&owner, &mut nonces),
            planned,
            creator,
            extra,
        )
        .await;
    }
    let engine = member.engine(client)?;
    post_request(ctx, client, &engine, &mut org, &seed, &keys, planned, extra).await
}

/// A 1-of-1 organization's owner action (§12.5 "1 of 1 actions"): signed and broadcast at once,
/// no request. A new repository (`new_repo`) also gives its creator Maintain access: their
/// `consent`, then the organization's `maintainer` grant, so they push with their own identity.
#[allow(clippy::too_many_arguments)]
async fn act_alone(
    ctx: &Ctx,
    client: &PlatformClient,
    org: &mut Org,
    member: &Member,
    (seed, keys): (&Seed, &MemberKeys),
    (owner, nonces): (
        &core_org::actions::Owner<'_>,
        &mut core_org::actions::Nonces<'_>,
    ),
    planned: core_org::actions::Planned,
    new_repo: Option<String>,
    mut extra: Value,
) -> Result<()> {
    use forge_core::org::grow_session::sign_and_broadcast;
    if !ctx.json {
        eprintln!("This makes {} (1 of 1):", line(&org.record.label));
        for (i, d) in org
            .describe_writes(client, &planned.writes)
            .await
            .iter()
            .enumerate()
        {
            eprintln!("  {}. {}", i + 1, line(d));
        }
    }
    cost::show(
        ctx,
        &cost::Quote::alone(&planned.writes, new_repo.is_some()),
    );
    ctx.confirm_or_cancel(&format!(
        "{}? You are its only signer, so it happens now; the organization pays.",
        line(&planned.title)
    ))?;
    let shares = org.my_share(seed, keys)?;
    let share = *shares.get(&org.slot).ok_or_else(|| {
        anyhow::anyhow!("your share of {}'s key is missing", line(&org.record.label))
    })?;
    for w in &planned.writes {
        sign_and_broadcast(client, w, &share).await?;
    }
    let mut maintainer = false;
    let mut made = Vec::new();
    if let Some(repo_id) = new_repo {
        let mut handle = None;
        for _ in 0..10 {
            if let Ok(h) = forge_core::resolve::resolve_id(client, &repo_id).await {
                handle = Some(h);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
        let handle =
            handle.ok_or_else(|| anyhow::anyhow!("the new repository is not readable yet"))?;
        let me = member.identity.id();
        forge_core::members::ConsentService::new(client, &member.identity, &member.bridge)
            .accept(&handle)
            .await?;
        let name = core_org::session::first_name(client, &me).await;
        let grant =
            core_org::actions::grant(owner, nonces, &handle, &me, &name, Role::Maintainer).await?;
        for w in &grant.writes {
            sign_and_broadcast(client, w, &share).await?;
        }
        maintainer = true;
        let created = created_json(ctx.network(), handle.owner_id(), handle.name(), &repo_id);
        made = created_lines(&created);
        if let (Some(v), Some(c)) = (extra.as_object_mut(), created.as_object()) {
            v.extend(c.clone());
        }
    }
    extra["status"] = json!("done");
    extra["org"] = json!(org.record.label);
    extra["maintainer"] = json!(maintainer);
    ctx.emit(extra, || {
        println!("Done: {}.", line(&planned.title));
        for l in &made {
            println!("{l}");
        }
        if maintainer {
            println!("You maintain it, so you push with your own identity.");
        }
    });
    Ok(())
}

/// The organization `which` (its identity id or name), connected here or found through the
/// signed-in identity.
pub async fn connected_named(ctx: &Ctx, client: &PlatformClient, which: &str) -> Result<OrgRecord> {
    pick(&known(ctx, client).await, which)
        .cloned()
        .ok_or_else(|| not_connected(which))
}

async fn publish(ctx: &Ctx, which: &str, phrase: &PhraseArgs) -> Result<()> {
    let client = ctx.connect().await?;
    ctx.know_identity()?;
    let record = connected_named(ctx, &client, which).await?;
    let label = record.label.clone();
    request_action(
        ctx,
        &client,
        record,
        phrase,
        &label,
        Action::Publish,
        json!({}),
    )
    .await
}

/// The organization that owns `handle`, connected here or found through the signed-in identity,
/// or `None` when a person owns it. An organization's repository this computer can't sign for is
/// refused (the members must `what`), so no personal write is offered for it.
pub async fn owning_org(
    ctx: &Ctx,
    client: &PlatformClient,
    handle: &forge_core::scope::RepoRef,
    what: &str,
) -> Result<Option<OrgRecord>> {
    if !core_org::enabled(ctx.network()) || ctx.identity_id().as_deref() == Some(handle.owner_id())
    {
        return Ok(None);
    }
    let owns = |r: &OrgRecord| r.org_id == handle.owner_id();
    if let Some(record) = connected(ctx).into_iter().find(owns) {
        return Ok(Some(record));
    }
    let Some(refusal) = org_owner_refusal(client, handle, what).await else {
        return Ok(None);
    };
    ctx.know_identity()?;
    known(ctx, client)
        .await
        .into_iter()
        .find(owns)
        .map(Some)
        .ok_or(refusal)
}

/// Why `owner` cannot be used as an organization owner: this computer can't sign for it.
async fn owner_refusal(client: &PlatformClient, owner: &str) -> anyhow::Error {
    let multisig = client
        .fetch_identity(owner)
        .await
        .is_ok_and(|i| core_org::owner::all_bls_auth_keys(&i.public_keys()));
    if multisig {
        UserError::new(
            codes::NOT_FOUND,
            format!("{owner} is an organization this identity can't sign for here"),
        )
        .fix(MEMBER_FIX)
        .into()
    } else {
        UserError::new(
            codes::USAGE,
            format!("{owner} is not an organization: --owner names an organization you connected"),
        )
        .fix("`dg org list` lists them; leave out --owner to create the repository as yourself")
        .into()
    }
}

/// `dg repo create --owner <org>`: a request for the repository, its owner's maintainer document
/// and its first config.
pub async fn request_repo_create(
    ctx: &Ctx,
    owner: &str,
    args: &crate::RepoCreateArgs,
) -> Result<()> {
    require_enabled(ctx)?;
    let o = &args.opts;
    if args.push {
        return Err(crate::errors::usage(
            "--push can't be used with --owner: the repository exists once enough members sign the request",
        ));
    }
    if o.remote.is_some() {
        return Err(crate::errors::usage(
            "--remote only applies with --push, which can't be used with --owner",
        ));
    }
    if o.replicas.is_some() && o.storage.is_none() {
        return Err(crate::errors::usage(
            "--replicas needs --storage with --owner: name the profiles the repository advertises",
        ));
    }
    if o.private {
        return Err(UserError::new(
            codes::PRIVATE_UNSUPPORTED,
            "an organization's repositories are public for now",
        )
        .into());
    }
    let storage = crate::publish::owner_storage(o)?;
    let client = ctx.connect().await?;
    ctx.know_identity()?;
    let orgs = known(ctx, &client).await;
    let Some(record) = pick(&orgs, owner).cloned() else {
        return Err(owner_refusal(&client, owner).await);
    };
    let name = match &args.name {
        Some(n) => n.clone(),
        None => std::env::current_dir()
            .ok()
            .and_then(|d| d.file_name().map(|n| n.to_string_lossy().into_owned()))
            .ok_or_else(|| {
                crate::errors::usage("name the repository: `dg repo create <name> --owner <org>`")
            })?,
    };
    let opts = forge_core::create::CreateRepoOpts {
        display_name: o.display_name.clone(),
        description: o.description.clone(),
        default_branch: o.default_branch.clone().unwrap_or_else(|| "main".into()),
        protect: !o.no_protect,
        backend_mode: storage.as_ref().map_or(0, crate::publish::Storage::mode),
        backend_uris: storage
            .as_ref()
            .map(crate::publish::Storage::uris)
            .unwrap_or_default(),
        ..forge_core::create::CreateRepoOpts::public(name)
    };
    let label = record.label.clone();
    let mut extra =
        json!({ "ownerId": record.org_id, "name": forge_core::resolve::repo_slug(&opts.name)? });
    if let Some(storage) = &storage {
        extra["storage"] = storage.json();
    }
    request_action(
        ctx,
        &client,
        record,
        &args.phrase,
        &label,
        Action::RepoCreate(&opts),
        extra,
    )
    .await
}

/// `dg collab add|remove` on a repository an organization owns: a request instead of a write.
/// `None` when a person owns the repository.
pub async fn route_member_change(
    ctx: &Ctx,
    repo: &str,
    member: &str,
    role: Role,
    add: bool,
    phrase: &PhraseArgs,
) -> Result<Option<()>> {
    if !core_org::enabled(ctx.network()) {
        return Ok(None);
    }
    let client = ctx.connect().await?;
    let repo_ref = crate::common::RepoRef::parse(repo)?;
    let me = ctx.identity_id();
    let Ok(handle) = crate::common::resolve_viewing(&client, None, me.as_deref(), &repo_ref).await
    else {
        return Ok(None);
    };
    let Some(record) = owning_org(ctx, &client, &handle, ACCESS_REQUEST).await? else {
        return Ok(None);
    };
    let member = crate::common::resolve_identity(&client, member, "member").await?;
    let member_name = forge_core::org::session::first_name(&client, &member).await;
    let label = format!("{}/{}", record.label, handle.name());
    let extra = json!({ "member": member, "role": role.as_str(), "repo": label });
    let action = if add {
        Action::Grant(&handle, &member, &member_name, role)
    } else {
        Action::Revoke(&handle, &member, &member_name, role)
    };
    request_action(ctx, &client, record, phrase, &label, action, extra).await?;
    Ok(Some(()))
}

/// What an organization's members must do to change who has access to its repository.
pub const ACCESS_REQUEST: &str = "sign a request to change who has access";

/// How a member gets to sign for an organization this computer can't sign for yet.
const MEMBER_FIX: &str = "if you are one of its members, sign in with the identity you joined it with, or run `dg org connect <group id>`; then run this command again";

/// The refusal a maintainer gets for an owner action on an organization's repository they
/// cannot sign for, or `None` when the owner is not an organization (an owner that can't be read
/// is refused too).
pub async fn org_owner_refusal(
    client: &PlatformClient,
    handle: &forge_core::scope::RepoRef,
    what: &str,
) -> Option<anyhow::Error> {
    if !core_org::enabled(client.network()) {
        return None;
    }
    let forge = client.target().require_v2().ok()?;
    let kind = match core_org::owner::owner_kind(client, forge, handle.owner_id()).await {
        Ok(kind) => kind,
        Err(e) => {
            return Some(
                anyhow::Error::from(e)
                    .context(format!("couldn't check who owns {}", handle.display())),
            )
        }
    };
    let owner = match kind {
        OwnerKind::Person => return None,
        OwnerKind::Org { threshold, size } => format!("an organization ({threshold} of {size})"),
        OwnerKind::Multisig => "a multisig identity".to_string(),
    };
    Some(
        UserError::new(
            codes::NOT_A_WRITER,
            format!(
                "{} is owned by {owner}: its members must {what}",
                handle.display()
            ),
        )
        .fix(MEMBER_FIX)
        .into(),
    )
}

/// The `dg auth status` line: how many requests wait for this member's signature, or `None`
/// when no organization is connected (nothing is read then).
pub async fn waiting_count(ctx: &Ctx) -> Option<usize> {
    if !core_org::enabled(ctx.network()) {
        return None;
    }
    let forge = ctx.target.require_v2().ok()?.clone();
    let local = connected(ctx);
    if local.is_empty() && (ctx.identity_id().is_none() || org_contract(ctx).is_err()) {
        return None;
    }
    let client = tokio::time::timeout(std::time::Duration::from_secs(8), ctx.connect())
        .await
        .ok()
        .and_then(Result::ok)?;
    let orgs = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        known_all(ctx, &client, false),
    )
    .await
    .map_or(local, |k| k.orgs);
    if orgs.is_empty() {
        return None;
    }
    let mut n = 0;
    for record in orgs {
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            load_unnamed(ctx, &client, record),
        );
        if let Ok(Ok(org)) = read.await {
            n += org.waiting(&forge).len();
        }
    }
    Some(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use forge_core::org::local::visible;

    fn record(network: &str, id: &str, label: &str) -> OrgRecord {
        OrgRecord {
            network: network.into(),
            org_id: id.into(),
            room: "t_000102030405060708090a0b0c0d0e0f".into(),
            relay: core_org::DEFAULT_RELAY.into(),
            auth_pub: "e40009bfc871bc5cb5f02fd1d71e13cbed2457d661bbad2920ff07add85402bb".into(),
            label: label.into(),
            threshold: 2,
            members: Vec::new(),
            dismissed: Vec::new(),
            via: None,
        }
    }

    /// `dg org list` shows the counts Platform gave now; when that read failed, the last ones
    /// seen here, marked.
    #[test]
    fn an_org_line_marks_counts_it_could_not_read_now() {
        let mut r = record("testnet", "Org1", "Rewalk 1206");
        r.members = (1..=2)
            .map(|index| core_org::MemberRecord {
                index,
                name: format!("member {index}"),
                auth_pub: format!("{index:064}"),
            })
            .collect();
        assert_eq!(org_line(&r, false), "Rewalk 1206  2 of 2  Org1");
        assert_eq!(
            org_line(&r, true),
            "Rewalk 1206  2 of 2 (may be out of date)  Org1"
        );
    }

    #[test]
    fn request_url_opens_the_request_on_the_networks_web_app() {
        use forge_core::network::Network;
        assert_eq!(
            request_url(&Network::Testnet, "Org1", "0a1b2c3d").as_deref(),
            Some("https://testnet-forge.dashhq.org/org/?id=Org1&request=0a1b2c3d")
        );
        assert_eq!(
            request_url(&Network::Mainnet, "Org1", "0a1b").as_deref(),
            Some("https://forge.dashhq.org/org/?id=Org1&request=0a1b")
        );
        assert_eq!(
            request_url(&Network::from_key("devnet-sakura"), "Org1", "0a1b"),
            None
        );
    }

    /// A finished repository create says where the repository is, as `dg repo create` does.
    #[test]
    fn a_created_repository_reports_its_remote_and_web_page() {
        use forge_core::network::Network;
        let c = created_json(&Network::Testnet, "Org1", "orgrepo", "Repo1");
        assert_eq!(c["repoId"], "Repo1");
        assert_eq!(c["remoteUrl"], "dash://Org1/orgrepo");
        let web = c["webUrl"].as_str().unwrap();
        assert!(
            web.starts_with("https://testnet-forge.dashhq.org/"),
            "{web}"
        );
        assert_eq!(
            created_lines(&c),
            vec![
                "  remote: dash://Org1/orgrepo".to_string(),
                format!("  web:    {web}"),
            ]
        );
    }

    #[test]
    fn a_signed_request_not_all_on_platform_says_to_finish_it() {
        assert_eq!(
            finish_hint("r1"),
            "Every signature is in, but the request is not on Platform yet. Once the problem below is fixed, put it there: dg org finish r1"
        );
    }

    #[test]
    fn no_key_home_says_to_turn_on_settings_sync() {
        use crate::sync::SyncState;
        let e = grow::no_key_home(&SyncState::Off, "testnet");
        assert_eq!(e.code, codes::USAGE);
        assert!(e.message.starts_with("settings sync is off"), "{e:?}");
        assert_eq!(
            e.fix[0],
            "turn on settings sync, then run this command again: `dg storage sync add-key`"
        );
        assert!(!e.fix.join(" ").contains("24-word"), "{e:?}");
        // Only a sync that is off is turned on with add-key.
        let locked = grow::no_key_home(&SyncState::Locked, "testnet");
        assert!(
            locked.fix[0].contains("DASH_FORGE_PASSPHRASE"),
            "{locked:?}"
        );
        let none = grow::no_key_home(&SyncState::Unavailable, "devnet-sakura");
        assert!(none
            .message
            .starts_with("devnet-sakura has no settings sync"));
        for e in [locked, none] {
            assert!(!e.fix.join(" ").contains("add-key"), "{e:?}");
            assert_eq!(e.code, codes::USAGE);
        }
    }

    #[test]
    fn the_invite_says_to_turn_on_sync_before_joining() {
        assert_eq!(
            grow::invite_lines("bob", "Org1", "c0ffee"),
            [
                "Send this to bob:".to_string(),
                "  Turn on settings sync first, if it is off: dg storage sync add-key".into(),
                "  Then join: dg org join Org1 c0ffee".into(),
            ]
        );
    }

    #[test]
    fn phrase_file_help_names_the_organization_key_as_forge_shows_it() {
        use clap::CommandFactory;
        let mut cmd = crate::Cli::command();
        let join = cmd
            .find_subcommand_mut("org")
            .and_then(|o| o.find_subcommand_mut("join"))
            .expect("dg org join");
        let help = join
            .get_arguments()
            .find(|a| a.get_id() == "phrase_file")
            .and_then(|a| a.get_help())
            .expect("--phrase-file help")
            .to_string();
        assert!(help.contains("organization key"), "{help}");
        assert!(help.contains("Back up your organization key"), "{help}");
        assert!(!help.contains("organization recovery phrase"), "{help}");
    }

    #[test]
    fn no_organizations_points_to_create_first_then_connect() {
        assert!(NO_ORGS[0].contains("`dg org create <name>`"));
        assert!(NO_ORGS[1].contains("`dg org connect <group id>`"));
    }

    #[test]
    fn everyone_who_declined_is_on_one_line() {
        assert_eq!(declined_line(&[]), None);
        let declined = [
            ("alice".to_string(), String::new()),
            ("bob".to_string(), "not yet".to_string()),
        ];
        assert_eq!(
            declined_line(&declined).as_deref(),
            Some("Declined by: alice, bob (not yet)")
        );
    }

    #[test]
    fn every_refused_request_gets_its_own_dismiss_line() {
        use RequestStatus::{Collecting, Invalid, Ready};
        assert_eq!(
            next_steps(&[("a", Invalid, false), ("b", Invalid, false)]),
            vec![
                "Hide it on this computer: dg org dismiss a",
                "Hide it on this computer: dg org dismiss b"
            ]
        );
        assert_eq!(
            next_steps(&[
                ("a", Invalid, false),
                ("c", Collecting, true),
                ("d", Ready, false)
            ]),
            vec![
                "Review and sign: dg org show c, then dg org sign c",
                "Hide it on this computer: dg org dismiss a"
            ]
        );
        assert_eq!(
            next_steps(&[("c", Collecting, false), ("d", Ready, false)]),
            vec!["Put it on Platform: dg org finish d"]
        );
        assert!(next_steps(&[("c", Collecting, false)]).is_empty());
    }

    #[test]
    fn an_older_record_reads_and_the_ceremony_is_kept_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("orgs.json");
        std::fs::write(&path, r#"[{"network":"testnet","orgId":"A","room":"t_000102030405060708090a0b0c0d0e0f","relay":"https://multisig.dashhq.org","authPub":"e4","label":"acme","threshold":2,"members":[]}]"#).unwrap();
        let back = load_all_from(&path).unwrap();
        assert!(back[0].dismissed.is_empty());
        let r = record("testnet", "A", "acme");
        assert!(load_ceremony_in(dir.path(), &r).is_empty());
        save_ceremony_in(dir.path(), &r, &[json!({ "type": "hello" })]).unwrap();
        assert_eq!(
            load_ceremony_in(dir.path(), &r),
            vec![json!({ "type": "hello" })]
        );
        assert!(ceremony_path_in(dir.path(), &r).ends_with("org-ceremonies/testnet-A.json"));
    }

    #[test]
    fn the_record_keeps_public_values_and_replaces_by_network_and_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("orgs.json");
        assert!(load_all_from(&path).unwrap().is_empty());
        let a = record("testnet", "A", "acme");
        save_all_to(&path, &[a.clone(), record("devnet-x", "A", "acme")]).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"orgId\": \"A\"") && text.contains("\"authPub\""));
        assert!(!text.to_lowercase().contains("phrase"));
        let back = load_all_from(&path).unwrap();
        assert_eq!(back.len(), 2);
        let testnet = visible(back, "testnet", None);
        assert_eq!(pick(&testnet, "ACME"), Some(&a));
        assert_eq!(pick(&testnet, "A"), Some(&a));
        assert_eq!(pick(&testnet, "nope"), None);
        let spaced = [record("testnet", "S", " Acme Corp ")];
        assert_eq!(
            pick(&spaced, "acme corp").map(|r| r.org_id.as_str()),
            Some("S")
        );
    }

    #[test]
    fn found_organizations_stay_with_their_identity_and_labels_must_be_unique() {
        let mine = OrgRecord {
            via: Some("ME".into()),
            ..record("testnet", "A", "acme")
        };
        let theirs = OrgRecord {
            via: Some("OTHER".into()),
            ..record("testnet", "B", "beta")
        };
        let connected = record("testnet", "A", "acme");
        let all = vec![mine.clone(), theirs, connected.clone()];
        assert_eq!(visible(all.clone(), "testnet", Some("ME")), vec![connected]);
        assert_eq!(
            visible(vec![mine.clone()], "testnet", Some("ME")),
            vec![mine.clone()]
        );
        assert!(visible(all, "testnet", None)
            .iter()
            .all(|r| r.org_id == "A"));
        let twins = vec![
            record("testnet", "A", "acme"),
            record("testnet", "B", "ACME"),
        ];
        assert_eq!(pick(&twins, "acme"), None);
        assert_eq!(pick(&twins, "B").map(|r| r.org_id.as_str()), Some("B"));
    }

    #[test]
    fn found_organizations_join_the_connected_ones() {
        let local = vec![record("testnet", "A", "acme")];
        let found = vec![
            (
                "A".to_string(),
                Found::Record(record("testnet", "A", "other name")),
            ),
            (
                "B".to_string(),
                Found::Record(record("testnet", "B", "beta")),
            ),
            ("C".to_string(), Found::NotInKey),
            ("C".to_string(), Found::NotInKey),
            ("D".to_string(), Found::NotInKey),
            (
                "D".to_string(),
                Found::Record(record("testnet", "D", "delta")),
            ),
            (
                "E".to_string(),
                Found::Failed {
                    reason: "timed out".into(),
                },
            ),
        ];
        let k = merge_found(local.clone(), "ME", found);
        let ids: Vec<(&str, Option<&str>)> = k
            .orgs
            .iter()
            .map(|r| (r.org_id.as_str(), r.via.as_deref()))
            .collect();
        assert_eq!(ids, vec![("A", None), ("B", Some("ME")), ("D", Some("ME"))]);
        assert_eq!(
            k.orgs[0], local[0],
            "a connected record wins over a found one"
        );
        assert_eq!(k.stale, vec!["C".to_string()]);
        assert_eq!(
            k.problems,
            vec!["Couldn't read the organization E on Platform: timed out".to_string()]
        );

        let saved = k.orgs.clone();
        assert_eq!(visible(saved.clone(), "testnet", Some("ME")).len(), 3);
        let other: Vec<String> = visible(saved, "testnet", Some("OTHER"))
            .into_iter()
            .map(|r| r.org_id)
            .collect();
        assert_eq!(
            other,
            vec!["A".to_string()],
            "another identity sees only the connected one"
        );
    }

    fn membership(org: &str, auth: &str) -> core_org::session::Membership {
        core_org::session::Membership {
            org_id: org.into(),
            room: "t_000102030405060708090a0b0c0d0e0f".into(),
            auth_pub: auth.into(),
        }
    }

    #[test]
    fn a_membership_that_gave_no_record_is_not_looked_up_again_for_a_while() {
        let (a, b) = (membership("A", "k1"), membership("B", "k1"));
        let mut misses = Vec::new();
        note_miss(&mut misses, "testnet", "ME", &a, &Found::NotInKey, 1000);
        let failed = Found::Failed {
            reason: "timed out".into(),
        };
        note_miss(&mut misses, "testnet", "ME", &b, &failed, 1000);
        assert_eq!(misses.len(), 2);
        assert_eq!(
            fresh_miss(&misses, "testnet", "ME", &a, 1000 + MISS_TTL - 1),
            Some(Found::NotInKey)
        );
        assert_eq!(
            fresh_miss(&misses, "testnet", "ME", &a, 1000 + MISS_TTL),
            None
        );
        let Some(Found::Failed { reason }) = fresh_miss(&misses, "testnet", "ME", &b, 1120) else {
            panic!("a recent failure is remembered");
        };
        assert!(
            reason.starts_with("timed out (checked 2 min ago;") && reason.contains("--refresh")
        );
        assert_eq!(
            fresh_miss(&misses, "testnet", "ME", &b, 1000 + FAILED_TTL),
            None
        );
        assert_eq!(
            fresh_miss(&misses, "testnet", "OTHER", &a, 1001),
            None,
            "per identity"
        );
        assert_eq!(
            fresh_miss(&misses, "devnet-x", "ME", &a, 1001),
            None,
            "per network"
        );
        assert_eq!(
            fresh_miss(&misses, "testnet", "ME", &membership("A", "k2"), 1001),
            None,
            "a new member key is looked up"
        );
        let mut moved = a.clone();
        moved.room = "t_ffffffffffffffffffffffffffffffff".into();
        assert_eq!(
            fresh_miss(&misses, "testnet", "ME", &moved, 1001),
            None,
            "another room is looked up"
        );
        assert_eq!(
            fresh_miss(&misses, "testnet", "ME", &a, 999),
            None,
            "a time ahead of now is not believed"
        );
        let elsewhere = Found::NoCeremony {
            room: a.room.clone(),
            relay: core_org::DEFAULT_RELAY.into(),
        };
        note_miss(&mut misses, "testnet", "ME", &moved, &elsewhere, 1200);
        assert_eq!(misses.len(), 3);
        let back: Vec<Miss> =
            serde_json::from_slice(&serde_json::to_vec(&misses).unwrap()).unwrap();
        assert_eq!(back, misses);
        note_miss(
            &mut misses,
            "testnet",
            "ME",
            &a,
            &Found::Record(record("testnet", "A", "acme")),
            1500,
        );
        assert_eq!(
            misses.iter().map(|x| x.room.as_str()).collect::<Vec<_>>(),
            vec!["t_ffffffffffffffffffffffffffffffff"],
            "a found record and the expired failure leave the misses"
        );
    }

    #[test]
    fn an_organization_made_in_forge_names_no_relay_to_look_in() {
        let mut forge = record("testnet", "A", "acme");
        forge.relay = String::new();
        assert_eq!(relay_for(&[forge], "testnet", "A"), core_org::DEFAULT_RELAY);
    }

    #[test]
    fn a_group_on_another_relay_says_how_to_connect_it() {
        let mut other = record("testnet", "A", "acme");
        other.relay = "https://relay.example".into();
        other.via = Some("OTHER".into());
        assert_eq!(
            relay_for(&[other.clone()], "testnet", "A"),
            "https://relay.example"
        );
        assert_eq!(relay_for(&[other], "testnet", "B"), core_org::DEFAULT_RELAY);
        let k = merge_found(
            Vec::new(),
            "ME",
            vec![(
                "A".into(),
                Found::NoCeremony {
                    room: "t_000102030405060708090a0b0c0d0e0f".into(),
                    relay: core_org::DEFAULT_RELAY.into(),
                },
            )],
        );
        assert!(k.orgs.is_empty() && k.stale.is_empty());
        assert!(k.problems[0].contains(
            "connect it once with `dg org connect t_000102030405060708090a0b0c0d0e0f --relay <url>`"
        ));
    }

    #[test]
    fn a_failed_check_is_said_not_hidden() {
        let k = merge_found(
            Vec::new(),
            "ME",
            vec![(
                "A".into(),
                Found::Failed {
                    reason: "no route".into(),
                },
            )],
        );
        assert!(k.orgs.is_empty() && k.stale.is_empty());
        assert!(k.problems[0].starts_with("Couldn't read the organization A on Platform"));
    }
}
