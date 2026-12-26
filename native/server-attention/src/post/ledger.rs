//! `server/lib/outbound-mail-ledger.ts`: a mail leaves once, even across a
//! restart. The register (`deliveries`) has one writer, the schedule engine:
//! this module reads the table and writes it through [`DeliveryRegister`].

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::js;
use super::reconcile::OtherSentMail;
use crate::ports::{with_db, DeliveryRegister, SqlAccess};

pub const MAIL_DELIVERY_KIND: &str = "mail";
/// How the detail of a row cut by the CLI deadline starts.
pub const DEADLINE_DETAIL: &str = "the CLI did not answer within";

/// The register key of one `send_mail` call; `None` when the caller sent none.
pub fn mail_delivery_key(value: &Value) -> Option<String> {
    let key = value.as_str()?;
    let shape = (8..=80).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    shape.then(|| format!("mail:{key}"))
}

/// The frozen copies of the attachments (`outbound-staging.ts`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct FrozenAttachments {
    pub dir: String,
    pub files: Vec<FrozenFile>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FrozenFile {
    pub path: String,
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    pub short_sha: String,
}

/// What a `pending` row holds until its outcome.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MailPayload {
    pub session_key: String,
    pub account: String,
    pub to: String,
    pub subject: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cc: Option<String>,
    pub frozen: FrozenAttachments,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub told: Option<Vec<String>>,
}

/// What `delivered` keeps in `detail`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSentRecord {
    pub account: String,
    pub to: String,
    pub subject: String,
    pub traced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

/// The message id the adapter printed, when it printed one.
pub fn message_id_of(stdout: &str) -> Option<String> {
    let text = js::trim(stdout);
    let parsed: Value = serde_json::from_str(&text[text.find('{')?..]).ok()?;
    let found = ["messageId", "message_id", "id"].iter().filter_map(|k| parsed.get(k)).find(|v| !v.is_null())?;
    let id = js::trim(found.as_str()?);
    (!id.is_empty()).then(|| js::cut(id, 200).to_string())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ChatMailRow {
    pub key: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum Picked<'a> {
    Row(&'a ChatMailRow),
    /// The chat row has no mail row: an ordinary question.
    None,
    /// It has some, but none is the one the click names.
    Mismatch,
}

/// The click is bound to the message: the question ends with its fingerprint.
pub fn pick_chat_mail_row<'a>(rows: &'a [ChatMailRow], questions: &[String]) -> Picked<'a> {
    let Some(first) = rows.first() else { return Picked::None };
    let digest = |r: &ChatMailRow| r.digest.clone().filter(|d| !d.is_empty());
    let named: Vec<&ChatMailRow> = rows
        .iter()
        .filter(|r| digest(r).is_some_and(|d| questions.iter().any(|q| q.ends_with(&format!("({d})")))))
        .collect();
    if let Some(row) = named.iter().find(|r| r.state == "pending").or_else(|| named.first()) {
        return Picked::Row(row);
    }
    if rows.len() == 1 && digest(first).is_none() {
        return Picked::Row(first);
    }
    Picked::Mismatch
}

pub struct Reconcilable {
    pub payload: MailPayload,
    pub created_at_ms: i64,
    pub attempts: i64,
    /// `true`: the CLI deadline cut it; `false`: the server stopped mid-send.
    pub cut_by_deadline: bool,
}

#[derive(Clone)]
pub struct MailLedger {
    pub db: Arc<dyn SqlAccess>,
    pub registry: Arc<dyn DeliveryRegister>,
}

pub fn pending_by_ask(db: &Connection, ask_id: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT key FROM deliveries WHERE kind = ? AND state = 'pending' AND json_extract(payload_json, '$.askId') = ? LIMIT 1",
        [MAIL_DELIVERY_KIND, ask_id],
        |r| r.get(0),
    )
    .optional()
}

pub fn rows_by_tool_call(db: &Connection, session_key: &str, tool_call_id: &str) -> rusqlite::Result<Vec<ChatMailRow>> {
    let mut statement = db.prepare(
        "SELECT key, state, json_extract(payload_json, '$.digest') AS digest FROM deliveries WHERE kind = ? AND json_extract(payload_json, '$.toolCallId') = ? AND json_extract(payload_json, '$.sessionKey') = ?",
    )?;
    let rows = statement.query_map([MAIL_DELIVERY_KIND, tool_call_id, session_key], |r| {
        Ok(ChatMailRow { key: r.get(0)?, state: r.get(1)?, digest: r.get::<_, Option<String>>(2)?.filter(|d| !d.is_empty()) })
    })?;
    rows.collect()
}

