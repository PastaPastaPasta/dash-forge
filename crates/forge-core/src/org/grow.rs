//! Organizations made and grown in Forge (organizations design §12): the `change` envelope that
//! starts a key set's ceremony, the member's duties in it (§12.3), and the key-change request
//! that moves the organization to the new key set (§12.4).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::platform::org_identity::{DecodedUpdate, GroupKey, IdentityUpdate};

use super::request::Note;
use super::state::Ceremony;

use super::canon::{int_of, js_len};
use super::ceremony::{
    build_completion, build_reveal, is_network, receive_shares_checked, reveal_digest, KeySlot,
};
use super::derive::{MemberKeys, Seed};
use super::envelope::{is_hex, seal, PROTOCOL};
use super::state::RoomState;
use super::OrgError;

/// The key slots of a Forge key set, in order: `(slot, purpose, security level)`.
pub const SLOTS: [(&str, &str, &str); 4] = [
    ("master", "AUTHENTICATION", "MASTER"),
    ("critical", "AUTHENTICATION", "CRITICAL"),
    ("high", "AUTHENTICATION", "HIGH"),
    ("transfer", "TRANSFER", "CRITICAL"),
];

/// The most members a Forge key set has.
pub const MAX_MEMBERS: usize = 16;

/// The four slots of a key set whose first key id is `first` (§12.3 `keys`).
pub fn key_layout(first: u32) -> Vec<KeySlot> {
    SLOTS
        .iter()
        .zip(first..)
        .map(|((slot, purpose, level), key_id)| KeySlot {
            slot: (*slot).to_string(),
            key_id,
            purpose: (*purpose).to_string(),
            security_level: (*level).to_string(),
        })
        .collect()
}

/// `keys` as a `change` or `config` carries them.
pub fn keys_json(keys: &[KeySlot]) -> Value {
    Value::Array(
        keys.iter()
            .map(|k| {
                json!({
                    "slot": k.slot,
                    "keyId": k.key_id,
                    "purpose": k.purpose,
                    "securityLevel": k.security_level,
                })
            })
            .collect(),
    )
}

/// Whether `id` is a Platform identifier in its canonical base58 form.
pub fn is_identity_id(id: &str) -> bool {
    crate::platform::decode_identifier(id)
        .is_ok_and(|b| crate::platform::encode_identifier(b) == id)
}

/// A `change` body's fields (§12.3), validated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangeBody {
    pub change: String,
    pub network: String,
    pub label: String,
    pub threshold: usize,
    pub members: Vec<String>,
    pub keys: Vec<KeySlot>,
}

impl ChangeBody {
    /// Parse a `change` body: `None` unless every field is exactly as §12.3 says.
    pub fn parse(b: &Value) -> Option<Self> {
        let o = b.as_object()?;
        let allowed = [
            "forge",
            "change",
            "network",
            "label",
            "threshold",
            "members",
            "keys",
        ];
        if o.len() != allowed.len() || !allowed.iter().all(|k| o.contains_key(*k)) {
            return None;
        }
        if int_of(&b["forge"]) != Some(1) {
            return None;
        }
        let change = b["change"].as_str().filter(|c| is_hex(c, Some(8)))?;
        let network = b["network"].as_str().filter(|n| is_network(n))?;
        let label = b["label"]
            .as_str()
            .filter(|l| !l.is_empty() && js_len(l) <= 120)?;
        let members: Vec<String> = b["members"]
            .as_array()?
            .iter()
            .map(|m| m.as_str().filter(|s| is_identity_id(s)).map(str::to_string))
            .collect::<Option<_>>()?;
        let unique: BTreeSet<&String> = members.iter().collect();
        if members.is_empty() || members.len() > MAX_MEMBERS || unique.len() != members.len() {
            return None;
        }
        let threshold = usize::try_from(int_of(&b["threshold"])?)
            .ok()
            .filter(|t| (1..=members.len()).contains(t))?;
        let keys = b["keys"].as_array()?;
        let first = u32::try_from(int_of(&keys.first()?["keyId"])?)
            .ok()
            .filter(|k| *k + 3 < 1000)?;
        let layout = key_layout(first);
        if keys_json(&layout) != b["keys"] {
            return None;
        }
        Some(Self {
            change: change.to_string(),
            network: network.to_string(),
            label: label.to_string(),
            threshold,
            members,
            keys: layout,
        })
    }

    pub fn to_json(&self) -> Value {
        json!({
            "forge": 1,
            "change": self.change,
            "network": self.network,
            "label": self.label,
            "threshold": self.threshold,
            "members": self.members,
            "keys": keys_json(&self.keys),
        })
    }

    pub fn first_key_id(&self) -> u32 {
        self.keys.first().map_or(0, |k| k.key_id)
    }
}

