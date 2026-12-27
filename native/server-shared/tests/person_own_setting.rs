//! `isPersonForOwnSetting`: with no key registered the interface is enough for a
//! setting that gives the agents nothing; with one, the signature is asked.

use serde_json::Value;
use topics_gate::Headers;
use topics_server_shared::ports::{DeviceIdentity, PersonPort, RequestSignerPort};
use topics_server_shared::server::person_signature::{is_person_for_own_setting, is_verified_person, PersonContext, PersonRequest};

/// A host behind the root anchor, where a cookie proves nothing: its key, and
/// whether its owner wrote `off` next to it.
struct Anchored(Option<&'static str>, bool);

impl RequestSignerPort for Anchored {
    fn carries_agent_credential(&self, headers: &Headers) -> bool { headers.get("x-agent-token").is_some() }
    fn has_session_token(&self, _: &Headers) -> bool { false }
    fn claimed_session_key(&self, _: &Headers) -> Option<String> { None }
    fn session_proof_valid(&self, _: &Headers, _: &str, _: &str) -> bool { false }
}

impl PersonPort for Anchored {
    fn resolve_identity(&self, _: Option<&str>) -> Option<DeviceIdentity> { None }
    fn root_anchored(&self) -> bool { true }
    fn person_protection_off(&self) -> bool { self.1 }
    async fn current_person_key(&self, _: &str) -> Option<String> { self.0.map(str::to_string) }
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

fn click(extra: Option<(&str, &str)>) -> PersonRequest {
    let mut headers = Headers::default();
    headers.add("x-topics-action-origin", "interface");
    if let Some((name, value)) = extra {
        headers.add(name, value);
    }
    PersonRequest::new("POST", "http://localhost/api/notice-preferences", headers, Some(Vec::new()), false)
}

fn context(required: Option<&str>) -> PersonContext<'_> {
    PersonContext { db: None, home: "/unused", now: 1000.0, require_signature: required }
}

async fn asked(key: Option<&'static str>, required: Option<&str>, extra: Option<(&str, &str)>) -> bool {
    is_person_for_own_setting(&click(extra), &context(required), &Anchored(key, false)).await
}

async fn verified(key: Option<&'static str>, off: bool, required: Option<&str>, extra: Option<(&str, &str)>) -> bool {
    is_verified_person(&click(extra), &context(required), &Anchored(key, off)).await
}

const KEY: &str = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";

#[tokio::test]
async fn behind_the_anchor_no_key_opens_only_on_the_owners_off() {
    assert!(!verified(None, false, None, None).await);
    assert!(verified(None, true, None, None).await);
    assert!(!verified(Some(KEY), true, None, None).await, "a registered key asks for its signature");
    assert!(!verified(None, true, Some("1"), None).await, "the environment still asks for the signature");
    assert!(!verified(None, true, None, Some(("x-agent-token", "t"))).await, "an agent is not the person");
}

#[tokio::test]
async fn the_interface_is_enough_only_while_no_key_is_registered() {
    assert!(asked(None, None, None).await);
    assert!(!asked(Some(KEY), None, None).await, "a registered key asks for its signature");
    assert!(!asked(None, Some("1"), None).await);
    assert!(!asked(None, None, Some(("x-agent-token", "t"))).await, "an agent is not the person");
}
