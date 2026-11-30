//! Organizations made and grown in Forge (organizations design §12): the `change` envelope that
//! starts a key set's ceremony, the member's duties in it (§12.3), and the key-change request
//! that moves the organization to the new key set (§12.4).

use std::collections::BTreeSet;

use serde_json::{json, Value};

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
    /// The identities whose logs carried it.
    pub carriers: BTreeSet<String>,
    pub at: String,
}

/// A Forge `hello` (§12.3): a member named in a change joins it.
#[derive(Debug, Clone)]
pub struct ForgeHello {
    pub name: String,
    pub transport_pub: String,
    pub carriers: BTreeSet<String>,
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
    if accepts < n {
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
