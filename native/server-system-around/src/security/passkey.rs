//! `lib/person-passkey.ts`: the phone's passkey (WebAuthn, ES256). Only public
//! keys are kept, in a root-owned file next to the Mac key.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{Signature, VerifyingKey};
use p256::pkcs8::DecodePublicKey;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    js,
    person_key::{PersonKeys, NOT_WRITTEN},
};

pub const PASSKEY_HEADER: &str = "X-Topics-Passkey";
const FILE: &str = "person-passkeys";
/// Root's `on` in the folder of the anchor lets a phone confirm an administrator
/// run (CHAT-RUN-06); no route writes it.
const PHONE_RUN_FILE: &str = "person-phone-run";
const WINDOW_MS: f64 = 60_000.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Passkey {
    pub credential_id: String,
    pub public_key: String,
    pub rp_id: String,
    /// Scheme, host and port of the registration. `None` for an entry written
    /// before it was recorded: there the site alone is compared.
    pub origin: Option<String>,
}

fn is_host(text: &str) -> bool {
    (1..=253).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

/// `new URL(text).origin`, when it has one.
fn origin_of(text: &str) -> Option<String> {
    let origin = url::Url::parse(text).ok()?.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

pub fn read_passkeys(keys: &PersonKeys) -> Vec<Passkey> {
    let Some(text) = keys.read_root_file(FILE) else { return vec![] };
    text.split(',')
        .filter_map(|entry| {
            let mut parts = entry.split(':');
            let (credential_id, public_key, rp_id) = (parts.next()?, parts.next()?, parts.next()?);
            let origin = match parts.next() {
                None => None,
                // An origin that cannot be read drops the entry, never its check.
                Some(text) => {
                    let text = String::from_utf8(js::base64_lenient(text)).ok()?;
                    Some(origin_of(&text).filter(|o| *o == text && hostname(&text).as_deref() == Some(rp_id))?)
                }
            };
            (js::is_base64url(credential_id) && js::is_base64url(public_key) && is_host(rp_id))
                .then(|| Passkey { credential_id: credential_id.into(), public_key: public_key.into(), rp_id: rp_id.into(), origin })
        })
        .collect()
}

/// Did the owner of the machine switch confirming from a phone on?
pub fn phone_run_is_on(keys: &PersonKeys) -> bool {
    keys.read_root_file(PHONE_RUN_FILE).as_deref() == Some("on")
}

fn site_of(k: &Passkey) -> String {
    format!("{}:{}:{}", k.credential_id, k.public_key, k.rp_id)
}

fn entry_of(k: &Passkey) -> String {
    match &k.origin {
        Some(origin) => format!("{}:{}", site_of(k), URL_SAFE_NO_PAD.encode(origin)),
        None => site_of(k),
    }
}

/// What the phone, the Mac and the administrator prompt show. It covers the
/// public key, so an approval never carries over to another key under one id,
/// and any origin but the plain `https://<site>`, so none carries over to
/// another port or scheme.
pub fn passkey_fingerprint(passkey: &Passkey) -> String {
    let plain = passkey.origin.as_ref().is_none_or(|o| *o == format!("https://{}", passkey.rp_id));
    let covered = if plain { site_of(passkey) } else { entry_of(passkey) };
    js::hex(&Sha256::digest(covered))[..16].to_string()
}

fn to_key(public_key: &str) -> Option<VerifyingKey> {
    VerifyingKey::from_public_key_der(&js::base64_lenient(public_key)).ok()
}

fn json_of(base64url: &str) -> Option<Value> {
    serde_json::from_str(&String::from_utf8_lossy(&js::base64_lenient(base64url))).ok()
}

/// `new URL(origin).hostname`.
fn hostname(origin: &str) -> Option<String> {
    let url = url::Url::parse(origin).ok()?;
    Some(url.host_str().unwrap_or("").to_string())
}

fn refusal(status: u16, error: &str) -> Value {
    json!({ "ok": false, "status": status, "error": error })
}

/// Reads a registration without writing anything; `Err` is the refusal.
pub fn parse_passkey_registration(input: &Value) -> Result<Passkey, Value> {
    let field = |k: &str| input[k].as_str().filter(|v| js::is_base64url(v));
    let shape = "credentialId, publicKey and clientDataJSON must be base64url";
    let (Some(id), Some(public_key), Some(client)) = (field("credentialId"), field("publicKey"), field("clientDataJSON")) else {
        return Err(refusal(400, shape));
    };
    if id.len() > 1024 || public_key.len() > 512 {
        return Err(refusal(400, shape));
    }
    if to_key(public_key).is_none() {
        return Err(refusal(400, "only an ES256 (P-256) passkey is accepted"));
    }
    let site = json_of(client)
        .filter(|d| d["type"] == "webauthn.create")
        .and_then(|d| d["origin"].as_str().and_then(|o| Some((hostname(o)?, origin_of(o)))));
    let Some((rp_id, origin)) = site else { return Err(refusal(400, "clientDataJSON is not a passkey registration")) };
    let Some(origin) = origin.filter(|_| is_host(&rp_id)) else { return Err(refusal(400, "unusable origin")) };
    Ok(Passkey { credential_id: id.into(), public_key: public_key.into(), rp_id, origin: Some(origin) })
}

/// Adds or replaces a passkey behind the administrator prompt. Blocking.
pub fn install_passkey(keys: &PersonKeys, passkey: &Passkey) -> Value {
    let fingerprint = passkey_fingerprint(passkey);
    let mut next: Vec<Passkey> = read_passkeys(keys).into_iter().filter(|k| k.credential_id != passkey.credential_id).collect();
    next.push(passkey.clone());
    let text = next.iter().map(entry_of).collect::<Vec<_>>().join(",");
    match keys.write_root_file(FILE, &text, &format!("Topics: register the passkey of your phone. Passkey fingerprint {fingerprint}")) {
        Ok(()) => json!({ "ok": true, "fingerprint": fingerprint }),
        Err(error) if error == NOT_WRITTEN => refusal(403, &error),
        Err(_) => refusal(403, "the administrator prompt was not confirmed: nothing was registered"),
    }
}

/// Parse and install in one, for the driver that compares the file written.
pub fn register_passkey(keys: &PersonKeys, input: &Value) -> Value {
    parse_passkey_registration(input).map_or_else(|refused| refused, |passkey| install_passkey(keys, &passkey))
}

/// One WebAuthn assertion, its binary fields base64url as they travel.
pub struct Assertion<'a> {
    pub credential_id: &'a str,
    pub authenticator_data: &'a str,
    pub client_data: &'a str,
    pub signature: &'a str,
}

/// Did one of `passkeys` sign `challenge`, with the person present and verified,
/// on the very origin it was registered on and not inside another site's frame?
pub fn assertion_is_signed(passkeys: &[Passkey], assertion: &Assertion, challenge: &[u8]) -> bool {
    let check = || {
        let Assertion { credential_id, authenticator_data, client_data, signature } = *assertion;
        if ![credential_id, authenticator_data, client_data, signature].iter().all(|p| js::is_base64url(p)) {
            return None;
        }
        let entry = passkeys.iter().find(|k| k.credential_id == credential_id)?;
        let key = to_key(&entry.public_key)?;
        let auth = js::base64_lenient(authenticator_data);
        // rpIdHash (32), flags (1), signCount (4): user present and user verified.
        if auth.len() < 37 || auth[..32] != Sha256::digest(&entry.rp_id)[..] || auth[32] & 0x05 != 0x05 {
            return None;
        }
        let client = js::base64_lenient(client_data);
        let data = json_of(client_data)?;
        if data["type"] != "webauthn.get" || data["challenge"].as_str()? != URL_SAFE_NO_PAD.encode(challenge) {
            return None;
        }
        let origin = data["origin"].as_str()?;
        let here = entry.origin.as_ref().map_or_else(|| hostname(origin).as_deref() == Some(&entry.rp_id), |o| o == origin);
        if !here || !matches!(data.get("crossOrigin"), None | Some(Value::Bool(false))) {
            return None;
        }
        let signature = Signature::from_der(&js::base64_lenient(signature)).ok()?;
        let signed = [&auth[..], &Sha256::digest(&client)].concat();
        key.verify(&signed, &signature).ok()
    };
    check().is_some()
}

/// A valid passkey signature over exactly this request; answers the nonce, which
/// the caller spends.
pub fn passkey_assertion_nonce(keys: &PersonKeys, header: &str, payload: &str, ts: f64, now_ms: f64) -> Option<String> {
    let parts: Vec<&str> = js::trim(header).split('.').collect();
    let [ts_text, nonce, credential_id, authenticator_data, client_data, signature] = parts.as_slice() else { return None };
    if js::trim(ts_text).parse::<f64>().ok()? != ts || (now_ms - ts).abs() > WINDOW_MS {
        return None;
    }
    let assertion = Assertion { credential_id, authenticator_data, client_data, signature };
    assertion_is_signed(&read_passkeys(keys), &assertion, &Sha256::digest(payload)).then(|| nonce.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A P-256 public key in DER, of the scalar 7.
    fn public_key() -> String {
        use p256::pkcs8::EncodePublicKey;
        let key = p256::ecdsa::SigningKey::from_slice(&[7; 32]).expect("key");
        let der = p256::PublicKey::from(key.verifying_key()).to_public_key_der().expect("der");
        URL_SAFE_NO_PAD.encode(der.as_bytes())
    }

    fn registered_on(origin: &str) -> Passkey {
        let client = URL_SAFE_NO_PAD.encode(json!({ "type": "webauthn.create", "origin": origin }).to_string());
        parse_passkey_registration(&json!({ "credentialId": "Y3JlZA", "publicKey": public_key(), "clientDataJSON": client })).expect(origin)
    }

    #[test]
    fn a_registration_keeps_its_whole_origin_and_its_fingerprint_covers_it() {
        let plain = registered_on("https://mac.example");
        let port = registered_on("https://mac.example:8443");
        let http = registered_on("http://mac.example");
        assert_eq!(port.origin.as_deref(), Some("https://mac.example:8443"));
        assert_eq!(port.rp_id, "mac.example");
        let prints = [&plain, &port, &http].map(passkey_fingerprint);
        assert!(prints[0] != prints[1] && prints[0] != prints[2] && prints[1] != prints[2], "{prints:?}");
        // The plain origin reads as the entries written before, on every side.
        assert_eq!(prints[0], js::hex(&Sha256::digest(site_of(&plain)))[..16]);
    }
}
