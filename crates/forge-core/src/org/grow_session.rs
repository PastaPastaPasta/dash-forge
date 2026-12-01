//! Making and growing an organization on Platform (organizations design §12): reading every log
//! a change involves, a member's duties in it, the key-change request from posting to finish, and
//! the 1-of-1 creation. dg drives these in a loop until a change is done; each call does what is
//! due now and says what it waits for, so a stopped run resumes from Platform alone.

use std::collections::{BTreeMap, BTreeSet};

use blstrs_plus::Scalar;
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::network::ForgeIds;
use crate::platform::identity::{LockKey, LockProof};
use crate::platform::org::{attach_signature, decode_unsigned, OrgWriter, UnsignedWrite};
use crate::platform::org_identity::{
    decode_update, identity_keys, identity_revision, IdentityCreate,
};
use crate::platform::{
    BroadcastOutcome, FetchedDocument, FieldValue, LoadedContract, LoadedIdentity, PlatformClient,
    QueryFilter, QueryOrder, WriteEngine,
};

use super::derive::{MemberKeys, Seed};
use super::envelope::{now_iso, seal};
use super::grow::{self, Change, ChangeBody, IdentityFacts, Joiner, KeyChangeCtx, Step};
use super::member::{self, Shares};
use super::request::{self, Note, Request};
use super::review::{self, Expect};
use super::state::{reduce_with, Ceremony, ProposalStatus, RoomState};
use super::transport::{self, MemberDoc, MessageDoc, Roster, ShareDoc, Timed};
use super::{bls, OrgError};

/// The most `orgMember` documents read by organization to find its members (§12.6 step 3).
const MEMBER_DOCS_BY_ORG: u32 = 64;
const CONFIRM_ATTEMPTS: usize = 10;
const CONFIRM_DELAY: std::time::Duration = std::time::Duration::from_millis(2000);

/// Who acts: the member's Forge identity (its engine writes the messages) and its member keys.
pub struct Actor<'a> {
    pub client: &'a PlatformClient,
    pub engine: &'a WriteEngine<'a>,
    pub seed: &'a Seed,
    pub keys: &'a MemberKeys,
    /// The name the member's `hello` carries.
    pub name: String,
    pub forge: &'a ForgeIds,
}

impl Actor<'_> {
    pub fn me(&self) -> String {
        self.engine.owner_id()
    }
}

/// An organization's logs, read as §12.3 and §12.6 say: every identity bound to it by an
/// `orgMember` (at most 64 by organization, plus those asked for and every identity a change
/// names), and all their messages.
pub struct OrgLog {
    pub org_id: String,
    pub room: String,
    pub network: String,
    contract: LoadedContract,
    /// The organization's identity; `None` before it exists (a creation under way).
    pub identity: Option<LoadedIdentity>,
    /// A `dti` ceremony kept from the relay (organizations made in multisig.dashhq.org).
    relay: Vec<Value>,
    member_docs: Vec<MemberDoc>,
    /// Identity → the member keys it bound (proof verified).
    pub bound: BTreeMap<String, BTreeSet<String>>,
    asked: BTreeSet<String>,
    read: BTreeSet<String>,
    docs: Vec<MessageDoc>,
    timed: Vec<Timed>,
    pub state: RoomState,
    shares: Vec<ShareDoc>,
}

fn member_doc(d: &FetchedDocument) -> Option<MemberDoc> {
    Some(MemberDoc {
        id: d.id.clone(),
        owner: d.owner_id.clone(),
        created_at: d.created_at?,
        org: crate::platform::encode_identifier(d.field_bytes32("org")?),
        auth_pub: d.field_bytes("authPub")?,
        proof: d.field_bytes("proof")?,
    })
}

fn message_doc(d: &FetchedDocument) -> Option<MessageDoc> {
    Some(MessageDoc {
        id: d.id.clone(),
        owner: d.owner_id.clone(),
        created_at: d.created_at?,
        digest: d.field_bytes("digest")?,
        part: d.field_u64("part")?,
        parts: d.field_u64("parts")?,
        fmt: d.field_u64("fmt")?,
        body: d.field_bytes("body")?,
    })
}

fn id_bytes(id: &str) -> Result<FieldValue> {
    Ok(FieldValue::identifier(crate::platform::decode_identifier(
        id,
    )?))
}

impl OrgLog {
    /// Read `org_id`'s logs. `also`: identities to read besides those found (the member itself,
    /// a pointer's organizer); `relay`: a `dti` ceremony kept locally.
    pub async fn read(
        client: &PlatformClient,
        org_contract: &str,
        org_id: &str,
        room: &str,
        also: &[String],
        relay: Vec<Value>,
    ) -> Result<Self> {
        let contract = client.fetch_contract(org_contract).await?;
        let mut log = Self {
            org_id: org_id.to_string(),
            room: room.to_string(),
            network: client.network().key(),
            contract,
            identity: None,
            relay,
            member_docs: Vec::new(),
            bound: BTreeMap::new(),
            asked: also.iter().cloned().collect(),
            read: BTreeSet::new(),
            docs: Vec::new(),
            timed: Vec::new(),
            state: RoomState::default(),
            shares: Vec::new(),
        };
        log.refresh(client).await?;
        Ok(log)
    }

    /// Read everything again.
    pub async fn refresh(&mut self, client: &PlatformClient) -> Result<()> {
        self.identity = match client.fetch_identity(&self.org_id).await {
            Ok(i) => Some(i),
            Err(Error::NotFound) => None,
            Err(e) => return Err(e),
        };
        self.member_docs.clear();
        self.bound.clear();
        self.read.clear();
        self.docs.clear();
        let org = id_bytes(&self.org_id)?;
        let by_org = client
            .query_documents(
                &self.contract,
                transport::DOC_MEMBER,
                &[QueryFilter::eq("org", org)],
                &[],
                MEMBER_DOCS_BY_ORG,
                None,
            )
            .await?;
        self.add_member_docs(by_org.iter().filter_map(member_doc).collect());
        let mut owners: BTreeSet<String> = self.asked.clone();
        for _ in 0..4 {
            for o in owners
                .iter()
                .filter(|o| !self.read.contains(*o))
                .cloned()
                .collect::<Vec<_>>()
            {
                self.bind_owner(client, &o).await?;
            }
            let todo: Vec<String> = self
                .bound
                .keys()
                .filter(|o| !self.read.contains(*o))
                .cloned()
                .collect();
            for o in &todo {
                self.read_log(client, o).await?;
            }
            self.rebuild();
            owners = self
                .state
                .changes
                .values()
                .flat_map(|c| c.body.members.iter().cloned())
                .chain(self.asked.iter().cloned())
                .filter(|o| !self.read.contains(o))
                .collect();
            if owners.is_empty() && todo.is_empty() {
                break;
            }
        }
        Ok(())
    }

