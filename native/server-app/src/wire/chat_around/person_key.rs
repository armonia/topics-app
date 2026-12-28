//! `server/routes/person-key.ts`: the key and passkeys that sign as the person.

use std::sync::Arc;

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::{any, post};
use axum::Router;
use serde_json::{json, Map, Value};
use tokio::task::block_in_place;
use topics_server_attention::api::PushService;
use topics_server_attention::notices::types::NoticeType;
use topics_server_attention::wiring::send_push;
use topics_server_chat::resume::person_key_approval::PersonKeyApprovals;
use topics_server_chat_around::person_key::{handle_person_key, person_key_changed, person_key_enroll_requested};
use topics_server_chat_around::ports::{PersonKeyHost, Request};
use topics_server_core::js::now_ms;
use topics_server_core::{dirs, Ctx, Reply};
use topics_server_shared::server::person_signature::{self, EnrollOutcome};
use topics_server_system_around::security::passkey::{install_passkey, parse_passkey_registration, passkey_fingerprint, read_passkeys};
use topics_server_system_around::security::person_key::{key_fingerprint, PersonKeyCode, PersonKeys};

use super::person::{headers_of, system_keys, Person};
use crate::App;

/// `{ok: false, status, error}` as the pair a route answers with.
fn refusal_of(done: &Value) -> (String, u16) {
    (done["error"].as_str().unwrap_or_default().to_string(), done["status"].as_u64().unwrap_or(500) as u16)
}

struct Host {
    app: Arc<App>,
    ctx: Ctx,
    person: Person,
    headers: HeaderMap,
    target: String,
    body: Vec<u8>,
}

impl PersonKeyHost for Host {
    fn signer_is_human(&self, _request: &Request) -> bool {
        block_in_place(|| self.person.signer_is_human(&self.headers))
    }

    fn is_paired_owner_device(&self, _request: &Request) -> bool {
        let headers = headers_of(&self.headers);
        self.person.prepare(&headers);
        let read = self.app.ctx.db.read_blocking(|db| Ok(person_signature::is_paired_owner_device(&headers, Some(db), &self.person)));
        read.unwrap_or(false)
    }

    fn has_root_anchor(&self) -> bool {
        self.person.keys().root_folder().is_some()
    }

    fn approve_key(&self, fingerprint: &str) {
        if let Some(approvals) = self.app.services.find::<PersonKeyApprovals>() {
            approvals.approve(fingerprint, now_ms());
        }
    }

    async fn send_code(&self) -> Result<(), (String, u16)> {
        let Some(sender) = self.app.services.find::<PersonKeyCode>() else { return Err(("not wired: server-system-around::PersonKeyCode".into(), 501)) };
        let sent = tokio::task::spawn_blocking(move || sender.send(now_ms())).await.map_err(|e| (e.to_string(), 500))?;
        match sent["ok"] == true {
            true => Ok(()),
            false => Err((sent["error"].as_str().unwrap_or_default().to_string(), sent["status"].as_u64().unwrap_or(500) as u16)),
        }
    }

    fn passkeys(&self) -> Vec<Value> {
        let keys = self.person.keys();
        read_passkeys(&keys).into_iter().map(|k| json!({ "credentialId": k.credential_id, "rpId": k.rp_id })).collect()
    }

    fn parse_passkey(&self, body: Value) -> Result<(Value, String), (String, u16)> {
        match parse_passkey_registration(&body) {
            Ok(passkey) => Ok((body, passkey_fingerprint(&passkey))),
            Err(refused) => Err(refusal_of(&refused)),
        }
    }

    async fn install_passkey(&self, passkey: Value) -> Result<String, (String, u16)> {
        let keys = self.person.keys();
        // `passkey` is the body `parse_passkey` accepted: reading it again writes the same entry.
        let done = tokio::task::spawn_blocking(move || parse_passkey_registration(&passkey).map_or_else(|refused| refused, |p| install_passkey(&keys, &p)))
            .await
            .map_err(|e| (e.to_string(), 500))?;
        match done["ok"] == true {
            true => Ok(done["fingerprint"].as_str().unwrap_or_default().to_string()),
            false => Err(refusal_of(&done)),
        }
    }

    fn consume_approval(&self, approval: &str) -> bool {
        self.app.services.find::<PersonKeyApprovals>().is_some_and(|a| a.consume(approval, now_ms()))
    }

    fn ask_passkey_approval(&self, fingerprint: &str) {
        if let Some(approvals) = self.app.services.find::<PersonKeyApprovals>() {
            if approvals.may_announce(now_ms()) {
                approvals.announce(fingerprint, Some("passkey"));
            }
        }
    }

    async fn key_status(&self) -> Map<String, Value> {
        let current = self.person.keys().read();
        let channel = std::env::var("TOPICS_PERSON_KEY_CODE_COMMAND").is_ok_and(|c| !c.trim().is_empty());
        let mut status = Map::new();
        status.insert("enrolled".into(), current.is_some().into());
        status.insert("fingerprint".into(), current.map(|raw| key_fingerprint(&raw)).into());
        status.insert("codeChannel".into(), channel.into());
        status
    }

