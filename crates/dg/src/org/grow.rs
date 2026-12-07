//! `dg org create|add|threshold|join|continue|key backup` — organizations made and grown inside
//! Forge (docs/design/organizations.md §12). One member creates an organization alone as 1 of 1,
//! then invites members and raises the threshold; the identity, its repositories and their
//! history stay the same. Each command does what is due on Platform, then waits with one step line
//! until the change is done; stopping it loses nothing: `dg org continue` picks it up.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;

use forge_core::funding::{self, CoreEndpoints, Insight};
use forge_core::keystore::Secret;
use forge_core::org::grow_session::{self, Actor, OrgLog, Status};
use forge_core::org::{self as core_org, MemberKeys, MemberRecord, OrgRecord, Seed};
use forge_core::platform::identity::{identity_id_for, LockKey, LockProof, SignedAssetLock};
use forge_core::platform::PlatformClient;
use forge_core::user_error::{codes, UserError};
use forge_core::user_sync::org::Pointer;
use forge_core::user_sync::platform::PlatformUserStore;
use forge_core::user_sync::UserSync;

use super::{cost, line, org_contract, pick, remember, unlock, Member, PhraseArgs};
use crate::context::Ctx;

/// How long a command waits for the other members before it pauses.
const WAIT: Duration = Duration::from_mins(20);
/// How often it reads Platform again while it waits.
const POLL: Duration = Duration::from_secs(6);

/// Where the member phrase came from.
enum Source {
    /// The identity's synced `org` slot (§12.2).
    Synced,
    /// Typed (`--phrase-file`, DG_ORG_PHRASE or a prompt).
    Typed,
    /// New, for the synced slot, which [`keep_fresh`] writes once the member agreed to spend.
    Fresh(Secret),
}

/// The member phrase: the synced slot's when there is one, else a typed phrase (kept in the slot
/// when sync is on and it holds none), else, when `create`, a new one for the slot
/// ([`Source::Fresh`], written by [`keep_fresh`]).
async fn member_phrase(
    ctx: &Ctx,
    client: &PlatformClient,
    args: &PhraseArgs,
    create: bool,
) -> Result<(Seed, MemberKeys, Source)> {
    let typed =
        args.phrase_file.is_some() || std::env::var("DG_ORG_PHRASE").is_ok_and(|v| !v.is_empty());
    let sync = crate::sync::state(ctx);
    if let crate::sync::SyncState::On { key, contract } = &sync {
        let store = PlatformUserStore::open(client, contract, None).await?;
        if let Some(p) = UserSync::new(key, &store).org_phrase().await? {
            let seed = Seed::from_phrase(p.expose(), "")?;
            let keys = MemberKeys::derive(&seed);
            return Ok((seed, keys, Source::Synced));
        }
        if create && !typed {
            let p = forge_core::user_sync::org::new_phrase()?;
            let seed = Seed::from_phrase(p.expose(), "")?;
            let keys = MemberKeys::derive(&seed);
            return Ok((seed, keys, Source::Fresh(p)));
        }
    }
    if typed || ctx.stdin_tty && !create {
        let (seed, keys) = unlock(ctx, args)?;
        return Ok((seed, keys, Source::Typed));
    }
    Err(no_key_home(&sync, &ctx.network_label()).into())
}

/// Keep a [`Source::Fresh`] phrase in the synced slot (a write, so only after the member agreed
/// to spend). Returns the keys of the phrase the slot holds instead, when a concurrent writer kept
/// another first.
async fn keep_fresh(
    ctx: &Ctx,
    member: &Member,
    client: &PlatformClient,
    fresh: &Secret,
) -> Result<Option<(Seed, MemberKeys)>> {
    let crate::sync::SyncState::On { key, contract } = crate::sync::state(ctx) else {
        return Ok(None);
    };
    let writer = crate::sync::Writer::new(client, &member.bridge, &member.identity);
    let kept = writer
        .with_store(&contract, async |store| {
            Ok(UserSync::new(&key, store).keep_org_phrase(fresh).await?.0)
        })
        .await?;
    if kept.expose() == fresh.expose() {
        return Ok(None);
    }
    let seed = Seed::from_phrase(kept.expose(), "")?;
    let keys = MemberKeys::derive(&seed);
    Ok(Some((seed, keys)))
}

/// No organization key in synced settings (`sync` says why) and none typed: E201 with the one
/// step that gives it a place, for that state.
pub(super) fn no_key_home(sync: &crate::sync::SyncState, network: &str) -> UserError {
    use crate::sync::SyncState;
    const SAVED: &str = "already saved your organization key in a file (`dg org key backup` shows it where you have it)? pass it with --phrase-file <file>";
    let u = match sync {
        SyncState::Off => UserError::new(
            codes::USAGE,
            "settings sync is off: dg keeps your organization key in your synced settings",
        )
        .fix(format!(
            "turn on settings sync, then run this command again: {SYNC_ON}"
        ))
        .fix(SAVED),
        SyncState::Locked => UserError::new(
            codes::USAGE,
            "your synced settings are locked: their key is in a passphrase-sealed file",
        )
        .fix("set DASH_FORGE_PASSPHRASE, then run this command again")
        .fix(SAVED),
        SyncState::On { .. } => UserError::new(
            codes::USAGE,
            "your synced settings hold no organization key yet",
        )
        .fix("run this command in a terminal: it asks for your organization key")
        .fix(SAVED),
        SyncState::Unavailable => UserError::new(
            codes::USAGE,
            format!("{network} has no settings sync, so dg can't keep your organization key for you"),
        )
        .fix("pass your organization key with --phrase-file <file>: your saved key, or a new 24-word recovery phrase you write down and keep safe"),
    };
    u.cause("an organization key signs for you in every organization you're in")
}

