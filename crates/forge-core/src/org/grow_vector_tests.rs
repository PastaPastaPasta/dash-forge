//! forge-web's shared growth vector (`forge-contracts/fixtures/org/grow-v1.json`): dg rebuilds
//! every envelope, ceremony id, group key, proposal body, signature and transition in it byte for
//! byte, from the members' phrases and the vector's times (organizations design §12).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::platform::identity::{LockKey, LockProof};
use crate::platform::org::{attach_signature, high_group_key, properties_json};
use crate::platform::org_identity::{decode_update, IdentityCreate};
use crate::platform::FieldValue;

use super::derive::{MemberKeys, Seed};
use super::envelope::{self, seal};
use super::grow::{self, ChangeBody, IdentityFacts, Joiner, KeyChangeCtx};
use super::member::{self, Shares};
use super::request::Note;
use super::state::{reduce_with, ProposalStatus, RoomState};
use super::transport::{self, Roster, Timed};
use super::{bls, owner};

fn vector() -> Value {
    serde_json::from_str(include_str!(
        "../../../../forge-contracts/fixtures/org/grow-v1.json"
    ))
    .unwrap()
}

struct Member {
    name: String,
    identity: String,
    seed: Seed,
    keys: MemberKeys,
}

fn members(v: &Value) -> Vec<Member> {
    v["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| {
            let seed = Seed::from_phrase(m["mnemonic"].as_str().unwrap(), "").unwrap();
            let keys = MemberKeys::derive(&seed);
            assert_eq!(keys.auth_pub, m["authPub"].as_str().unwrap());
            assert_eq!(keys.transport_pub, m["transportPub"].as_str().unwrap());
            Member {
                name: m["name"].as_str().unwrap().to_string(),
                identity: m["identity"].as_str().unwrap().to_string(),
                seed,
                keys,
            }
        })
        .collect()
}

fn by_name<'a>(ms: &'a [Member], name: &str) -> &'a Member {
    ms.iter().find(|m| m.name == name).unwrap()
}

fn by_key<'a>(ms: &'a [Member], auth: &str) -> &'a Member {
    ms.iter().find(|m| m.keys.auth_pub == auth).unwrap()
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

/// The log as `reduce` reads it from Platform: each envelope carried by its author's identity,
/// at its own time.
struct Log(Vec<Timed>);

impl Log {
    fn push(&mut self, e: &Value, carrier: &str) {
        self.0.push(Timed {
            id: envelope::id(e).unwrap(),
            envelope: e.clone(),
            at: s(e, "at").to_string(),
            carriers: BTreeSet::from([carrier.to_string()]),
        });
    }

    fn state(&self, room: &str) -> RoomState {
        reduce_with(&[], &self.0, Some(room), Vec::new())
    }
}

/// Rebuild one ceremony's envelopes (change, hellos, config, then each member's steps) and
/// check each against the vector's, adding them to `log`. Returns the ceremony id.
fn rebuild_ceremony(v: &Value, ms: &[Member], envelopes: &[Value], log: &mut Log) -> String {
    let room = s(v, "room");
    let mut cid = String::new();
    for want in envelopes {
        let from = by_key(ms, s(want, "from"));
        let at = s(want, "at");
        let body = &want["body"];
        let got = match s(want, "type") {
            "change" => {
                let change = ChangeBody::parse(body).unwrap();
                assert_eq!(&change.to_json(), body);
                seal(&from.keys, room, "change", change.to_json(), at).unwrap()
            }
            "hello" => seal(
                &from.keys,
                room,
                "hello",
                json!({ "name": from.name, "transportPub": from.keys.transport_pub, "change": body["change"] }),
                at,
            )
            .unwrap(),
            "config" => {
                let state = log.state(room);
                let change = state
                    .changes
                    .values()
                    .find(|c| c.author == from.keys.auth_pub && c.cid.is_none())
                    .unwrap();
                let joiners: Vec<Joiner> = change
                    .body
                    .members
                    .iter()
                    .map(|identity| {
                        let h = &state.forge_hellos[&(change.body.change.clone(), identity.clone())];
                        Joiner {
                            name: h.name.clone(),
                            auth_pub: h.auth_pub.clone(),
                            transport_pub: h.transport_pub.clone(),
                        }
                    })
                    .collect();
                let config = grow::make_config(
                    room,
                    &change.body.network,
                    &change.body.label,
                    change.body.threshold,
                    &from.keys.auth_pub,
                    &joiners,
                    &change.body.keys,
                    s(&body["config"], "createdAt"),
                );
                seal(&from.keys, room, "config", json!({ "config": config }), at).unwrap()
            }
            _ => {
                let state = log.state(room);
                cid = state
                    .ceremonies
                    .values()
                    .find(|c| !c.is_complete() && c.config.index_of(&from.keys.auth_pub).is_some())
                    .map(|c| c.cid.clone())
                    .unwrap();
                let (_, out) = grow::next_step(&from.seed, &from.keys, &state, &cid, at).unwrap();
                assert_eq!(out.len(), 1, "{} {}", from.name, s(want, "type"));
                out[0].clone()
            }
        };
        assert_eq!(&got, want, "{} {}", from.name, s(want, "type"));
        log.push(&got, &from.identity);
    }
    assert!(log.state(room).ceremonies[&cid].is_complete());
    cid
}

