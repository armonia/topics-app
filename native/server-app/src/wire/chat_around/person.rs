//! Is it the person who asks? `server/lib/person-signature.ts` with the signer
//! rules of the shared crate and the key stores of the system crate behind its port.

use topics_server_fleet::primary::order::Order;
use std::sync::{Arc, Mutex, PoisonError};

use axum::http::HeaderMap;
use serde_json::Value;
use topics_server_chat::resume::person_key_approval::PersonKeyApprovals;
use topics_server_chat_around::topics_gate::{self, Headers};
use topics_server_core::js::now_ms;
use topics_server_core::{dirs, Ctx};
use topics_server_metering::machine::session_token::{session_proof, SessionProof};
use topics_server_shared::ports::{DeviceIdentity, PersonPort, RequestSignerPort};
use topics_server_shared::server::person_signature::{self, PersonContext, PersonRequest};
use topics_server_shared::server::request_signer::{resolve_request_signer, RequestSigner};
use topics_server_system_around::security::passkey::{passkey_assertion_nonce, read_passkeys};
use topics_server_system_around::security::person_key::{root_anchor_path, PersonKeyCode, PersonKeys, CANNOT_SHOW, NOT_CONFIRMED, NOT_WRITTEN};

use crate::App;

pub(crate) fn headers_of(map: &HeaderMap) -> Headers {
    Headers::from_wire(map.iter().map(|(n, v)| (n.as_str(), v.as_bytes())))
}

fn percent_decoded(text: &str) -> Option<String> {
    let path = format!("/{text}");
    let found = topics_server_chat_around::utils::match_route(&path, "/:v").ok().flatten()?;
    found.get("v").and_then(Value::as_str).map(str::to_string)
}

/// The key store of this machine. A test build never reaches the system's
/// administrator anchor, nor its prompt.
pub(crate) fn system_keys(home: std::path::PathBuf) -> PersonKeys {
    let platform = std::env::consts::OS;
    if cfg!(test) {
        return PersonKeys::new(home, root_anchor_path(platform), None);
    }
    PersonKeys::system(home, platform)
}

/// The stand-in of the root owned folder of macOS.
#[cfg(all(unix, debug_assertions))]
fn bench_keys(folder: std::path::PathBuf) -> PersonKeys {
    use std::os::unix::fs::MetadataExt;
    let owner = std::fs::metadata(&folder).map_or(0, |m| m.uid());
    let mut keys = PersonKeys::new(folder.clone(), Some(folder.join("person-key.pub")), None);
    keys.trusted_owner = owner;
    keys
}

pub(crate) struct Person {
    pub app: Arc<App>,
    /// The device of the request's cookie, resolved before any read that needs it:
    /// a read inside a read could wait for the pool it is holding.
    identity: Mutex<Option<DeviceIdentity>>,
}

impl Person {
    pub fn new(app: &Arc<App>, _ctx: &Ctx) -> Self {
        Self { app: app.clone(), identity: Mutex::default() }
    }

    /// `resolveIdentity` of the cookie alone, judged by the gate as a remote
    /// request would be: on this computer the gate asks for no cookie.
    pub fn prepare(&self, headers: &Headers) {
        let mut only = Headers::default();
        only.add("host", "localhost");
        if let Some(cookie) = headers.get("cookie") {
            only.add("cookie", cookie);
        }
        let config = topics_gate::Config { auth_off: false, allowed_origins: Vec::new(), daemon_token: None, now_ms: now_ms() };
        let request = topics_gate::Request { method: "GET", pathname: "/api/topics", headers: &only, peer_ip: Some("203.0.113.1"), via_tunnel: true };
        let outcome = self.app.ctx.db.read_blocking(|db| Ok(topics_gate::decide(db, &config, &request))).ok().and_then(Result::ok);
        // A screen or a node is refused on this path, and is not the paired phone.
        let found = outcome.filter(|o| o.refusal.is_none()).and_then(|o| o.identity).map(|id| DeviceIdentity {
            device: id.device_id.is_some() && id.role == topics_server_core::Role::Owner,
            confined: id.principal.is_some_and(|p| p.confined),
            screen: false,
            node: false,
        });
        *self.identity.lock().unwrap_or_else(PoisonError::into_inner) = found;
    }