/// The command that turns settings sync on (it asks for the recovery phrase once).
pub(super) const SYNC_ON: &str = "`dg storage sync add-key`";

/// What `dg org add` asks the member to send `who`: joining keeps the new organization key in
/// synced settings, so sync comes first ([`no_key_home`]).
pub(super) fn invite_lines(who: &str, org_id: &str, change: &str) -> [String; 3] {
    [
        format!("Send this to {who}:"),
        format!(
            "  Turn on settings sync first, if it is off: {}",
            SYNC_ON.trim_matches('`')
        ),
        format!("  Then join: dg org join {org_id} {change}"),
    ]
}

/// The synced member phrase's keys, when sync is on, the slot holds one and no phrase was typed.
pub(super) async fn synced_keys(
    ctx: &Ctx,
    client: &PlatformClient,
    args: &PhraseArgs,
) -> Option<(Seed, MemberKeys)> {
    let typed =
        args.phrase_file.is_some() || std::env::var("DG_ORG_PHRASE").is_ok_and(|v| !v.is_empty());
    let crate::sync::SyncState::On { key, contract } = crate::sync::state(ctx) else {
        return None;
    };
    if typed {
        return None;
    }
    let store = PlatformUserStore::open(client, &contract, None)
        .await
        .ok()?;
    let p = UserSync::new(&key, &store).org_phrase().await.ok()??;
    let seed = Seed::from_phrase(p.expose(), "").ok()?;
    let keys = MemberKeys::derive(&seed);
    Some((seed, keys))
}

/// The name a member's `hello` carries: its DPNS name, else its identity id.
async fn hello_name(client: &PlatformClient, me: &str) -> String {
    core_org::session::first_name(client, me).await
}

fn say(ctx: &Ctx, text: &str) {
    if !ctx.json {
        eprintln!("{text}");
    }
}

/// The creation journal (`org-create-<network>.json` beside `orgs.json`): public facts only.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    label: String,
    lock_index: u32,
    address: String,
    start_height: Option<u32>,
    started_at: u64,
    lock_txid: Option<String>,
    lock_raw: Option<String>,
    /// A chain-locked height that proves the lock, once known.
    lock_height: Option<u32>,
    org_id: Option<String>,
    /// The member key it was started with: a resume with another phrase is refused.
    #[serde(default)]
    auth_pub: Option<String>,
}

fn journal_path(network: &str) -> Result<PathBuf> {
    Ok(crate::config::config_dir()?.join(format!("org-create-{network}.json")))
}

fn read_journal(network: &str) -> Option<Journal> {
    std::fs::read(journal_path(network).ok()?)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
}

fn save_journal(network: &str, j: &Journal) -> Result<()> {
    super::write_atomic(&journal_path(network)?, &serde_json::to_vec_pretty(j)?)
}

fn clear_journal(network: &str) {
    if let Ok(p) = journal_path(network) {
        let _ = std::fs::remove_file(p);
    }
}

/// The deposit request: amount, QR, address, and on testnet the faucet that fills it in.
fn show_deposit(ctx: &Ctx, address: &str, duffs: u64) {
    if ctx.json {
        eprintln!(
            "{}",
            json!({ "event": "awaiting_deposit", "address": address, "amountDuffs": duffs })
        );
        return;
    }
    let dash = crate::auth::new::duffs_to_dash(duffs);
    eprintln!();
    eprintln!("Fund the organization: send {dash} DASH to this address from any Dash wallet.");
    eprintln!("{}", crate::auth::new::qr(address, duffs));
    eprintln!("  {address}");
    if let Some(hint) = crate::auth::new::faucet_hint(ctx.network(), address, duffs) {
        eprintln!("{hint}");
    }
    eprintln!();
}