fn slot_keys_match(state: &RoomState, cid: &str, keys: &Value) {
    let c = &state.ceremonies[cid];
    for (slot, k) in keys.as_object().unwrap() {
        let (ks, sk) = c.slot(slot).unwrap();
        assert_eq!(
            ks.key_id,
            u32::try_from(k["keyId"].as_u64().unwrap()).unwrap()
        );
        assert_eq!(sk.group_public_key, s(k, "groupPublicKey"), "{slot}");
    }
}

/// A document write's intent (§9) from dg's own properties, with the vector's entropy, nonce and
/// stored revision; rebuilt by dg's builder and signed by `key`.
async fn document_part(
    v: &Value,
    contract: &str,
    doc_type: &str,
    props: &BTreeMap<String, FieldValue>,
    spec: &Value,
    key_id: u32,
    group_key: &str,
) -> crate::platform::org::UnsignedWrite {
    let mut document = json!({
        "action": spec["spec"]["action"],
        "documentType": doc_type,
        "properties": properties_json(props),
    });
    if s(&spec["spec"], "action") == "create" {
        document["entropy"] = spec["entropy"].clone();
    } else {
        document["id"] = spec["spec"]["documentId"].clone();
        document["revision"] = spec["spec"]["revision"].clone();
    }
    assert_eq!(
        document["properties"], spec["spec"]["data"],
        "{doc_type} properties"
    );
    let intent = json!({
        "type": "document",
        "userFeeIncrease": 0,
        "ownerId": v["orgId"],
        "contractId": contract,
        "identityContractNonce": spec["nonce"],
        "document": document,
    });
    let key = high_group_key(key_id, group_key).unwrap();
    crate::platform::org::tests::rebuild_with(
        &intent,
        dash_sdk::dpp::version::PlatformVersion::get(15).unwrap(),
        &key,
    )
    .await
}

fn shares_of(m: &Member, state: &RoomState, cid: &str) -> Option<Shares> {
    member::recover_shares(&m.seed, &m.keys, state, cid).ok()
}

