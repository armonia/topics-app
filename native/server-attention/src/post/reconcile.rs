//! `server/lib/outbound-mail-reconcile.ts`: did a cut mail leave? A read-only
//! look in the sender's own sent folder.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use base64::Engine;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::js;
use super::ledger::MailPayload;
use crate::ports::{BoxFuture, MailAccount};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ReconcileResult {
    Found { id: String },
    Absent,
    /// `why`: `other-text` or `other-row`.
    Ambiguous { ids: Vec<String>, why: &'static str },
    Unproven { reason: String },
    Failed { reason: String },
}

/// What one CLI run returned.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchRun {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

pub const SENT_LOOKBACK_MS: i64 = 5 * 60 * 1000;
pub const READ_OUTPUT_CHARS: usize = 2_000_000;
const GMAIL_SEARCH_MAX: usize = 50;
const EXCHANGE_SENT: &str = "Sent Items";

/// Every address written in a recipients field, lower case, once each.
pub fn addresses_of(field: &str) -> Vec<String> {
    static ADDRESS: OnceLock<Option<Regex>> = OnceLock::new();
    let re = ADDRESS.get_or_init(|| Regex::new(r#"[^\s\x{feff}<>,;:"()]+@[^\s\x{feff}<>,;:"'()]+"#).ok());
    let mut seen = HashSet::new();
    re.iter().flat_map(|re| re.find_iter(field)).map(|m| m.as_str().to_lowercase()).filter(|a| seen.insert(a.clone())).collect()
}

pub fn normalize_subject(subject: &str) -> String {
    js::trim(&js::collapse(subject)).to_string()
}

pub fn normalize_body(body: &str) -> String {
    let unix = body.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = unix.split('\n').map(js::trim_end).collect();
    js::trim_end(&lines.join("\n")).to_string()
}

fn json_from(stdout: &str, open: char) -> Option<Value> {
    let text = js::trim(stdout);
    serde_json::from_str(&text[text.find(open)?..]).ok()
}

/// `String(value)`.
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `Number(text)` when it is a safe integer.
fn safe_integer(text: &str) -> Option<i64> {
    const MAX: f64 = 9_007_199_254_740_991.0;
    let t = js::trim(text);
    let radix = |p: &str, r: u32| t.strip_prefix(p).or_else(|| t.strip_prefix(&p.to_ascii_uppercase())).filter(|d| !d.starts_with(['+', '-'])).map(|d| u64::from_str_radix(d, r).ok());
    let n = if t.is_empty() {
        0.0
    } else if let Some(parsed) = radix("0x", 16).or_else(|| radix("0b", 2)).or_else(|| radix("0o", 8)) {
        parsed? as f64
    } else if t.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) {
        t.parse::<f64>().ok()?
    } else {
        return None;
    };
    (n.fract() == 0.0 && n.abs() <= MAX).then_some(n as i64)
}

fn run_failure(run: &SearchRun, what: &str) -> Option<String> {
    if run.timed_out {
        return Some(format!("{what} did not answer in time"));
    }
    if run.exit_code == Some(0) {
        return None;
    }
    let code = run.exit_code.map_or("null".into(), |c| c.to_string());
    let said = if run.stderr.is_empty() { &run.stdout } else { &run.stderr };
    Some(format!("{what} exited {code}: {}", js::cut(js::trim(said), 200)))
}

pub fn gmail_sent_query(to: &str, created_at_ms: i64) -> Option<String> {
    let to = addresses_of(to);
    if to.is_empty() {
        return None;
    }
    let mut parts = vec!["in:sent".to_string()];
    parts.extend(to.iter().map(|a| format!("to:{a}")));
    parts.push(format!("after:{}", (created_at_ms - SENT_LOOKBACK_MS).div_euclid(1000)));
    Some(parts.join(" "))
}

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| p.to_string()).collect()
}

pub fn gmail_search_argv(account: &MailAccount, query: &str) -> Vec<String> {
    argv(&[&account.name, "gmail", "+triage", "--query", query, "--max", &GMAIL_SEARCH_MAX.to_string(), "--format", "json"])
}

pub fn gmail_get_argv(account: &MailAccount, id: &str) -> Vec<String> {
    let params = topics_server_core::js::stringify(&json!({ "userId": "me", "id": id, "format": "full" }));
    argv(&[&account.name, "gmail", "users", "messages", "get", "--params", &params])
}

#[derive(Debug, Clone, Serialize)]
pub struct Listed {
    pub id: String,
    pub subject: String,
}