    fn add_member_docs(&mut self, docs: Vec<MemberDoc>) {
        for d in docs {
            if self.member_docs.iter().any(|x| x.id == d.id) {
                continue;
            }
            if d.org == self.org_id
                && transport::verify_proof(
                    &d.auth_pub,
                    &self.network,
                    &self.org_id,
                    &d.owner,
                    &d.proof,
                )
            {
                self.bound
                    .entry(d.owner.clone())
                    .or_default()
                    .insert(hex::encode(&d.auth_pub));
            }
            self.member_docs.push(d);
        }
    }

    async fn bind_owner(&mut self, client: &PlatformClient, owner: &str) -> Result<()> {
        let docs = client
            .query_documents(
                &self.contract,
                transport::DOC_MEMBER,
                &[
                    QueryFilter::eq("$ownerId", id_bytes(owner)?),
                    QueryFilter::eq("org", id_bytes(&self.org_id)?),
                ],
                &[],
                100,
                None,
            )
            .await?;
        self.add_member_docs(docs.iter().filter_map(member_doc).collect());
        if !self.bound.contains_key(owner) {
            self.read.insert(owner.to_string());
        }
        Ok(())
    }

    async fn read_log(&mut self, client: &PlatformClient, owner: &str) -> Result<()> {
        let found = client
            .query_all_documents(
                &self.contract,
                transport::DOC_MESSAGE,
                &[
                    QueryFilter::eq("org", id_bytes(&self.org_id)?),
                    QueryFilter::eq("$ownerId", id_bytes(owner)?),
                ],
                &[QueryOrder::asc("$createdAt")],
            )
            .await?;
        self.docs.extend(found.iter().filter_map(message_doc));
        self.read.insert(owner.to_string());
        Ok(())
    }

    fn rebuild(&mut self) {
        let carried = transport::reassemble(&self.docs);
        let mut timed = transport::merge(&carried, &self.bound);
        for t in &self.timed {
            if !timed.iter().any(|x| x.id == t.id) {
                timed.push(t.clone());
            }
        }
        self.timed = timed;
        self.state = reduce_with(&self.relay, &self.timed, Some(&self.room), Vec::new());
    }

    /// The Forge ceremonies' envelopes (changes, hellos and every ceremony step) as read, for a
    /// reader that knows the organization by its key set (§12.6).
    pub fn ceremony_timed(&self) -> Vec<Timed> {
        const TYPES: [&str; 8] = [
            "change",
            "hello",
            "config",
            "accept",
            "dkg-commit",
            "dkg-reveal",
            "dkg-complete",
            "dkg-complaint",
        ];
        self.timed
            .iter()
            .filter(|t| TYPES.contains(&t.envelope["type"].as_str().unwrap_or_default()))
            .cloned()
            .collect()
    }

    /// The first identity bound to member key `auth_pub`.
    pub fn identity_of(&self, auth_pub: &str) -> Option<&String> {
        self.bound
            .iter()
            .find(|(_, ks)| ks.contains(auth_pub))
            .map(|(o, _)| o)
    }

    /// Whether the organization's identity holds ceremony `c`'s keys, enabled: all four slots of a
    /// Forge set, the signing and master slots of a `dti` set.
    pub fn holds(&self, c: &Ceremony) -> bool {
        let Some(identity) = &self.identity else {
            return false;
        };
        let keys = identity_keys(identity);
        let held = |k: &super::ceremony::KeySlot| {
            c.slot(&k.slot).is_some_and(|(_, s)| {
                keys.get(&k.key_id)
                    .is_some_and(|(on, pk)| *on && *pk == s.group_public_key)
            })
        };
        if c.change.is_some() {
            c.is_complete() && c.config.keys.iter().all(held)
        } else {
            super::signing_slot(c).is_some_and(|(k, _)| held(k))
                && grow::master_slot(c).is_some_and(held)
        }
    }

    /// The organization's current key set: the newest complete ceremony its identity holds.
    pub fn current(&self) -> Option<&Ceremony> {
        let mut list: Vec<&Ceremony> = self
            .state
            .ceremonies
            .values()
            .filter(|c| c.is_complete() && self.holds(c))
            .collect();
        list.sort_by(|a, b| {
            b.config_at
                .cmp(&a.config_at)
                .then_with(|| b.cid.cmp(&a.cid))
        });
        list.first().copied()
    }

    /// The current set's members, as identities: a Forge set's change members, else the first
    /// identity bound to each participant key.
    pub fn current_members(&self) -> Vec<String> {
        let Some(c) = self.current() else {
            return Vec::new();
        };
        if let Some(ch) = c.change.as_ref().and_then(|id| self.state.changes.get(id)) {
            return ch.body.members.clone();
        }
        c.config
            .participants
            .iter()
            .filter_map(|p| self.identity_of(&p.auth_pub).cloned())
            .collect()
    }

    /// Whether `change` may change this organization (§12.9.3): its author is a participant of
    /// the current set, or, before the organization exists, anyone.
    pub fn eligible(&self, change: &Change) -> bool {
        match self.current() {
            Some(c) => {
                change.cid.as_deref() == Some(c.cid.as_str())
                    || (c.config.index_of(&change.author).is_some() && change.at >= c.config_at)
            }
            None => self.identity.is_none(),
        }
    }