/// The chat a mail left from, given the ids the sent mail may be known by.
pub fn origin_of_sent(db: &Connection, ids: &[String]) -> rusqlite::Result<Option<(String, String)>> {
    let mut wanted: Vec<&str> = Vec::new();
    for id in ids.iter().map(String::as_str).filter(|id| !id.is_empty()) {
        if !wanted.contains(&id) {
            wanted.push(id);
        }
    }
    if wanted.is_empty() {
        return Ok(None);
    }
    let marks = vec!["?"; wanted.len()].join(", ");
    let sql = format!(
        "SELECT key, json_extract(payload_json, '$.sessionKey') AS session_key FROM deliveries
        WHERE kind = ? AND state = 'delivered' AND json_valid(detail) AND json_extract(detail, '$.messageId') IN ({marks})
          AND json_valid(payload_json) AND json_extract(payload_json, '$.sessionKey') IS NOT NULL ORDER BY created_at LIMIT 1"
    );
    let args = std::iter::once(MAIL_DELIVERY_KIND).chain(wanted);
    db.query_row(&sql, rusqlite::params_from_iter(args), |r| Ok((r.get(0)?, r.get(1)?))).optional()
}

/// The OTHER mail rows recorded `delivered` at or after `since_ms`.
pub fn other_sent_mail(db: &Connection, except_key: &str, since_ms: i64) -> rusqlite::Result<Vec<OtherSentMail>> {
    let mut statement = db.prepare(
        "SELECT CASE WHEN json_valid(detail) THEN json_extract(detail, '$.messageId') END AS id,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.account') END AS account,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.to') END AS to_field,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.subject') END AS subject,
          created_at, updated_at
        FROM deliveries WHERE kind = ? AND state = 'delivered' AND key != ? AND updated_at >= ?",
    )?;
    let text = |v: rusqlite::types::Value| match v {
        rusqlite::types::Value::Text(t) if !t.is_empty() => Some(t),
        _ => None,
    };
    let rows = statement.query_map(params![MAIL_DELIVERY_KIND, except_key, js::iso_time(since_ms)], |r| {
        let message_id = match r.get::<_, rusqlite::types::Value>(0)? {
            rusqlite::types::Value::Null => None,
            rusqlite::types::Value::Text(t) => Some(t),
            rusqlite::types::Value::Integer(n) => Some(n.to_string()),
            rusqlite::types::Value::Real(n) => Some(topics_server_core::js::number(n)),
            rusqlite::types::Value::Blob(_) => None,
        };
        let created = js::date_parse(&r.get::<_, String>(4)?, 0);
        let delivered = js::date_parse(&r.get::<_, String>(5)?, 0);
        Ok(created.zip(delivered).map(|(created_at_ms, delivered_at_ms)| OtherSentMail {
            message_id,
            account: r.get::<_, rusqlite::types::Value>(1).ok().and_then(text),
            to: r.get::<_, rusqlite::types::Value>(2).ok().and_then(text),
            subject: r.get::<_, rusqlite::types::Value>(3).ok().and_then(text),
            created_at_ms,
            delivered_at_ms,
        }))
    })?;
    rows.filter_map(Result::transpose).collect()
}

fn payload(text: &str) -> Result<MailPayload, String> {
    serde_json::from_str(text).map_err(|e| format!("unreadable mail payload: {e}"))
}

impl MailLedger {
    /// Boot: what was mid-send becomes `unknown`, and every `unknown` mail with a
    /// payload that is not `settled` is returned. A row whose payload does not
    /// parse is left out (Bun throws and recovers none).
    pub fn recover_at_boot(&self) -> Result<Vec<(String, MailPayload)>, String> {
        self.registry.recover_at_boot()?;
        with_db(&*self.db, |db| {
            let mut statement = db.prepare(
                "SELECT key, payload_json FROM deliveries WHERE kind = ? AND state = 'unknown' AND payload_json IS NOT NULL AND json_extract(payload_json, '$.settled') IS NULL",
            )?;
            let rows = statement.query_map([MAIL_DELIVERY_KIND], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
        .map(|rows| rows.into_iter().filter_map(|(key, text)| payload(&text).ok().map(|p| (key, p))).collect())
    }

    /// An `unknown`, not settled mail row, or `None`.
    pub fn reconcilable(&self, key: &str) -> Result<Option<Reconcilable>, String> {
        let row = with_db(&*self.db, |db| {
            db.query_row(
                "SELECT payload_json, created_at, attempts, detail FROM deliveries WHERE key = ? AND kind = ? AND state = 'unknown' AND payload_json IS NOT NULL AND json_extract(payload_json, '$.settled') IS NULL",
                [key, MAIL_DELIVERY_KIND],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, Option<String>>(3)?)),
            )
            .optional()
        })
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        let Some((text, created_at, attempts, detail)) = row else { return Ok(None) };
        let Some(created_at_ms) = js::date_parse(&created_at, 0) else { return Ok(None) };
        let cut_by_deadline = detail.is_some_and(|d| d.starts_with(DEADLINE_DETAIL));
        Ok(Some(Reconcilable { payload: payload(&text)?, created_at_ms, attempts, cut_by_deadline }))
    }

    pub fn payload_of(&self, key: &str) -> Result<Option<MailPayload>, String> {
        match self.registry.payload_of(key)? {
            Some(text) if !text.is_empty() => payload(&text).map(Some),
            _ => Ok(None),
        }
    }
}