    async fn is_verified_person(&self, request: &Request) -> bool {
        block_in_place(|| self.person.verified(&request.method, &self.target, &self.headers, &self.body))
    }

    async fn enroll_key(&self, public_key: Option<&Value>, replace_signature: Option<&Value>, code: Option<&Value>) -> Result<bool, (String, u16)> {
        let home = dirs::topics_home().to_string_lossy().into_owned();
        let none = Value::Null;
        let outcome = person_signature::enroll_person_key(
            &home,
            public_key.unwrap_or(&none),
            replace_signature.unwrap_or(&none),
            code.unwrap_or(&none),
            now_ms() as f64,
            &self.person,
        )
        .await;
        match outcome {
            EnrollOutcome::Ok { replaced } => Ok(replaced),
            EnrollOutcome::Refused { status, error } => Err((error, status)),
        }
    }

    fn broadcast(&self, frame: Value) {
        self.ctx.events.publish(frame);
    }

    fn push_to_phone(&self, title: &str, body: &str, tag: &str) {
        // Installed by the prefs wiring: asked when a push goes out.
        let Some(push) = self.app.services.find::<PushService>() else {
            eprintln!("[person-key] not wired: server-attention::PushService ({title})");
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            eprintln!("[person-key] push not sent, no runtime ({title})");
            return;
        };
        if let Err(error) = send_push(push, &runtime, json!({ "title": title, "body": body, "tag": tag }), NoticeType::Decide) {
            eprintln!("[person-key] push failed: {error}");
        }
    }
}

async fn route(app: Arc<App>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let request = Request {
        method: method.as_str().to_string(),
        path: uri.path().to_string(),
        headers: headers.iter().filter_map(|(n, v)| Some((n.as_str().to_string(), v.to_str().ok()?.to_string()))).collect(),
        body: body.to_vec(),
    };
    let host = Host {
        person: Person::new(&app, &ctx),
        target: uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_default(),
        body: body.to_vec(),
        headers,
        app,
        ctx,
    };
    match handle_person_key(&request, &host).await {
        Some(answer) => Reply::json_status(answer.status, answer.body),
        None => Reply::error(404, "Not Found"),
    }
}

/// A host outside any request, for what is only told to the person.
fn bare_host(app: &Arc<App>) -> Host {
    Host { app: app.clone(), ctx: app.ctx.clone(), person: Person::new(app, &app.ctx), headers: HeaderMap::new(), target: String::new(), body: Vec::new() }
}

/// A change of the key, seen anywhere, is told to the person.
pub(super) fn announce_change(app: &Arc<App>, change: Value) {
    person_key_changed(change, &bare_host(app));
}

pub(super) fn install(app: &Arc<App>) {
    // One store per process: it can open the prompt, and remembers the key it last saw.
    // A test names its own store (the registry takes one of a type), or reads the fallback.
    if !cfg!(test) && app.services.find::<PersonKeys>().is_none() {
        app.services.put(Arc::new(system_keys(dirs::topics_home())));
    }
    // One sender per process: it holds the code it last sent (`consume` is asked in `person.rs`).
    if app.services.find::<PersonKeyCode>().is_none() {
        app.services.put(Arc::new(PersonKeyCode::new(std::env::var("TOPICS_PERSON_KEY_CODE_COMMAND").ok())));
    }
    if app.services.find::<PersonKeyApprovals>().is_none() {
        let approvals = Arc::new(PersonKeyApprovals::default());
        // Weak: the services hold the approvals, which must not hold the app back.
        let weak = Arc::downgrade(app);
        approvals.on_enroll_request(Some(Box::new(move |fingerprint, kind| {
            if let Some(app) = weak.upgrade() {
                person_key_enroll_requested(fingerprint, kind, &bare_host(&app));
            }
        })));
        app.services.put(approvals);
    }
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    let serve = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| route(app.clone(), ctx, method, uri, headers, body);
    Router::new()
        .route("/api/person-key", any(serve.clone()))
        .route("/api/person-key/approve", post(serve.clone()))
        .route("/api/person-key/code", post(serve.clone()))
        .route("/api/person-passkey/approve", post(serve.clone()))
        .route("/api/person-passkey", any(serve))
}

#[cfg(test)]
mod frame_tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_key_that_asks_to_sign_is_told_to_the_windows() {
        let (app, heard) = crate::wire::nodes::heard_app("enroll").await;
        app.services.get::<PersonKeyApprovals>().announce("ab:cd", Some("passkey"));
        let frame = heard.first("person-key:enroll-requested").await;
        assert_eq!((frame["fingerprint"].as_str(), frame["kind"].as_str()), (Some("ab:cd"), Some("passkey")));
    }
}