    /// Changes still under way: eligible, not failed, and whose new set the identity does not
    /// hold yet, newest first.
    pub fn open_changes(&self) -> Vec<&Change> {
        let mut list: Vec<&Change> = self
            .state
            .changes
            .values()
            .filter(|ch| self.eligible(ch))
            .filter(|ch| {
                let c = ch
                    .cid
                    .as_ref()
                    .and_then(|cid| self.state.ceremonies.get(cid));
                c.is_none_or(|c| c.failure.is_none() && !self.holds(c))
            })
            .collect();
        list.sort_by(|a, b| b.at.cmp(&a.at));
        // A newer change replaces an older one still under way.
        list.truncate(1);
        list
    }

    /// The key-change request of `change`: its author's proposals with the change id as group.
    pub fn key_change_request(&self, change: &Change) -> Option<Request> {
        let cid = change.cid.as_ref()?;
        let id = request::request_id(&change.body.change, &change.author);
        request::requests(&self.state, cid)
            .into_iter()
            .find(|r| r.id == id)
    }

    /// The identity facts a key change is built and reviewed against.
    pub async fn identity_facts(&self, client: &PlatformClient) -> Result<IdentityFacts> {
        let identity = self.identity.as_ref().ok_or(Error::NotFound)?;
        let keys = identity_keys(identity);
        Ok(IdentityFacts {
            revision: identity_revision(identity),
            nonce: client.proved_identity_nonce(&self.org_id).await?,
            key_ids: keys.keys().copied().collect(),
            enabled_key_ids: keys
                .iter()
                .filter(|(_, (on, _))| *on)
                .map(|(id, _)| *id)
                .collect(),
        })
    }

    /// Post one envelope as `orgMessage` documents written by the actor's identity (§10.3).
    pub async fn post(&mut self, engine: &WriteEngine<'_>, envelope: Value) -> Result<()> {
        let encoded = transport::encode(&envelope)?;
        let org = id_bytes(&self.org_id)?;
        let parts = encoded.parts.len() as u64;
        for (i, body) in encoded.parts.into_iter().enumerate() {
            let props = BTreeMap::from([
                ("org".to_string(), org.clone()),
                ("digest".to_string(), FieldValue::Bytes32(encoded.digest)),
                ("part".to_string(), FieldValue::Integer(i as u64)),
                ("parts".to_string(), FieldValue::Integer(parts)),
                (
                    "fmt".to_string(),
                    FieldValue::Integer(u64::from(encoded.fmt)),
                ),
                ("body".to_string(), FieldValue::Bytes(body)),
            ]);
            engine
                .create_document(&self.contract, transport::DOC_MESSAGE, props)
                .await?;
        }
        let id = super::envelope::id(&envelope)?;
        if !self.timed.iter().any(|t| t.id == id) {
            self.timed.push(Timed {
                id,
                envelope,
                at: now_iso(),
                carriers: BTreeSet::from([engine.owner_id()]),
            });
        }
        self.state = reduce_with(&self.relay, &self.timed, Some(&self.room), Vec::new());
        Ok(())
    }

    /// Bind the actor's identity to its member key with an `orgMember`, unless it is.
    pub async fn ensure_bound(&mut self, a: &Actor<'_>) -> Result<bool> {
        let me = a.me();
        if self
            .bound
            .get(&me)
            .is_some_and(|ks| ks.contains(&a.keys.auth_pub))
        {
            return Ok(false);
        }
        let auth: [u8; 32] = hex::decode(&a.keys.auth_pub)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or(OrgError::NotAMember)?;
        let proof = transport::member_proof(a.keys, &self.network, &self.org_id, &me);
        let props = BTreeMap::from([
            ("org".to_string(), id_bytes(&self.org_id)?),
            ("room".to_string(), FieldValue::text(&self.room)),
            ("authPub".to_string(), FieldValue::Bytes32(auth)),
            ("proof".to_string(), FieldValue::Bytes(proof.to_vec())),
        ]);
        match a
            .engine
            .create_document(&self.contract, transport::DOC_MEMBER, props)
            .await
        {
            Ok(_) | Err(Error::DuplicateUniqueIndex(_)) => {}
            Err(e) => return Err(e),
        }
        self.bound
            .entry(me.clone())
            .or_default()
            .insert(a.keys.auth_pub.clone());
        self.read.insert(me);
        Ok(true)
    }

    /// Keep the actor's sealed share of ceremony `cid`'s signing slot on Platform (§10.5), unless
    /// its identity has one: checked to open to the share the ceremony agreed before writing.
    pub async fn ensure_share(&mut self, a: &Actor<'_>, cid: &str) -> Result<bool> {
        let me = a.me();
        let cid_bytes: [u8; 32] = hex::decode(cid)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or_else(|| OrgError::Malformed("not a ceremony id".into()))?;
        if !self.shares.iter().any(|s| s.owner == me && s.cid == cid) {
            let found = a
                .client
                .query_documents(
                    &self.contract,
                    transport::DOC_SHARE,
                    &[
                        QueryFilter::eq("org", id_bytes(&self.org_id)?),
                        QueryFilter::eq("$ownerId", id_bytes(&me)?),
                        QueryFilter::eq("cid", FieldValue::Bytes32(cid_bytes)),
                    ],
                    &[],
                    1,
                    None,
                )
                .await?;
            if !found.is_empty() {
                self.shares.push(ShareDoc {
                    owner: me.clone(),
                    org: self.org_id.clone(),
                    cid: cid.to_string(),
                    sealed: Vec::new(),
                });
            }
        }
        if self.shares.iter().any(|s| s.owner == me && s.cid == cid) {
            return Ok(false);
        }
        let c = self
            .state
            .ceremonies
            .get(cid)
            .ok_or_else(|| OrgError::Malformed(format!("unknown ceremony {cid}")))?;
        let (slot, keys) = super::signing_slot(c).ok_or(OrgError::NotReady)?;
        let mine = member::recover_shares(a.seed, a.keys, &self.state, cid)?;
        let share = *mine.get(&slot.slot).ok_or(OrgError::NotReady)?;
        let public = keys.public_shares.get(&mine.index);
        if public != Some(&bls::g1_hex(&bls::g1(&share))) {
            return Err(
                OrgError::Share("your share does not match the ceremony's record".into()).into(),
            );
        }
        let sealed = transport::seal_share_random(a.seed, &self.network, &self.org_id, cid, &share);
        if transport::open_share(a.seed, &self.network, &self.org_id, cid, &sealed) != Some(share) {
            return Err(OrgError::Share(
                "your sealed share does not open to your share: nothing was written".into(),
            )
            .into());
        }
        let props = BTreeMap::from([
            ("org".to_string(), id_bytes(&self.org_id)?),
            ("cid".to_string(), FieldValue::Bytes32(cid_bytes)),
            ("sealed".to_string(), FieldValue::Bytes(sealed.clone())),
        ]);
        match a
            .engine
            .create_document(&self.contract, transport::DOC_SHARE, props)
            .await
        {
            Ok(_) | Err(Error::DuplicateUniqueIndex(_)) => {}
            Err(e) => return Err(e),
        }
        self.shares.push(ShareDoc {
            owner: me,
            org: self.org_id.clone(),
            cid: cid.to_string(),
            sealed,
        });
        Ok(true)
    }
}