/// `dg org create <name>`: a 1-of-1 organization (§12.5), journaled and resumable.
#[allow(clippy::too_many_lines)] // §12.5's steps in order
pub async fn create(ctx: &Ctx, name: &str, amount: f64, phrase: &PhraseArgs) -> Result<()> {
    let label = name.trim();
    if label.is_empty() || label.chars().count() > 120 {
        return Err(crate::errors::usage(
            "an organization's name is 1 to 120 characters",
        ));
    }
    let network = ctx.network_label();
    let mut j = match read_journal(&network) {
        Some(j) if j.label != label => {
            return Err(UserError::new(
                codes::USAGE,
                format!("creating {} is not finished", line(&j.label)),
            )
            .fix(format!(
                "finish it first: `dg org create \"{}\"`",
                line(&j.label)
            ))
            .into())
        }
        Some(j) => j,
        None => Journal {
            label: label.to_string(),
            ..Journal::default()
        },
    };
    let contract = org_contract(ctx)?;
    let deposit = match j.lock_txid {
        Some(_) => None,
        None => Some(crate::auth::new::deposit_duffs(amount)?),
    };
    cost::confirm(
        ctx,
        &cost::Quote::create(deposit),
        &format!("Create {}?", line(label)),
    )?;
    let client = ctx.connect().await?;
    let member = Member::of(ctx, &client).await?;
    let engine = member.engine(&client)?;
    let (mut seed, mut keys, source) = member_phrase(ctx, &client, phrase, true).await?;
    if let Source::Fresh(fresh) = &source {
        if let Some(kept) = keep_fresh(ctx, &member, &client, fresh).await? {
            (seed, keys) = kept;
        }
    }
    let me = member.identity.id();
    let forge = ctx.target.require_v2()?.clone();
    let actor = Actor {
        client: &client,
        engine: &engine,
        seed: &seed,
        keys: &keys,
        name: hello_name(&client, &me).await,
        forge: &forge,
    };
    match &j.auth_pub {
        Some(k) if *k != keys.auth_pub => {
            return Err(UserError::new(
                codes::KEY_MISMATCH,
                format!(
                    "creating {} was started with another organization key",
                    line(label)
                ),
            )
            .fix("run it again with the same phrase (or the same synced identity) as before")
            .into())
        }
        Some(_) => {}
        None => j.auth_pub = Some(keys.auth_pub.clone()),
    }
    if matches!(source, Source::Typed) {
        say(
            ctx,
            "Your organization key is the phrase you gave: keep it safe, it is not stored.",
        );
    }
    let lock_key = seed.registration_key(ctx.network(), j.lock_index)?;
    if j.address.is_empty() {
        j.address = lock_key.deposit_address();
        j.start_height = forge_core::funding::CoreChain::best_height(&client)
            .await
            .ok();
        j.started_at = forge_core::user_sync::now_ms();
        save_journal(&network, &j)?;
    }
    let proof = fund(ctx, &client, &lock_key, &mut j, amount).await?;
    let org_id = identity_id_for(&proof)?;
    j.org_id = Some(org_id.clone());
    save_journal(&network, &j)?;
    say(ctx, &format!("Organization id: {org_id}"));
    let mut log = OrgLog::read(
        &client,
        &contract,
        &org_id,
        &org_id,
        std::slice::from_ref(&me),
        Vec::new(),
    )
    .await?;
    let started = log
        .state
        .changes
        .values()
        .find(|c| c.author == keys.auth_pub && c.body.members == [me.clone()])
        .map(|c| c.body.change.clone());
    let change = if let Some(c) = started {
        c
    } else {
        say(ctx, "  making the organization's keys…");
        grow_session::start_change(&mut log, &actor, label, 1, vec![me.clone()], 0).await?
    };
    let mut status = grow_session::advance(&mut log, &actor, &change, false).await?;
    if status == Status::NeedsIdentity {
        say(ctx, "  registering the organization on Platform…");
        let cid = log.state.changes[&change].cid.clone().unwrap_or_default();
        grow_session::register_identity(&mut log, &actor, &cid, &proof, &lock_key).await?;
        status = grow_session::advance(&mut log, &actor, &change, false).await?;
    }
    if let Status::Failed(why) = status {
        return Err(UserError::new(codes::ORG_REFUSED, why).into());
    }
    let cid = log.state.changes[&change].cid.clone().unwrap_or_default();
    grow_session::first_profile(&log, &actor, &cid).await?;
    clear_journal(&network);
    let record = record_of(&log, &keys.auth_pub, label, None)
        .ok_or_else(|| anyhow::anyhow!("the new organization did not read back"))?;
    remember(&record)?;
    keep_pointer(ctx, &member, &client, &log, label).await;
    ctx.emit(
        json!({ "status": "created", "orgId": org_id, "label": label, "threshold": 1, "members": 1, "network": network }),
        || {
            println!("Created {} (1 of 1): {org_id}", line(label));
            println!("Next: `dg repo create <name> --owner \"{}\"`", line(label));
        },
    );
    Ok(())
}

/// Deposit → asset lock (journaled before broadcast) → proof. A lock the journal holds is reused.
async fn fund(
    ctx: &Ctx,
    client: &PlatformClient,
    key: &LockKey,
    j: &mut Journal,
    amount: f64,
) -> Result<LockProof> {
    let network = ctx.network_label();
    let resume = format!("dg org create \"{}\"", line(&j.label));
    let islock = crate::config::Config::load()?.islock_rpc;
    let endpoints = CoreEndpoints::for_network(ctx.network(), None)
        .with_islock_rpc(islock.as_deref())
        .map_err(|e| crate::errors::usage(format!("islock_rpc in config.toml: {e}")))?;
    let insight = Insight::new(&endpoints);
    if let (Some(txid), Some(h)) = (&j.lock_txid, j.lock_height) {
        return Ok(LockProof::Chain {
            txid: txid.clone(),
            height: h,
        });
    }
    let lock = if let (Some(txid), Some(raw)) = (&j.lock_txid, &j.lock_raw) {
        SignedAssetLock {
            raw: hex::decode(raw).context("the journal's asset lock is not hex")?,
            txid: txid.clone(),
            locked_duffs: 0,
        }
    } else {
        let want = crate::auth::new::deposit_duffs(amount)?;
        show_deposit(ctx, &j.address, want);
        let from = funding::watch_start(client, j.start_height, j.started_at).await?;
        let utxos = crate::auth::new::wait_for_deposit(
            ctx,
            client,
            &insight,
            &j.address,
            want * 9 / 10,
            from,
            &resume,
        )
        .await?;
        let lock = key.asset_lock(&utxos)?;
        j.lock_txid = Some(lock.txid.clone());
        j.lock_raw = Some(hex::encode(&lock.raw));
        save_journal(&network, j)?;
        say(
            ctx,
            &format!("  locking the deposit (asset lock {})", lock.txid),
        );
        lock
    };
    let proof =
        crate::auth::new::send_and_prove(ctx, client, &endpoints, &insight, &lock, &resume).await?;
    if let LockProof::Chain { height, .. } = &proof {
        j.lock_height = Some(*height);
        save_journal(&network, j)?;
    }
    Ok(proof)
}

