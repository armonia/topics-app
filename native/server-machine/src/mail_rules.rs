//! The reading half of `server/routes/mail-rules.ts`. The writes stay in Bun:
//! `mail_rules` has a second writer there (`server/mail/rules/mailwatch-classes.ts`).

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::{Map, Value};

use crate::js::{self, num, object};

fn column(row: &Row, name: &str) -> rusqlite::Result<Value> {
    Ok(match row.get_ref(name)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => num(f),
        ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(_) => Value::Null,
    })
}

/// A broken JSON column is an error, as in Bun.
fn json_column(row: &Row, name: &str) -> rusqlite::Result<Value> {
    let text: String = row.get(name)?;
    serde_json::from_str(&text).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
}

fn rows(db: &Connection, sql: &str, params: impl rusqlite::Params, map: impl Fn(&Row) -> rusqlite::Result<Value>) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = db.prepare(sql)?;
    let rows = stmt.query_map(params, |r| map(r))?;
    rows.collect()
}

fn list_rules(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    rows(db, "SELECT * FROM mail_rules ORDER BY mailbox, position, created_at, id", [], |r| {
        Ok(object([
            ("id", column(r, "id")?),
            ("mailbox", column(r, "mailbox")?),
            ("position", column(r, "position")?),
            ("name", column(r, "name")?),
            ("condition", json_column(r, "condition")?),
            ("actions", json_column(r, "actions")?),
            ("stop", Value::from(column(r, "stop")? == 1)),
            ("enabled", Value::from(column(r, "enabled")? == 1)),
            ("createdAt", column(r, "created_at")?),
        ]))
    })
}

fn is_adapter(value: Option<&Value>) -> bool {
    let Some(argv) = value.and_then(|v| v.get("argv")).and_then(Value::as_array) else { return false };
    argv.iter().all(Value::is_string) && argv.first().and_then(Value::as_str).is_some_and(|a| !js::trim(a).is_empty())
}

/// The mailboxes that can have rules. Only the app setting can switch them on:
/// the environment's accounts have their rules off, so they never show here.
pub fn mailboxes(setting: &str) -> Value {
    let list: Value = serde_json::from_str(setting).unwrap_or(Value::Null);
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for entry in list.as_array().into_iter().flatten() {
        let name = js::trim(entry.get("name").and_then(Value::as_str).unwrap_or(""));
        if name.is_empty() || seen.contains(&name) {
            continue;
        }
        seen.push(name);
        if entry.get("rulesEnabled") != Some(&Value::Bool(true)) {
            continue;
        }
        let adapter = entry.get("adapter").filter(|a| is_adapter(Some(a)));
        out.push(object([
            ("name", Value::from(name)),
            ("canDraft", Value::from(adapter.and_then(|a| a.get("canDraft")) == Some(&Value::Bool(true)))),
            ("hasModel", Value::from(is_adapter(entry.get("classifier")))),
        ]));
    }
    Value::Array(out)
}

/// `GET /api/mail-rules`.
pub fn list(db: &Connection) -> rusqlite::Result<Value> {
    let setting: Option<String> = db
        .query_row("SELECT mailboxes_json FROM app_settings WHERE id = 1", [], |r| r.get(0))
        .optional()
        .unwrap_or(None)
        .flatten();
    Ok(object([("rules", Value::Array(list_rules(db)?)), ("mailboxes", mailboxes(setting.as_deref().unwrap_or("")))]))
}

/// `GET /api/mail-rules/actions?limit=`. A fractional limit is an SQLite error, as in Bun.
pub fn actions(db: &Connection, limit: Option<&str>) -> rusqlite::Result<Value> {
    let asked = limit.map_or(0.0, js::number);
    let limit = if asked == 0.0 || asked.is_nan() { 100.0 } else { asked }.clamp(1.0, 500.0);
    let bound = if limit.fract() == 0.0 { rusqlite::types::Value::Integer(limit as i64) } else { rusqlite::types::Value::Real(limit) };
    let list = rows(db, "SELECT * FROM mail_rule_actions ORDER BY id DESC LIMIT ?", [bound], |r| {
        let mut map = Map::new();
        for (key, name) in [
            ("id", "id"),
            ("ruleId", "rule_id"),
            ("ruleName", "rule_name"),
            ("mailbox", "mailbox"),
            ("messageRowId", "message_row_id"),
            ("sender", "sender"),
            ("providerId", "provider_id"),
            ("actionIndex", "action_index"),
            ("kind", "kind"),
            ("param", "param"),
            ("status", "status"),
            ("detail", "detail"),
            ("createdAt", "created_at"),
            ("doneAt", "done_at"),
        ] {
            map.insert(key.into(), column(r, name)?);
        }
        Ok(Value::Object(map))
    })?;
    Ok(object([("actions", Value::Array(list))]))
}