/// What a change waits for, after a call did what was due.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    /// Members (identities) who have not joined yet.
    Joining(Vec<String>),
    /// The ceremony is at this stage (`config`, `commits`, `reveals`, `completions`).
    MakingKeys(String),
    /// The key change has `have` of `need` signatures (the fewest any part has).
    Signing {
        have: usize,
        need: usize,
        request: String,
    },
    /// The member is named in the change but has not said yes (its `hello` is its consent).
    NeedsConsent,
    /// A current member who is not in the new set signs the key change by hand.
    SignByHand(String),
    /// The organization's identity does not exist yet (a creation: the caller registers it).
    NeedsIdentity,
    Done,
    Failed(String),
}

impl Status {
    pub fn finished(&self) -> bool {
        matches!(self, Self::Done | Self::Failed(_))
    }
}

/// The hello a member posts for `change` (§12.3).
pub fn hello(keys: &MemberKeys, room: &str, name: &str, change: &str) -> Result<Value> {
    let name = super::request::fit(name, 64);
    Ok(seal(
        keys,
        room,
        "hello",
        json!({ "name": name, "transportPub": keys.transport_pub, "change": change }),
        &now_iso(),
    )?)
}

/// Post a new change: the author's `change` and its own `hello` (§12.3). Returns the change id.
pub async fn start_change(
    log: &mut OrgLog,
    a: &Actor<'_>,
    label: &str,
    threshold: usize,
    members: Vec<String>,
    first_key_id: u32,
) -> Result<String> {
    if !members.contains(&a.me()) {
        return Err(Error::Config(
            "you must be one of the new signers: another member makes a change that removes you"
                .into(),
        ));
    }
    let body = ChangeBody {
        change: grow::new_change_id(),
        network: log.network.clone(),
        label: super::request::fit(label, 120),
        threshold,
        members,
        keys: grow::key_layout(first_key_id),
    };
    let body_json = body.to_json();
    ChangeBody::parse(&body_json)
        .ok_or_else(|| Error::Config("that change is not valid".into()))?;
    log.ensure_bound(a).await?;
    let e = seal(a.keys, &log.room, "change", body_json, &now_iso())?;
    log.post(a.engine, e).await?;
    let h = hello(a.keys, &log.room, &a.name, &body.change)?;
    log.post(a.engine, h).await?;
    Ok(body.change)
}

/// Do what is due in change `change_id` now and say what it waits for. `consent`: the member
/// asked to sign the key change by hand (a current member the change removes).
#[allow(clippy::too_many_lines)] // one duty after another, as §12.3 lists them
pub async fn advance(
    log: &mut OrgLog,
    a: &Actor<'_>,
    change_id: &str,
    consent: bool,
) -> Result<Status> {
    let ch = log
        .state
        .changes
        .get(change_id)
        .cloned()
        .ok_or_else(|| Error::Config(format!("no change {change_id} in this organization")))?;
    if !log.eligible(&ch) {
        return Ok(Status::Failed(
            "this change was not made by a member of the organization's current signers".into(),
        ));
    }
    let done = ch
        .cid
        .as_ref()
        .and_then(|cid| log.state.ceremonies.get(cid))
        .is_some_and(|c| log.holds(c));
    let newest = log.open_changes().first().map(|c| c.body.change.clone());
    if !done && newest.as_deref() != Some(change_id) {
        return Ok(Status::Failed(
            "a newer change of signers replaced this one".into(),
        ));
    }
    let me = a.me();
    let in_new = ch.body.members.contains(&me);
    if in_new
        && !log
            .state
            .forge_hellos
            .contains_key(&(change_id.to_string(), me.clone()))
    {
        // Posting `hello` is this member's consent (§12.3): only when it said yes.
        if !consent {
            return Ok(Status::NeedsConsent);
        }
        log.ensure_bound(a).await?;
        let h = hello(a.keys, &log.room, &a.name, change_id)?;
        log.post(a.engine, h).await?;
    }
    let ch = log.state.changes[change_id].clone();
    let Some(cid) = ch.cid.clone() else {
        let missing: Vec<String> = ch
            .body
            .members
            .iter()
            .filter(|m| {
                !log.state
                    .forge_hellos
                    .contains_key(&(change_id.to_string(), (*m).clone()))
            })
            .cloned()
            .collect();
        if !missing.is_empty() {
            return Ok(Status::Joining(missing));
        }
        if ch.author != a.keys.auth_pub {
            return Ok(Status::MakingKeys("config".into()));
        }
        let joiners: Vec<Joiner> = ch
            .body
            .members
            .iter()
            .map(|m| {
                let h = &log.state.forge_hellos[&(change_id.to_string(), m.clone())];
                Joiner {
                    name: h.name.clone(),
                    auth_pub: h.auth_pub.clone(),
                    transport_pub: h.transport_pub.clone(),
                }
            })
            .collect();
        let at = now_iso();
        let config = grow::make_config(
            &log.room,
            &ch.body.network,
            &ch.body.label,
            ch.body.threshold,
            &a.keys.auth_pub,
            &joiners,
            &ch.body.keys,
            &at,
        );
        let e = seal(
            a.keys,
            &log.room,
            "config",
            json!({ "config": config }),
            &at,
        )?;
        log.post(a.engine, e).await?;
        return Box::pin(advance(log, a, change_id, consent)).await;
    };
    if log
        .state
        .ceremonies
        .get(&cid)
        .is_some_and(|c| c.config.index_of(&a.keys.auth_pub).is_some())
    {
        // At most accept, commit, reveal and complete in one call: a step that did not apply
        // locally is never posted again and again.
        for round in 0.. {
            if round == 6 {
                return Ok(Status::MakingKeys(
                    log.state.ceremonies[&cid].stage().to_string(),
                ));
            }
            let (step, out) = grow::next_step(a.seed, a.keys, &log.state, &cid, &now_iso())?;
            match step {
                Step::Done => break,
                Step::Failed(why) => {
                    return Ok(Status::Failed(format!("the key ceremony failed: {why}")))
                }
                Step::Wait(stage) if out.is_empty() => {
                    return Ok(Status::MakingKeys(stage.to_string()))
                }
                _ => {}
            }
            for e in out {
                log.post(a.engine, e).await?;
            }
        }
    }
    let next = log.state.ceremonies[&cid].clone();
    if !next.is_complete() {
        return Ok(Status::MakingKeys(next.stage().to_string()));
    }
    if log.identity.is_none() {
        return Ok(Status::NeedsIdentity);
    }
    if log.holds(&next) {
        if next.config.index_of(&a.keys.auth_pub).is_some() {
            log.ensure_share(a, &cid).await?;
        }
        return finish_documents(log, a, &ch, &next).await;
    }
    key_change(log, a, &ch, &next, in_new || consent).await
}

