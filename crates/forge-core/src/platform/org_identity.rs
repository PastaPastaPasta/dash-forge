//! An organization's own identity transitions (organizations design §12.4, §12.5): the
//! IdentityCreate of a 1-of-1 organization, and the key change's IdentityUpdate. Both are built
//! the way evo-sdk builds them (version 0 keys in creation, BLS12-381, not read-only, no contract
//! bounds), so forge-web and dg give the same bytes; each added key carries the combined
//! signature of its own group over the transition's signable bytes (proof of possession).

use std::collections::BTreeMap;

use dash_sdk::dpp::identity::accessors::IdentityGettersV0;
use dash_sdk::dpp::identity::identity_public_key::accessors::v0::IdentityPublicKeyGettersV0;
use dash_sdk::dpp::identity::{KeyType, Purpose, SecurityLevel};
use dash_sdk::dpp::platform_value::string_encoding::Encoding;
use dash_sdk::dpp::platform_value::BinaryData;
use dash_sdk::dpp::serialization::{
    PlatformDeserializableUntrusted, PlatformSerializable, Signable,
};
use dash_sdk::dpp::state_transition::identity_create_transition::v0::IdentityCreateTransitionV0;
use dash_sdk::dpp::state_transition::identity_create_transition::IdentityCreateTransition;
use dash_sdk::dpp::state_transition::identity_update_transition::v0::IdentityUpdateTransitionV0;
use dash_sdk::dpp::state_transition::identity_update_transition::IdentityUpdateTransition;
use dash_sdk::dpp::state_transition::proof_result::StateTransitionProofResult;
use dash_sdk::dpp::state_transition::public_key_in_creation::v0::IdentityPublicKeyInCreationV0;
use dash_sdk::dpp::state_transition::public_key_in_creation::IdentityPublicKeyInCreation;
use dash_sdk::dpp::state_transition::StateTransition;
use dash_sdk::platform::transition::broadcast::BroadcastStateTransition;
use dash_sdk::platform::Identifier;

use super::identity::{to_sdk_proof, LockProof};
use super::{parse_id, LoadedIdentity, PlatformClient};
use crate::error::{Error, Result};

/// One BLS group key an organization's transition adds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupKey {
    pub key_id: u32,
    /// `AUTHENTICATION`, `TRANSFER`, …
    pub purpose: String,
    /// `MASTER`, `CRITICAL`, `HIGH`, `MEDIUM`.
    pub security_level: String,
    /// The 48-byte group public key, hex.
    pub public_key: String,
}

fn purpose_of(name: &str) -> Result<Purpose> {
    Ok(match name {
        "AUTHENTICATION" => Purpose::AUTHENTICATION,
        "ENCRYPTION" => Purpose::ENCRYPTION,
        "DECRYPTION" => Purpose::DECRYPTION,
        "TRANSFER" => Purpose::TRANSFER,
        "VOTING" => Purpose::VOTING,
        "OWNER" => Purpose::OWNER,
        other => return Err(Error::InvalidInput(format!("unknown key purpose {other}"))),
    })
}

fn level_of(name: &str) -> Result<SecurityLevel> {
    Ok(match name {
        "MASTER" => SecurityLevel::MASTER,
        "CRITICAL" => SecurityLevel::CRITICAL,
        "HIGH" => SecurityLevel::HIGH,
        "MEDIUM" => SecurityLevel::MEDIUM,
        other => {
            return Err(Error::InvalidInput(format!(
                "unknown key security level {other}"
            )))
        }
    })
}

fn in_creation(k: &GroupKey, signature: Option<&[u8; 96]>) -> Result<IdentityPublicKeyInCreation> {
    let data = hex::decode(&k.public_key)
        .ok()
        .filter(|d| d.len() == 48)
        .ok_or_else(|| Error::InvalidInput("a group key is not 48 bytes".into()))?;
    Ok(IdentityPublicKeyInCreationV0 {
        id: k.key_id,
        key_type: KeyType::BLS12_381,
        purpose: purpose_of(&k.purpose)?,
        security_level: level_of(&k.security_level)?,
        contract_bounds: None,
        read_only: false,
        data: BinaryData::new(data),
        signature: BinaryData::new(signature.map(|s| s.to_vec()).unwrap_or_default()),
    }
    .into())
}

fn bytes_of(st: &StateTransition) -> Result<(Vec<u8>, Vec<u8>)> {
    let unsigned = st
        .serialize_to_bytes()
        .map_err(|e| Error::Platform(format!("serializing the transition: {e}")))?;
    let signable = st
        .signable_bytes()
        .map_err(|e| Error::Platform(format!("the transition's signable bytes: {e}")))?;
    Ok((unsigned, signable))
}