    fn home() -> String {
        dirs::topics_home().to_string_lossy().into_owned()
    }

    /// The installed store, or a reader of the same files: reading keeps no state.
    /// A debug build also takes the root owned files of the tests (CHAT-RUN-06).
    pub fn keys(&self) -> Arc<PersonKeys> {
        #[cfg(all(unix, debug_assertions))]
        if let Some(folder) = std::env::var_os("TOPICS_ADMIN_BENCH_PASSKEYS") {
            return Arc::new(bench_keys(folder.into()));
        }
        self.app.services.find::<PersonKeys>().unwrap_or_else(|| Arc::new(system_keys(dirs::topics_home())))
    }

    pub fn by_interface(&self, headers: &HeaderMap) -> bool {
        let headers = headers_of(headers);
        self.prepare(&headers);
        let home = Self::home();
        let read = self.app.ctx.db.read_blocking(|db| Ok(person_signature::is_person_by_interface(&headers, Some(db), &home, self)));
        read.unwrap_or(false)
    }

    /// `isPersonForOwnSetting`: a setting that only hurts its owner. With no key
    /// registered and no signature asked, the app speaks for the person.
    pub fn for_own_setting(&self, method: &str, target: &str, headers: &HeaderMap, body: &[u8]) -> bool {
        tokio::task::block_in_place(|| self.own_setting(method, target, headers, body))
    }

    pub fn signer_is_human(&self, headers: &HeaderMap) -> bool {
        let headers = headers_of(headers);
        let home = Self::home();
        let read = self.app.ctx.db.read_blocking(|db| Ok(resolve_request_signer(&headers, Some(db), &home, self) == RequestSigner::Human));
        read.unwrap_or(false)
    }

    /// Blocking: call it from a blocking thread or inside `block_in_place`. False when in doubt.
    pub fn verified(&self, method: &str, target: &str, headers: &HeaderMap, body: &[u8]) -> bool {
        let request = PersonRequest::new(method, &format!("http://localhost{target}"), headers_of(headers), Some(body.to_vec()), false);
        let home = Self::home();
        self.prepare(&request.headers);
        let required = std::env::var("TOPICS_REQUIRE_PERSON_SIGNATURE").ok();
        let handle = tokio::runtime::Handle::current();
        let verdict = self.app.ctx.db.read_blocking(|db| {
            let context = PersonContext { db: Some(db), home: &home, now: now_ms() as f64, require_signature: required.as_deref() };
            Ok(handle.block_on(person_signature::is_verified_person(&request, &context, self)))
        });
        verdict.unwrap_or(false)
    }

    /// A real signature of the person over this very request (`is_signed_by_person`):
    /// no missing key and no protection switched off stands in. Blocking, as `verified`.
    pub fn signed(&self, method: &str, target: &str, headers: &HeaderMap, body: &[u8]) -> bool {
        let request = PersonRequest::new(method, &format!("http://localhost{target}"), headers_of(headers), Some(body.to_vec()), false);
        let home = Self::home();
        self.prepare(&request.headers);
        let handle = tokio::runtime::Handle::current();
        let verdict = self.app.ctx.db.read_blocking(|db| {
            let context = PersonContext { db: Some(db), home: &home, now: now_ms() as f64, require_signature: None };
            Ok(handle.block_on(person_signature::is_signed_by_person(&request, &context, self)))
        });
        verdict.unwrap_or(false)
    }