/// The key change of a change whose ceremony is complete: post it (the author), review it, sign it
/// (`sign`) and finish it once every part has enough signatures.
async fn key_change(
    log: &mut OrgLog,
    a: &Actor<'_>,
    ch: &Change,
    next: &Ceremony,
    sign: bool,
) -> Result<Status> {
    let current = log
        .current()
        .cloned()
        .ok_or_else(|| Error::Config("the organization's current key set can't be read".into()))?;
    let mut req = log.key_change_request(ch);
    if req.is_none() {
        if ch.author != a.keys.auth_pub {
            return Ok(Status::Signing {
                have: 0,
                need: current.config.threshold,
                request: String::new(),
            });
        }
        post_key_change(log, a, ch, &current, next).await?;
        req = log.key_change_request(ch);
    }
    let mut req =
        req.ok_or_else(|| Error::Config("the key change request did not read back".into()))?;
    if req.problem.is_some() {
        // Parts still being posted, or a post that stopped part way: the author posts the
        // rest; everyone else waits for them.
        if ch.author != a.keys.auth_pub {
            return Ok(Status::Signing {
                have: 0,
                need: current.config.threshold,
                request: req.id.clone(),
            });
        }
        post_key_change(log, a, ch, &current, next).await?;
        req = log
            .key_change_request(ch)
            .ok_or_else(|| Error::Config("the key change request did not read back".into()))?;
    }
    let problems = review_key_change(log, a, ch, &current, next, &req).await?;
    if !problems.is_empty() {
        return Ok(Status::Failed(request::refused_text(&problems)));
    }
    // The parts this member holds a share for, and whether it approved each of them.
    let mine: Vec<&String> = req
        .proposals
        .iter()
        .filter(|id| {
            log.state.proposals[*id]
                .posted_requirements()
                .iter()
                .any(|(cid, _)| {
                    log.state
                        .ceremonies
                        .get(cid)
                        .is_some_and(|c| c.config.index_of(&a.keys.auth_pub).is_some())
                })
        })
        .collect();
    let unsigned = mine.iter().any(|id| {
        !log.state.proposals[*id]
            .approvals
            .contains_key(&a.keys.auth_pub)
    });
    if unsigned {
        if !sign {
            return Ok(Status::SignByHand(req.id.clone()));
        }
        approve_parts(log, a, &req).await?;
    }
    let ready = req
        .proposals
        .iter()
        .all(|id| log.state.proposals[id].status.is_signed());
    if !ready {
        let (have, need) = request::collected(&log.state, &req);
        return Ok(Status::Signing {
            have,
            need,
            request: req.id.clone(),
        });
    }
    finish_key_change(log, a, ch, &current, next, &req).await
}

/// Approve every part of `req` this member has not, with every share it holds (§12.4 "Signing").
pub async fn approve_parts(log: &mut OrgLog, a: &Actor<'_>, req: &Request) -> Result<usize> {
    let cids: BTreeSet<String> = req
        .proposals
        .iter()
        .flat_map(|id| log.state.proposals[id].posted_requirements())
        .map(|(cid, _)| cid)
        .collect();
    let held: Vec<Shares> = cids
        .iter()
        .filter(|cid| {
            log.state
                .ceremonies
                .get(*cid)
                .is_some_and(|c| c.config.index_of(&a.keys.auth_pub).is_some())
        })
        .map(|cid| member::recover_shares(a.seed, a.keys, &log.state, cid))
        .collect::<std::result::Result<_, _>>()?;
    let refs: Vec<&Shares> = held.iter().collect();
    let mut posted = 0;
    for id in &req.proposals {
        let p = &log.state.proposals[id];
        let holds_any = p
            .posted_requirements()
            .iter()
            .any(|(cid, _)| held.iter().any(|s| s.cid == *cid));
        if p.approvals.contains_key(&a.keys.auth_pub) || !holds_any {
            continue;
        }
        let e = member::approve_with(&refs, a.keys, &log.state, &log.room, id, &now_iso())?;
        log.post(a.engine, e).await?;
        posted += 1;
    }
    Ok(posted)
}