/// The key change's IdentityUpdate (§12.4 part 1), unsigned: signature key id set, signature and
/// the keys' proofs empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityUpdate {
    pub identity_id: String,
    pub revision: u64,
    pub nonce: u64,
    pub add: Vec<GroupKey>,
    pub disable: Vec<u32>,
    pub signer_key_id: u32,
}

impl IdentityUpdate {
    fn transition(
        &self,
        pops: &BTreeMap<u32, [u8; 96]>,
        signature: Option<&[u8; 96]>,
    ) -> Result<StateTransition> {
        let add = self
            .add
            .iter()
            .map(|k| in_creation(k, pops.get(&k.key_id)))
            .collect::<Result<Vec<_>>>()?;
        Ok(StateTransition::IdentityUpdate(
            IdentityUpdateTransition::V0(IdentityUpdateTransitionV0 {
                identity_id: parse_id(&self.identity_id, "identity id")?,
                revision: self.revision,
                nonce: self.nonce,
                add_public_keys: add,
                disable_public_keys: self.disable.clone(),
                user_fee_increase: 0,
                signature_public_key_id: self.signer_key_id,
                signature: BinaryData::new(signature.map(|s| s.to_vec()).unwrap_or_default()),
            }),
        ))
    }

    /// `(unsigned, signable)` bytes.
    pub fn unsigned(&self) -> Result<(Vec<u8>, Vec<u8>)> {
        bytes_of(&self.transition(&BTreeMap::new(), None)?)
    }

    /// The signed transition: `signature` by the current master key, and each added key's proof
    /// of possession (by key id).
    pub fn signed(&self, signature: &[u8; 96], pops: &BTreeMap<u32, [u8; 96]>) -> Result<Vec<u8>> {
        for k in &self.add {
            if !pops.contains_key(&k.key_id) {
                return Err(Error::InvalidInput(format!(
                    "no proof of possession for key {}",
                    k.key_id
                )));
            }
        }
        let st = self.transition(pops, Some(signature))?;
        Ok(bytes_of(&st)?.0)
    }

    /// The `dti` `identity-update` intent of this update (§12.4), each added key's and the
    /// signer's ceremony and slot given.
    pub fn intent(&self, added: &[(String, String)], signer: (&str, &str)) -> serde_json::Value {
        let add_keys: Vec<serde_json::Value> = self
            .add
            .iter()
            .zip(added)
            .map(|(k, (cid, slot))| {
                serde_json::json!({
                    "cid": cid,
                    "slot": slot,
                    "keyId": k.key_id,
                    "purpose": k.purpose,
                    "securityLevel": k.security_level,
                    "publicKey": k.public_key,
                })
            })
            .collect();
        serde_json::json!({
            "type": "identity-update",
            "userFeeIncrease": 0,
            "identityId": self.identity_id,
            "revision": self.revision.to_string(),
            "nonce": self.nonce.to_string(),
            "addKeys": add_keys,
            "disableKeyIds": self.disable,
            "signer": { "keyId": self.signer_key_id, "cid": signer.0, "slot": signer.1 },
        })
    }
}

/// A decoded IdentityUpdate, for review.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedUpdate {
    pub update: IdentityUpdate,
    /// Every added key is BLS12-381, not read-only, without contract bounds and without a
    /// proof yet; the fee is not raised and the signature is empty.
    pub plain: bool,
    /// The bytes re-encode to themselves.
    pub canonical: bool,
    pub signable: Vec<u8>,
}

/// Decode an unsigned IdentityUpdate; `None` when the bytes are another transition.
pub fn decode_update(bytes: &[u8]) -> Option<DecodedUpdate> {
    let st = StateTransition::deserialize_from_bytes_untrusted(bytes).ok()?;
    let canonical = st
        .serialize_to_bytes()
        .is_ok_and(|again| again.as_slice() == bytes);
    let signable = st.signable_bytes().ok()?;
    let StateTransition::IdentityUpdate(IdentityUpdateTransition::V0(v)) = st else {
        return None;
    };
    let mut plain = v.user_fee_increase == 0 && v.signature.is_empty();
    let mut add = Vec::new();
    for k in &v.add_public_keys {
        let IdentityPublicKeyInCreation::V0(k) = k else {
            plain = false;
            continue;
        };
        plain &= k.key_type == KeyType::BLS12_381
            && !k.read_only
            && k.contract_bounds.is_none()
            && k.signature.is_empty();
        add.push(GroupKey {
            key_id: k.id,
            purpose: super::purpose_name(k.purpose).to_string(),
            security_level: super::level_name(k.security_level).to_string(),
            public_key: hex::encode(k.data.as_slice()),
        });
    }
    Some(DecodedUpdate {
        update: IdentityUpdate {
            identity_id: v.identity_id.to_string(Encoding::Base58),
            revision: v.revision,
            nonce: v.nonce,
            add,
            disable: v.disable_public_keys.clone(),
            signer_key_id: v.signature_public_key_id,
        },
        plain,
        canonical,
        signable,
    })
}

