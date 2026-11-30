//! The participant side of a key ceremony, checked against `dti` itself (the shared 2-of-3
//! vector), and Forge ceremonies on Platform (organizations design §12.3).

use std::collections::BTreeSet;

use serde_json::{json, Value};

use super::derive::{MemberKeys, Seed};
use super::envelope::{self, seal};
use super::grow::{self, ChangeBody, Joiner, Step};
use super::state::{reduce, reduce_with};
use super::transport::Timed;

fn vector() -> Value {
    serde_json::from_str(include_str!(
        "../../../../forge-contracts/fixtures/org/dti-2of3.json"
    ))
    .unwrap()
}

fn member(v: &Value, i: usize) -> (Seed, MemberKeys) {
    let m = &v["members"][i];
    let seed = Seed::from_phrase(
        m["mnemonic"].as_str().unwrap(),
        m["passphrase"].as_str().unwrap(),
    )
    .unwrap();
    let keys = MemberKeys::derive(&seed);
    (seed, keys)
}

/// Every message a member posts in `dti`'s own ceremony, rebuilt from the member's phrase and
/// the messages before it, is byte for byte the message `dti` posted.
#[test]
fn rebuilds_every_ceremony_message_of_dti() {
    let v = vector();
    let msgs: Vec<Value> = v["ceremonyMessages"].as_array().unwrap().clone();
    let room = v["room"].as_str().unwrap();
    let cid = v["cid"].as_str().unwrap();
    let members: Vec<(Seed, MemberKeys)> = (0..3).map(|i| member(&v, i)).collect();
    // the config, from the hellos
    let joiners: Vec<Joiner> = members
        .iter()
        .enumerate()
        .map(|(i, (_, k))| Joiner {
            name: format!("p{}", i + 1),
            auth_pub: k.auth_pub.clone(),
            transport_pub: k.transport_pub.clone(),
        })
        .collect();
    let original = &msgs[3]["body"]["config"];
    let config = grow::make_config(
        room,
        original["network"].as_str().unwrap(),
        original["label"].as_str().unwrap(),
        2,
        &members[0].1.auth_pub,
        &joiners,
        &grow::key_layout(0),
        original["createdAt"].as_str().unwrap(),
    );
    assert_eq!(&config, original);
    // accepts after the config, commits after every accept, reveals after every commit,
    // completions after every reveal
    for (start, phase) in [
        (4, Step::Accept),
        (7, Step::Commit),
        (10, Step::Reveal),
        (13, Step::Complete),
    ] {
        let state = reduce(&msgs[..start], Some(room));
        for (k, (seed, keys)) in members.iter().enumerate() {
            let want = &msgs[start + k];
            let (step, out) =
                grow::next_step(seed, keys, &state, cid, want["at"].as_str().unwrap()).unwrap();
            assert_eq!(step, phase);
            assert_eq!(out.len(), 1);
            assert_eq!(&out[0], want, "{phase:?} of member {}", k + 1);
        }
    }
    let state = reduce(&msgs, Some(room));
    assert!(state.ceremonies[cid].is_complete());
    let (step, _) = grow::next_step(&members[1].0, &members[1].1, &state, cid, "x").unwrap();
    assert_eq!(step, Step::Done);
}

/// A member whose share box was tampered with complains with evidence, and the complaint is
/// judged proven: the ceremony fails.
#[test]
fn a_bad_share_box_is_complained_about_and_fails_the_ceremony() {
    let v = vector();
    let mut msgs: Vec<Value> = v["ceremonyMessages"].as_array().unwrap()[..13].to_vec();
    let room = v["room"].as_str().unwrap();
    let cid = v["cid"].as_str().unwrap();
    let (seed1, keys1) = member(&v, 0);
    let (seed2, keys2) = member(&v, 1);
    // member 1 commits to and reveals a box for member 2 that encrypts a wrong share
    let state = reduce(&msgs[..7], Some(room));
    let c = &state.ceremonies[cid];
    let mut reveal = super::ceremony::build_reveal(&seed1, &keys1, &c.config, cid).unwrap();
    let p2 = c.config.participants[1].clone();
    let ctx = envelope::box_context(cid, "high", 1, 2, &keys1.transport_pub, &p2.transport_pub);
    reveal["slots"]["high"]["boxes"]["2"] =
        json!(envelope::seal_box(&keys1, &p2.transport_pub, &ctx, &"01".repeat(32)).unwrap());
    let digest = super::ceremony::reveal_digest(&reveal).unwrap();
    let at = "2026-11-24T19:30:31.700Z";
    msgs[7] = seal(
        &keys1,
        room,
        "dkg-commit",
        json!({ "cid": cid, "digest": digest }),
        at,
    )
    .unwrap();
    msgs[10] = seal(
        &keys1,
        room,
        "dkg-reveal",
        json!({ "cid": cid, "reveal": reveal }),
        at,
    )
    .unwrap();
    let state = reduce(&msgs, Some(room));
    let (step, out) = grow::next_step(&seed2, &keys2, &state, cid, at).unwrap();
    assert_eq!(step, Step::Complain);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0]["body"]["against"], json!(1));
    assert!(out[0]["body"]["evidence"]["key"].is_string());
    msgs.extend(out);
    let state = reduce(&msgs, Some(room));
    let failure = state.ceremonies[cid].failure.clone().unwrap();
    assert!(failure.contains("complained"), "{failure}");
    let (step, _) = grow::next_step(&seed1, &keys1, &state, cid, at).unwrap();
    assert!(matches!(step, Step::Failed(_)));
}

