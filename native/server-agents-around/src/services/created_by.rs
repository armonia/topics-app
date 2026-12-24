//! Which `created_by` a card gets, from the request that creates it
//! (`server/lib/created-by.ts`).

use rusqlite::Connection;
use serde_json::{Map, Value};

use super::js;
use crate::ports::{AgentAuth, CreatedByGrammar};

/// `Headers.get`: case-insensitive, values of a repeated name joined.
fn header(headers: &[(String, String)], name: &str) -> Option<String> {
    let found: Vec<&str> = headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim_matches([' ', '\t', '\r', '\n']))
        .collect();
    (!found.is_empty()).then(|| found.join(", "))
}

pub fn is_interface_request(headers: &[(String, String)], auth: &dyn AgentAuth) -> bool {
    !auth.agent_auth_ok(headers) && header(headers, "X-Topics-Action-Origin").as_deref() == Some("interface")
}

pub fn resolve_created_by(
    headers: &[(String, String)],
    body: Option<&Value>,
    auth: &dyn AgentAuth,
    grammar: &dyn CreatedByGrammar,
) -> String {
    if is_interface_request(headers, auth) {
        return grammar.human();
    }
    let in_body = body.and_then(|b| b.get("createdBy")).and_then(Value::as_str).and_then(|v| grammar.parse_created_by(v));
    let named = in_body.or_else(|| {
        let raw = header(headers, "X-Topics-Agent")?;
        let raw = js::trim(&raw);
        if raw.is_empty() {
            return None;
        }
        grammar.parse_created_by(&format!("agent:{raw}"))
    });
    named.filter(|n| *n != grammar.human()).unwrap_or_else(|| grammar.api_caller())
}

pub fn resolve_created_source(headers: &[(String, String)], body: Option<&Map<String, Value>>) -> Option<String> {
    let field = |k: &str| body.and_then(|b| b.get(k)).filter(|v| !v.is_null()).cloned();
    let raw = field("source")
        .or_else(|| field("createdSource"))
        .or_else(|| header(headers, "X-Topics-Source").map(Value::String))?;
    let text = js::trim(raw.as_str()?);
    (!text.is_empty()).then(|| js::head_units(text, 160))
}

/// The id when it names an existing chat (reads `topics`, never writes).
pub fn known_topic_id(db: &Connection, value: Option<&Value>) -> Option<String> {
    let id = js::trim(value?.as_str()?);
    if id.is_empty() {
        return None;
    }
    let found = db.prepare("SELECT 1 FROM topics WHERE id = ?").and_then(|mut s| s.exists([id]));
    found.unwrap_or(false).then(|| id.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Token;
    impl AgentAuth for Token {
        fn agent_auth_ok(&self, headers: &[(String, String)]) -> bool {
            headers.iter().any(|h| h.0 == "x-daemon-token")
        }
    }
    struct Grammar;
    impl CreatedByGrammar for Grammar {
        fn parse_created_by(&self, v: &str) -> Option<String> {
            (v == "human" || v.starts_with("agent:")).then(|| v.to_owned())
        }
        fn human(&self) -> String {
            "human".into()
        }
        fn api_caller(&self) -> String {
            "agent:api".into()
        }
    }

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn who_opened_the_card() {
        let who = |h: &[(&str, &str)], body: Value| resolve_created_by(&headers(h), Some(&body), &Token, &Grammar);
        let ui = ("x-topics-action-origin", "interface");
        assert_eq!(who(&[ui], json!({"createdBy":"agent:x"})), "human");
        assert_eq!(who(&[ui, ("x-daemon-token", "t")], json!({})), "agent:api");
        assert_eq!(who(&[], json!({"createdBy":"human"})), "agent:api");
        assert_eq!(who(&[("x-topics-agent", " bot ")], json!({"createdBy":5})), "agent:bot");
    }

    #[test]
    fn source_and_topic() {
        let body = json!({"source":null,"createdSource":"  web  "});
        assert_eq!(resolve_created_source(&[], body.as_object()).as_deref(), Some("web"));
        assert_eq!(resolve_created_source(&headers(&[("x-topics-source", "h")]), None).as_deref(), Some("h"));
        let db = Connection::open_in_memory().expect("memory db");
        assert_eq!(known_topic_id(&db, Some(&json!("a"))), None, "no table is no topic");
        db.execute_batch("CREATE TABLE topics(id TEXT); INSERT INTO topics VALUES('a')").expect("schema");
        assert_eq!(known_topic_id(&db, Some(&json!(" a "))).as_deref(), Some("a"));
    }
}