/// The writes of a key change's later parts (§12.4 parts 2 and 3), signed by the new `high` key:
/// the roster when the new set may publish one, and the profile with its declared link.
#[allow(clippy::too_many_lines)] // the roster, then the profile
async fn later_parts(log: &OrgLog, a: &Actor<'_>, next: &Ceremony) -> Result<Vec<UnsignedWrite>> {
    let client = a.client;
    let (high, high_keys) = next
        .slot("high")
        .cloned()
        .ok_or_else(|| Error::Config("the new key set has no high key".into()))?;
    let writer = OrgWriter::with_group_key(
        client,
        &log.org_id,
        high.key_id,
        &high_keys.group_public_key,
    )?;
    let mut taken: BTreeMap<String, u64> = BTreeMap::new();
    let mut nonce_for = async |contract: &str| -> Result<u64> {
        let n = match taken.get(contract) {
            Some(n) => *n,
            None => client
                .proved_contract_nonce(&log.org_id, contract)
                .await?
                .tip(),
        } + 1;
        taken.insert(contract.to_string(), n);
        Ok(n)
    };
    let mut parts = Vec::new();
    if grow::roster_allowed(next) {
        let roster = Roster::of_ceremony(next, None).ok_or(OrgError::NotReady)?;
        let org_contract = log.contract.id();
        let stored = client
            .query_documents(
                &log.contract,
                transport::DOC_ORG,
                &[QueryFilter::eq("$ownerId", id_bytes(&log.org_id)?)],
                &[],
                1,
                None,
            )
            .await?
            .into_iter()
            .next();
        let nonce = nonce_for(&org_contract).await?;
        parts.push(match stored {
            Some(d) => {
                writer
                    .replace(
                        &log.contract,
                        transport::DOC_ORG,
                        &d.id,
                        d.revision.unwrap_or(1),
                        roster.props(),
                        nonce,
                    )
                    .await?
            }
            None => {
                writer
                    .create(&log.contract, transport::DOC_ORG, roster.props(), nonce)
                    .await?
            }
        });
    }
    let doc = crate::profile::read_profile_doc(client, a.forge, &log.org_id).await?;
    let props = expected_profile(doc.as_ref(), &log.network, next);
    let home = a.forge.home(crate::profile::DOC_PROFILE).to_string();
    let meta = client.fetch_contract(&home).await?;
    let nonce = nonce_for(&home).await?;
    parts.push(match &doc {
        Some(d) => {
            writer
                .replace(
                    &meta,
                    crate::profile::DOC_PROFILE,
                    &d.id,
                    d.revision.unwrap_or(1),
                    props,
                    nonce,
                )
                .await?
        }
        None => {
            writer
                .create(&meta, crate::profile::DOC_PROFILE, props, nonce)
                .await?
        }
    });
    Ok(parts)
}

/// The profile a key change writes (§12.4 part 3): the stored one with its declared link set to
/// the new set's N of M (any other declared link removed) and every other field kept; a name
/// from the label when it has none.
fn expected_profile(
    stored: Option<&FetchedDocument>,
    network: &str,
    next: &Ceremony,
) -> BTreeMap<String, FieldValue> {
    let mut fields = stored
        .map(|d| crate::profile::profile_from_doc(d).fields)
        .unwrap_or_default();
    let mut links: Vec<String> = fields
        .links
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|l| super::owner::parse_declared_org(l, network).is_none())
        .collect();
    links.push(super::owner::declared_org_link(
        network,
        u32::try_from(next.config.threshold).unwrap_or(u32::MAX),
        u32::try_from(next.config.n()).unwrap_or(u32::MAX),
    ));
    fields.links = Some(links);
    if fields.display_name.is_none() {
        fields.display_name = Some(next.config.label.clone());
    }
    match stored {
        Some(d) => crate::profile::replaced_props(&d.fields, &fields),
        None => crate::profile::created_props(&fields),
    }
}

/// Post the key-change request (the change's author, §12.4) and sign it with every share held.
async fn post_key_change(
    log: &mut OrgLog,
    a: &Actor<'_>,
    ch: &Change,
    current: &Ceremony,
    next: &Ceremony,
) -> Result<()> {
    let facts = log.identity_facts(a.client).await?;
    let update = grow::key_change_update(&log.org_id, current, next, &facts)
        .ok_or_else(|| Error::Config("the key sets are not complete".into()))?;
    let later = later_parts(log, a, next).await?;
    let of = 1 + later.len();
    let mut bodies = vec![grow::identity_update_body(
        &log.network,
        &ch.body.change,
        &update,
        current,
        next,
        of,
    )?];
    let title = grow::key_change_title(next);
    for (i, w) in later.iter().enumerate() {
        let note = Note {
            group: ch.body.change.clone(),
            seq: i + 1,
            of,
            title: title.clone(),
        };
        bodies.push(grow::document_part_body(
            &log.network,
            w,
            &next.cid,
            "high",
            &note,
        ));
    }
    // A post that stopped part way: only the parts not on Platform yet.
    let present: BTreeSet<usize> = log
        .key_change_request(ch)
        .map(|r| {
            r.proposals
                .iter()
                .filter_map(|id| log.state.proposals[id].note().and_then(Note::parse))
                .map(|n| n.seq)
                .collect()
        })
        .unwrap_or_default();
    for (seq, b) in bodies.into_iter().enumerate() {
        if present.contains(&seq) {
            continue;
        }
        let e = seal(a.keys, &log.room, "proposal", b, &now_iso())?;
        log.post(a.engine, e).await?;
    }
    Ok(())
}