fn alice_id() -> String {
    crate::platform::encode_identifier([0xa1; 32])
}

fn timed(e: Value, carrier: &str, i: usize) -> Timed {
    Timed {
        id: envelope::id(&e).unwrap(),
        at: envelope::iso_from_ms(1_795_548_631_000 + i as u128),
        envelope: e,
        carriers: BTreeSet::from([carrier.to_string()]),
    }
}

/// A 1-of-1 Forge ceremony on Platform: change, hello, config, then the member's own steps
/// until it is complete, with no boxes.
#[test]
fn a_one_of_one_forge_ceremony_completes_from_the_log() {
    let v = vector();
    let (seed, keys) = member(&v, 0);
    let room = "org-room-for-tests";
    let change = ChangeBody {
        change: "0123456789abcdef".into(),
        network: "testnet".into(),
        label: "Acme".into(),
        threshold: 1,
        members: vec![alice_id()],
        keys: grow::key_layout(0),
    };
    assert_eq!(ChangeBody::parse(&change.to_json()), Some(change.clone()));
    let at = "2026-11-30T10:00:00.000Z";
    let mut log = vec![
        timed(seal(&keys, room, "change", change.to_json(), at).unwrap(), &alice_id(), 0),
        timed(
            seal(
                &keys,
                room,
                "hello",
                json!({ "name": "alice", "transportPub": keys.transport_pub, "change": change.change }),
                at,
            )
            .unwrap(),
            &alice_id(),
            1,
        ),
    ];
    let joiner = Joiner {
        name: "alice".into(),
        auth_pub: keys.auth_pub.clone(),
        transport_pub: keys.transport_pub.clone(),
    };
    let config = grow::make_config(
        room,
        "testnet",
        "Acme",
        1,
        &keys.auth_pub,
        &[joiner],
        &change.keys,
        at,
    );
    log.push(timed(
        seal(&keys, room, "config", json!({ "config": config }), at).unwrap(),
        &alice_id(),
        2,
    ));
    let state = reduce_with(&[], &log, Some(room), Vec::new());
    assert_eq!(state.ceremonies.len(), 1);
    let cid = state.ceremonies.keys().next().unwrap().clone();
    assert_eq!(
        state.ceremonies[&cid].change.as_deref(),
        Some(change.change.as_str())
    );
    // the same config from the relay is refused: dti's bounds
    assert!(reduce(&[log[2].envelope.clone()], Some(room))
        .ceremonies
        .is_empty());
    let mut steps = Vec::new();
    for i in 3..12 {
        let state = reduce_with(&[], &log, Some(room), Vec::new());
        let (step, out) = grow::next_step(&seed, &keys, &state, &cid, at).unwrap();
        steps.push(step.clone());
        if step == Step::Done {
            break;
        }
        for e in out {
            log.push(timed(e, &alice_id(), i));
        }
    }
    assert_eq!(
        steps,
        [
            Step::Accept,
            Step::Commit,
            Step::Reveal,
            Step::Complete,
            Step::Done
        ]
    );
    let state = reduce_with(&[], &log, Some(room), Vec::new());
    let c = &state.ceremonies[&cid];
    let (_, high) = c.slot("high").unwrap();
    let shares = super::member::recover_shares(&seed, &keys, &state, &cid).unwrap();
    // 1 of 1: the share is the key
    assert_eq!(
        super::bls::g1_hex(&super::bls::g1(shares.get("high").unwrap())),
        high.group_public_key
    );
}

