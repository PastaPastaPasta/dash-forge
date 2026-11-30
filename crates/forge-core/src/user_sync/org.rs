//! The `org` slot (organizations design §12.2): the identity's member phrase, which merges first
//! writer wins and is never replaced, and one `org:<id>` pointer per organization the member is in.

use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::{now_ms, SlotDoc, UserSync};
use crate::error::{Error, Result};
use crate::keystore::Secret;

/// The slot.
pub const SLOT_ORG: &str = "org";
/// The member phrase's entry.
pub const PHRASE: &str = "phrase";
const POINTER_PREFIX: &str = "org:";

/// The entry of `org_id`'s pointer.
pub fn pointer_key(org_id: &str) -> String {
    format!("{POINTER_PREFIX}{org_id}")
}

/// Where a device finds an organization's current key set (§12.6 step 2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pointer {
    pub room: String,
    /// The current ceremony id (hex).
    pub cid: String,
    /// The identity that posted the current set's change.
    pub organizer: String,
    pub label: String,
}

impl Pointer {
    pub fn to_json(&self) -> Value {
        json!({ "room": self.room, "cid": self.cid, "organizer": self.organizer, "label": self.label })
    }

    pub fn parse(v: &Value) -> Option<Self> {
        let text = |k: &str| v[k].as_str().map(str::to_string);
        Some(Self {
            room: text("room")?,
            cid: text("cid")?,
            organizer: text("organizer")?,
            label: text("label")?,
        })
    }
}

/// A fresh 24-word English BIP-39 phrase.
pub fn new_phrase() -> Result<Secret> {
    let mut entropy = zeroize::Zeroizing::new([0u8; 32]);
    getrandom::getrandom(entropy.as_mut())
        .map_err(|e| Error::Config(format!("randomness: {e}")))?;
    let m = bip39::Mnemonic::from_entropy_in(bip39::Language::English, entropy.as_ref())
        .map_err(|e| Error::Config(format!("generating the member phrase: {e}")))?;
    Ok(Secret::new(m.to_string()))
}

/// The live phrase of a read `org` slot.
pub fn phrase_of(doc: &SlotDoc) -> Option<Secret> {
    doc.get(PHRASE).and_then(Value::as_str).map(Secret::new)
}

/// Every live pointer of a read `org` slot, by organization id.
pub fn pointers_of(doc: &SlotDoc) -> BTreeMap<String, Pointer> {
    doc.entries
        .iter()
        .filter_map(|(k, e)| {
            let id = k.strip_prefix(POINTER_PREFIX)?;
            Some((id.to_string(), Pointer::parse(e.v.as_ref()?)?))
        })
        .collect()
}

