//! `shared/relay-identita.ts`: the machine's name on the relay, and the proof
//! that it is the machine. P-256 and SHA-256 from RustCrypto.

use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};
use p256::pkcs8::{DecodePublicKey, EncodePrivateKey, EncodePublicKey};
use sha2::{Digest, Sha256};

use crate::server::outbound_gate::random_bytes;
use crate::shared::relay_crypto::{a_b64u, da_b64u};

pub const HOST_PROOF_HEADER: &str = "x-topics-agent-proof";
pub const HOST_PROOF_TTL_MS: f64 = 60_000.0;
pub const HOST_PROOF_MAX_SKEW_MS: f64 = 30_000.0;
pub const LUNGHEZZA_RELAY_ID: usize = 24;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `FORMA_RELAY_ID`: `^[A-Za-z0-9_-]{8,64}$`.
pub fn is_relay_id(text: &str) -> bool {
    (8..=64).contains(&text.len()) && is_b64u(text)
}

fn is_b64u(text: &str) -> bool {
    text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `relayIdFromDigest`.
pub fn relay_id_from_digest(sha256: &[u8]) -> String {
    let mut id = a_b64u(sha256);
    id.truncate(LUNGHEZZA_RELAY_ID);
    id
}

/// `hostProofPayload`: what the host signs.
pub fn host_proof_payload(relay_id: &str, timestamp: f64) -> Vec<u8> {
    format!("topics-agent-proof-v1\n{relay_id}\n{}", topics_server_core::js::number(timestamp)).into_bytes()
}

/// `encodeHostProof`.
pub fn encode_host_proof(timestamp: f64, public_key: &[u8], signature: &[u8]) -> String {
    format!("{}.{}.{}", topics_server_core::js::number(timestamp), a_b64u(public_key), a_b64u(signature))
}

/// `createRelayIdentity`: `(relayId, segreto)`, the secret being PKCS#8 in base64url.
pub fn create_relay_identity() -> Option<(String, String)> {
    // A random 32-byte string is a valid scalar except with probability ~2^-32.
    let key = loop {
        if let Ok(key) = SigningKey::from_slice(&random_bytes::<32>()?) {
            break key;
        }
    };
    let private = p256::SecretKey::from(&key).to_pkcs8_der().ok()?;
    let public = p256::PublicKey::from(key.verifying_key()).to_public_key_der().ok()?;
    Some((relay_id_from_digest(&Sha256::digest(public.as_bytes())), a_b64u(private.as_bytes())))
}

/// `verifyHostProof`: identity, signature and expiry.
pub fn verify_host_proof(proof: &str, relay_id: &str, now: f64) -> bool {
    check(proof, relay_id, now).is_some()
}

fn check(proof: &str, relay_id: &str, now: f64) -> Option<()> {
    let parts: Vec<&str> = proof.split('.').collect();
    let [time, public, signature] = parts.as_slice() else { return None };
    let time_ok = (1..=16).contains(&time.len()) && time.bytes().all(|b| b.is_ascii_digit()) && (*time == "0" || !time.starts_with('0'));
    let public_ok = (100..=200).contains(&public.len()) && is_b64u(public);
    let signature_ok = (80..=100).contains(&signature.len()) && is_b64u(signature);
    if !(time_ok && public_ok && signature_ok && is_relay_id(relay_id)) {
        return None;
    }
    let timestamp: f64 = time.parse().ok()?;
    if timestamp > MAX_SAFE_INTEGER || timestamp > now + HOST_PROOF_MAX_SKEW_MS || now - timestamp > HOST_PROOF_TTL_MS {
        return None;
    }
    let public = da_b64u(public)?;
    if relay_id_from_digest(&Sha256::digest(&public)) != relay_id {
        return None;
    }
    let key = VerifyingKey::from(&p256::PublicKey::from_public_key_der(&public).ok()?);
    let signature = Signature::from_slice(&da_b64u(signature)?).ok()?;
    key.verify(&host_proof_payload(relay_id, timestamp), &signature).ok()
}
