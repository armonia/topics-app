//! A registered Ed25519 key of small order verifies a fixed signature over any
//! message: the person's signature must never accept it.

use serde_json::Value;
use topics_gate::Headers;
use topics_server_shared::ports::{DeviceIdentity, PersonPort, RequestSignerPort};
use topics_server_shared::server::person_signature::{is_verified_person, PersonContext, PersonRequest};

/// A host where only the registered key can prove a person.
struct OnlyTheKey(String);

impl RequestSignerPort for OnlyTheKey {
    fn carries_agent_credential(&self, _: &Headers) -> bool { false }
    fn has_session_token(&self, _: &Headers) -> bool { false }
    fn claimed_session_key(&self, _: &Headers) -> Option<String> { None }
    fn session_proof_valid(&self, _: &Headers, _: &str, _: &str) -> bool { false }
}

impl PersonPort for OnlyTheKey {
    fn resolve_identity(&self, _: Option<&str>) -> Option<DeviceIdentity> { None }
    fn root_anchored(&self) -> bool { true }
    async fn current_person_key(&self, _: &str) -> Option<String> { Some(self.0.clone()) }
    async fn write_person_key(&self, _: &str, _: &str, _: bool) -> Result<(), Option<String>> { Err(None) }
    fn has_passkeys(&self) -> bool { false }
    fn observe_person_key(&self, _: &str) {}
    fn passkey_header(&self, _: &Headers) -> Option<String> { None }
    fn passkey_assertion_is_valid(&self, _: &str, _: &str, _: f64, _: f64) -> bool { false }
    fn code_channel_configured(&self) -> bool { false }
    fn consume_person_key_code(&self, _: &Value) -> bool { false }
    fn consume_person_key_approval(&self, _: &str, _: f64) -> bool { false }
    fn may_announce_enroll_request(&self, _: f64) -> bool { false }
    fn announce_enroll_request(&self, _: &str) {}
}

#[tokio::test]
async fn a_small_order_person_key_signs_nothing() {
    // The identity point, and the fixed signature it verifies: R = identity, S = 0.
    let key = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    let signature = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
    let mut headers = Headers::default();
    headers.add("x-topics-action-origin", "interface");
    headers.add("x-topics-person-signature", &format!("1000.{}.{signature}", "a".repeat(32)));
    let request = PersonRequest::new("POST", "http://topics.local/api/tasks/t/approve", headers, Some(Vec::new()), false);
    let ctx = PersonContext { db: None, home: "/nonexistent", now: 1000.0, require_signature: None };
    assert!(!is_verified_person(&request, &ctx, &OnlyTheKey(key.into())).await, "nobody signed this");
}