/// A `change` as read from the log: its body, who posted it and from which identities' logs.
#[derive(Debug, Clone)]
pub struct Change {
    pub body: ChangeBody,
    /// The envelope's id.
    pub envelope: String,
    /// The author's member key.
    pub author: String,
    /// The identity that posted it: the carrier named in its `members` (§12.9.3).
    pub author_identity: String,
    pub at: String,
    /// The ceremony its earliest matching config started.
    pub cid: Option<String>,
}

/// A Forge `hello` (§12.3): the earliest one a member identity posted for a change.
#[derive(Debug, Clone)]
pub struct ForgeHello {
    pub auth_pub: String,
    pub name: String,
    pub transport_pub: String,
    pub at: String,
}

/// A new change id: 16 random hex digits.
pub fn new_change_id() -> String {
    super::request::new_group_id()
}

/// One participant of a config to make: name and keys.
#[derive(Debug, Clone)]
pub struct Joiner {
    pub name: String,
    pub auth_pub: String,
    pub transport_pub: String,
}

/// `makeConfig`: a `dti/1` ceremony config.
#[allow(clippy::too_many_arguments)]
pub fn make_config(
    room: &str,
    network: &str,
    label: &str,
    threshold: usize,
    organizer: &str,
    participants: &[Joiner],
    keys: &[KeySlot],
    created_at: &str,
) -> Value {
    let ps: Vec<Value> = participants
        .iter()
        .enumerate()
        .map(|(i, p)| {
            json!({
                "index": i + 1,
                "name": p.name,
                "authPub": p.auth_pub,
                "transportPub": p.transport_pub,
            })
        })
        .collect();
    json!({
        "protocol": PROTOCOL,
        "room": room,
        "network": network,
        "label": label,
        "threshold": threshold,
        "organizer": organizer,
        "participants": ps,
        "keys": keys_json(keys),
        "createdAt": created_at,
    })
}

/// Where a member is in a ceremony, and what it posts next (`nextCeremonyStep`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Accept,
    Commit,
    Reveal,
    Complete,
    Complain,
    /// Waiting for the other members: `accepts`, `commits`, `reveals` or `completions`.
    Wait(&'static str),
    Done,
    Failed(String),
}

/// The member's next step in ceremony `cid`, and the envelopes it posts for it (stamped `at`).
/// Accepting and committing are two steps, so a driver loops until it waits.
pub fn next_step(
    seed: &Seed,
    keys: &MemberKeys,
    state: &RoomState,
    cid: &str,
    at: &str,
) -> Result<(Step, Vec<Value>), OrgError> {
    let c = state
        .ceremonies
        .get(cid)
        .ok_or_else(|| OrgError::Malformed(format!("unknown ceremony {cid}")))?;
    let me = c
        .config
        .index_of(&keys.auth_pub)
        .ok_or(OrgError::NotAMember)?;
    let room = c.config.room.as_str();
    let n = c.config.n();
    if c.is_complete() {
        return Ok((Step::Done, Vec::new()));
    }
    if let Some(why) = &c.failure {
        return Ok((Step::Failed(why.clone()), Vec::new()));
    }
    let (accepts, commits, _, _) = c.counts();
    if !c.accepted(me) {
        let e = seal(keys, room, "accept", json!({ "cid": cid }), at)?;
        return Ok((Step::Accept, vec![e]));
    }
    // A Forge ceremony commits right after accepting (§12.9.5); `dti` waits for every accept.
    if accepts < n && c.change.is_none() {
        return Ok((Step::Wait("accepts"), Vec::new()));
    }
    let Some(committed) = c.commit_of(me) else {
        let reveal = build_reveal(seed, keys, &c.config, cid)?;
        let body = json!({ "cid": cid, "digest": reveal_digest(&reveal)? });
        return Ok((
            Step::Commit,
            vec![seal(keys, room, "dkg-commit", body, at)?],
        ));
    };
    if commits < n {
        return Ok((Step::Wait("commits"), Vec::new()));
    }
    if !c.revealed(me) {
        let reveal = build_reveal(seed, keys, &c.config, cid)?;
        if reveal_digest(&reveal)? != committed {
            return Err(OrgError::Share(
                "my reveal no longer matches my commitment (another recovery phrase?)".into(),
            ));
        }
        let mut body = json!({ "cid": cid });
        body["reveal"] = reveal;
        return Ok((
            Step::Reveal,
            vec![seal(keys, room, "dkg-reveal", body, at)?],
        ));
    }
    let Some((reveals, digests)) = c.chosen_reveals() else {
        return Ok((Step::Wait("reveals"), Vec::new()));
    };
    if c.completed_by(me) || c.complained_by(me) {
        return Ok((Step::Wait("completions"), Vec::new()));
    }
    let (shares, complaints) = receive_shares_checked(seed, keys, &c.config, cid, &reveals)?;
    if !complaints.is_empty() {
        let envelopes = complaints
            .iter()
            .map(|x| seal(keys, room, "dkg-complaint", x.body(cid), at))
            .collect::<Result<Vec<_>, _>>()?;
        return Ok((Step::Complain, envelopes));
    }
    let body = build_completion(&c.config, cid, &reveals, &digests, &shares)?;
    Ok((
        Step::Complete,
        vec![seal(keys, room, "dkg-complete", body, at)?],
    ))
}

