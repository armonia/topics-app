//! `server/mail/rules/{types,store}.ts`: the rules, the messages they still owe
//! a look, and the history of the actions.

use serde::Serialize;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Row};

use crate::api::Refused;
use crate::inbox::js::{self, clip, iso_time, str_of, string_of, stringify, trim};
use crate::inbox::mailboxes::{is_whole_address, Mailbox};
use crate::inbox::store::StoredMessage;
use crate::ports::inbox::BridgeThreads;

pub const MAX_RULES_PER_MAILBOX: i64 = 50;
const NAME_MAX: usize = 80;
const TEXT_MAX: usize = 200;
/// The rule id the replies to a sent mail are recorded under.
pub const REPLY_RULE_ID: &str = "reply-to-sent-mail";
pub const ACTION_KINDS: [&str; 4] = ["alert", "card", "draft", "chat"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailRule {
    pub id: String,
    pub mailbox: String,
    pub position: i64,
    pub name: String,
    pub condition: Value,
    pub actions: Value,
    pub stop: bool,
    pub enabled: bool,
    pub created_at: String,
}

impl MailRule {
    pub fn action(&self, index: usize) -> Option<&Value> {
        self.actions.as_array().and_then(|a| a.get(index))
    }
    pub fn action_count(&self) -> usize {
        self.actions.as_array().map_or(0, Vec::len)
    }
    /// A part of the condition, when it is a non-empty text.
    pub fn when(&self, key: &str) -> Option<&str> {
        self.condition.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
    }
}

pub struct CheckedRule {
    pub mailbox: Mailbox,
    pub name: String,
    pub condition: Value,
    pub actions: Value,
    pub stop: bool,
    pub enabled: bool,
}

fn text(value: Option<&Value>, max: usize) -> String {
    clip(trim(str_of(value)), max)
}

fn refuse<T>(message: impl Into<String>) -> Result<T, Refused> {
    Err(Refused(message.into()))
}

/// Checks a rule against the mailbox it is for.
pub fn validate_rule(input: &Value, boxes: &[Mailbox], bridge: &dyn BridgeThreads) -> Result<CheckedRule, Refused> {
    if !input.is_object() && !input.is_array() {
        return refuse("the rule is not an object");
    }
    let wanted = text(input.get("mailbox"), TEXT_MAX);
    let Some(mailbox) = boxes.iter().find(|b| b.name == wanted) else { return refuse(format!("the mailbox \"{wanted}\" is not declared")) };
    if !mailbox.rules_enabled {
        return refuse(format!("the rules of mailbox \"{}\" are switched off", mailbox.name));
    }
    let name = text(input.get("name"), NAME_MAX);
    if name.is_empty() {
        return refuse("the rule has no name");
    }

    let when = input.get("condition").unwrap_or(&Value::Null);
    let mut condition = Map::new();
    let from = text(when.get("from"), TEXT_MAX).to_lowercase();
    if !from.is_empty() {
        condition.insert("from".into(), json!(from));
        if mailbox.pec && !is_whole_address(&from) {
            return refuse(format!("mailbox \"{}\" is a PEC mailbox: its domains are shared, so the sender must be a whole address", mailbox.name));
        }
    }
    let subject = text(when.get("subjectContains"), TEXT_MAX);
    if !subject.is_empty() {
        condition.insert("subjectContains".into(), json!(subject));
    }
    let class = text(when.get("messageClass"), TEXT_MAX);
    if !class.is_empty() {
        condition.insert("messageClass".into(), json!(text(when.get("messageClass"), 40).to_lowercase()));
    }
    if condition.is_empty() {
        return refuse("the rule has no condition: it would act on every message");
    }
    if condition.contains_key("messageClass") && mailbox.classifier.is_none() {
        return refuse(format!("mailbox \"{}\" has no model configured: a condition on the class of a message cannot be saved", mailbox.name));
    }

    let entries = input.get("actions").and_then(Value::as_array).filter(|a| !a.is_empty());
    let Some(entries) = entries else { return refuse("the rule has no action") };
    let mut actions = Vec::with_capacity(entries.len());
    for item in entries {
        let kind = item.get("kind");
        let known = kind.and_then(Value::as_str).filter(|k| ACTION_KINDS.contains(k));
        let Some(kind) = known else {
            return refuse(format!("the action \"{}\" does not exist: a rule can only alert, open a card, prepare a draft or deliver the mail into a chat", string_of(kind)));
        };
        actions.push(match kind {
            "card" => {
                let project = text(item.get("projectId"), 120);
                if project.is_empty() {
                    return refuse("the card action needs the project the card goes to");
                }
                json!({ "kind": "card", "projectId": project })
            }
            "draft" => {
                if !mailbox.adapter.as_ref().is_some_and(|a| a.can_draft) {
                    return refuse(format!("the adapter of mailbox \"{}\" cannot prepare drafts", mailbox.name));
                }
                json!({ "kind": "draft" })
            }
            "chat" => {
                // `topic` names the destination: a chat key, or the id of a thread the bridge maps.
                let named = Some(text(item.get("topic"), 200)).filter(|s| !s.is_empty()).unwrap_or_else(|| text(item.get("sessionKey"), 200));
                if named.is_empty() {
                    return refuse("the chat action needs the chat the mail goes to");
                }
                let mapped = bridge.session_key_of_bridge_thread(&named).filter(|s| !s.is_empty());
                if mapped.is_none() && named.len() >= 5 && named.bytes().all(|b| b.is_ascii_digit()) {
                    return refuse(format!("the Discord id {named} is not mapped to any topic by the bridge"));
                }
                let mut action = json!({ "kind": "chat", "sessionKey": mapped.unwrap_or(named) });
                let brief = text(item.get("brief"), 1000);
                if !brief.is_empty() {
                    action["brief"] = json!(brief);
                }
                action
            }
            _ => json!({ "kind": "alert" }),
        });
    }
    Ok(CheckedRule {
        mailbox: mailbox.clone(),
        name,
        condition: Value::Object(condition),
        actions: Value::Array(actions),
        stop: input.get("stop") == Some(&Value::Bool(true)),
        enabled: input.get("enabled") != Some(&Value::Bool(false)),
    })
}

fn said(e: rusqlite::Error) -> Refused {
    Refused(e.to_string())
}

fn json_column(row: &Row<'_>, name: &str) -> rusqlite::Result<Value> {
    let text: String = row.get(name)?;
    serde_json::from_str(&text).map_err(|e| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e)))
}