impl UserSync<'_> {
    /// The member phrase, when the slot holds one.
    pub async fn org_phrase(&self) -> Result<Option<Secret>> {
        Ok(self
            .read_slot(SLOT_ORG)
            .await?
            .and_then(|r| phrase_of(&r.doc)))
    }

    /// The member phrase, created when there is none (§12.2): a new phrase is written, read back,
    /// and whatever phrase the read returns is used (a concurrent writer may have won). Returns it
    /// and whether this call created it.
    pub async fn org_phrase_or_create(&self) -> Result<(Secret, bool)> {
        if let Some(p) = self.org_phrase().await? {
            return Ok((p, false));
        }
        self.keep_org_phrase(&new_phrase()?).await
    }

    /// Keep `phrase` as the member phrase unless one is there already (a phrase typed before sync
    /// held one). Returns the phrase the slot holds afterwards and whether it is `phrase`.
    pub async fn keep_org_phrase(&self, phrase: &Secret) -> Result<(Secret, bool)> {
        // Planned against the very slot each attempt writes over: a phrase already there (maybe in
        // use) is never replaced; first writer wins only settles writes that truly raced.
        let at = now_ms();
        let back = self
            .merge_with(SLOT_ORG, |current| {
                let mut changes = SlotDoc::new(SLOT_ORG);
                if current.and_then(phrase_of).is_none() {
                    changes.set(PHRASE, at, Value::String(phrase.expose().to_string()));
                }
                changes
            })
            .await?;
        let kept = phrase_of(&back).ok_or_else(|| {
            Error::Platform("the member phrase did not read back from your synced settings".into())
        })?;
        let ours = kept.expose() == phrase.expose();
        Ok((kept, ours))
    }

    /// Set (or, with `None`, tombstone) `org_id`'s pointer.
    pub async fn set_org_pointer(&self, org_id: &str, pointer: Option<&Pointer>) -> Result<()> {
        let mut changes = SlotDoc::new(SLOT_ORG);
        let key = pointer_key(org_id);
        match pointer {
            Some(p) => changes.set(&key, now_ms(), p.to_json()),
            None => changes.remove(&key, now_ms()),
        };
        self.merge_into(SLOT_ORG, &changes).await?;
        Ok(())
    }

    /// Every organization pointer the slot holds.
    pub async fn org_pointers(&self) -> Result<BTreeMap<String, Pointer>> {
        Ok(self
            .read_slot(SLOT_ORG)
            .await?
            .map(|r| pointers_of(&r.doc))
            .unwrap_or_default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(v: &Value) -> SlotDoc {
        SlotDoc::parse(SLOT_ORG, &serde_json::to_vec(v).unwrap()).unwrap()
    }

    fn vector() -> Value {
        serde_json::from_str(include_str!(
            "../../../../forge-contracts/fixtures/org/grow-v1.json"
        ))
        .unwrap()
    }

    /// The shared vector's slot: plaintext, pointer and both merges, in either order.
    #[test]
    #[allow(clippy::many_single_char_names)]
    fn the_slot_merges_as_the_shared_vector_says() {
        let v = vector();
        let s = &v["slot"];
        let plain = doc(&s["plaintext"]);
        assert_eq!(
            serde_json::from_slice::<Value>(&plain.to_json().unwrap()).unwrap(),
            s["plaintext"]
        );
        let org = v["orgId"].as_str().unwrap();
        assert_eq!(pointer_key(org), s["pointerKey"].as_str().unwrap());
        let p = pointers_of(&plain);
        assert_eq!(
            p[org].to_json(),
            s["plaintext"]["entries"][pointer_key(org)]["v"]
        );
        assert!(phrase_of(&plain).is_some());
        for case in ["merge", "tie"] {
            let (a, b) = (doc(&s[case]["a"]), doc(&s[case]["b"]));
            let want: Value = s[case]["merged"].clone();
            let mut ab = a.clone();
            ab.merge(&b);
            let mut ba = b.clone();
            ba.merge(&a);
            for m in [ab, ba] {
                assert_eq!(
                    serde_json::from_slice::<Value>(&m.to_json().unwrap()).unwrap(),
                    want,
                    "{case}"
                );
            }
        }
    }

    /// A phrase already in the slot is kept: a later device's phrase never replaces it, even one
    /// stamped earlier (it may be in use), and a pointer is written beside it.
    #[tokio::test]
    async fn a_phrase_in_the_slot_is_never_replaced() {
        use crate::app_connect::SecretBytes;
        use crate::user_sync::{MemoryStore, SyncKey};
        let me = crate::app_connect::encode_base58(&[7u8; 32]);
        let store = MemoryStore::new();
        store.as_signer(&me);
        let key = SyncKey::new("testnet", &me, 3, SecretBytes::new([9u8; 32])).unwrap();
        let sync = UserSync::new(&key, &store);
        let (first, created) = sync.org_phrase_or_create().await.unwrap();
        assert!(created);
        let (again, created) = sync.org_phrase_or_create().await.unwrap();
        assert!(!created);
        assert_eq!(again.expose(), first.expose());
        let (kept, ours) = sync.keep_org_phrase(&new_phrase().unwrap()).await.unwrap();
        assert!(!ours);
        assert_eq!(kept.expose(), first.expose());
        let p = Pointer {
            room: "r".into(),
            cid: "c".into(),
            organizer: me.clone(),
            label: "Acme".into(),
        };
        sync.set_org_pointer("org1", Some(&p)).await.unwrap();
        assert_eq!(sync.org_pointers().await.unwrap()["org1"], p);
        assert_eq!(
            sync.org_phrase().await.unwrap().unwrap().expose(),
            first.expose()
        );
    }

    #[test]
    fn the_phrase_is_never_tombstoned_or_replaced() {
        let mut d = SlotDoc::new(SLOT_ORG);
        assert!(d.set(PHRASE, 10, json!("first")));
        assert!(!d.set(PHRASE, 20, json!("later")));
        assert!(!d.remove(PHRASE, 30));
        assert!(d.set(PHRASE, 5, json!("earlier")));
        assert_eq!(phrase_of(&d).unwrap().expose(), "earlier");
        // other entries stay last writer wins
        assert!(d.set("org:x", 1, json!({})));
        assert!(d.remove("org:x", 2));
        // another slot's `phrase` entry is an ordinary entry
        let mut s = SlotDoc::new("storage");
        s.set(PHRASE, 10, json!("a"));
        assert!(s.set(PHRASE, 20, json!("b")));
        assert_eq!(new_phrase().unwrap().expose().split(' ').count(), 24);
    }
}