// --- the key change (§12.4) -------------------------------------------------------------------

/// A completed ceremony's group keys, in slot order.
pub fn set_keys(c: &Ceremony) -> Option<Vec<GroupKey>> {
    c.config
        .keys
        .iter()
        .map(|k| {
            Some(GroupKey {
                key_id: k.key_id,
                purpose: k.purpose.clone(),
                security_level: k.security_level.clone(),
                public_key: c.slot(&k.slot)?.1.group_public_key.clone(),
            })
        })
        .collect()
}

/// The ceremony's AUTHENTICATION/MASTER slot.
pub fn master_slot(c: &Ceremony) -> Option<&KeySlot> {
    c.config
        .keys
        .iter()
        .find(|k| k.purpose == "AUTHENTICATION" && k.security_level == "MASTER")
}

/// The key change's requirements: the current master, then each slot of the new set.
pub fn key_change_requirements(
    current: &Ceremony,
    next: &Ceremony,
) -> Option<Vec<(String, String)>> {
    let master = master_slot(current)?;
    Some(
        std::iter::once((current.cid.clone(), master.slot.clone()))
            .chain(
                next.config
                    .keys
                    .iter()
                    .map(|k| (next.cid.clone(), k.slot.clone())),
            )
            .collect(),
    )
}

/// What the key change needs to know of the organization's identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityFacts {
    pub revision: u64,
    pub nonce: u64,
    /// Every key id on the identity, enabled or not.
    pub key_ids: Vec<u32>,
    pub enabled_key_ids: Vec<u32>,
}

/// The first key id of a change's new set: 0 at creation, else one above the highest key id on
/// the identity.
pub fn first_key_id(key_ids: &[u32]) -> u32 {
    key_ids.iter().max().map_or(0, |m| m + 1)
}

pub fn key_change_title(next: &Ceremony) -> String {
    format!(
        "Change signers to {} of {}",
        next.config.threshold,
        next.config.n()
    )
}

/// Whether the new set may publish an `org` roster (the contract needs 2 ≤ t and 2 ≤ n).
pub fn roster_allowed(next: &Ceremony) -> bool {
    next.config.threshold >= 2 && next.config.n() >= 2
}

/// Part 1's IdentityUpdate: the new set's keys added, every enabled key disabled (ascending),
/// signed by the current master.
pub fn key_change_update(
    org_id: &str,
    current: &Ceremony,
    next: &Ceremony,
    facts: &IdentityFacts,
) -> Option<IdentityUpdate> {
    let mut disable = facts.enabled_key_ids.clone();
    disable.sort_unstable();
    Some(IdentityUpdate {
        identity_id: org_id.to_string(),
        revision: facts.revision + 1,
        nonce: facts.nonce + 1,
        add: set_keys(next)?,
        disable,
        signer_key_id: master_slot(current)?.key_id,
    })
}

/// Part 1 as a proposal body (§12.4, §12.9.6).
pub fn identity_update_body(
    network: &str,
    change_id: &str,
    update: &IdentityUpdate,
    current: &Ceremony,
    next: &Ceremony,
    of: usize,
) -> Result<Value, OrgError> {
    let (unsigned, signable) = update
        .unsigned()
        .map_err(|e| OrgError::Malformed(e.to_string()))?;
    let master = master_slot(current)
        .ok_or_else(|| OrgError::Malformed("the current key set has no master key".into()))?;
    let added: Vec<(String, String)> = next
        .config
        .keys
        .iter()
        .map(|k| (next.cid.clone(), k.slot.clone()))
        .collect();
    let requirements: Vec<Value> = key_change_requirements(current, next)
        .unwrap_or_default()
        .into_iter()
        .map(|(cid, slot)| json!({ "cid": cid, "slot": slot }))
        .collect();
    let note = Note {
        group: change_id.to_string(),
        seq: 0,
        of,
        title: key_change_title(next),
    };
    Ok(json!({
        "network": network,
        "unsigned": hex::encode(unsigned),
        "signable": hex::encode(signable),
        "requirements": requirements,
        "intent": update.intent(&added, (&current.cid, &master.slot)),
        "derived": {},
        "note": note.to_json(),
    }))
}