fn to_rule(r: &Row<'_>) -> rusqlite::Result<MailRule> {
    Ok(MailRule {
        id: r.get("id")?,
        mailbox: r.get("mailbox")?,
        position: r.get("position")?,
        name: r.get("name")?,
        condition: json_column(r, "condition")?,
        actions: json_column(r, "actions")?,
        stop: r.get::<_, i64>("stop")? == 1,
        enabled: r.get::<_, i64>("enabled")? == 1,
        created_at: r.get("created_at")?,
    })
}

pub fn list_rules(db: &Connection, mailbox: Option<&str>) -> Result<Vec<MailRule>, Refused> {
    let run = || -> rusqlite::Result<Vec<MailRule>> {
        match mailbox.filter(|m| !m.is_empty()) {
            Some(mailbox) => db.prepare("SELECT * FROM mail_rules WHERE mailbox = ? ORDER BY position, created_at, id")?.query_map([mailbox], to_rule)?.collect(),
            None => db.prepare("SELECT * FROM mail_rules ORDER BY mailbox, position, created_at, id")?.query_map([], to_rule)?.collect(),
        }
    };
    run().map_err(said)
}

fn find_rule(db: &Connection, id: &str) -> Result<Option<MailRule>, Refused> {
    Ok(list_rules(db, None)?.into_iter().find(|r| r.id == id))
}

pub fn create_rule(db: &Connection, id: &str, input: &Value, boxes: &[Mailbox], bridge: &dyn BridgeThreads, now_ms: i64) -> Result<MailRule, Refused> {
    let checked = validate_rule(input, boxes, bridge)?;
    let name = &checked.mailbox.name;
    let count: i64 = db.query_row("SELECT COUNT(*) AS n FROM mail_rules WHERE mailbox = ?", [name], |r| r.get(0)).map_err(said)?;
    if count >= MAX_RULES_PER_MAILBOX {
        return refuse(format!("mailbox \"{name}\" already has {MAX_RULES_PER_MAILBOX} rules"));
    }
    let position: i64 = db.query_row("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM mail_rules WHERE mailbox = ?", [name], |r| r.get(0)).map_err(said)?;
    db.execute(
        "INSERT INTO mail_rules (id, mailbox, position, name, condition, actions, stop, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![id, name, position, checked.name, stringify(&checked.condition), stringify(&checked.actions), i64::from(checked.stop), i64::from(checked.enabled), iso_time(now_ms)],
    )
    .map_err(said)?;
    find_rule(db, id)?.ok_or_else(|| Refused("the rule was not saved".into()))
}

