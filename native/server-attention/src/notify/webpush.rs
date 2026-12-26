//! What `web-push` composes for one device: the VAPID header (RFC 8292, ES256)
//! and the `aes128gcm` body (RFC 8188 and 8291).

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use base64::alphabet;
use base64::engine::{general_purpose::GeneralPurpose, general_purpose::GeneralPurposeConfig, DecodePaddingMode, Engine};
use hmac::{Hmac, Mac};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

pub const TTL_SECONDS: u32 = 24 * 60 * 60;
const VAPID_EXPIRY_SECONDS: i64 = 12 * 60 * 60;
const RECORD_SIZE: usize = 4096;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct VapidKeys {
    pub public_key: String,
    pub private_key: String,
}

#[derive(Debug, Clone)]
pub struct VapidDetails {
    pub subject: String,
    pub public_key: String,
    pub private_key: String,
}

#[derive(Debug, Clone)]
pub struct PushRequest {
    pub endpoint: String,
    pub method: &'static str,
    pub headers: Vec<(&'static str, String)>,
    pub body: Option<Vec<u8>>,
}

const LENIENT: GeneralPurposeConfig = GeneralPurposeConfig::new().with_encode_padding(false).with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true);
const URL_SAFE: GeneralPurpose = GeneralPurpose::new(&alphabet::URL_SAFE, LENIENT);

pub fn encode(bytes: &[u8]) -> String {
    URL_SAFE.encode(bytes)
}