/// The 1-of-1 creation (§12.5): the ceremony, the member binding and sealed share, the
/// IdentityCreate with its four proofs and asset-lock signature, and the first profile.
#[tokio::test]
async fn rebuilds_the_one_of_one_creation() {
    let v = vector();
    let ms = members(&v);
    let alice = by_name(&ms, "alice");
    let (room, org, network) = (s(&v, "room"), s(&v, "orgId"), s(&v, "network"));
    let solo = &v["solo"];
    let order = [
        "change",
        "hello",
        "config",
        "accept",
        "dkg-commit",
        "dkg-reveal",
        "dkg-complete",
    ];
    let envelopes: Vec<Value> = order.iter().map(|t| solo["envelopes"][t].clone()).collect();
    let mut log = Log(Vec::new());
    let cid = rebuild_ceremony(&v, &ms, &envelopes, &mut log);
    assert_eq!(cid, s(solo, "cid"));
    for (e, id) in envelopes
        .iter()
        .zip(solo["envelopeIds"].as_array().unwrap())
    {
        assert_eq!(envelope::id(e).unwrap(), id.as_str().unwrap());
    }
    let state = log.state(room);
    slot_keys_match(&state, &cid, &solo["keys"]);
    let c = &state.ceremonies[&cid];
    assert_eq!(c.change.as_deref(), Some(s(solo, "change")));

    // the member binding and the sealed share of the signing slot
    let proof = transport::member_proof(&alice.keys, network, org, &alice.identity);
    assert_eq!(hex::encode(proof), s(&solo["orgMember"], "proof"));
    let shares = shares_of(alice, &state, &cid).unwrap();
    let nonce: [u8; 24] = hex::decode(s(&solo["orgShare"], "nonce"))
        .unwrap()
        .try_into()
        .unwrap();
    let sealed = transport::seal_share(
        &alice.seed,
        network,
        org,
        &cid,
        shares.get("high").unwrap(),
        nonce,
    );
    assert_eq!(hex::encode(sealed), s(&solo["orgShare"], "sealed"));

    // IdentityCreate: each key proves itself (t = 1: the share is the key)
    let ic = &solo["identityCreate"];
    let lock =
        LockKey::registration(alice.seed.bytes(), &crate::network::Network::Testnet, 0).unwrap();
    assert_eq!(lock.path, s(ic, "lockKeyPath"));
    assert_eq!(hex::encode(lock.public_key()), s(ic, "lockPublicKey"));
    let create = IdentityCreate {
        keys: grow::set_keys(c).unwrap(),
        proof: LockProof::Chain {
            txid: s(&ic["assetLockProof"], "txid").to_string(),
            height: u32::try_from(ic["assetLockProof"]["height"].as_u64().unwrap()).unwrap(),
        },
    };
    assert_eq!(create.identity_id().unwrap(), s(ic, "identityId"));
    assert_eq!(s(ic, "identityId"), org);
    let (unsigned, signable) = create.unsigned().unwrap();
    assert_eq!(hex::encode(&unsigned), s(ic, "unsigned"));
    assert_eq!(hex::encode(&signable), s(ic, "signable"));
    let mut pops = BTreeMap::new();
    for k in &c.config.keys {
        let pop = bls::sign_share(shares.get(&k.slot).unwrap(), &signable);
        assert_eq!(hex::encode(pop), s(&ic["pops"], &k.key_id.to_string()));
        pops.insert(k.key_id, pop);
    }
    let signed = create.signed(&pops, &lock.secret_bytes()).unwrap();
    assert_eq!(hex::encode(signed), s(ic, "signed"));

    // the first profile, signed at once by the new high key
    let p = &solo["profile"];
    let high = &solo["keys"]["high"];
    let fields = crate::rules::profile::ProfileFields {
        display_name: Some("Acme".into()),
        links: Some(vec![owner::declared_org_link(network, 1, 1)]),
        ..Default::default()
    };
    let profile_props = crate::profile::created_props(&fields);
    let w = document_part(
        &v,
        s(&p["spec"], "contractId"),
        "profile",
        &profile_props,
        &json!({ "spec": p["spec"], "entropy": p["entropy"], "nonce": p["nonce"] }),
        2,
        s(high, "groupPublicKey"),
    )
    .await;
    assert_eq!(hex::encode(&w.unsigned), s(p, "unsigned"));
    assert_eq!(hex::encode(&w.signable), s(p, "signable"));
    assert_eq!(w.document_id, s(p, "documentId"));
    let sig = bls::sign_share(shares.get("high").unwrap(), &w.signable);
    assert_eq!(
        hex::encode(attach_signature(&w.unsigned, &sig).unwrap().bytes),
        s(p, "signed")
    );
    assert_eq!(
        owner::parse_declared_org(&owner::declared_org_link(network, 1, 1), network),
        Some((1, 1))
    );
}