pub fn update_rule(db: &Connection, id: &str, input: &Value, boxes: &[Mailbox], bridge: &dyn BridgeThreads) -> Result<Option<MailRule>, Refused> {
    let Some(current) = find_rule(db, id)? else { return Ok(None) };
    let mut merged = serde_json::to_value(&current).unwrap_or(Value::Null);
    if let (Some(target), Some(patch)) = (merged.as_object_mut(), input.as_object()) {
        for (key, value) in patch {
            target.insert(key.clone(), value.clone());
        }
        target.insert("mailbox".into(), json!(current.mailbox));
    }
    let checked = validate_rule(&merged, boxes, bridge)?;
    db.execute(
        "UPDATE mail_rules SET name = ?, condition = ?, actions = ?, stop = ?, enabled = ? WHERE id = ?",
        params![checked.name, stringify(&checked.condition), stringify(&checked.actions), i64::from(checked.stop), i64::from(checked.enabled), id],
    )
    .map_err(said)?;
    find_rule(db, id)
}

pub fn remove_rule(db: &Connection, id: &str) -> Result<bool, Refused> {
    Ok(db.execute("DELETE FROM mail_rules WHERE id = ?", [id]).map_err(said)? == 1)
}

/// Moves a rule to a place in the order of its mailbox (1 = first).
pub fn move_rule(db: &Connection, id: &str, position: f64) -> Result<bool, Refused> {
    let Some(rule) = find_rule(db, id)? else { return Ok(false) };
    let mut others: Vec<String> = list_rules(db, Some(&rule.mailbox))?.into_iter().filter(|c| c.id != id).map(|c| c.id).collect();
    let at = (position - 1.0).min(others.len() as f64).max(0.0);
    others.insert(if at.is_nan() { 0 } else { at as usize }.min(others.len()), rule.id);
    let tx = db.unchecked_transaction().map_err(said)?;
    for (index, id) in others.iter().enumerate() {
        tx.execute("UPDATE mail_rules SET position = ? WHERE id = ?", params![index as i64 + 1, id]).map_err(said)?;
    }
    tx.commit().map_err(said)?;
    Ok(true)
}

// ---- messages owed to the rules --------------------------------------------