/// A config on Platform counts only when it matches a change and each member's hello for it,
/// posted from the member's own identity.
#[test]
fn a_config_without_its_change_or_hellos_is_ignored() {
    let v = vector();
    let (_, alice) = member(&v, 0);
    let (_, bob) = member(&v, 1);
    let room = "org-room-for-tests";
    let bob_id = &crate::platform::encode_identifier([0xb0; 32]);
    let change = ChangeBody {
        change: "00000000000000aa".into(),
        network: "testnet".into(),
        label: "Acme".into(),
        threshold: 2,
        members: vec![alice_id(), bob_id.clone()],
        keys: grow::key_layout(4),
    };
    let at = "2026-11-30T10:00:00.000Z";
    let hello = |k: &MemberKeys, name: &str| {
        seal(
            k,
            room,
            "hello",
            json!({ "name": name, "transportPub": k.transport_pub, "change": change.change }),
            at,
        )
        .unwrap()
    };
    let joiners = [
        Joiner {
            name: "alice".into(),
            auth_pub: alice.auth_pub.clone(),
            transport_pub: alice.transport_pub.clone(),
        },
        Joiner {
            name: "bob".into(),
            auth_pub: bob.auth_pub.clone(),
            transport_pub: bob.transport_pub.clone(),
        },
    ];
    let config = grow::make_config(
        room,
        "testnet",
        "Acme",
        2,
        &alice.auth_pub,
        &joiners,
        &change.keys,
        at,
    );
    let config_e = seal(&alice, room, "config", json!({ "config": config }), at).unwrap();
    let change_e = seal(&alice, room, "change", change.to_json(), at).unwrap();
    let all = |bob_carrier: &str| {
        vec![
            timed(change_e.clone(), &alice_id(), 0),
            timed(hello(&alice, "alice"), &alice_id(), 1),
            timed(hello(&bob, "bob"), bob_carrier, 2),
            timed(config_e.clone(), &alice_id(), 3),
        ]
    };
    assert_eq!(
        reduce_with(&[], &all(bob_id), Some(room), Vec::new())
            .ceremonies
            .len(),
        1
    );
    // bob's hello carried by another identity than the one the change names
    assert!(reduce_with(&[], &all(&alice_id()), Some(room), Vec::new())
        .ceremonies
        .is_empty());
    // an outsider who posts a hello with bob's keys first takes nothing from bob
    let (_, carol) = member(&v, 2);
    let outsider = crate::platform::encode_identifier([0xee; 32]);
    let squat = seal(
        &carol,
        room,
        "hello",
        json!({ "name": "bob", "transportPub": bob.transport_pub, "change": change.change }),
        "2026-11-30T09:00:00.000Z",
    )
    .unwrap();
    let mut log = all(bob_id);
    log.insert(1, timed(squat, &outsider, 0));
    let state = reduce_with(&[], &log, Some(room), Vec::new());
    assert_eq!(state.ceremonies.len(), 1);
    assert!(!state
        .forge_hellos
        .contains_key(&(change.change.clone(), outsider)));
    // no change
    let mut log = all(bob_id);
    log.remove(0);
    assert!(reduce_with(&[], &log, Some(room), Vec::new())
        .ceremonies
        .is_empty());
    // a config by someone other than the change's author
    let mut log = all(bob_id);
    let by_bob = seal(&bob, room, "config", json!({ "config": config }), at).unwrap();
    log[3] = timed(by_bob, bob_id, 3);
    assert!(reduce_with(&[], &log, Some(room), Vec::new())
        .ceremonies
        .is_empty());
}

#[test]
fn a_change_body_is_exactly_what_the_design_says() {
    let good = ChangeBody {
        change: "0123456789abcdef".into(),
        network: "testnet".into(),
        label: "Acme".into(),
        threshold: 1,
        members: vec![alice_id()],
        keys: grow::key_layout(7),
    }
    .to_json();
    assert!(ChangeBody::parse(&good).is_some());
    for (field, value) in [
        ("threshold", json!(2)),
        ("threshold", json!(0)),
        ("change", json!("0123")),
        ("members", json!([alice_id(), alice_id()])),
        ("members", json!([])),
        ("members", json!(["not an id"])),
        ("forge", json!(2)),
        ("extra", json!(1)),
    ] {
        let mut b = good.clone();
        b[field] = value;
        assert!(ChangeBody::parse(&b).is_none(), "{field}");
    }
    let mut b = good.clone();
    b["keys"][1]["keyId"] = json!(9);
    assert!(ChangeBody::parse(&b).is_none());
    // key ids at the very top neither overflow nor pass
    for first in [997u64, u64::from(u32::MAX) - 2, u64::from(u32::MAX)] {
        let mut b = good.clone();
        b["keys"][0]["keyId"] = json!(first);
        assert!(ChangeBody::parse(&b).is_none(), "{first}");
    }
}