/// A document write as a proposal body (§9) signed by slot `slot` of ceremony `cid`.
pub fn document_part_body(
    network: &str,
    w: &crate::platform::org::UnsignedWrite,
    cid: &str,
    slot: &str,
    note: &Note,
) -> Value {
    let mut intent = w.intent.clone();
    intent["signer"]["cid"] = json!(cid);
    intent["signer"]["slot"] = json!(slot);
    json!({
        "network": network,
        "unsigned": hex::encode(&w.unsigned),
        "signable": hex::encode(&w.signable),
        "requirements": [{ "cid": cid, "slot": slot }],
        "intent": intent,
        "derived": super::session::derived(w),
        "note": note.to_json(),
    })
}

/// What a key change's part 1 is reviewed against.
#[derive(Debug, Clone)]
pub struct KeyChangeCtx<'a> {
    pub org_id: &'a str,
    pub change: &'a Change,
    pub current: &'a Ceremony,
    pub next: &'a Ceremony,
    pub facts: &'a IdentityFacts,
    /// The current master key as the identity holds it (enabled): `(key id, public key hex)`.
    pub master_on_chain: Option<(u32, String)>,
}

/// What review finds wrong with a key change's part 1 (§12.4 "Review"), in forge-web's words.
pub fn review_identity_update(
    d: Option<&DecodedUpdate>,
    body: &Value,
    ctx: &KeyChangeCtx<'_>,
) -> Vec<String> {
    let Some(d) = d else {
        return vec!["it is not an identity update".into()];
    };
    let mut problems: Vec<String> = Vec::new();
    let u = &d.update;
    if !d.canonical {
        problems.push("its bytes do not re-encode to themselves".into());
    }
    if u.identity_id != ctx.org_id {
        problems.push("it changes another identity, not the organization".into());
    }
    if !d.plain {
        problems.push(
            "it raises the fee, already carries a signature or adds keys of another kind".into(),
        );
    }
    if body["signable"].as_str() != Some(hex::encode(&d.signable).as_str()) {
        problems.push("the bytes to sign are not the transition's".into());
    }
    let master = master_slot(ctx.current);
    let current_master = master
        .and_then(|m| ctx.current.slot(&m.slot))
        .map(|(_, k)| k.group_public_key.clone());
    let signed_by_master = master.is_some_and(|m| {
        u.signer_key_id == m.key_id
            && ctx.master_on_chain.as_ref()
                == Some(&(m.key_id, current_master.clone().unwrap_or_default()))
    });
    if !signed_by_master {
        problems.push("it is not signed with the organization's current master key".into());
    }
    if u.revision != ctx.facts.revision + 1 {
        problems.push("its revision is not the identity's next".into());
    }
    if u.nonce != ctx.facts.nonce + 1 {
        problems.push("its nonce is not the identity's next".into());
    }
    let want = set_keys(ctx.next);
    if want.is_none() {
        problems.push("its new keys are not from a finished key ceremony".into());
    }
    let change_ids: Vec<u32> = ctx.change.body.keys.iter().map(|k| k.key_id).collect();
    let got_ids: Vec<u32> = u.add.iter().map(|k| k.key_id).collect();
    if want.as_ref() != Some(&u.add)
        || change_ids != got_ids
        || ctx.next.change.as_deref() != Some(ctx.change.body.change.as_str())
    {
        problems.push("its new keys are not the new key set's".into());
    }
    let mut enabled = ctx.facts.enabled_key_ids.clone();
    enabled.sort_unstable();
    let mut disabled = u.disable.clone();
    disabled.sort_unstable();
    if disabled != enabled {
        problems.push("it does not disable exactly the identity's enabled keys".into());
    }
    let posted: Vec<(String, String)> = body["requirements"]
        .as_array()
        .map(|rs| {
            rs.iter()
                .map(|r| {
                    (
                        r["cid"].as_str().unwrap_or_default().to_string(),
                        r["slot"].as_str().unwrap_or_default().to_string(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    if Some(posted) != key_change_requirements(ctx.current, ctx.next) {
        problems.push("it asks for signatures from other keys than the key change needs".into());
    }
    problems
}

/// Whether part 1 is on Platform (§12.4 "Done"): the identity reached its revision and holds the
/// new set's four keys, enabled. `keys`: the identity's keys by id, `(enabled, public key hex)`.
pub fn identity_update_landed(
    next: &Ceremony,
    revision_now: u64,
    keys: &BTreeMap<u32, (bool, String)>,
    revision: u64,
) -> bool {
    revision_now >= revision
        && set_keys(next).is_some_and(|want| {
            want.iter().all(|k| {
                keys.get(&k.key_id)
                    .is_some_and(|(enabled, pk)| *enabled && *pk == k.public_key)
            })
        })
}