/// The `+triage` list, or `None` when it is not the documented shape.
pub fn parse_gmail_search(stdout: &str) -> Option<Vec<Listed>> {
    let parsed = json_from(stdout, '{')?;
    let object = parsed.as_object()?;
    let messages = match object.get("messages") {
        None | Some(Value::Null) => return Some(Vec::new()),
        Some(list) => list.as_array()?,
    };
    messages
        .iter()
        .map(|m| {
            let id = m.get("id").and_then(Value::as_str).filter(|id| !id.is_empty())?;
            Some(Listed { id: id.to_string(), subject: m.get("subject").and_then(Value::as_str).unwrap_or("").to_string() })
        })
        .collect()
}

/// `Buffer.from(data, "base64url").toString("utf8")`, lenient as Node is.
fn decode_body(data: &str) -> String {
    let mut clean: String = data
        .chars()
        .take_while(|&c| c != '=')
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new().with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true),
    );
    String::from_utf8_lossy(&engine.decode(clean).unwrap_or_default()).into_owned()
}

/// Every `text/plain` body of a Gmail Message resource (`format: full`).
pub fn parse_gmail_plain_bodies(stdout: &str) -> Option<Vec<String>> {
    fn walk(part: &Value, depth: u32, bodies: &mut Vec<String>) -> bool {
        if depth > 20 {
            return false;
        }
        let plain = part.get("mimeType").and_then(Value::as_str).is_some_and(|m| m.to_lowercase() == "text/plain");
        if let Some(data) = part.pointer("/body/data").and_then(Value::as_str).filter(|_| plain) {
            bodies.push(decode_body(data));
        }
        match part.get("parts") {
            None => true,
            Some(Value::Array(parts)) => parts.iter().all(|child| (child.is_object() || child.is_array()) && walk(child, depth + 1, bodies)),
            Some(_) => false,
        }
    }
    let parsed = json_from(stdout, '{')?;
    let root = parsed.as_object()?.get("payload").filter(|r| r.is_object() || r.is_array())?;
    let mut bodies = Vec::new();
    walk(root, 0, &mut bodies).then_some(bodies)
}

pub fn exchange_search_argv(subject: &str, created_at_ms: i64) -> Vec<String> {
    let since = js::iso_time(created_at_ms - SENT_LOOKBACK_MS - 24 * 60 * 60 * 1000);
    let query = topics_server_core::js::stringify(&json!({ "folder": EXCHANGE_SENT, "subject": subject, "since": js::cut(&since, 10), "limit": 100 }));
    vec!["mail_search".into(), query]
}

pub fn exchange_read_argv(uid: i64) -> Vec<String> {
    vec!["mail_read".into(), topics_server_core::js::stringify(&json!({ "folder": EXCHANGE_SENT, "uid": uid }))]
}

#[derive(Debug, Clone, Serialize)]
pub struct SentRow {
    pub uid: String,
    pub date: String,
    pub to: String,
    pub subject: String,
}

/// The `mail_search` rows, or `None` when it is not the documented array.
pub fn parse_exchange_search(stdout: &str) -> Option<Vec<SentRow>> {
    let parsed = json_from(stdout, '[')?;
    parsed
        .as_array()?
        .iter()
        .map(|row| {
            let uid = row.get("uid").filter(|u| u.is_string() || u.is_number())?;
            let text = |key: &str| row.get(key).and_then(Value::as_str).unwrap_or("").to_string();
            let to = match row.get("to") {
                Some(Value::Array(items)) => items.iter().map(js_string).collect::<Vec<_>>().join(", "),
                _ => text("to"),
            };
            Some(SentRow { uid: js_string(uid), date: text("date"), to, subject: text("subject") })
        })
        .collect()
}

pub fn parse_exchange_text(stdout: &str) -> Option<String> {
    json_from(stdout, '{')?.as_object()?.get("text")?.as_str().map(str::to_string)
}

/// Another mail row of Topics already recorded `delivered`.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OtherSentMail {
    pub message_id: Option<String>,
    pub account: Option<String>,
    pub to: Option<String>,
    pub subject: Option<String>,
    pub created_at_ms: i64,
    pub delivered_at_ms: i64,
}

pub struct ReconcileInput<'a> {
    pub account: &'a MailAccount,
    pub payload: &'a MailPayload,
    pub created_at_ms: i64,
    pub others: &'a [OtherSentMail],
    /// Runs the account's CLI with one argv; read-only commands only.
    pub run: &'a (dyn Fn(Vec<String>) -> BoxFuture<'a, SearchRun> + Send + Sync),
}

pub async fn reconcile_mail(input: ReconcileInput<'_>) -> ReconcileResult {
    let answer = if input.account.is_exchange() { exchange(&input).await } else { gmail(&input).await };
    answer.unwrap_or_else(|reason| ReconcileResult::Failed { reason })
}