/// Runs in the transaction of the receiving round.
pub fn owe_messages(db: &Connection, fresh: &[StoredMessage], now_ms: i64, rules_enabled: bool) -> rusqlite::Result<()> {
    let mut insert = db.prepare("INSERT OR IGNORE INTO mail_rule_owed (message_row_id, mailbox, created_at) VALUES (?, ?, ?)")?;
    for m in fresh.iter().filter(|m| !m.own && (rules_enabled || m.message.in_reply_to.as_deref().is_some_and(|r| !r.is_empty()))) {
        insert.execute(params![m.row_id, m.mailbox, iso_time(now_ms)])?;
    }
    Ok(())
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwedMessage {
    pub row_id: i64,
    pub mailbox: String,
    pub provider_id: String,
    pub from: String,
    pub to: Value,
    pub subject: String,
    pub snippet: String,
    pub in_reply_to: Option<String>,
    pub auth_results: Option<String>,
    pub sent_at: Option<String>,
    pub received_at: String,
    pub own: bool,
}

pub fn owed_messages(db: &Connection, limit: i64) -> rusqlite::Result<Vec<OwedMessage>> {
    db.prepare(
        "SELECT m.id AS row_id, m.mailbox, m.provider_id, m.from_addr, m.to_addrs, m.subject, m.snippet, m.in_reply_to, m.auth_results, m.sent_at, m.received_at, m.own\n       FROM mail_rule_owed o JOIN mail_messages m ON m.id = o.message_row_id ORDER BY o.message_row_id LIMIT ?",
    )?
    .query_map([limit], |r| {
        Ok(OwedMessage {
            row_id: r.get(0)?,
            mailbox: r.get(1)?,
            provider_id: r.get(2)?,
            from: r.get(3)?,
            to: json_column(r, "to_addrs")?,
            subject: r.get(5)?,
            snippet: r.get(6)?,
            in_reply_to: r.get(7)?,
            auth_results: r.get(8)?,
            sent_at: r.get(9)?,
            received_at: r.get(10)?,
            own: r.get::<_, i64>(11)? == 1,
        })
    })?
    .collect()
}

/// The provider ids a reply to `in_reply_to` may stand for in the register of sent mail.
pub fn sent_ids_for(db: &Connection, mailbox: &str, in_reply_to: &str) -> rusqlite::Result<Vec<String>> {
    let mut ids: Vec<String> = db
        .prepare("SELECT provider_id FROM mail_messages WHERE mailbox = ? AND own = 1 AND message_id = ?")?
        .query_map([mailbox, in_reply_to], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    ids.push(in_reply_to.to_string());
    Ok(ids)
}

pub fn answers_own_mail(db: &Connection, mailbox: &str, in_reply_to: Option<&str>) -> rusqlite::Result<bool> {
    let Some(id) = in_reply_to.filter(|r| !r.is_empty()) else { return Ok(false) };
    Ok(db.query_row("SELECT 1 FROM mail_messages WHERE mailbox = ? AND own = 1 AND message_id = ? LIMIT 1", [mailbox, id], |_| Ok(())).optional()?.is_some())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageFacts {
    pub mailbox: String,
    pub from: String,
    pub subject: String,
    pub snippet: String,
    pub received_at: String,
    pub provider_id: String,
    pub auth_results: Option<String>,
    pub in_reply_to: Option<String>,
}

pub fn message_facts(db: &Connection, row_id: i64) -> rusqlite::Result<Option<MessageFacts>> {
    db.query_row("SELECT mailbox, from_addr, subject, snippet, received_at, provider_id, auth_results, in_reply_to FROM mail_messages WHERE id = ?", [row_id], |r| {
        Ok(MessageFacts { mailbox: r.get(0)?, from: r.get(1)?, subject: r.get(2)?, snippet: r.get(3)?, received_at: r.get(4)?, provider_id: r.get(5)?, auth_results: r.get(6)?, in_reply_to: r.get(7)? })
    })
    .optional()
}

pub fn clear_owed(db: &Connection, row_id: i64) -> rusqlite::Result<()> {
    db.execute("DELETE FROM mail_rule_owed WHERE message_row_id = ?", [row_id])?;
    Ok(())
}

// ---- the history of the actions --------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleActionRow {
    pub id: i64,
    pub rule_id: String,
    pub rule_name: String,
    pub mailbox: String,
    pub message_row_id: i64,
    pub sender: String,
    pub provider_id: String,
    pub action_index: i64,
    pub kind: String,
    pub param: Option<String>,
    pub status: String,
    pub detail: Option<String>,
    pub created_at: String,
    pub done_at: Option<String>,
}

fn to_action(r: &Row<'_>) -> rusqlite::Result<RuleActionRow> {
    Ok(RuleActionRow {
        id: r.get("id")?,
        rule_id: r.get("rule_id")?,
        rule_name: r.get("rule_name")?,
        mailbox: r.get("mailbox")?,
        message_row_id: r.get("message_row_id")?,
        sender: r.get("sender")?,
        provider_id: r.get("provider_id")?,
        action_index: r.get("action_index")?,
        kind: r.get("kind")?,
        param: r.get("param")?,
        status: r.get("status")?,
        detail: r.get("detail")?,
        created_at: r.get("created_at")?,
        done_at: r.get("done_at")?,
    })
}

/// Writes an action as owed; the unique key makes a second look add nothing.
#[allow(clippy::too_many_arguments)]
pub fn plan_row(db: &Connection, rule_id: &str, rule_name: &str, message: &OwedMessage, action_index: i64, kind: &str, param: Option<&str>, now_ms: i64) -> rusqlite::Result<bool> {
    Ok(db.execute(
        "INSERT INTO mail_rule_actions (rule_id, rule_name, mailbox, message_row_id, sender, provider_id, action_index, kind, param, created_at)\n     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(rule_id, message_row_id, action_index) DO NOTHING",
        params![rule_id, rule_name, message.mailbox, message.row_id, clip(&message.from, 200), message.provider_id, action_index, kind, param, iso_time(now_ms)],
    )? == 1)
}

pub fn plan_action(db: &Connection, rule: &MailRule, message: &OwedMessage, index: usize, now_ms: i64) -> rusqlite::Result<bool> {
    let Some(action) = rule.action(index) else { return Ok(false) };
    let kind = js::str_of(action.get("kind"));
    let param = match kind {
        "card" => action.get("projectId").and_then(Value::as_str),
        "chat" => action.get("sessionKey").and_then(Value::as_str),
        _ => None,
    };
    plan_row(db, &rule.id, &rule.name, message, index as i64, kind, param, now_ms)
}

pub fn pending_actions(db: &Connection, limit: i64) -> rusqlite::Result<Vec<RuleActionRow>> {
    db.prepare("SELECT * FROM mail_rule_actions WHERE status = 'pending' ORDER BY id LIMIT ?")?.query_map([limit], to_action)?.collect()
}

/// Conditional on `pending`: of two closers only one wins.
pub fn close_action(db: &Connection, id: i64, status: &str, detail: Option<&str>, now_ms: i64) -> rusqlite::Result<bool> {
    Ok(db.execute("UPDATE mail_rule_actions SET status = ?, detail = ?, done_at = ? WHERE id = ? AND status = 'pending'", params![status, detail.map(|d| clip(d, 300)), iso_time(now_ms), id])? == 1)
}

pub fn action_history(db: &Connection, limit: i64) -> rusqlite::Result<Vec<RuleActionRow>> {
    db.prepare("SELECT * FROM mail_rule_actions ORDER BY id DESC LIMIT ?")?.query_map([limit.clamp(1, 500)], to_action)?.collect()
}
