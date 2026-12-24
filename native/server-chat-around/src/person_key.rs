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

/// What the wiring calls when a key asks for approval.
pub fn person_key_enroll_requested(fingerprint: &str, host: &impl PersonKeyHost) {
    host.broadcast(json!({ "type": "person-key:enroll-requested", "fingerprint": fingerprint }));
    host.push_to_phone("Topics: new signing key", &format!("A key asks to sign as you ({fingerprint}). Open Topics to approve or ignore."), "person-key");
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
        "/api/person-key/approve" => {
            if !post {
                return None;
            }
            // Only a device the owner paired: the phone is the point.
            if !host.signer_is_human(request) || !host.is_paired_owner_device(request) {
                return person_only("only the paired phone approves a key");
            }
            let body = body_of(request);
            let hex = |c: char| c.is_ascii_digit() || ('a'..='f').contains(&c);
            match body["fingerprint"].as_str().filter(|f| f.len() == 16 && f.chars().all(hex)) {
                Some(fingerprint) => {
                    host.approve_key(fingerprint);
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
            if !host.signer_is_human(request) || !host.is_paired_owner_device(request) {
                return person_only("only the paired phone registers a passkey");
            }
            if !host.has_root_anchor() {
                return answer(501, json!({ "error": "passkeys are kept in a root-owned file, which this system does not have" }));
            }
            match host.register_passkey(body_of(request)).await {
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