    /// As `signed`, but only a key an administrator installed, or a passkey:
    /// for what moves the whole installation to another computer. Blocking.
    pub fn signed_by_installed_key(&self, method: &str, target: &str, headers: &HeaderMap, body: &[u8]) -> bool {
        let request = PersonRequest::new(method, &format!("http://localhost{target}"), headers_of(headers), Some(body.to_vec()), false);
        let home = Self::home();
        self.prepare(&request.headers);
        let installed = self.keys().installed();
        let verdict = self.app.ctx.db.read_blocking(|db| {
            let context = PersonContext { db: Some(db), home: &home, now: now_ms() as f64, require_signature: None };
            Ok(person_signature::is_signed_with(&request, &context, self, installed.as_deref()))
        });
        verdict.unwrap_or(false)
    }

    /// Whether [`Self::signed_by_installed_key`] can ever say yes. Blocking.
    pub fn has_installed_key(&self) -> bool {
        self.keys().installed().is_some() || self.has_passkeys()
    }

    /// A signature of the person over `order`, whenever it was made: by the key
    /// an administrator installed here, by the keys of their other computers an
    /// administrator listed, or by their passkey.
    pub fn signed_order(&self, order: &Order) -> bool {
        let mut headers = Headers::default();
        if let Some(signature) = &order.signature {
            headers.add(&person_signature::PERSON_SIGNATURE_HEADER.to_ascii_lowercase(), signature);
        }
        if let Some(passkey) = &order.passkey {
            headers.add("x-topics-passkey", passkey);
        }
        let request = PersonRequest::new("POST", &format!("http://localhost{}", order.target), headers, Some(order.body.as_bytes().to_vec()), false);
        let store = self.keys();
        let keys: Vec<String> = store.installed().into_iter().chain(store.peer_keys()).collect();
        person_signature::was_signed(&request, self, &keys)
    }

    /// `isSignedByThisApp`: the key of the app of this machine signed this very
    /// request; no passkey and no missing key stands in. Blocking, as `verified`.
    pub fn signed_by_this_app(&self, method: &str, target: &str, headers: &HeaderMap, body: &[u8]) -> bool {
        let request = PersonRequest::new(method, &format!("http://localhost{target}"), headers_of(headers), Some(body.to_vec()), false);
        let home = Self::home();
        self.prepare(&request.headers);
        let handle = tokio::runtime::Handle::current();
        let verdict = self.app.ctx.db.read_blocking(|db| {
            let context = PersonContext { db: Some(db), home: &home, now: now_ms() as f64, require_signature: None };
            Ok(handle.block_on(person_signature::is_signed_by_this_app(&request, &context, self)))
        });
        verdict.unwrap_or(false)
    }

    /// `isPersonForOwnSetting`: a verified person, or the interface itself while
    /// no key of the person is enrolled and no signature is required.
    pub fn own_setting(&self, method: &str, target: &str, headers: &HeaderMap, body: &[u8]) -> bool {
        self.verified(method, target, headers, body) || self.interface_alone(headers)
    }

    /// What `isPersonForOwnSetting` grants without a verified person. Blocking.
    pub fn interface_alone(&self, headers: &HeaderMap) -> bool {
        if std::env::var("TOPICS_REQUIRE_PERSON_SIGNATURE").is_ok_and(|v| v == "1") || !self.by_interface(headers) {
            return false;
        }
        let home = Self::home();
        tokio::runtime::Handle::current().block_on(PersonPort::current_person_key(self, &home)).is_none() && !self.keys().awaits_confirmation()
    }

    /// `mayStartPayment` (PERSON-SIG-17): with no key registered nothing is asked,
    /// whatever the environment says; with one, only the person.
    pub fn may_start_payment(&self, method: &str, target: &str, headers: &HeaderMap, body: &[u8]) -> bool {
        tokio::task::block_in_place(|| {
            let home = Self::home();
            tokio::runtime::Handle::current().block_on(PersonPort::current_person_key(self, &home)).is_none() || self.verified(method, target, headers, body)
        })
    }

