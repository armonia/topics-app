//! `scripts/mail-adapters/lib/mailboxes.ts`: the declared mailboxes, one list to receive and to send.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Map, Value};

use super::js::{self, str_of, trim};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxAdapter {
    pub argv: Vec<String>,
    pub env: Map<String, Value>,
    pub can_draft: bool,
    pub can_watch: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mailbox {
    pub name: String,
    pub addresses: Vec<String>,
    pub adapter: Option<MailboxAdapter>,
    pub trusted_authserv: String,
    pub agents_may_wait: bool,
    pub rules_enabled: bool,
    pub pec: bool,
    pub classifier: Option<MailboxAdapter>,
    #[serde(serialize_with = "hours")]
    pub window_hours: f64,
    pub from_env: bool,
}

fn hours<S: serde::Serializer>(value: &f64, s: S) -> Result<S::Ok, S::Error> {
    if value.fract() == 0.0 {
        s.serialize_i64(*value as i64)
    } else {
        s.serialize_f64(*value)
    }
}

pub const DEFAULT_WINDOW_HOURS: f64 = 72.0;
const MAX_WINDOW_HOURS: f64 = 24.0 * 30.0;

fn adapter_of(value: Option<&Value>) -> Option<MailboxAdapter> {
    let value = value?.as_object()?;
    let argv: Vec<String> = value.get("argv")?.as_array()?.iter().map(|a| a.as_str().map(str::to_string)).collect::<Option<_>>()?;
    if argv.first().is_none_or(|a| trim(a).is_empty()) {
        return None;
    }
    let env = value
        .get("env")
        .and_then(Value::as_object)
        .map(|env| env.iter().filter(|(_, v)| v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let flag = |key: &str| value.get(key) == Some(&Value::Bool(true));
    Some(MailboxAdapter { argv, env, can_draft: flag("canDraft"), can_watch: flag("canWatch") })
}

/// A broken text or entry is skipped, never an error: the app must boot.
pub fn parse_mailboxes(raw: Option<&str>) -> Vec<Mailbox> {
    let Some(raw) = raw.filter(|r| !trim(r).is_empty()) else { return Vec::new() };
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(raw) else { return Vec::new() };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in &list {
        let Some(item) = entry.as_object() else { continue };
        let name = trim(str_of(item.get("name"))).to_string();
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        let addresses = item
            .get("addresses")
            .and_then(Value::as_array)
            .map(|a| a.iter().map(|v| trim(str_of(Some(v))).to_string()).filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        let window = js::number_of(item.get("windowHours"));
        let flag = |key: &str| item.get(key) == Some(&Value::Bool(true));
        out.push(Mailbox {
            name,
            addresses,
            adapter: adapter_of(item.get("adapter")),
            trusted_authserv: trim(str_of(item.get("trustedAuthserv"))).to_string(),
            agents_may_wait: flag("agentsMayWait"),
            rules_enabled: flag("rulesEnabled"),
            pec: flag("pec"),
            classifier: adapter_of(item.get("classifier")),
            window_hours: if window.is_finite() && window >= 1.0 { window.min(MAX_WINDOW_HOURS) } else { DEFAULT_WINDOW_HOURS },
            from_env: false,
        });
    }
    out
}

/// The setting first; environment accounts `(name, address)` not named there follow.
pub fn merge_mailboxes(declared: Vec<Mailbox>, env_accounts: &[(String, String)]) -> Vec<Mailbox> {
    let names: HashSet<String> = declared.iter().map(|b| b.name.clone()).collect();
    let mut out = declared;
    out.extend(env_accounts.iter().filter(|(name, _)| !names.contains(name)).map(|(name, address)| Mailbox {
        name: name.clone(),
        addresses: vec![address.clone()],
        adapter: None,
        trusted_authserv: String::new(),
        agents_may_wait: false,
        rules_enabled: false,
        pec: false,
        classifier: None,
        window_hours: DEFAULT_WINDOW_HOURS,
        from_env: true,
    }));
    out
}

pub fn is_readable(b: &Mailbox) -> bool {
    b.adapter.is_some() && (b.agents_may_wait || b.rules_enabled)
}

pub fn is_own_address(b: &Mailbox, from: &str) -> bool {
    let wanted = trim(from).to_lowercase();
    b.addresses.iter().any(|a| a.to_lowercase() == wanted)
}

/// `^[^\s@]+@[^\s@]+\.[^\s@]+$`.
pub fn is_whole_address(criterion: &str) -> bool {
    let t = trim(criterion);
    if t.chars().any(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}') {
        return false;
    }
    let mut parts = t.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else { return false };
    let dotted = domain.char_indices().any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len());
    !local.is_empty() && dotted
}
