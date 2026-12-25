//! The routes of the person's signing key and passkeys (`server/routes/person-key.ts`).
//! Signatures, the key file and the codes are behind the port.

use serde_json::{json, Map, Value};

use crate::ports::{PersonKeyHost, Request, RouteAnswer};

/// What the wiring calls when the registered key changes, wherever that was seen.
pub fn person_key_changed(change: Value, host: &impl PersonKeyHost) {
    let to = change["to"].as_str().filter(|to| !to.is_empty()).map(str::to_string);
    let body = match to {
        Some(to) => format!("The key that signs as you is now {to}."),
        None => "The key that signs as you was removed.".into(),
    };
    host.broadcast(change);
    host.push_to_phone("Topics: signing key changed", &body, "person-key");
}

/// What the wiring calls when a key asks for approval: a key of the Mac reaches
/// the phone, a passkey (`kind`) reaches the Mac app.
pub fn person_key_enroll_requested(fingerprint: &str, kind: Option<&str>, host: &impl PersonKeyHost) {
    let mut frame = json!({ "type": "person-key:enroll-requested", "fingerprint": fingerprint });
    if let Some(kind) = kind {
        frame["kind"] = kind.into();
        return host.broadcast(frame);
    }
    host.broadcast(frame);
    host.push_to_phone("Topics: new signing key", &format!("A key asks to sign as you ({fingerprint}). Open Topics to approve or ignore."), "person-key");
}

/// A passkey approval is kept apart from a key's: `/api/person-key/approve` takes a bare fingerprint only.
fn passkey_approval(fingerprint: &str) -> String {
    format!("passkey:{fingerprint}")
}

/// `(await readJSON(req).catch(() => null)) ?? {}`.
fn body_of(request: &Request) -> Value {
    serde_json::from_slice::<Value>(&request.body).ok().filter(|v| !v.is_null()).unwrap_or_else(|| json!({}))
}

pub async fn handle_person_key(request: &Request, host: &impl PersonKeyHost) -> Option<RouteAnswer> {
    let answer = |status: u16, body: Value| Some(RouteAnswer { status, body });
    let person_only = |message: &str| answer(403, json!({ "error": message, "code": "person_only" }));
    let failed = |(error, status): (String, u16)| answer(status, json!({ "error": error }));
    let (path, method) = (request.path.as_str(), request.method.as_str());
    let post = method == "POST";
    match path {
        "/api/person-key/approve" | "/api/person-passkey/approve" => {
            if !post {
                return None;
            }
            // A signature, never a cookie: the passkey for a key of the Mac, the
            // Mac's key for a passkey of the phone.
            if !host.is_verified_person(request).await {
                return person_only("only the person approves, with a signature");
            }
            let body = body_of(request);
            let hex = |c: char| c.is_ascii_digit() || ('a'..='f').contains(&c);
            match body["fingerprint"].as_str().filter(|f| f.len() == 16 && f.chars().all(hex)) {
                Some(fingerprint) => {
                    if path == "/api/person-passkey/approve" {
                        host.approve_key(&passkey_approval(fingerprint));
                    } else {
                        host.approve_key(fingerprint);
                    }
                    answer(200, json!({ "approved": true }))
                }
                None => answer(400, json!({ "error": "fingerprint must be 16 hex digits" })),
            }
        }
        "/api/person-key/code" => {
            if !post {
                return None;
            }
            if host.has_root_anchor() {
                return answer(501, json!({ "error": "the phone approves a key on this system: no code is sent" }));
            }
            if !host.signer_is_human(request) {
                return person_only("only the app asks for a code");
            }
            match host.send_code().await {
                Ok(()) => answer(202, json!({ "sent": true })),
                Err(error) => failed(error),
            }
        }
        "/api/person-passkey" => {
            if method == "GET" {
                let passkeys: Vec<Value> = host
                    .passkeys()
                    .iter()
                    .map(|k| Value::Object(["credentialId", "rpId"].iter().filter_map(|n| Some(((*n).to_string(), k.get(*n)?.clone()))).collect::<Map<_, _>>()))
                    .collect();
                return answer(200, json!({ "passkeys": passkeys }));
            }
            if !post {
                return None;
            }
            let verified = host.is_verified_person(request).await;
            if !verified && (!host.signer_is_human(request) || !host.is_paired_owner_device(request)) {
                return person_only("only the paired phone asks to register a passkey");
            }
            if !host.has_root_anchor() {
                return answer(501, json!({ "error": "passkeys are kept in a root-owned file, which this system does not have" }));
            }
            let (passkey, fingerprint) = match host.parse_passkey(body_of(request)) {
                Ok(candidate) => candidate,
                Err(error) => return failed(error),
            };
            // The paired phone's word is a cookie: no prompt opens without the Mac's yes.
            if !verified && !host.consume_approval(&passkey_approval(&fingerprint)) {
                host.ask_passkey_approval(&fingerprint);
                return answer(403, json!({ "error": "approve this passkey in Topics on the Mac", "code": "awaiting_approval", "fingerprint": fingerprint }));
            }
            match host.install_passkey(passkey).await {
                Ok(fingerprint) => {
                    host.push_to_phone("Topics: passkey registered", &format!("A passkey ({fingerprint}) can now approve reserved actions."), "person-key");
                    answer(200, json!({ "registered": true, "fingerprint": fingerprint }))
                }
                Err(error) => failed(error),
            }
        }
        "/api/person-key" => {
            // `accepted`: a reserved write from this same caller would pass as it is.
            if method == "GET" {
                let mut status = host.key_status().await;
                let accepted = host.is_verified_person(request).await;
                status.insert("accepted".into(), accepted.into());
                return answer(200, Value::Object(status));
            }
            if !post {
                return None;
            }
            if !host.signer_is_human(request) {
                return person_only("only the app enrols its key");
            }
            let body = body_of(request);
            match host.enroll_key(body.get("publicKey"), body.get("replaceSignature"), body.get("code")).await {
                Ok(replaced) => answer(200, json!({ "enrolled": true, "replaced": replaced })),
                Err(error) => failed(error),
            }
        }
        _ => None,
    }
}