/// One growth step: its ceremony, then the key-change request: every part's body and envelope,
/// every member's approvals, the combined signatures, the proofs and each signed transition.
#[allow(clippy::too_many_lines)] // the whole growth step, in the vector's order
async fn rebuild_growth(
    v: &Value,
    ms: &[Member],
    log: &mut Log,
    prev_cid: &str,
    section: &str,
) -> String {
    let (room, org, network) = (s(v, "room"), s(v, "orgId"), s(v, "network"));
    let sec = &v[section];
    let envelopes: Vec<Value> = sec["envelopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["envelope"].clone())
        .collect();
    let cid = rebuild_ceremony(v, ms, &envelopes, log);
    assert_eq!(cid, s(sec, "cid"));
    let state = log.state(room);
    slot_keys_match(&state, &cid, &sec["keys"]);
    let next = state.ceremonies[&cid].clone();
    let current = state.ceremonies[prev_cid].clone();
    for (slot, list) in sec["pubShares"].as_object().unwrap() {
        let shares: Vec<String> = next
            .slot(slot)
            .unwrap()
            .1
            .public_shares
            .values()
            .cloned()
            .collect();
        let want: Vec<String> = list
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect();
        assert_eq!(shares, want, "{slot}");
    }
    let change = state.changes[s(sec, "change")].clone();
    let author = by_key(ms, &change.author);

    // part 1: the identity update
    let before = &sec["identityBefore"];
    let ids = |k: &str| -> Vec<u32> {
        before[k]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| u32::try_from(x.as_u64().unwrap()).unwrap())
            .collect()
    };
    let facts = IdentityFacts {
        revision: s(before, "revision").parse().unwrap(),
        nonce: s(before, "nonce").parse().unwrap(),
        key_ids: ids("keyIds"),
        enabled_key_ids: ids("enabledKeyIds"),
    };
    assert_eq!(
        grow::first_key_id(&facts.key_ids),
        change.body.first_key_id()
    );
    let req = &sec["request"];
    let parts = req["parts"].as_array().unwrap();
    let of = parts.len();
    let update = grow::key_change_update(org, &current, &next, &facts).unwrap();
    let body =
        grow::identity_update_body(network, &change.body.change, &update, &current, &next, of)
            .unwrap();
    assert_eq!(body, parts[0]["body"], "part 1 body");
    let decoded = decode_update(&hex::decode(s(&body, "unsigned")).unwrap()).unwrap();
    assert_eq!(decoded.update, update);
    let master = grow::master_slot(&current).unwrap();
    let ctx = KeyChangeCtx {
        org_id: org,
        change: &change,
        current: &current,
        next: &next,
        facts: &facts,
        master_on_chain: Some((
            master.key_id,
            current
                .slot(&master.slot)
                .unwrap()
                .1
                .group_public_key
                .clone(),
        )),
    };
    assert_eq!(
        grow::review_identity_update(Some(&decoded), &body, &ctx),
        Vec::<String>::new()
    );

    // parts 2 and 3: the roster and the profile, signed by the new high key
    let (high, high_keys) = next.slot("high").unwrap().clone();
    let mut bodies = vec![body];
    let mut writes = Vec::new();
    let title = grow::key_change_title(&next);
    assert_eq!(title, s(req, "title"));
    let roster = Roster::of_ceremony(&next, None).unwrap();
    let mut specs = vec![(
        "org",
        roster.props(),
        &req["roster"],
        s(&v["contracts"], "org"),
    )];
    let fields = crate::rules::profile::ProfileFields {
        display_name: Some("Acme".into()),
        links: Some(vec![owner::declared_org_link(
            network,
            u32::try_from(next.config.threshold).unwrap(),
            u32::try_from(next.config.n()).unwrap(),
        )]),
        ..Default::default()
    };
    specs.push((
        "profile",
        crate::profile::created_props(&fields),
        &req["profile"],
        s(&v["contracts"], "meta"),
    ));
    for (seq, (doc_type, props, spec, contract)) in specs.into_iter().enumerate() {
        let w = document_part(
            v,
            contract,
            doc_type,
            &props,
            spec,
            high.key_id,
            &high_keys.group_public_key,
        )
        .await;
        let note = Note {
            group: change.body.change.clone(),
            seq: seq + 1,
            of,
            title: title.clone(),
        };
        let b = grow::document_part_body(network, &w, &next.cid, &high.slot, &note);
        assert_eq!(b, parts[seq + 1]["body"], "part {} body", seq + 2);
        bodies.push(b);
        writes.push(w);
    }
    for (b, p) in bodies.iter().zip(parts) {
        let e = seal(
            &author.keys,
            room,
            "proposal",
            b.clone(),
            s(&p["envelope"], "at"),
        )
        .unwrap();
        assert_eq!(e, p["envelope"]);
        assert_eq!(envelope::id(&e).unwrap(), s(p, "id"));
        log.push(&e, &author.identity);
    }

    // every member's approvals, with every share it holds
    let state = log.state(room);
    let mut approvals: Vec<(String, Value)> = Vec::new();
    for (name, list) in req["approvals"].as_object().unwrap() {
        let m = by_name(ms, name);
        let held: Vec<Shares> = [prev_cid, cid.as_str()]
            .iter()
            .filter_map(|c| shares_of(m, &state, c))
            .collect();
        let held: Vec<&Shares> = held.iter().collect();
        for (p, want) in parts.iter().zip(list.as_array().unwrap()) {
            let e = member::approve_with(&held, &m.keys, &state, room, s(p, "id"), s(want, "at"))
                .unwrap();
            assert_eq!(&e, want, "{name}'s approval");
            approvals.push((m.identity.clone(), e));
        }
    }
    for (carrier, e) in &approvals {
        log.push(e, carrier);
    }
    let state = log.state(room);

    // the combined signatures, the proofs, and each signed transition
    let mut combined = Vec::new();
    for (p, want) in parts.iter().zip(req["combined"].as_array().unwrap()) {
        let id = s(p, "id");
        assert_eq!(state.proposals[id].status, ProposalStatus::Ready);
        let got = member::combine(&state, id).unwrap();
        let want = want.as_object().unwrap();
        assert_eq!(got.len(), want.len());
        for (key, w) in want {
            assert_eq!(hex::encode(got[key].signature), s(w, "signature"), "{key}");
        }
        combined.push(got);
    }
    let pops: BTreeMap<u32, [u8; 96]> = next
        .config
        .keys
        .iter()
        .map(|k| {
            (
                k.key_id,
                combined[0][&format!("{}/{}", next.cid, k.slot)].signature,
            )
        })
        .collect();
    for (k, sig) in &pops {
        assert_eq!(hex::encode(sig), s(&req["pops"], &k.to_string()));
    }
    let master_sig = combined[0][&format!("{}/{}", current.cid, master.slot)].signature;
    let signed = update.signed(&master_sig, &pops).unwrap();
    assert_eq!(hex::encode(signed), s(&req["signed"], "identityUpdate"));
    for ((w, c), name) in writes.iter().zip(&combined[1..]).zip(["roster", "profile"]) {
        let sig = c[&format!("{}/high", next.cid)].signature;
        assert_eq!(
            hex::encode(attach_signature(&w.unsigned, &sig).unwrap().bytes),
            s(&req["signed"], name)
        );
    }

    // each member's sealed share of the new set
    for (name, share) in sec["orgShares"].as_object().unwrap() {
        let m = by_name(ms, name);
        let mine = shares_of(m, &state, &cid).unwrap();
        let nonce: [u8; 24] = hex::decode(s(share, "nonce")).unwrap().try_into().unwrap();
        let sealed = transport::seal_share(
            &m.seed,
            network,
            org,
            &cid,
            mine.get("high").unwrap(),
            nonce,
        );
        assert_eq!(hex::encode(sealed), s(share, "sealed"), "{name}");
    }
    cid
}

/// 1 of 1 → 2 of 2 (bob joins) → 2 of 3 (carol joins), each a ceremony and a key change.
#[tokio::test]
async fn rebuilds_both_growth_steps() {
    let v = vector();
    let ms = members(&v);
    let solo = &v["solo"];
    let order = [
        "change",
        "hello",
        "config",
        "accept",
        "dkg-commit",
        "dkg-reveal",
        "dkg-complete",
    ];
    let mut log = Log(Vec::new());
    let envelopes: Vec<Value> = order.iter().map(|t| solo["envelopes"][t].clone()).collect();
    let solo_cid = rebuild_ceremony(&v, &ms, &envelopes, &mut log);
    let two = rebuild_growth(&v, &ms, &mut log, &solo_cid, "grow2of2").await;
    let three = rebuild_growth(&v, &ms, &mut log, &two, "grow2of3").await;
    assert_eq!(three, s(&v["grow2of3"], "cid"));
}