    /// The refusal of an action only the person takes. A person away from this machine
    /// is sent to the installation's door on the relay, when there is one: read at every
    /// refusal, since the licence can end and the link goes with it.
    pub fn only_body(what: &str) -> Value {
        let link = crate::wire::relay::phone_link();
        person_signature::person_only_body(what, link.as_deref())
    }
}

impl RequestSignerPort for Person {
    fn carries_agent_credential(&self, headers: &Headers) -> bool {
        topics_server_review::evidence::api::carries_agent_credential(|name| headers.get(name))
    }

    fn has_session_token(&self, headers: &Headers) -> bool {
        headers.get("x-topics-session-token").is_some_and(|v| !v.trim().is_empty())
    }

    fn claimed_session_key(&self, headers: &Headers) -> Option<String> {
        percent_decoded(headers.get("x-topics-session-key").map(str::trim).filter(|v| !v.is_empty())?)
    }

    fn session_proof_valid(&self, headers: &Headers, home: &str, session_key: &str) -> bool {
        let presented = headers.get("x-topics-session-token");
        matches!(session_proof(presented, std::path::Path::new(home), session_key), Ok(SessionProof::Valid))
    }
}

impl PersonPort for Person {
    fn resolve_identity(&self, _cookie_header: Option<&str>) -> Option<DeviceIdentity> {
        *self.identity.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn root_anchored(&self) -> bool {
        self.keys().root_folder().is_some()
    }

    fn person_protection_off(&self) -> bool {
        self.keys().protection_off()
    }

    async fn current_person_key(&self, _home: &str) -> Option<String> {
        let key = self.keys().read();
        // Seen on every read, so the first change after a start is told too.
        if let Some(raw) = &key {
            self.observe_person_key(raw);
        }
        key
    }

    fn person_key_awaits_confirmation(&self) -> bool {
        self.keys().awaits_confirmation()
    }

    async fn write_person_key(&self, _home: &str, raw: &str, replace: bool) -> Result<(), Option<String>> {
        // The prompt waits for the person: off the async workers.
        let (keys, raw) = (self.keys(), raw.to_string());
        let written = tokio::task::block_in_place(|| keys.write(&raw, replace));
        written.map_err(|error| {
            eprintln!("[person-key] {error}");
            (error == NOT_WRITTEN || error == NOT_CONFIRMED || error.starts_with(CANNOT_SHOW)).then_some(error)
        })
    }

    fn has_passkeys(&self) -> bool {
        !read_passkeys(&self.keys()).is_empty()
    }

    fn observe_person_key(&self, raw: &str) {
        if let (_, Some(change)) = self.keys().observe(Some(raw)) {
            super::person_key::announce_change(&self.app, change);
        }
    }

    fn passkey_header(&self, headers: &Headers) -> Option<String> {
        headers.get("x-topics-passkey").map(str::to_string)
    }

    fn passkey_assertion_is_valid(&self, header: &str, payload: &str, ts: f64, now: f64) -> bool {
        passkey_assertion_nonce(&self.keys(), header, payload, ts, now).is_some()
    }

    fn code_channel_configured(&self) -> bool {
        std::env::var("TOPICS_PERSON_KEY_CODE_COMMAND").is_ok_and(|c| !c.trim().is_empty())
    }

    /// A code can only have been sent by the installed sender.
    fn consume_person_key_code(&self, code: &Value) -> bool {
        self.app.services.find::<PersonKeyCode>().is_some_and(|c| c.consume(code, now_ms()))
    }

    fn consume_person_key_approval(&self, fingerprint: &str, now: f64) -> bool {
        self.app.services.find::<PersonKeyApprovals>().is_some_and(|a| a.consume(fingerprint, now as i64))
    }

    fn may_announce_enroll_request(&self, now: f64) -> bool {
        self.app.services.find::<PersonKeyApprovals>().is_some_and(|a| a.may_announce(now as i64))
    }

    fn announce_enroll_request(&self, fingerprint: &str) {
        if let Some(approvals) = self.app.services.find::<PersonKeyApprovals>() {
            approvals.announce(fingerprint, None);
        }
    }
}

/// PERSON-SIG-18 through the server's own verdict, on a simulated platform: the
/// administrator's store is one the test's "user process" cannot write.
///
/// @covers PERSON-SIG-18
#[cfg(test)]
mod admin_anchor_tests {
    use axum::http::HeaderValue;
    use base64::Engine;
    use ed25519_dalek::{Signer, SigningKey};
    use sha2::{Digest, Sha256};
    use topics_server_system_around::security::person_key::AdminAnchor;

