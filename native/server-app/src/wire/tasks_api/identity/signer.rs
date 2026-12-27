//! Who is writing, and whether it is the person: `server/lib/request-signer.ts`,
//! `person-signature.ts`, `created-by.ts`, `session-token.ts` (header side).
//!
//! The port hands over the headers only. The person's signature and the passkey
//! cover method, path and body, so a request carrying one cannot be judged here:
//! it is an error, never a yes.


use serde_json::{json, Value};
use topics_server_agents_around::ports::{AgentAuth, CreatedByGrammar};
use topics_server_core::dirs;
use topics_server_metering::machine::session_token::{self, SessionProof};
use topics_server_system_around::security::person_key::root_anchor_path;

use crate::wire::chat_around::person::system_keys;
use topics_server_system_around::security::passkey::PASSKEY_HEADER;

use crate::wire::tasks_api::{not_wired, Env};
use crate::App;
use topics_server_tasks_api::PortError;

const PERSON_SIGNATURE_HEADER: &str = "x-topics-person-signature";
const SIGNATURE_WINDOW_MS: i64 = 60_000;
/// The signature an agent nobody can name writes with.
const AGENT_PREFIX: &str = "agent:";

pub(super) struct Headers(Vec<(String, String)>);

impl Headers {
    /// The port's `headers`: lower-case names, one string each.
    pub fn of(value: &Value) -> Self {
        let pairs = value.as_object().into_iter().flatten();
        Self(pairs.filter_map(|(k, v)| Some((k.to_ascii_lowercase(), v.as_str()?.to_string()))).collect())
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.trim_matches([' ', '\t', '\r', '\n']))
    }

    pub fn pairs(&self) -> &[(String, String)] {
        &self.0
    }
}

/// `agentAuthOk`: the daemon token, read fresh. An unreadable state authorizes nobody.
struct DaemonToken;

impl AgentAuth for DaemonToken {
    fn agent_auth_ok(&self, headers: &[(String, String)]) -> bool {
        let get = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
        let state = dirs::topics_home().join("daemon-state.json");
        topics_server_terminals::buffer::daemon_token_matches(&state, get("authorization"), get("x-daemon-token"))
    }
}

/// `shared/created-by.ts`.
struct Grammar;

impl CreatedByGrammar for Grammar {
    fn parse_created_by(&self, value: &str) -> Option<String> {
        let value = value.trim();
        let named = || {
            let name = value.strip_prefix("agent:").or_else(|| value.strip_prefix("cron:"))?;
            let mut chars = name.chars();
            let first = chars.next()?.is_ascii_alphanumeric();
            let rest = chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
            (first && rest && name.len() <= 64).then_some(())
        };
        (value == "human" || named().is_some()).then(|| value.to_string())
    }
    fn human(&self) -> String {
        "human".into()
    }
    fn api_caller(&self) -> String {
        "agent:api".into()
    }
}

pub(super) fn resolve_created_by(headers: &Headers, body: &Value) -> String {
    topics_server_agents_around::services::created_by::resolve_created_by(headers.pairs(), Some(body), &DaemonToken, &Grammar)
}

pub(super) fn resolve_created_source(headers: &Headers, body: &Value) -> Option<String> {
    topics_server_agents_around::services::created_by::resolve_created_source(headers.pairs(), body.as_object())
}

/// `sessionProof(req, topicsHome(), sessionKey)`.
pub(super) fn session_proof(headers: &Headers, session_key: &str) -> Result<SessionProof, PortError> {
    session_token::session_proof(headers.get("x-topics-session-token"), &dirs::topics_home(), session_key)
        .map_err(|e| PortError::new(e.to_string()))
}

/// `topicIdForSessionToken`: the topic the presented token speaks for.
fn token_topic(app: &App, headers: &Headers) -> Option<String> {
    let key = session_token::claimed_session_key(headers.get("x-topics-session-key"))?;
    if !matches!(session_proof(headers, &key), Ok(SessionProof::Valid)) {
        return None;
    }
    let found = app.ctx.db.read_blocking(move |db| db.query_row("SELECT id FROM topics WHERE session_key = ? LIMIT 1", [key], |r| r.get::<_, String>(0)));
    found.ok().filter(|id| !id.is_empty())
}

/// `resolveRequestSigner(req, db).author`. `user` is the person.
pub(super) fn request_signer(env: &Env, headers: &Headers) -> String {
    signer_of(&env.app, headers)
}

/// [`request_signer`] for a route of another area, from the headers of its request.
pub(crate) fn request_author(app: &App, headers: &axum::http::HeaderMap) -> String {
    let pairs = headers.iter().filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string())));
    signer_of(app, &Headers(pairs.collect()))
}

fn signer_of(app: &App, headers: &Headers) -> String {
    if let Some(topic) = token_topic(app, headers) {
        return format!("{AGENT_PREFIX}{topic}");
    }
    let credential = topics_server_review::evidence::api::carries_agent_credential(|name| headers.get(name))
        || headers.get("x-topics-session-token").is_some_and(|v| !v.is_empty());
    if credential {
        return format!("{AGENT_PREFIX}unidentified");
    }
    if headers.get("x-topics-action-origin") == Some("interface") {
        return "user".into();
    }
    format!("{AGENT_PREFIX}unknown")
}