/// The local record of the organization `log` reads, for member key `auth_pub`.
fn record_of(
    log: &OrgLog,
    auth_pub: &str,
    label: &str,
    old: Option<&OrgRecord>,
) -> Option<OrgRecord> {
    let c = log.current()?;
    Some(OrgRecord {
        network: log.network.clone(),
        org_id: log.org_id.clone(),
        room: log.room.clone(),
        relay: old.map(|r| r.relay.clone()).unwrap_or_default(),
        auth_pub: auth_pub.to_string(),
        label: label.to_string(),
        threshold: c.config.threshold,
        members: c
            .config
            .participants
            .iter()
            .map(|p| MemberRecord {
                index: p.index,
                name: p.name.clone(),
                auth_pub: p.auth_pub.clone(),
            })
            .collect(),
        dismissed: old.map(|r| r.dismissed.clone()).unwrap_or_default(),
        via: old.and_then(|r| r.via.clone()),
    })
}

/// Point the member's synced slot at the organization's current set (§12.2), when sync is on.
async fn keep_pointer(
    ctx: &Ctx,
    member: &Member,
    client: &PlatformClient,
    log: &OrgLog,
    label: &str,
) {
    let crate::sync::SyncState::On { key, contract } = crate::sync::state(ctx) else {
        return;
    };
    let Some(c) = log.current() else { return };
    let organizer = c
        .change
        .as_ref()
        .and_then(|id| log.state.changes.get(id))
        .map(|ch| ch.author_identity.clone())
        .unwrap_or_default();
    let pointer = Pointer {
        room: log.room.clone(),
        cid: c.cid.clone(),
        organizer,
        label: label.to_string(),
    };
    let writer = crate::sync::Writer::new(client, &member.bridge, &member.identity);
    let done = writer
        .with_store(&contract, async |store| {
            Ok(UserSync::new(&key, store)
                .set_org_pointer(&log.org_id, Some(&pointer))
                .await?)
        })
        .await;
    if let Err(e) = done {
        say(
            ctx,
            &format!("note: your other devices learn about it on their next read ({e:#})"),
        );
    }
}

/// Everything a growth command needs: the member, its phrase, the organization's logs.
struct Session {
    client: PlatformClient,
    member: Member,
    seed: Seed,
    keys: MemberKeys,
    /// A new member phrase not kept yet ([`Session::keep_phrase`]).
    fresh: Option<Secret>,
    record: Option<OrgRecord>,
    org_id: String,
    room: String,
    label: String,
    contract: String,
}

async fn open(ctx: &Ctx, which: &str, phrase: &PhraseArgs, create_phrase: bool) -> Result<Session> {
    let contract = org_contract(ctx)?;
    let client = ctx.connect().await?;
    ctx.know_identity()?;
    let member = Member::of(ctx, &client).await?;
    let record = pick(&super::known(ctx, &client).await, which).cloned();
    let (org_id, room, label) = match &record {
        Some(r) => (r.org_id.clone(), r.room.clone(), r.label.clone()),
        None if core_org::grow::is_identity_id(which) => {
            let label = core_org::session::first_name(&client, which).await;
            (which.to_string(), which.to_string(), label)
        }
        None => return Err(super::not_connected(which)),
    };
    let (seed, keys, source) = member_phrase(ctx, &client, phrase, create_phrase).await?;
    let fresh = match source {
        Source::Fresh(p) => Some(p),
        Source::Synced | Source::Typed => None,
    };
    Ok(Session {
        client,
        member,
        seed,
        keys,
        fresh,
        record,
        org_id,
        room,
        label,
        contract,
    })
}

impl Session {
    /// Keep a new member phrase in the synced slot, once the member agreed to spend.
    async fn keep_phrase(&mut self, ctx: &Ctx) -> Result<()> {
        if let Some(fresh) = self.fresh.take() {
            if let Some((seed, keys)) = keep_fresh(ctx, &self.member, &self.client, &fresh).await? {
                self.seed = seed;
                self.keys = keys;
            }
        }
        Ok(())
    }

    async fn log(&self, ctx: &Ctx) -> Result<OrgLog> {
        let relay = match (&self.record, crate::config::config_dir().ok()) {
            (Some(r), Some(dir)) => super::load_ceremony_in(&dir, r),
            _ => Vec::new(),
        };
        let mut log = OrgLog::read(
            &self.client,
            &self.contract,
            &self.org_id,
            &self.room,
            &[self.member.identity.id()],
            relay,
        )
        .await?;
        if log.current().is_none() && self.record.is_none() {
            // an organization made in multisig.dashhq.org names its room in its members' bindings
            let _ = ctx;
            log.refresh(&self.client).await?;
        }
        Ok(log)
    }
}