/// Review every part of a key change (§12.4 "Review"): part 1 against the identity, the later
/// parts as document writes signed by the new `high` key.
async fn review_key_change(
    log: &OrgLog,
    a: &Actor<'_>,
    ch: &Change,
    current: &Ceremony,
    next: &Ceremony,
    req: &Request,
) -> Result<Vec<String>> {
    let mut problems = request::structural_problems(&log.state, req);
    if req.proposer != ch.author {
        problems.push("it was not posted by the change's author".into());
    }
    let Some(first) = req.proposals.first().map(|id| &log.state.proposals[id]) else {
        return Ok(problems);
    };
    let facts = log.identity_facts(a.client).await?;
    let master = grow::master_slot(current);
    let master_on_chain = master.and_then(|m| {
        let keys = identity_keys(log.identity.as_ref()?);
        let (on, pk) = keys.get(&m.key_id)?;
        on.then(|| (m.key_id, pk.clone()))
    });
    let ctx = KeyChangeCtx {
        org_id: &log.org_id,
        change: ch,
        current,
        next,
        facts: &facts,
        master_on_chain,
    };
    let landed = log.holds(next);
    if !landed {
        let decoded = hex::decode(first.unsigned_hex())
            .ok()
            .and_then(|b| decode_update(&b));
        problems.extend(grow::review_identity_update(
            decoded.as_ref(),
            &first.body,
            &ctx,
        ));
    }
    let high = next.slot("high").map_or(u32::MAX, |(k, _)| k.key_id);
    let expect = Expect {
        network: &log.network,
        org_id: &log.org_id,
        key_id: high,
        cid: &next.cid,
        slot: "high",
        forge: a.forge,
        roster: Roster::of_ceremony(next, None),
    };
    // Exactly the parts a key change has (§12.4): the roster when the new set may publish one,
    // then the profile with only its declared link changed. Nothing else rides along.
    let want: &[&str] = if grow::roster_allowed(next) {
        &["org", "profile"]
    } else {
        &["profile"]
    };
    let later: Vec<&String> = req.proposals.iter().skip(1).collect();
    if later.len() != want.len() {
        problems.push("it has other parts than a change of signers".into());
    }
    let stored = crate::profile::read_profile_doc(a.client, a.forge, &log.org_id).await?;
    let mut reviews = Vec::new();
    for (id, doc_type) in later.iter().zip(want) {
        let r = review::review_offline(&expect, &log.state.proposals[*id]);
        problems.extend(r.problems.iter().cloned());
        if let Some(d) = &r.decoded {
            if d.document_type != *doc_type {
                problems.push("it has other parts than a change of signers".into());
            } else if d.document_type == crate::profile::DOC_PROFILE
                && !review::same_fields(
                    &d.properties,
                    &expected_profile(stored.as_ref(), &log.network, next),
                )
            {
                problems.push("its profile part changes more than the N-of-M link".into());
            }
        }
        reviews.push(r);
    }
    if reviews.iter().all(review::Reviewed::ok) && review::refused_offline(&reviews) {
        problems.push("two of its parts share a nonce, or it sets protected profile fields".into());
    }
    let mut out: Vec<String> = Vec::new();
    for p in problems {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    Ok(out)
}

/// Finish a fully signed key change (§12.4): part 1 first (the master's signature, each new key's
/// proof), then the later parts, each confirmed with a proved read and reported.
async fn finish_key_change(
    log: &mut OrgLog,
    a: &Actor<'_>,
    ch: &Change,
    current: &Ceremony,
    next: &Ceremony,
    req: &Request,
) -> Result<Status> {
    let first = req.proposals[0].clone();
    if !log.holds(next) {
        let combined = member::combine(&log.state, &first)?;
        let master = grow::master_slot(current).ok_or(OrgError::NotReady)?;
        let master_sig = combined
            .get(&format!("{}/{}", current.cid, master.slot))
            .ok_or(OrgError::NotReady)?
            .signature;
        let pops: BTreeMap<u32, [u8; 96]> = next
            .config
            .keys
            .iter()
            .map(|k| {
                combined
                    .get(&format!("{}/{}", next.cid, k.slot))
                    .map(|c| (k.key_id, c.signature))
                    .ok_or(OrgError::NotReady)
            })
            .collect::<std::result::Result<_, _>>()?;
        let decoded = decode_update(
            &hex::decode(log.state.proposals[&first].unsigned_hex()).unwrap_or_default(),
        )
        .ok_or_else(|| Error::Config("part 1 is not an identity update".into()))?;
        let signed = decoded.update.signed(&master_sig, &pops)?;
        let sent = a.client.broadcast_identity_transition(&signed).await;
        if let Err(e) = sent {
            log.refresh(a.client).await?;
            if !log.holds(next) {
                report(
                    log,
                    a,
                    &first,
                    json!({ "ok": false, "error": e.to_string() }),
                )
                .await?;
                return Err(e);
            }
        }
        let mut confirmed = false;
        for _ in 0..CONFIRM_ATTEMPTS {
            log.refresh(a.client).await?;
            if log.holds(next) {
                confirmed = true;
                break;
            }
            tokio::time::sleep(CONFIRM_DELAY).await;
        }
        report(
            log,
            a,
            &first,
            json!({ "ok": true, "confirmed": confirmed }),
        )
        .await?;
        if !confirmed {
            return Ok(Status::Signing {
                have: next.config.threshold,
                need: next.config.threshold,
                request: req.id.clone(),
            });
        }
    }
    if next.config.index_of(&a.keys.auth_pub).is_some() {
        log.ensure_share(a, &next.cid).await?;
    }
    finish_documents(log, a, ch, next).await
}

/// Broadcast the key change's later parts that are signed and not on Platform yet.
#[allow(clippy::many_single_char_names)]
async fn finish_documents(
    log: &mut OrgLog,
    a: &Actor<'_>,
    ch: &Change,
    next: &Ceremony,
) -> Result<Status> {
    let Some(req) = log.key_change_request(ch) else {
        return Ok(Status::Done);
    };
    for id in req.proposals.iter().skip(1) {
        let p = &log.state.proposals[id];
        let Ok(d) = decode_unsigned(&hex::decode(p.unsigned_hex()).unwrap_or_default()) else {
            continue;
        };
        let claimed = p.status == ProposalStatus::Executed;
        let f = super::session::facts(a.client, &d).await?;
        if request::landed(&d.action, &f, claimed) {
            if !claimed {
                report(log, a, id, json!({ "ok": true, "confirmed": true })).await?;
            }
            continue;
        }
        if !p.status.is_signed() {
            let (have, need) = request::collected(&log.state, &req);
            return Ok(Status::Signing {
                have,
                need,
                request: req.id.clone(),
            });
        }
        let combined = member::combine(&log.state, id)?;
        let sig = combined
            .get(&format!("{}/high", next.cid))
            .ok_or(OrgError::NotReady)?
            .signature;
        let signed = attach_signature(&hex::decode(p.unsigned_hex()).unwrap_or_default(), &sig)?;
        let sent = match a.client.broadcast_signed(&d.document_type, &signed).await {
            Ok(BroadcastOutcome::Applied | BroadcastOutcome::AlreadyExists) => Ok(()),
            // this part landed earlier, or another write took its nonce: only Platform can say
            Ok(BroadcastOutcome::NonceConsumed) => {
                if request::landed(&d.action, &super::session::facts(a.client, &d).await?, true) {
                    Ok(())
                } else {
                    Err(Error::Config(format!(
                        "another write by the organization used the nonce of its {} part",
                        d.document_type
                    )))
                }
            }
            Err(e) => Err(e),
        };
        if let Err(e) = sent {
            report(log, a, id, json!({ "ok": false, "error": e.to_string() })).await?;
            return Err(e);
        }
        let confirmed = super::session::confirm(a.client, &d).await;
        report(log, a, id, json!({ "ok": true, "confirmed": confirmed })).await?;
        if !confirmed {
            return Ok(Status::Signing {
                have: next.config.threshold,
                need: next.config.threshold,
                request: req.id.clone(),
            });
        }
    }
    Ok(Status::Done)
}

async fn report(log: &mut OrgLog, a: &Actor<'_>, proposal_id: &str, result: Value) -> Result<()> {
    let e = member::record_broadcast(a.keys, &log.room, proposal_id, result, &now_iso())?;
    log.post(a.engine, e).await
}

/// Sign `w` with a 1-of-1 key's share and broadcast it at once (§12.5 "1 of 1 actions"), then
/// confirm it with a proved read.
pub async fn sign_and_broadcast(
    client: &PlatformClient,
    w: &UnsignedWrite,
    share: &Scalar,
) -> Result<bool> {
    let sig = bls::sign_share(share, &w.signable);
    let signed = attach_signature(&w.unsigned, &sig)?;
    let d = decode_unsigned(&w.unsigned)?;
    if client.broadcast_signed(&w.document_type, &signed).await? == BroadcastOutcome::NonceConsumed
        && !request::landed(&d.action, &super::session::facts(client, &d).await?, true)
    {
        return Err(Error::Config(
            "another write by the organization used this write's nonce: nothing changed; run the same command again".into(),
        ));
    }
    Ok(super::session::confirm(client, &d).await)
}

/// The organization's IdentityCreate (§12.5 step 4): the 1-of-1 ceremony's four keys, each with
/// its proof (t = 1: the share is the key), funded by `proof` and signed by `lock`.
pub async fn register_identity(
    log: &mut OrgLog,
    a: &Actor<'_>,
    cid: &str,
    proof: &LockProof,
    lock: &LockKey,
) -> Result<()> {
    let c = log
        .state
        .ceremonies
        .get(cid)
        .cloned()
        .ok_or_else(|| OrgError::Malformed(format!("unknown ceremony {cid}")))?;
    if c.config.threshold != 1 {
        return Err(Error::Config(
            "only a 1-of-1 organization is registered by one member".into(),
        ));
    }
    let shares = member::recover_shares(a.seed, a.keys, &log.state, cid)?;
    let create = IdentityCreate {
        keys: grow::set_keys(&c).ok_or(OrgError::NotReady)?,
        proof: proof.clone(),
    };
    if create.identity_id()? != log.org_id {
        return Err(Error::Config(
            "the asset lock is for another organization id".into(),
        ));
    }
    let (_, signable) = create.unsigned()?;
    let pops: BTreeMap<u32, [u8; 96]> = c
        .config
        .keys
        .iter()
        .map(|k| {
            shares
                .get(&k.slot)
                .map(|s| (k.key_id, bls::sign_share(s, &signable)))
                .ok_or(OrgError::NotReady)
        })
        .collect::<std::result::Result<_, _>>()?;
    let signed = create.signed(&pops, &lock.secret_bytes())?;
    if let Err(e) = a.client.broadcast_identity_transition(&signed).await {
        log.refresh(a.client).await?;
        if log.identity.is_none() {
            return Err(e);
        }
    }
    for _ in 0..CONFIRM_ATTEMPTS {
        log.refresh(a.client).await?;
        if log.identity.is_some() {
            return Ok(());
        }
        tokio::time::sleep(CONFIRM_DELAY).await;
    }
    Err(Error::Platform(
        "the organization's identity is not readable yet; run the same command again".into(),
    ))
}

/// The new organization's first profile (§12.5 step 5, §12.9.7): its name and the declared
/// `1 of 1` link, signed at once by its `high` key. Nothing when it has a profile.
pub async fn first_profile(log: &OrgLog, a: &Actor<'_>, cid: &str) -> Result<bool> {
    let identity = log.identity.as_ref().ok_or(Error::NotFound)?;
    if crate::profile::read_profile_doc(a.client, a.forge, &log.org_id)
        .await?
        .is_some()
    {
        return Ok(false);
    }
    let c = &log.state.ceremonies[cid];
    let (high, _) = c.slot("high").ok_or(OrgError::NotReady)?;
    let shares = member::recover_shares(a.seed, a.keys, &log.state, cid)?;
    let writer = OrgWriter::new(a.client, identity, high.key_id)?;
    let fields = crate::rules::profile::ProfileFields {
        display_name: Some(c.config.label.clone()),
        links: Some(vec![super::owner::declared_org_link(&log.network, 1, 1)]),
        ..Default::default()
    };
    let home = a.forge.home(crate::profile::DOC_PROFILE).to_string();
    let meta = a.client.fetch_contract(&home).await?;
    let nonce = a
        .client
        .proved_contract_nonce(&log.org_id, &home)
        .await?
        .tip()
        + 1;
    let w = writer
        .create(
            &meta,
            crate::profile::DOC_PROFILE,
            crate::profile::created_props(&fields),
            nonce,
        )
        .await?;
    sign_and_broadcast(a.client, &w, shares.get("high").ok_or(OrgError::NotReady)?).await
}