/// `Buffer.from(s, "base64url")`: either alphabet, padding or not, junk skipped.
pub fn decode(s: &str) -> Vec<u8> {
    let mut clean: String = s
        .chars()
        .take_while(|c| *c != '=')
        .filter_map(|c| match c {
            '+' => Some('-'),
            '/' => Some('_'),
            c if c.is_ascii_alphanumeric() || c == '-' || c == '_' => Some(c),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    URL_SAFE.decode(clean).unwrap_or_default()
}

fn url_safe_only(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn random(out: &mut [u8]) -> Result<(), String> {
    getrandom::fill(out).map_err(|e| format!("no random bytes: {e}"))
}

fn new_secret() -> Result<SecretKey, String> {
    let mut bytes = [0u8; 32];
    loop {
        random(&mut bytes)?;
        // Rejected only when out of the range of the curve.
        if let Ok(key) = SecretKey::from_slice(&bytes) {
            return Ok(key);
        }
    }
}

fn point(key: &PublicKey) -> Vec<u8> {
    key.to_encoded_point(false).as_bytes().to_vec()
}

pub fn generate_vapid_keys() -> Result<VapidKeys, String> {
    let secret = new_secret()?;
    Ok(VapidKeys { public_key: encode(&point(&secret.public_key())), private_key: encode(&secret.to_bytes()[..]) })
}

pub fn hmac(key: &[u8], parts: &[&[u8]]) -> Result<[u8; 32], String> {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).map_err(|e| e.to_string())?;
    for part in parts {
        mac.update(part);
    }
    Ok(mac.finalize().into_bytes().into())
}

/// The key material of RFC 8291 from the shared secret and the two public keys.
pub fn input_keying(auth: &[u8], shared: &[u8], subscriber: &[u8], sender: &[u8]) -> Result<[u8; 32], String> {
    let prk = hmac(auth, &[shared])?;
    hmac(&prk, &[b"WebPush: info\0", subscriber, sender, &[1]])
}

/// Content key and base nonce of RFC 8188.
pub fn content_keys(salt: &[u8], ikm: &[u8]) -> Result<([u8; 16], [u8; 12]), String> {
    let prk = hmac(salt, &[ikm])?;
    let key = hmac(&prk, &[b"Content-Encoding: aes128gcm\0\x01"])?;
    let nonce = hmac(&prk, &[b"Content-Encoding: nonce\0\x01"])?;
    let (mut k, mut n) = ([0u8; 16], [0u8; 12]);
    k.copy_from_slice(&key[..16]);
    n.copy_from_slice(&nonce[..12]);
    Ok((k, n))
}

fn encrypt(p256dh: &str, auth: &str, payload: &[u8]) -> Result<Vec<u8>, String> {
    if p256dh.is_empty() {
        return Err("No user public key provided for encryption.".into());
    }
    let subscriber = decode(p256dh);
    if subscriber.len() != 65 {
        return Err("The subscription p256dh value should be 65 bytes long.".into());
    }
    let auth = decode(auth);
    if auth.len() < 16 {
        return Err("The subscription auth key should be at least 16 bytes long".into());
    }
    let theirs = PublicKey::from_sec1_bytes(&subscriber).map_err(|_| "Public key is not valid for specified curve".to_string())?;
    let ours = new_secret()?;
    let sender = point(&ours.public_key());
    let shared = p256::ecdh::diffie_hellman(ours.to_nonzero_scalar(), theirs.as_affine());
    let ikm = input_keying(&auth, &shared.raw_secret_bytes()[..], &subscriber, &sender)?;
    let mut salt = [0u8; 16];
    random(&mut salt)?;
    let (key, nonce) = content_keys(&salt, &ikm)?;
    let cipher = Aes128Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(payload.len() + 120);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&(RECORD_SIZE as u32).to_be_bytes());
    out.push(sender.len() as u8);
    out.extend_from_slice(&sender);
    let chunk = RECORD_SIZE - 17;
    let records = payload.len().div_ceil(chunk).max(1);
    for i in 0..records {
        let start = (i * chunk).min(payload.len());
        let mut record = payload[start..(start + chunk).min(payload.len())].to_vec();
        record.push(if i + 1 == records { 2 } else { 1 });
        let mut iv = nonce;
        for (byte, count) in iv[4..].iter_mut().zip((i as u64).to_be_bytes()) {
            *byte ^= count;
        }
        out.extend(cipher.encrypt(&Nonce::from(iv), record.as_slice()).map_err(|_| "encryption failed".to_string())?);
    }
    Ok(out)
}

/// The same checks as `setVapidDetails`, with the same messages.
pub fn assert_vapid_details(subject: &str, keys: &VapidKeys) -> Result<(), String> {
    let url = url::Url::parse(subject).map_err(|_| format!("Vapid subject is not a valid URL. {subject}"))?;
    if url.scheme() != "https" && url.scheme() != "mailto" {
        return Err(format!("Vapid subject is not an https: or mailto: URL. {subject}"));
    }
    let length = |key: &str| if url_safe_only(key) { decode(key).len() } else { 0 };
    if length(&keys.public_key) != 65 {
        return Err("Vapid public key should be 65 bytes long when decoded.".into());
    }
    if length(&keys.private_key) != 32 {
        return Err("Vapid private key should be 32 bytes long when decoded.".into());
    }
    Ok(())
}

/// `protocol//host` as the legacy `url.parse` reads it: an explicit default port stays.
fn audience(endpoint: &str) -> Result<String, String> {
    let bad = || format!("VAPID audience is not a url. {endpoint}");
    let (scheme, rest) = endpoint.split_once("://").ok_or_else(bad)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    if scheme.is_empty() || host.is_empty() {
        return Err(bad());
    }
    Ok(format!("{}://{}", scheme.to_ascii_lowercase(), host.to_ascii_lowercase()))
}

fn vapid_header(endpoint: &str, vapid: &VapidDetails, now_s: i64) -> Result<String, String> {
    let audience = audience(endpoint)?;
    if vapid.subject.is_empty() {
        return Err("No subject set in vapidDetails.subject.".into());
    }
    let keys = VapidKeys { public_key: vapid.public_key.clone(), private_key: vapid.private_key.clone() };
    assert_vapid_details(&vapid.subject, &keys)?;
    let signing = SigningKey::from_slice(&decode(&vapid.private_key)).map_err(|_| "Vapid private key is not valid for the curve.".to_string())?;
    let claims = serde_json::json!({ "aud": audience, "exp": now_s + VAPID_EXPIRY_SECONDS, "sub": vapid.subject });
    let unsigned = format!("{}.{}", encode(br#"{"typ":"JWT","alg":"ES256"}"#), encode(topics_server_core::js::stringify(&claims).as_bytes()));
    let signature: Signature = signing.sign(unsigned.as_bytes());
    Ok(format!("vapid t={unsigned}.{}, k={}", encode(&signature.to_bytes()), vapid.public_key))
}

/// `generateRequestDetails`, in the same order of checks.
pub fn request_details(endpoint: &str, p256dh: &str, auth: &str, payload: &str, vapid: &VapidDetails, now_s: i64) -> Result<PushRequest, String> {
    if endpoint.is_empty() {
        return Err("You must pass in a subscription with at least an endpoint.".into());
    }
    let mut headers = vec![("TTL", TTL_SECONDS.to_string())];
    let mut body = None;
    if !payload.is_empty() {
        if p256dh.is_empty() || auth.is_empty() {
            return Err("To send a message with a payload, the subscription must have 'auth' and 'p256dh' keys.".into());
        }
        let encrypted = encrypt(p256dh, auth, payload.as_bytes())?;
        headers.push(("Content-Type", "application/octet-stream".into()));
        headers.push(("Content-Encoding", "aes128gcm".into()));
        body = Some(encrypted);
    }
    headers.push(("Authorization", vapid_header(endpoint, vapid, now_s)?));
    headers.push(("Urgency", "normal".into()));
    Ok(PushRequest { endpoint: endpoint.into(), method: "POST", headers, body })
}
