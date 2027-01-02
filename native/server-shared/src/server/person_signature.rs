//! `server/lib/person-signature.ts`: the person's signature on the actions that
//! control the agents. Ed25519 from `ed25519-dalek`, P-256 from RustCrypto.
//!
//! Verification is the cofactorless one of BoringSSL (`verify`, not
//! `verify_strict`), so both sides accept the same signatures.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};

use ed25519_dalek::Verifier as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_gate::{read_session_cookie, Headers};
use topics_server_core::rusqlite::Connection;

use crate::ports::PersonPort;
use crate::server::request_signer::{resolve_request_signer, RequestSigner};
use crate::shared::relay_crypto::node_base64;
use crate::shared::relay_http::js_trim;

pub const PERSON_SIGNATURE_HEADER: &str = "X-Topics-Person-Signature";
const SIGNATURE_WINDOW_MS: f64 = 60_000.0;
const PERSON_ONLY_CODE: &str = "person_only";

/// Nonce to the time its entry may go: usable once inside the window.
static USED_NONCES: LazyLock<Mutex<HashMap<String, f64>>> = LazyLock::new(Mutex::default);

fn nonces() -> MutexGuard<'static, HashMap<String, f64>> {
    USED_NONCES.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// One request as the signature reads it.
#[derive(Default)]
pub struct PersonRequest {
    pub method: String,
    /// The absolute URL of the request.
    pub url: String,
    pub headers: Headers,
    /// `None`: a route already consumed the body, so there is nothing to hash.
    pub body: Option<Vec<u8>>,
    /// `isInternalRequest` of `server/lib/abort-cause.ts`: built by the server.
    pub internal: bool,
    /// One verdict per request: a second look would find the nonce spent.
    verdict: OnceLock<bool>,
}

impl PersonRequest {
    pub fn new(method: &str, url: &str, headers: Headers, body: Option<Vec<u8>>, internal: bool) -> Self {
        Self { method: method.to_string(), url: url.to_string(), headers, body, internal, verdict: OnceLock::new() }
    }

    fn body_digest(&self) -> Option<String> {
        Some(hex(&Sha256::digest(self.body.as_ref()?)))
    }