    use super::*;

    fn public(key: &SigningKey) -> String {
        base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes())
    }

    fn interface() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("x-topics-action-origin", HeaderValue::from_static("interface"));
        headers
    }

    fn signed(key: &SigningKey, nonce: u8) -> HeaderMap {
        let (ts, nonce) = (now_ms(), format!("{nonce:032x}"));
        let digest: String = Sha256::digest(b"{}").iter().map(|b| format!("{b:02x}")).collect();
        let signature = key.sign(format!("v2\nPUT\n/api/app-settings\n{digest}\n{ts}\n{nonce}").as_bytes());
        let value = format!("{ts}.{nonce}.{}", base64::engine::general_purpose::STANDARD.encode(signature.to_bytes()));
        let mut headers = interface();
        headers.insert("x-topics-person-signature", HeaderValue::from_str(&value).expect("header"));
        headers
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_key_the_user_process_writes_does_not_sign_as_the_person() {
        let app = crate::wire::nodes::test_app("person-admin-anchor");
        let installed: Arc<Mutex<Option<String>>> = Arc::default();
        let (read, write) = (installed.clone(), installed.clone());
        let mut keys = PersonKeys::new(app.ctx.home.clone(), None, None);
        keys.admin = Some(AdminAnchor {
            read: Arc::new(move || read.lock().unwrap().clone()),
            install: Arc::new(move |raw| {
                *write.lock().unwrap() = Some(raw.to_string());
                Ok(())
            }),
            can_ask: true,
        });
        app.services.put(Arc::new(keys));
        let person = Person::new(&app, &app.ctx);
        let verified = |headers: &HeaderMap| person.verified("PUT", "/api/app-settings", headers, b"{}");
        let (mine, theirs) = (SigningKey::from_bytes(&[1; 32]), SigningKey::from_bytes(&[2; 32]));

        // No key installed yet: the mark is something any process can send.
        let nothing_installed = |when: &str| {
            tokio::task::block_in_place(|| {
                assert!(!verified(&interface()), "{when}: the mark alone is not the person");
                assert!(!person.own_setting("PUT", "/api/app-settings", &interface(), b"{}"), "{when}: nor for a setting");
            })
        };
        nothing_installed("with no key anywhere");

        // The process of the user writes its own key where the server used to look.
        std::fs::write(app.ctx.home.join("person-key.pub"), public(&theirs)).expect("home file");
        tokio::task::block_in_place(|| {
            assert!(!verified(&signed(&theirs, 1)), "its signature is not the person's");
            assert!(!verified(&interface()), "and the mark alone does not pass while the key waits");
            assert!(!person.own_setting("PUT", "/api/app-settings", &interface(), b"{}"));
        });

        std::fs::remove_file(app.ctx.home.join("person-key.pub")).expect("removed");
        nothing_installed("after the process deleted the home file");

        // The person confirms the administrator prompt for the app's key.
        person.keys().write(&public(&mine), false).expect("installed");
        tokio::task::block_in_place(|| {
            assert!(!verified(&signed(&theirs, 2)));
            assert!(verified(&signed(&mine, 3)));
        });
    }
}