/// Wait on change `change` until it is done or [`WAIT`] passes, doing what is due each round
/// with one step line. `consent`: sign the key change by hand.
/// Whether this member agrees to change `ch`: asked (with what it does) when its answer is still
/// due, which is when it is named but has not said hello (its hello is its consent, §12.3) or is
/// a current signer the change removes (it signs by hand). `false`: nothing is due from it, or
/// it said yes already.
async fn consent(
    ctx: &Ctx,
    s: &Session,
    log: &OrgLog,
    ch: &core_org::grow::Change,
    quote: &cost::Quote,
) -> Result<bool> {
    let me = s.member.identity.id();
    let named = ch.body.members.contains(&me);
    let hello_said = log
        .state
        .forge_hellos
        .contains_key(&(ch.body.change.clone(), me.clone()));
    let current = log
        .current()
        .is_some_and(|c| c.config.index_of(&s.keys.auth_pub).is_some());
    let due = (named && !hello_said) || (!named && current && ch.author != s.keys.auth_pub);
    if !due {
        return Ok(false);
    }
    let mut signers = Vec::new();
    for m in &ch.body.members {
        let n = core_org::session::first_name(&s.client, m).await;
        signers.push(if *m == me { format!("{n} (you)") } else { n });
    }
    let (t, n) = (ch.body.threshold, ch.body.members.len());
    let author = log
        .identity_of(&ch.author)
        .cloned()
        .unwrap_or_else(|| ch.author.clone());
    let author = core_org::session::first_name(&s.client, &author).await;
    say(
        ctx,
        &format!(
            "{} asks to change {}'s signers to {t} of {n}: {}",
            line(&author),
            line(&ch.body.label),
            line(&signers.join(", "))
        ),
    );
    if !named {
        say(
            ctx,
            "You are not among the new signers: once this lands you no longer sign for it.",
        );
    }
    let question = if named
        && log
            .current()
            .is_none_or(|c| c.config.index_of(&s.keys.auth_pub).is_none())
    {
        format!(
            "Join {} as one of {n} signers ({t} needed)?",
            line(&ch.body.label)
        )
    } else {
        format!("Approve this change to {t} of {n}?")
    };
    cost::show(ctx, quote);
    ctx.confirm_or_cancel(&question)?;
    Ok(true)
}

/// Say what taking part in change `ch` costs, then ask for consent when it is due ([`consent`]),
/// and on mainnet ask before going on when it was not.
async fn agree(ctx: &Ctx, s: &Session, log: &OrgLog, ch: &core_org::grow::Change) -> Result<bool> {
    let quote = cost::Quote::change(ch.body.members.len());
    let yes = consent(ctx, s, log, ch, &quote).await?;
    if !yes {
        cost::confirm(
            ctx,
            &quote,
            &format!(
                "Go on with the change of {}'s signers?",
                line(&ch.body.label)
            ),
        )?;
    }
    Ok(yes)
}

async fn drive(
    ctx: &Ctx,
    s: &Session,
    log: &mut OrgLog,
    change: &str,
    consent: bool,
) -> Result<Status> {
    let engine = s.member.engine(&s.client)?;
    let forge = ctx.target.require_v2()?.clone();
    let me = s.member.identity.id();
    let actor = Actor {
        client: &s.client,
        engine: &engine,
        seed: &s.seed,
        keys: &s.keys,
        name: hello_name(&s.client, &me).await,
        forge: &forge,
    };
    let mut driver = Driver {
        ctx,
        client: &s.client,
        log,
        actor: &actor,
        change,
        consent,
        start: Instant::now(),
        last: String::new(),
        auth_pub: &s.keys.auth_pub,
        me: &me,
    };
    let (status, by_another) = finish(&mut driver).await?;
    if by_another {
        say(
            ctx,
            "  done: another member finished this change at the same moment",
        );
    } else if let Status::Failed(_) = &status {
        say(ctx, &format!("  {}", step_line(&s.client, &status).await));
    }
    Ok(status)
}

/// What [`finish`] drives: rounds of the change, and a proved re-read after one stopped.
trait Finish {
    /// Do what is due round after round until the change is done, stopped, waits on this member,
    /// or [`WAIT`] passes.
    async fn rounds(&mut self) -> Result<Status>;
    /// Read the organization again: whether the change's new key set is on its identity, with
    /// this member in it when the change names it.
    async fn landed(&mut self) -> Result<bool>;
}

struct Driver<'a, 'b> {
    ctx: &'a Ctx,
    client: &'a PlatformClient,
    log: &'a mut OrgLog,
    actor: &'a Actor<'b>,
    change: &'a str,
    consent: bool,
    start: Instant,
    last: String,
    auth_pub: &'a str,
    me: &'a str,
}

impl Finish for Driver<'_, '_> {
    async fn rounds(&mut self) -> Result<Status> {
        loop {
            let status =
                grow_session::advance(self.log, self.actor, self.change, self.consent).await?;
            if matches!(status, Status::Failed(_)) {
                return Ok(status);
            }
            let text = step_line(self.client, &status).await;
            if text != self.last {
                say(self.ctx, &format!("  {text}"));
                self.last = text;
            }
            if status.finished()
                || matches!(status, Status::SignByHand(_) | Status::NeedsConsent)
                || self.start.elapsed() > WAIT
            {
                return Ok(status);
            }
            tokio::time::sleep(POLL).await;
            self.log.refresh(self.client).await?;
        }
    }

    async fn landed(&mut self) -> Result<bool> {
        self.log.refresh(self.client).await?;
        let Some(ch) = self.log.state.changes.get(self.change) else {
            return Ok(false);
        };
        let Some(next) = ch
            .cid
            .as_ref()
            .and_then(|cid| self.log.state.ceremonies.get(cid))
        else {
            return Ok(false);
        };
        let named = ch.body.members.iter().any(|m| m == self.me);
        Ok(self.log.holds(next) && (!named || next.config.index_of(self.auth_pub).is_some()))
    }
}