/// A 1-of-1 organization's IdentityCreate (§12.5): its four group keys, each with its proof, and
/// the asset lock it spends.
#[derive(Debug, Clone)]
pub struct IdentityCreate {
    pub keys: Vec<GroupKey>,
    pub proof: LockProof,
}

impl IdentityCreate {
    fn transition(&self, pops: &BTreeMap<u32, [u8; 96]>) -> Result<StateTransition> {
        let proof = to_sdk_proof(&self.proof)?;
        let identity_id = proof
            .create_identifier()
            .map_err(|e| Error::Config(format!("identity id from the asset lock: {e}")))?;
        let keys = self
            .keys
            .iter()
            .map(|k| in_creation(k, pops.get(&k.key_id)))
            .collect::<Result<Vec<_>>>()?;
        Ok(StateTransition::IdentityCreate(
            IdentityCreateTransition::V0(IdentityCreateTransitionV0 {
                public_keys: keys,
                asset_lock_proof: proof,
                user_fee_increase: 0,
                signature: BinaryData::default(),
                identity_id,
            }),
        ))
    }

    /// The identity id the asset lock gives.
    pub fn identity_id(&self) -> Result<String> {
        super::identity::identity_id_for(&self.proof)
    }

    /// `(unsigned, signable)`: the transition without proofs or signature, and the bytes every
    /// key's proof and the asset-lock key sign.
    pub fn unsigned(&self) -> Result<(Vec<u8>, Vec<u8>)> {
        bytes_of(&self.transition(&BTreeMap::new())?)
    }

    /// The signed transition: each key's proof (by key id), and the asset-lock key's signature.
    pub fn signed(
        &self,
        pops: &BTreeMap<u32, [u8; 96]>,
        lock_secret: &[u8; 32],
    ) -> Result<Vec<u8>> {
        let mut st = self.transition(pops)?;
        let signable = st
            .signable_bytes()
            .map_err(|e| Error::Platform(format!("the transition's signable bytes: {e}")))?;
        let sig = dash_sdk::dpp::dashcore::signer::sign(&signable, lock_secret)
            .map_err(|e| Error::Platform(format!("signing with the asset-lock key: {e}")))?;
        st.set_signature(BinaryData::new(sig.to_vec()));
        Ok(bytes_of(&st)?.0)
    }
}

impl PlatformClient {
    /// Broadcast an organization's signed identity transition and wait for Platform's proved
    /// answer.
    pub async fn broadcast_identity_transition(&self, signed: &[u8]) -> Result<()> {
        let st = StateTransition::deserialize_from_bytes_untrusted(signed)
            .map_err(|e| Error::Platform(format!("the signed transition does not decode: {e}")))?;
        st.broadcast_and_wait::<StateTransitionProofResult>(self.sdk(), None)
            .await
            .map_err(|e| Error::Platform(format!("broadcasting the identity transition: {e}")))?;
        Ok(())
    }

    /// The identity's nonce (proved), for its next IdentityUpdate.
    pub async fn proved_identity_nonce(&self, identity_id: &str) -> Result<u64> {
        use dash_sdk::platform::Fetch;
        use drive_proof_verifier::types::IdentityNonceFetcher;
        let id: Identifier = parse_id(identity_id, "identity id")?;
        let n = super::retry_transient_read("fetch identity nonce", || {
            IdentityNonceFetcher::fetch(self.sdk(), id)
        })
        .await
        .map_err(|e| Error::Platform(format!("fetching the identity nonce: {e}")))?;
        Ok(n.map_or(0, |f| f.0) & super::NONCE_MASK)
    }
}

/// The identity's revision.
pub fn identity_revision(identity: &LoadedIdentity) -> u64 {
    identity.0.revision()
}

/// Every key of the identity by id: `(enabled, public key hex)`.
pub fn identity_keys(identity: &LoadedIdentity) -> BTreeMap<u32, (bool, String)> {
    identity
        .0
        .public_keys()
        .iter()
        .map(|(id, k)| (*id, (!k.is_disabled(), hex::encode(k.data().as_slice()))))
        .collect()
}

/// The identity's enabled keys, by id.
pub fn enabled_keys(identity: &LoadedIdentity) -> BTreeMap<u32, (String, String, String, String)> {
    identity
        .0
        .public_keys()
        .iter()
        .filter(|(_, k)| !k.is_disabled())
        .map(|(id, k)| {
            (
                *id,
                (
                    format!("{:?}", k.key_type()),
                    super::purpose_name(k.purpose()).to_string(),
                    super::level_name(k.security_level()).to_string(),
                    hex::encode(k.data().as_slice()),
                ),
            )
        })
        .collect()
}
