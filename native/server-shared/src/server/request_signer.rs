//! `server/lib/request-signer.ts`: the one place that decides who signs a write
//! on the board routes.

use topics_gate::Headers;
use topics_server_core::rusqlite::Connection;

use crate::ports::RequestSignerPort;

/// The signature a person writes with.
pub const PERSON_SIGNER: &str = "user";
/// `UNIDENTIFIED_AGENT_ID` and `UNKNOWN_AGENT_ID` of `shared/comment-author.ts`.
const UNIDENTIFIED_AGENT_ID: &str = "unidentified";
const UNKNOWN_AGENT_ID: &str = "unknown";

#[derive(Debug, Clone, PartialEq)]
pub enum RequestSigner {
    Human,
    Agent { author: String },
}

impl RequestSigner {
    pub fn kind(&self) -> &'static str {
        match self {
            RequestSigner::Human => "human",
            RequestSigner::Agent { .. } => "agent",
        }
    }

    pub fn author(&self) -> &str {
        match self {
            RequestSigner::Human => PERSON_SIGNER,
            RequestSigner::Agent { author } => author,
        }
    }
}

/// `resolveRequestSigner`.
pub fn resolve_request_signer(headers: &Headers, db: Option<&Connection>, home: &str, port: &impl RequestSignerPort) -> RequestSigner {
    if let Some(topic) = db.and_then(|db| topic_for_session_token(headers, db, home, port)).filter(|t| !t.is_empty()) {
        return RequestSigner::Agent { author: port.agent_author(&topic) };
    }
    let interface = headers.get("x-topics-action-origin") == Some("interface");
    if port.carries_agent_credential(headers) || port.has_session_token(headers) {
        return RequestSigner::Agent { author: port.agent_author(UNIDENTIFIED_AGENT_ID) };
    }
    if interface {
        return RequestSigner::Human;
    }
    RequestSigner::Agent { author: port.agent_author(UNKNOWN_AGENT_ID) }
}

/// The topic the presented session token speaks for. One read, no write.
fn topic_for_session_token(headers: &Headers, db: &Connection, home: &str, port: &impl RequestSignerPort) -> Option<String> {
    let key = port.claimed_session_key(headers).filter(|k| !k.is_empty())?;
    if !port.session_proof_valid(headers, home, &key) {
        return None;
    }
    db.query_row("SELECT id FROM topics WHERE session_key = ? LIMIT 1", [&key], |r| r.get::<_, Option<String>>(0)).ok()?
}