/// Two members can finish the same key change at once (both sign and broadcast it): the later one
/// finds the identity's nonce spent and is refused (E613), or its broadcast fails, though the
/// change landed. On a refusal or error, read the organization again: when the change landed,
/// do the rounds once more (they finish what is left, as for a change this member landed) and
/// their outcome stands; otherwise the refusal or error does. `true`: a refusal turned out to be
/// another member finishing the change.
async fn finish(f: &mut impl Finish) -> Result<(Status, bool)> {
    let outcome = f.rounds().await;
    if !matches!(outcome, Ok(Status::Failed(_)) | Err(_)) || !f.landed().await.unwrap_or(false) {
        return outcome.map(|s| (s, false));
    }
    let again = f.rounds().await?;
    let by_another = again == Status::Done && matches!(outcome, Ok(Status::Failed(_)));
    Ok((again, by_another))
}

async fn step_line(client: &PlatformClient, status: &Status) -> String {
    match status {
        Status::Joining(missing) => {
            let mut names = Vec::new();
            for m in missing {
                names.push(core_org::session::first_name(client, m).await);
            }
            format!("waiting for {} to join", names.join(", "))
        }
        Status::MakingKeys(stage) => format!("making keys ({stage})"),
        Status::Signing { have, need, .. } => format!("signing the key change ({have} of {need})"),
        Status::SignByHand(id) => {
            format!("the key change waits for your signature: `dg org sign {id}`")
        }
        Status::NeedsIdentity => "registering the organization".into(),
        Status::NeedsConsent => "waiting for your answer".into(),
        Status::Done => "done".into(),
        Status::Failed(why) => format!("stopped: {}", line(why)),
    }
}

/// After `drive`: remember the new key set, point the slot at it, and say what happened.
async fn conclude(
    ctx: &Ctx,
    s: &Session,
    log: &mut OrgLog,
    change: &str,
    status: &Status,
) -> Result<()> {
    if *status == Status::Done {
        log.refresh(&s.client).await?;
        if let Some(record) = record_of(log, &s.keys.auth_pub, &s.label, s.record.as_ref()) {
            if record.members.iter().any(|m| m.auth_pub == s.keys.auth_pub) {
                remember(&record)?;
                keep_pointer(ctx, &s.member, &s.client, log, &s.label).await;
            }
        }
    }
    let (t, n) = log
        .current()
        .map_or((0, 0), |c| (c.config.threshold, c.config.n()));
    let value = json!({
        "status": match status { Status::Done => "done", Status::Failed(_) => "failed", Status::SignByHand(_) => "sign", _ => "waiting" },
        "orgId": s.org_id,
        "label": s.label,
        "change": change,
        "threshold": t,
        "members": n,
    });
    if let Status::Failed(why) = status {
        return Err(UserError::new(codes::ORG_REFUSED, why.clone()).into());
    }
    ctx.emit(value, || match status {
        Status::Done => println!("{} is now {t} of {n}.", line(&s.label)),
        Status::SignByHand(id) => println!("Next: `dg org sign {id}`"),
        _ => println!(
            "Paused; nothing is lost. Next: `dg org continue \"{}\"`",
            line(&s.label)
        ),
    });
    Ok(())
}

/// `dg org add <org> <member> [--threshold N]` and `dg org threshold <org> <N>`: a change of the
/// signers (§12.3), then the ceremony and the key change.
pub async fn change(
    ctx: &Ctx,
    which: &str,
    add: Option<&str>,
    threshold: Option<usize>,
    replace: bool,
    phrase: &PhraseArgs,
) -> Result<()> {
    let s = open(ctx, which, phrase, false).await?;
    let mut log = s.log(ctx).await?;
    let current = log
        .current()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("{}'s current signers can't be read", line(&s.label)))?;
    if current.config.index_of(&s.keys.auth_pub).is_none() {
        return Err(UserError::new(
            codes::USAGE,
            format!("you are not one of {}'s signers", line(&s.label)),
        )
        .into());
    }
    if let Some(open) = log.open_changes().first().filter(|_| !replace) {
        return Err(UserError::new(
            codes::USAGE,
            format!("{} has a change of signers under way", line(&s.label)),
        )
        .fix(format!(
            "finish it first (`dg org continue \"{}\"`), or start over with --replace",
            line(&s.label)
        ))
        .note(format!("change {}", open.body.change))
        .into());
    }
    let mut members = log.current_members();
    if members.len() != current.config.n() {
        return Err(anyhow::anyhow!(
            "some of {}'s signers have no Forge identity linked yet",
            line(&s.label)
        ));
    }
    if let Some(who) = add {
        let id = crate::common::resolve_identity(&s.client, who, "member").await?;
        if members.contains(&id) {
            return Err(crate::errors::usage(format!(
                "{who} is already one of the signers"
            )));
        }
        members.push(id);
    }
    let t = threshold.unwrap_or(current.config.threshold);
    if t < 1 || t > members.len() || members.len() > core_org::grow::MAX_MEMBERS {
        return Err(crate::errors::usage(format!(
            "signatures needed must be 1 to {} (at most {} signers)",
            members.len(),
            core_org::grow::MAX_MEMBERS
        )));
    }
    if t == current.config.threshold && members.len() == current.config.n() && add.is_none() {
        return Err(crate::errors::usage(format!(
            "{} is already {t} of {}",
            line(&s.label),
            members.len()
        )));
    }
    let facts = log.identity_facts(&s.client).await?;
    cost::confirm(
        ctx,
        &cost::Quote::change(members.len()),
        &format!(
            "Change {}'s signers to {t} of {}?",
            line(&s.label),
            members.len()
        ),
    )?;
    let engine = s.member.engine(&s.client)?;
    let forge = ctx.target.require_v2()?.clone();
    let me = s.member.identity.id();
    let actor = Actor {
        client: &s.client,
        engine: &engine,
        seed: &s.seed,
        keys: &s.keys,
        name: hello_name(&s.client, &me).await,
        forge: &forge,
    };
    let change = grow_session::start_change(
        &mut log,
        &actor,
        &s.label,
        t,
        members,
        core_org::grow::first_key_id(&facts.key_ids),
    )
    .await?;
    if let Some(who) = add {
        say(ctx, &invite_lines(who, &s.org_id, &change).join("\n"));
    }
    let status = drive(ctx, &s, &mut log, &change, false).await?;
    conclude(ctx, &s, &mut log, &change, &status).await
}