async fn call(input: &ReconcileInput<'_>, argv: Vec<String>, what: &str) -> Result<SearchRun, String> {
    let run = (input.run)(argv).await;
    match run_failure(&run, what) {
        Some(reason) => Err(reason),
        None => Ok(run),
    }
}

async fn gmail(input: &ReconcileInput<'_>) -> Result<ReconcileResult, String> {
    let query = gmail_sent_query(&input.payload.to, input.created_at_ms).ok_or("no recipient address to search for")?;
    let searched = call(input, gmail_search_argv(input.account, &query), "the sent-folder search").await?;
    let listed = parse_gmail_search(&searched.stdout).ok_or("the sent-folder search printed something that is not its list")?;
    let subject = normalize_subject(&input.payload.subject);
    // Whose question came first decides whose copy it is.
    let asked_at: HashMap<&str, i64> = input
        .others
        .iter()
        .filter_map(|o| o.message_id.as_deref().filter(|id| !id.is_empty()).map(|id| (id, o.created_at_ms)))
        .collect();
    let candidates: Vec<&Listed> = listed
        .iter()
        .filter(|m| normalize_subject(&m.subject) == subject && !asked_at.get(m.id.as_str()).is_some_and(|at| *at < input.created_at_ms))
        .collect();
    if candidates.is_empty() {
        return Ok(if listed.len() >= GMAIL_SEARCH_MAX {
            ReconcileResult::Unproven { reason: format!("the search hit its {GMAIL_SEARCH_MAX} results, so the list may be cut") }
        } else {
            ReconcileResult::Absent
        });
    }
    let wanted = normalize_body(&input.payload.body);
    for candidate in candidates.iter().filter(|m| !asked_at.contains_key(m.id.as_str())) {
        let read = call(input, gmail_get_argv(input.account, &candidate.id), "reading a sent message").await?;
        let bodies = parse_gmail_plain_bodies(&read.stdout).ok_or("a sent message came back in a shape that is not a Gmail message")?;
        if bodies.iter().any(|b| normalize_body(b) == wanted) {
            return Ok(ReconcileResult::Found { id: candidate.id.clone() });
        }
    }
    let why = if candidates.iter().any(|m| asked_at.contains_key(m.id.as_str())) { "other-row" } else { "other-text" };
    Ok(ReconcileResult::Ambiguous { ids: candidates.iter().map(|c| c.id.clone()).collect(), why })
}

async fn exchange(input: &ReconcileInput<'_>) -> Result<ReconcileResult, String> {
    let to = addresses_of(&input.payload.to);
    if to.is_empty() {
        return Err("no recipient address to search for".into());
    }
    let searched = call(input, exchange_search_argv(&input.payload.subject, input.created_at_ms), "the Sent Items search").await?;
    let rows = parse_exchange_search(&searched.stdout).ok_or("the Sent Items search printed something that is not its list")?;
    let subject = normalize_subject(&input.payload.subject);
    let from = input.created_at_ms - SENT_LOOKBACK_MS;
    let to_these = |field: &str| {
        let recipients: HashSet<String> = addresses_of(field).into_iter().collect();
        to.iter().all(|a| recipients.contains(a))
    };
    let candidates: Vec<&SentRow> = rows
        .iter()
        .filter(|r| normalize_subject(&r.subject) == subject && js::date_parse(&r.date, 0).is_some_and(|at| at >= from) && to_these(&r.to))
        .collect();
    if candidates.is_empty() {
        return Ok(ReconcileResult::Unproven { reason: "Exchange files the copy in Sent Items only after sending, so a mail missing there may have left".into() });
    }
    let wanted = normalize_body(&input.payload.body);
    let mut matched = None;
    for candidate in &candidates {
        let number = safe_integer(&candidate.uid).ok_or_else(|| format!("the Sent Items search listed the uid \"{}\", which is not a number", candidate.uid))?;
        let read = call(input, exchange_read_argv(number), "reading a sent message").await?;
        let text = parse_exchange_text(&read.stdout).ok_or("a sent message came back in a shape that is not a mail_read answer")?;
        if normalize_body(&text) == wanted {
            matched = Some(candidate.uid.clone());
            break;
        }
    }
    let contested = input.others.iter().any(|o| {
        o.account.as_deref() == Some(input.account.name.as_str())
            && o.delivered_at_ms >= from
            && o.subject.as_deref().is_some_and(|s| normalize_subject(s) == subject)
            && to_these(o.to.as_deref().unwrap_or(""))
    });
    Ok(match matched {
        Some(id) if !contested && !id.is_empty() => ReconcileResult::Found { id },
        _ => ReconcileResult::Ambiguous { ids: candidates.iter().map(|c| c.uid.clone()).collect(), why: if contested { "other-row" } else { "other-text" } },
    })
}
