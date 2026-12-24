//! `shared/relay-identita.ts`: the name of the machine on the relay, and the
//! proof that it is the machine.

use ring::rand::SystemRandom;
use ring::signature::{
    EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_FIXED, ECDSA_P256_SHA256_FIXED_SIGNING,
};

use crate::crypto::{from_b64u, to_b64u};

pub const HOST_PROOF_HEADER: &str = "x-topics-agent-proof";
pub const HOST_PROOF_TTL_MS: i64 = 60_000;
pub const HOST_PROOF_MAX_SKEW_MS: i64 = 30_000;
pub const RELAY_ID_LENGTH: usize = 24;

/// DER prefix of a P-256 SubjectPublicKeyInfo, before the uncompressed point.
const SPKI_PREFIX: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce,
    0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

/// `FORMA_RELAY_ID`.
pub fn valid_relay_id(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn relay_id_from_digest(sha256: &[u8]) -> String {
    let mut s = to_b64u(sha256);
    s.truncate(RELAY_ID_LENGTH);
    s
}

fn relay_id_of(spki: &[u8]) -> String {
    relay_id_from_digest(ring::digest::digest(&ring::digest::SHA256, spki).as_ref())
}

/// What the host signs: bound to one name and one instant.
pub fn host_proof_payload(relay_id: &str, timestamp: i64) -> Vec<u8> {
    format!("topics-agent-proof-v1\n{relay_id}\n{timestamp}").into_bytes()
}

pub fn encode_host_proof(timestamp: i64, public_key: &[u8], signature: &[u8]) -> String {
    format!("{timestamp}.{}.{}", to_b64u(public_key), to_b64u(signature))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub relay_id: String,
    /// The PKCS#8 private key, base64url.
    pub secret: String,
}

#[derive(Debug)]
pub struct KeyError;

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the relay private key cannot be used to sign")
    }
}

impl std::error::Error for KeyError {}

fn key_pair(secret: &str) -> Result<EcdsaKeyPair, KeyError> {
    let der = from_b64u(secret).ok_or(KeyError)?;
    EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &der, &SystemRandom::new()).map_err(|_| KeyError)
}

fn spki(pair: &EcdsaKeyPair) -> Vec<u8> {
    [&SPKI_PREFIX[..], pair.public_key().as_ref()].concat()
}

/// `createRelayIdentity`.
pub fn create_identity() -> Result<Identity, KeyError> {
    let rng = SystemRandom::new();
    let der = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).map_err(|_| KeyError)?;
    let secret = to_b64u(der.as_ref());
    let pair = key_pair(&secret)?;
    Ok(Identity { relay_id: relay_id_of(&spki(&pair)), secret })
}

/// `createHostProofSync`.
pub fn create_host_proof(secret: &str, relay_id: &str, timestamp: i64) -> Result<String, KeyError> {
    let pair = key_pair(secret)?;
    let signature = pair.sign(&SystemRandom::new(), &host_proof_payload(relay_id, timestamp)).map_err(|_| KeyError)?;
    Ok(encode_host_proof(timestamp, &spki(&pair), signature.as_ref()))
}

/// `verifyHostProof`.
pub fn verify_host_proof(proof: &str, relay_id: &str, now: i64) -> bool {
    let verify = || -> Option<bool> {
        let parts: Vec<&str> = proof.split('.').collect();
        let [time, public_key, signature] = parts.as_slice() else { return None };
        let digits = !time.is_empty()
            && time.len() <= 16
            && time.bytes().all(|b| b.is_ascii_digit())
            && (time.len() == 1 || !time.starts_with('0'));
        let shape = |s: &str, min: usize, max: usize| {
            (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        };
        if !digits || !shape(public_key, 100, 200) || !shape(signature, 80, 100) || !valid_relay_id(relay_id) {
            return None;
        }
        let timestamp: i64 = time.parse().ok()?;
        if timestamp as u64 > crate::js::MAX_SAFE_INTEGER
            || timestamp > now.saturating_add(HOST_PROOF_MAX_SKEW_MS)
            || now.saturating_sub(timestamp) > HOST_PROOF_TTL_MS
        {
            return None;
        }
        let public_key = from_b64u(public_key)?;
        if relay_id_of(&public_key) != relay_id {
            return None;
        }
        let point = public_key.strip_prefix(&SPKI_PREFIX[..])?;
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, point)
            .verify(&host_proof_payload(relay_id, timestamp), &from_b64u(signature)?)
            .ok()?;
        Some(true)
    };
    verify().unwrap_or(false)
}