/// `dg org join <org> [<change>]`: join a change that names this identity (§12.7).
pub async fn join(ctx: &Ctx, which: &str, change: Option<&str>, phrase: &PhraseArgs) -> Result<()> {
    let s = open(ctx, which, phrase, true).await?;
    let mut log = s.log(ctx).await?;
    let me = s.member.identity.id();
    let found = match change {
        Some(id) => log.state.changes.get(id).cloned(),
        None => log
            .open_changes()
            .into_iter()
            .find(|c| c.body.members.contains(&me))
            .cloned(),
    };
    let Some(ch) = found else {
        return Err(UserError::new(
            codes::NOT_FOUND,
            format!("{} has no change of signers that names you", line(&s.label)),
        )
        .fix("ask a member to add you: `dg org add <org> <your name>`")
        .into());
    };
    if !ch.body.members.contains(&me) {
        return Err(crate::errors::usage("that change does not name you"));
    }
    let mut s = s;
    s.label.clone_from(&ch.body.label);
    let yes = agree(ctx, &s, &log, &ch).await?;
    s.keep_phrase(ctx).await?;
    let status = drive(ctx, &s, &mut log, &ch.body.change, yes).await?;
    conclude(ctx, &s, &mut log, &ch.body.change, &status).await
}

/// `dg org continue <org>`: drive any open change this member takes part in, or the creation.
pub async fn resume(ctx: &Ctx, which: &str, phrase: &PhraseArgs) -> Result<()> {
    if let Some(j) = read_journal(&ctx.network_label()) {
        if j.label.eq_ignore_ascii_case(which) || j.org_id.as_deref() == Some(which) {
            return Box::pin(create(ctx, &j.label, 0.05, phrase)).await;
        }
    }
    let s = open(ctx, which, phrase, false).await?;
    let mut log = s.log(ctx).await?;
    let me = s.member.identity.id();
    let mine = log.open_changes().into_iter().find(|c| {
        c.author == s.keys.auth_pub
            || c.body.members.contains(&me)
            || log
                .current()
                .is_some_and(|cur| cur.config.index_of(&s.keys.auth_pub).is_some())
    });
    let Some(ch) = mine.cloned() else {
        let (t, n) = log
            .current()
            .map_or((0, 0), |c| (c.config.threshold, c.config.n()));
        ctx.emit(
            json!({ "status": "nothing", "orgId": s.org_id, "threshold": t, "members": n }),
            || {
                println!("Nothing under way in {} ({t} of {n}).", line(&s.label));
            },
        );
        return Ok(());
    };
    let mut s = s;
    if s.record.is_none() {
        s.label.clone_from(&ch.body.label);
    }
    let yes = agree(ctx, &s, &log, &ch).await?;
    let status = drive(ctx, &s, &mut log, &ch.body.change, yes).await?;
    conclude(ctx, &s, &mut log, &ch.body.change, &status).await
}

/// `dg org sign <request>` for a key change: sign by hand (a member the change removes).
pub async fn sign_key_change(
    ctx: &Ctx,
    which: &str,
    request: &str,
    phrase: &PhraseArgs,
) -> Result<bool> {
    let contract = org_contract(ctx)?;
    let client = ctx.connect().await?;
    let Some(record) = pick(&super::known(ctx, &client).await, which).cloned() else {
        return Ok(false);
    };
    let peek = OrgLog::read(
        &client,
        &contract,
        &record.org_id,
        &record.room,
        &[],
        Vec::new(),
    )
    .await?;
    if !peek
        .state
        .changes
        .keys()
        .any(|c| request.starts_with(c.as_str()))
    {
        return Ok(false);
    }
    let s = open(ctx, which, phrase, false).await?;
    let mut log = s.log(ctx).await?;
    let Some(ch) = log
        .state
        .changes
        .values()
        .find(|c| request.starts_with(&c.body.change))
        .cloned()
    else {
        return Ok(false);
    };
    let yes = agree(ctx, &s, &log, &ch).await?;
    let status = drive(ctx, &s, &mut log, &ch.body.change, yes).await?;
    conclude(ctx, &s, &mut log, &ch.body.change, &status).await?;
    Ok(true)
}