    /// What the app signs, byte for byte.
    fn signed_payload(&self, digest: &str, ts: &str, nonce: &str) -> Option<String> {
        let url = url::Url::parse(&self.url).ok()?;
        let target = format!("{}{}", url.path(), url::quirks::search(&url));
        Some(format!("v2\n{}\n{target}\n{digest}\n{ts}\n{nonce}", self.method.to_uppercase()))
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The public key of 32 (Ed25519) or 64 (P-256, raw point) bytes in base64.
enum PublicKey {
    /// Any 32 bytes make a key for BoringSSL; one that is not a point verifies nothing.
    Ed25519(Option<Box<ed25519_dalek::VerifyingKey>>),
    P256(p256::ecdsa::VerifyingKey),
}

fn public_key(raw: &str) -> Option<PublicKey> {
    let raw = node_base64(js_trim(raw));
    match raw.len() {
        32 => Some(PublicKey::Ed25519(
            // A point of small order verifies a fixed signature over anything: it verifies nothing here.
            <[u8; 32]>::try_from(raw).ok().and_then(|b| ed25519_dalek::VerifyingKey::from_bytes(&b).ok()).filter(|k| !k.is_weak()).map(Box::new),
        )),
        64 => {
            let mut point = vec![4u8];
            point.extend(raw);
            Some(PublicKey::P256(p256::ecdsa::VerifyingKey::from_sec1_bytes(&point).ok()?))
        }
        _ => None,
    }
}

/// `keyFingerprint` of `server/lib/person-key-store.ts`.
fn key_fingerprint(raw: &str) -> String {
    hex(&Sha256::digest(node_base64(js_trim(raw)))).chars().take(16).collect()
}

fn check_signature(key: &PublicKey, payload: &str, signature_base64: &str) -> bool {
    let signature = node_base64(signature_base64);
    match key {
        PublicKey::Ed25519(Some(key)) => ed25519_dalek::Signature::from_slice(&signature)
            .is_ok_and(|s| key.verify(payload.as_bytes(), &s).is_ok()),
        PublicKey::Ed25519(None) => false,
        // DER over the SHA-256 of the payload.
        PublicKey::P256(key) => {
            p256::ecdsa::Signature::from_der(&signature).is_ok_and(|s| key.verify(payload.as_bytes(), &s).is_ok())
        }
    }
}

fn nonce_shape(nonce: &str) -> bool {
    nonce.len() == 32 && nonce.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `^\d{1,16}$`.
fn time_shape(ts: &str) -> bool {
    (1..=16).contains(&ts.len()) && ts.bytes().all(|b| b.is_ascii_digit())
}

/// Records a nonce as used; false when it was already seen.
fn consume_nonce(nonce: &str, now: f64) -> bool {
    let mut used = nonces();
    if used.contains_key(nonce) {
        return false;
    }
    used.retain(|_, until| *until > now);
    used.insert(nonce.to_string(), now + 2.0 * SIGNATURE_WINDOW_MS);
    true
}

/// `<ts>.<nonce>.<signature>`, shaped.
fn split_signature(header: &str) -> Option<(&str, &str, &str)> {
    let parts: Vec<&str> = header.split('.').collect();
    let [ts, nonce, signature] = parts.as_slice() else { return None };
    (time_shape(ts) && nonce_shape(nonce) && !signature.is_empty()).then_some((ts, nonce, signature))
}

fn signature_is_valid(req: &PersonRequest, key: &PublicKey, now: f64) -> bool {
    let check = || {
        let header = js_trim(req.headers.get(&PERSON_SIGNATURE_HEADER.to_ascii_lowercase())?);
        let (ts_text, nonce, signature) = split_signature(header)?;
        let ts: f64 = ts_text.parse().ok()?;
        if (now - ts).abs() > SIGNATURE_WINDOW_MS {
            return None;
        }
        let payload = req.signed_payload(&req.body_digest()?, ts_text, nonce)?;
        // Consumed only by a VALID signature.
        Some(check_signature(key, &payload, signature) && consume_nonce(nonce, now))
    };
    check().unwrap_or(false)
}

/// A live device of the owner, not a screen, a node or a guest. It may ASK for a
/// passkey, never decide: its cookie signs nothing.
pub fn is_paired_owner_device(headers: &Headers, db: Option<&Connection>, port: &impl PersonPort) -> bool {
    let cookie = headers.get("cookie");
    if db.is_none() || read_session_cookie(cookie).is_none() {
        return false;
    }
    port.resolve_identity(cookie).is_some_and(|i| i.device && !i.confined && !i.screen && !i.node)
}

fn passkey_is_valid(req: &PersonRequest, now: f64, port: &impl PersonPort) -> bool {
    let check = || {
        let header = js_trim(&port.passkey_header(&req.headers)?).to_string();
        let mut parts = header.split('.');
        let (ts_text, nonce) = (parts.next()?, parts.next()?);
        if !time_shape(ts_text) || !nonce_shape(nonce) {
            return None;
        }
        let payload = req.signed_payload(&req.body_digest()?, ts_text, nonce)?;
        Some(port.passkey_assertion_is_valid(&header, &payload, ts_text.parse().ok()?, now) && consume_nonce(nonce, now))
    };
    check().unwrap_or(false)
}

/// `noKeyRefuses`: behind the root anchor, unless the owner of the machine wrote
/// `off` there; elsewhere on request.
fn no_key_refuses(port: &impl PersonPort, require_signature: Option<&str>) -> bool {
    (port.root_anchored() && !port.person_protection_off()) || require_signature == Some("1")
}

/// What `decide` reads besides the request.
pub struct PersonContext<'a> {
    pub db: Option<&'a Connection>,
    pub home: &'a str,
    pub now: f64,
    /// `TOPICS_REQUIRE_PERSON_SIGNATURE`.
    pub require_signature: Option<&'a str>,
}

async fn decide(req: &PersonRequest, ctx: &PersonContext<'_>, port: &impl PersonPort) -> bool {
    if resolve_request_signer(&req.headers, ctx.db, ctx.home, port) != RequestSigner::Human {
        return false;
    }
    // A paired device's cookie is not a signature, on any system.
    if req.internal {
        return true;
    }
    if passkey_is_valid(req, ctx.now, port) {
        return true;
    }
    let registered = port.current_person_key(ctx.home).await;
    match registered.as_deref().and_then(public_key) {
        Some(key) => signature_is_valid(req, &key, ctx.now),
        None => !port.person_key_awaits_confirmation() && !no_key_refuses(port, ctx.require_signature),
    }
}

/// `isVerifiedPerson`: no agent credential and one of the channels an agent
/// does not hold.
pub async fn is_verified_person(req: &PersonRequest, ctx: &PersonContext<'_>, port: &impl PersonPort) -> bool {
    if let Some(verdict) = req.verdict.get() {
        return *verdict;
    }
    let verdict = decide(req, ctx, port).await;
    *req.verdict.get_or_init(|| verdict)
}

/// `isSignedByThisApp`: a person, and the registered key of the app of this
/// machine over this request. No passkey, no internal request, no missing key.
pub async fn is_signed_by_this_app(req: &PersonRequest, ctx: &PersonContext<'_>, port: &impl PersonPort) -> bool {
    if resolve_request_signer(&req.headers, ctx.db, ctx.home, port) != RequestSigner::Human {
        return false;
    }
    let registered = port.current_person_key(ctx.home).await;
    registered.as_deref().and_then(public_key).is_some_and(|key| signature_is_valid(req, &key, ctx.now))
}

/// A person and a real signature over this very request, their passkey or the
/// registered key. No internal request and no missing key stands in, and the
/// protection switched off does not either.
pub async fn is_signed_by_person(req: &PersonRequest, ctx: &PersonContext<'_>, port: &impl PersonPort) -> bool {
    if resolve_request_signer(&req.headers, ctx.db, ctx.home, port) != RequestSigner::Human {
        return false;
    }
    passkey_is_valid(req, ctx.now, port) || is_signed_by_this_app(req, ctx, port).await
}

/// A signature of the person by `key`, the one the caller trusts for this
/// action, or by their passkey. The key the port reads is not consulted.
pub fn is_signed_with(req: &PersonRequest, ctx: &PersonContext<'_>, port: &impl PersonPort, key: Option<&str>) -> bool {
    if resolve_request_signer(&req.headers, ctx.db, ctx.home, port) != RequestSigner::Human {
        return false;
    }
    passkey_is_valid(req, ctx.now, port) || key.and_then(public_key).is_some_and(|key| signature_is_valid(req, &key, ctx.now))
}

/// Whether one of `keys`, or a passkey, signed this request at the moment it
/// says. For an order kept and read again later, on any computer: no clock
/// window and no nonce, so the caller binds what the body names.
pub fn was_signed(req: &PersonRequest, port: &impl PersonPort, keys: &[String]) -> bool {
    let by_passkey = || {
        let header = js_trim(&port.passkey_header(&req.headers)?).to_string();
        let mut parts = header.split('.');
        let (ts_text, nonce) = (parts.next()?, parts.next()?);
        let at: f64 = (time_shape(ts_text) && nonce_shape(nonce)).then(|| ts_text.parse().ok())??;
        let payload = req.signed_payload(&req.body_digest()?, ts_text, nonce)?;
        Some(port.passkey_assertion_is_valid(&header, &payload, at, at))
    };
    let by_key = || {
        let (ts_text, nonce, signature) = split_signature(js_trim(req.headers.get(&PERSON_SIGNATURE_HEADER.to_ascii_lowercase())?))?;
        let payload = req.signed_payload(&req.body_digest()?, ts_text, nonce)?;
        Some(keys.iter().filter_map(|raw| public_key(raw)).any(|key| check_signature(&key, &payload, signature)))
    };
    by_passkey().unwrap_or(false) || by_key().unwrap_or(false)
}

/// `isPersonByInterface`: for the actions that ask for a click and nothing more.
pub fn is_person_by_interface(headers: &Headers, db: Option<&Connection>, home: &str, port: &impl PersonPort) -> bool {
    resolve_request_signer(headers, db, home, port) == RequestSigner::Human
}

/// `isPersonForOwnSetting`: a setting of the person's own that gives the agents
/// nothing (where the notices go). With a key registered it takes the signature;
/// with none the interface is enough, unless the signature is required.
pub async fn is_person_for_own_setting(req: &PersonRequest, ctx: &PersonContext<'_>, port: &impl PersonPort) -> bool {
    if is_verified_person(req, ctx, port).await {
        return true;
    }
    if ctx.require_signature == Some("1") || !is_person_by_interface(&req.headers, ctx.db, ctx.home, port) {
        return false;
    }
    port.current_person_key(ctx.home).await.is_none() && !port.person_key_awaits_confirmation()
}

/// `installationInviteUrl` (`shared/installation-invite.ts`): the address that opens
/// this installation from a phone, the relay's `/i/<relayId>` door. The bare relay
/// address answers 404 to a phone that never came in, so without both parts there is
/// no link at all.
pub fn installation_invite_url(base_url: Option<&str>, relay_id: Option<&str>) -> Option<String> {
    let (base, id) = (base_url.filter(|b| !b.is_empty())?, relay_id.filter(|id| !id.is_empty())?);
    Some(format!("{}/i/{}", base.strip_suffix('/').unwrap_or(base), encode_component(id)))
}

/// `encodeURIComponent`.
fn encode_component(text: &str) -> String {
    let kept = |b: u8| b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b);
    text.bytes().map(|b| if kept(b) { char::from(b).to_string() } else { format!("%{b:02X}") }).collect()
}

/// `personOnlyBody`: `relay_url` is [`installation_invite_url`] of the relay in use.
pub fn person_only_body(what: &str, relay_url: Option<&str>) -> Value {
    let error = format!("{what} is a control on the agents: only the person can do it, from the Topics app. A request carrying an agent credential is refused");
    match relay_url.filter(|l| !l.is_empty()) {
        Some(link) => json!({ "error": format!("{error}. From a phone, open {link} and approve it with the passkey"), "code": PERSON_ONLY_CODE, "link": link }),
        None => json!({ "error": error, "code": PERSON_ONLY_CODE }),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum EnrollOutcome {
    Ok { replaced: bool },
    Refused { status: u16, error: String },
}

impl EnrollOutcome {
    pub fn to_value(&self) -> Value {
        match self {
            EnrollOutcome::Ok { replaced } => json!({ "ok": true, "replaced": replaced }),
            EnrollOutcome::Refused { status, error } => json!({ "ok": false, "status": status, "error": error }),
        }
    }
}

fn refused(status: u16, error: impl Into<String>) -> EnrollOutcome {
    EnrollOutcome::Refused { status, error: error.into() }
}

/// The current key's signature over `enroll\n<new key>\n<ts>\n<nonce>`, once.
fn replace_signature_is_valid(current: &PublicKey, next: &str, header: &Value, now: f64) -> bool {
    let Some((ts_text, nonce, signature)) = header.as_str().and_then(split_signature) else { return false };
    let Ok(ts) = ts_text.parse::<f64>() else { return false };
    let mut used = nonces();
    if (now - ts).abs() > SIGNATURE_WINDOW_MS || used.contains_key(nonce) {
        return false;
    }
    if !check_signature(current, &format!("enroll\n{next}\n{ts_text}\n{nonce}"), signature) {
        return false;
    }
    used.insert(nonce.to_string(), now + 2.0 * SIGNATURE_WINDOW_MS);
    true
}

/// `enrollPersonKey`: registers the app's public key; replacing it, or the
/// first one where a channel exists, needs the person.
pub async fn enroll_person_key(
    home: &str,
    public_key_text: &Value,
    replace_signature: &Value,
    code: &Value,
    now: f64,
    port: &impl PersonPort,
) -> EnrollOutcome {
    let Some(next) = public_key_text.as_str().filter(|t| public_key(t).is_some()) else {
        return refused(400, "publicKey must be 32 (Ed25519) or 64 (P-256) raw bytes in base64");
    };
    let next = js_trim(next);
    let anchored = port.root_anchored();
    // Behind the root anchor only the Secure Enclave curve counts.
    if anchored && node_base64(next).len() != 64 {
        return refused(400, "on this system the key must be a P-256 key (64 raw bytes) from the Secure Enclave");
    }
    let current = port.current_person_key(home).await.and_then(|raw| public_key(&raw).map(|key| (raw, key)));
    if current.as_ref().is_some_and(|(raw, _)| raw == next) {
        return EnrollOutcome::Ok { replaced: false };
    }
    let signed = current.as_ref().is_some_and(|(_, key)| replace_signature_is_valid(key, next, replace_signature, now));
    let had_key = current.is_some();
    // Behind the anchor only a passkey can approve: with none, the key goes
    // straight to the administrator prompt, which takes the person anyway.
    let prompt_alone = anchored && !signed && !port.has_passkeys();
    if !signed && !prompt_alone {
        if anchored {
            let fingerprint = key_fingerprint(next);
            if !port.consume_person_key_approval(&fingerprint, now) {
                if port.may_announce_enroll_request(now) {
                    port.announce_enroll_request(&fingerprint);
                }
                return refused(403, format!("the key {fingerprint} needs the approval of the person, signed with the passkey of the phone"));
            }
        } else if (had_key || port.code_channel_configured()) && !port.consume_person_key_code(code) {
            return refused(
                403,
                if had_key {
                    "a key is already enrolled: replacing it needs a signature by the current one or a code from the verified channel"
                } else {
                    "enrolling a key needs the code sent on the verified channel"
                },
            );
        }
    }
    // The root anchor writes only if the person confirms the administrator prompt.
    // Refused with nobody to ask answers 409: the app stops instead of asking again.
    if let Err(not_written) = port.write_person_key(home, next, had_key).await {
        let why = match not_written {
            Some(why) => why,
            None if !anchored => "a key was registered a moment ago: retry".to_string(),
            None => "the key was not installed: it needs the person at the administrator prompt".to_string(),
        };
        return refused(if anchored && !prompt_alone { 403 } else { 409 }, why);
    }
    port.observe_person_key(next);
    EnrollOutcome::Ok { replaced: had_key }
}

/// `personKeyStatus`: whether there is a key and its fingerprint, never the key.
pub async fn person_key_status(home: &str, port: &impl PersonPort) -> Value {
    let current = port.current_person_key(home).await.filter(|raw| public_key(raw).is_some());
    json!({
        "enrolled": current.is_some(),
        "fingerprint": current.as_deref().map(key_fingerprint),
        "codeChannel": port.code_channel_configured(),
    })
}

#[cfg(test)]
mod small_order_tests {
    use base64::Engine;

    /// @covers PERSON-SIG-13
    /// The points of order 1, 2, 4 and 8 and their non-canonical spellings, as
    /// `person-key-store.ts` lists them; the top bit is the sign of x.
    #[test]
    fn a_key_of_small_order_is_no_key() {
        for hex in [
            "0000000000000000000000000000000000000000000000000000000000000000",
            "0100000000000000000000000000000000000000000000000000000000000000",
            "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
            "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
            "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        ] {
            let mut raw: Vec<u8> = (0..32).map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap()).collect();
            for sign in [0u8, 0x80] {
                raw[31] |= sign;
                let key = super::public_key(&base64::engine::general_purpose::STANDARD.encode(&raw));
                assert!(!matches!(key, Some(super::PublicKey::Ed25519(Some(_)))), "{hex} {sign}");
            }
        }
    }
}