/// What the door of the task routes found of a signed request: the routes and
/// their ports see headers, and a signature covers the method, the target and the
/// body. A client cannot send it: the door drops it.
pub(in crate::wire::tasks_api) const PERSON_VERDICT_HEADER: &str = "x-topics-internal-person-verdict";

/// Does the request carry a signature or a passkey, whatever it is worth?
pub(in crate::wire::tasks_api) fn carries_signature(headers: &axum::http::HeaderMap) -> bool {
    [PERSON_SIGNATURE_HEADER, PASSKEY_HEADER].iter().any(|name| headers.get(*name).is_some_and(|v| !v.as_bytes().trim_ascii().is_empty()))
}

pub(super) fn is_person_by_interface(env: &Env, headers: &Headers) -> bool {
    request_signer(env, headers) == "user"
}

/// The shape checks Bun makes before it hashes the body: what fails them is refused without it.
fn could_be_signature(header: &str, now: i64) -> bool {
    let parts: Vec<&str> = header.split('.').collect();
    let [ts, nonce, signature] = parts.as_slice() else { return false };
    let digits = (1..=16).contains(&ts.len()) && ts.bytes().all(|b| b.is_ascii_digit());
    let nonce_ok = nonce.len() == 32 && nonce.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    digits && nonce_ok && !signature.is_empty() && ts.parse::<i64>().is_ok_and(|ts| (now - ts).abs() <= SIGNATURE_WINDOW_MS)
}

/// The opposite of `noKeyRefuses`: behind the root anchor the door stays shut
/// without a key, unless the owner of the machine wrote `off` there.
fn no_key_is_enough(anchored: bool, protection_off: bool, required: bool) -> bool {
    (!anchored || protection_off) && !required
}

/// `isVerifiedPerson`. The server's own requests (`isInternalRequest`) do not come over HTTP.
pub(super) fn is_verified_person(env: &Env, headers: &Headers) -> Result<bool, PortError> {
    if !is_person_by_interface(env, headers) {
        return Ok(false);
    }
    // Judged at the door of these routes, over the bytes that were signed.
    if let Some(verdict) = headers.get(PERSON_VERDICT_HEADER) {
        return Ok(verdict == "1");
    }
    // A paired device's cookie is not a signature, on any system.
    let anchored = root_anchor_path(std::env::consts::OS).is_some();
    let unjudged = || not_wired("server-shared::person_signature::is_verified_person");
    // Without the root anchor no passkey is registered, so none is ever valid.
    let passkey = anchored && headers.get(PASSKEY_HEADER).is_some_and(|v| !v.is_empty());
    if passkey {
        return Err(unjudged());
    }
    let keys = system_keys(dirs::topics_home());
    if keys.awaits_confirmation() {
        return Ok(false);
    }
    if keys.read().is_none() {
        let required = std::env::var("TOPICS_REQUIRE_PERSON_SIGNATURE").is_ok_and(|v| v == "1");
        return Ok(no_key_is_enough(anchored, keys.protection_off(), required));
    }
    match headers.get(PERSON_SIGNATURE_HEADER) {
        Some(header) if could_be_signature(header, topics_server_core::js::now_ms()) => Err(unjudged()),
        _ => Ok(false),
    }
}

/// `personOnlyBody(what)`.
pub(super) fn person_only_body(what: &str) -> Value {
    let error = format!("{what} is a control on the agents: only the person can do it, from the Topics app. A request carrying an agent credential is refused");
    let link = topics_server_relay::config::relay_url(std::env::var("TOPICS_RELAY_URL").ok().as_deref());
    match link {
        Some(link) => json!({ "error": format!("{error}. From a phone, open {link} and approve it with the passkey"), "code": "person_only", "link": link }),
        None => json!({ "error": error, "code": "person_only" }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_a_key_the_root_anchor_opens_only_on_the_owners_off() {
        assert!(!no_key_is_enough(true, false, false));
        assert!(no_key_is_enough(true, true, false));
        assert!(no_key_is_enough(false, false, false));
        assert!(!no_key_is_enough(true, true, true), "the environment still asks for the signature");
    }

    #[test]
    fn a_name_is_never_the_person() {
        assert_eq!(Grammar.parse_created_by(" agent:ci-1 ").as_deref(), Some("agent:ci-1"));
        for bad in ["agent:", "agent:-x", "human:me", "user", "agent:a b"] {
            assert_eq!(Grammar.parse_created_by(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_stale_or_shapeless_signature_needs_no_body() {
        let nonce = "0".repeat(32);
        assert!(could_be_signature(&format!("100.{nonce}.sig"), 100));
        assert!(!could_be_signature(&format!("100.{nonce}.sig"), 70_000));
        assert!(!could_be_signature(&format!("100.{nonce}."), 100));
        assert!(!could_be_signature("x", 100));
    }
}