/// `dg org key backup`: show the member phrase (§12.2), to a person at a terminal only.
pub async fn key_backup(ctx: &Ctx, reveal: bool) -> Result<()> {
    let client = ctx.connect().await?;
    let member = Member::of(ctx, &client).await?;
    let crate::sync::SyncState::On { key, contract } = crate::sync::state(ctx) else {
        return Err(UserError::new(codes::USAGE, "your organization key is not synced on this computer")
            .fix("a phrase you typed is your backup; turn on sync with `dg storage sync add-key` to keep one here")
            .into());
    };
    let store = PlatformUserStore::open(&client, &contract, None).await?;
    let phrase: Option<Secret> = UserSync::new(&key, &store).org_phrase().await?;
    let Some(phrase) = phrase else {
        return Err(UserError::new(codes::NOT_FOUND, "you have no organization key yet").into());
    };
    let _ = member;
    if !(std::io::IsTerminal::is_terminal(&std::io::stdout()) || reveal) || ctx.json {
        return Err(UserError::new(
            codes::USAGE,
            "the organization key is shown only at a terminal",
        )
        .fix("run it in a terminal, or pass --reveal to print it anyway")
        .into());
    }
    println!("Your organization key (keep it offline; with it, multisig.dashhq.org and dti recover your shares):");
    println!();
    println!("  {}", phrase.expose());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    /// Rounds that end with the queued outcomes in turn (`Err` as its message), and a re-read
    /// that answers `landed` (`None`: the read fails). Counts both.
    struct Fake {
        outcomes: VecDeque<std::result::Result<Status, &'static str>>,
        landed: Option<bool>,
        rounds: usize,
        reads: usize,
    }

    impl Fake {
        fn new(
            outcomes: impl IntoIterator<Item = std::result::Result<Status, &'static str>>,
            landed: Option<bool>,
        ) -> Self {
            Self {
                outcomes: outcomes.into_iter().collect(),
                landed,
                rounds: 0,
                reads: 0,
            }
        }
    }

    impl Finish for Fake {
        async fn rounds(&mut self) -> Result<Status> {
            tokio::task::yield_now().await;
            self.rounds += 1;
            let next = self.outcomes.pop_front().expect("no more rounds queued");
            next.map_err(|e| anyhow::anyhow!(e))
        }

        async fn landed(&mut self) -> Result<bool> {
            tokio::task::yield_now().await;
            self.reads += 1;
            self.landed.ok_or_else(|| anyhow::anyhow!("no quorum"))
        }
    }

    fn spent_nonce() -> Status {
        Status::Failed("Forge won't sign this: its nonce is not the identity's next.".into())
    }

    #[tokio::test]
    async fn a_join_another_member_finished_first_is_done() {
        let mut fake = Fake::new([Ok(spent_nonce()), Ok(Status::Done)], Some(true));
        let (status, by_another) = finish(&mut fake).await.unwrap();
        assert_eq!(status, Status::Done);
        assert!(by_another);
        assert_eq!((fake.rounds, fake.reads), (2, 1));
    }

    #[tokio::test]
    async fn a_spent_nonce_without_membership_keeps_the_refusal() {
        let mut fake = Fake::new([Ok(spent_nonce())], Some(false));
        let (status, by_another) = finish(&mut fake).await.unwrap();
        assert_eq!(status, spent_nonce());
        assert!(!by_another);
        assert_eq!((fake.rounds, fake.reads), (1, 1));
    }

    #[tokio::test]
    async fn a_re_read_that_fails_keeps_the_refusal() {
        let mut fake = Fake::new([Ok(spent_nonce())], None);
        let (status, by_another) = finish(&mut fake).await.unwrap();
        assert_eq!(status, spent_nonce());
        assert!(!by_another);
    }

    #[tokio::test]
    async fn a_landed_change_still_finishes_its_later_parts() {
        let signing = Status::Signing {
            have: 2,
            need: 2,
            request: "r".into(),
        };
        let mut fake = Fake::new([Ok(spent_nonce()), Ok(signing.clone())], Some(true));
        let (status, by_another) = finish(&mut fake).await.unwrap();
        assert_eq!(status, signing);
        assert!(!by_another);
    }

    #[tokio::test]
    async fn an_error_after_the_change_landed_still_surfaces() {
        let mut fake = Fake::new(
            [
                Err("broadcast failed"),
                Err("another write used the nonce of its profile part"),
            ],
            Some(true),
        );
        let e = finish(&mut fake).await.unwrap_err();
        assert_eq!(
            e.to_string(),
            "another write used the nonce of its profile part"
        );
        assert_eq!(fake.rounds, 2);
    }

    #[tokio::test]
    async fn an_error_whose_change_landed_finishes_without_crediting_another() {
        let mut fake = Fake::new([Err("broadcast failed"), Ok(Status::Done)], Some(true));
        let (status, by_another) = finish(&mut fake).await.unwrap();
        assert_eq!(status, Status::Done);
        assert!(!by_another);
    }

    #[tokio::test]
    async fn an_error_whose_change_did_not_land_stands() {
        let mut fake = Fake::new([Err("broadcast failed")], Some(false));
        let e = finish(&mut fake).await.unwrap_err();
        assert_eq!(e.to_string(), "broadcast failed");
        assert_eq!(fake.rounds, 1);
    }

    #[tokio::test]
    async fn other_outcomes_are_not_re_read() {
        for status in [
            Status::Done,
            Status::NeedsConsent,
            Status::SignByHand("r".into()),
            Status::Joining(vec!["m".into()]),
        ] {
            let mut fake = Fake::new([Ok(status.clone())], Some(true));
            let (got, by_another) = finish(&mut fake).await.unwrap();
            assert_eq!(got, status);
            assert!(!by_another);
            assert_eq!((fake.rounds, fake.reads), (1, 0));
        }
    }
}
