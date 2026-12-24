//! What a native `spawn_agent` child spends: the ledger row of each turn and the
//! ceiling that stops it (`native-subagent-spend.ts`).
//!
//! `usage_records` has other writers, so a row goes through [`SpendHost`].
//! `subagent_cap_raise` is written here only: it is this module's own table.

use std::collections::HashSet;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{self, params_from_iter, types::Value as Sql, Connection, OptionalExtension};
use topics_server_core::{js, Db, DbError};

use super::clock::Clock;
use super::types::{StoredMessage, UsageRow};
use crate::ports::SpendHost;

/// Tables a host must declare as Rust's before switching this on.
pub const OWNED_TABLES: &[&str] = &["subagent_cap_raise"];

pub const USD_PER_POINT: f64 = 4.0;
pub const PARENT_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapUnit {
    #[default]
    Pct,
    Points,
    Currency,
}

impl CapUnit {
    fn parse(v: &str) -> Option<Self> {
        match v {
            "pct" => Some(Self::Pct),
            "points" => Some(Self::Points),
            "currency" => Some(Self::Currency),
            _ => None,
        }
    }
}

/// `0` turns a ceiling off.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct SpendCaps {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<CapUnit>,
    pub child: f64,
    pub chain: f64,
    #[serde(default)]
    pub parent: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CapVerdict {
    pub over: bool,
    pub detail: String,
}

pub type Env = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// The process environment.
pub fn process_env() -> Env {
    Arc::new(|name| std::env::var(name).ok())
}

fn is_js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `String.prototype.trim`.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `Number(s)` for a non-blank string.
fn js_number_of(s: &str) -> Option<f64> {
    let s = js_trim(s);
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = s.strip_prefix(prefix) {
            if digits.is_empty() {
                return None;
            }
            return digits.chars().try_fold(0.0, |n, c| c.to_digit(radix).map(|d| n * f64::from(radix) + f64::from(d)));
        }
    }
    // Rust also reads "inf" and "nan", which `Number` does not.
    s.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')).then(|| s.parse().ok()).flatten()
}

fn env_number(env: &Env, name: &str) -> Option<f64> {
    let raw = env(name)?;
    if js_trim(&raw).is_empty() {
        return None;
    }
    js_number_of(&raw).filter(|n| n.is_finite() && *n >= 0.0)
}

/// `n.toFixed(places)` read back as a number and printed: ties go up, where
/// Rust's formatting goes to even.
fn fixed(n: f64, places: usize) -> String {
    if !n.is_finite() || n.abs() >= 1e21 {
        return js::number(n);
    }
    // Enough digits to hold the binary value exactly.
    let exact = format!("{:.80}", n.abs());
    let Some(dot) = exact.find('.') else { return js::number(n) };
    let cut = dot + 1 + places;
    let up = exact.as_bytes().get(cut).is_some_and(|d| *d >= b'5');
    let mut value: f64 = exact.get(..cut).and_then(|t| t.parse().ok()).unwrap_or(n.abs());
    if up {
        let scale = 10f64.powi(places as i32);
        value = ((value * scale).round() + 1.0) / scale;
    }
    js::number(if n < 0.0 { -value } else { value })
}

fn fmt(unit: CapUnit, n: f64) -> String {
    match unit {
        CapUnit::Currency => format!("${}", fixed(n, 2)),
        _ => format!("{}%", fixed(n, 1)),
    }
}

/// The sentence the parent reads, in the unit of the ceiling.
fn cap_detail(unit: CapUnit, scope: &str, used: f64, cap: f64) -> String {
    if unit == CapUnit::Currency {
        return format!("spend cap of {} {scope} reached ({} spent). To go on, the parent chat can raise it: send_to_agent with raise_cap:true", fmt(unit, cap), fmt(unit, used));
    }
    format!("sub-agent ceiling {scope} reached: {} of the week (ceiling {}). To go on, the parent chat can raise it: send_to_agent with raise_cap:true", fmt(unit, used), fmt(unit, cap))
}

/// The ceilings in force: environment first, then Settings, then the defaults.
pub fn caps(db: &Connection, env: &Env) -> SpendCaps {
    type Row = (Sql, Sql, Sql, Sql);
    // A database without the columns means defaults.
    let row: Option<Row> = db
        .query_row("SELECT subagent_cap_unit u, subagent_child_cap c, subagent_chain_cap h, subagent_parent_cap p FROM app_settings WHERE id = 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()
        .unwrap_or(None);
    let legacy_usd = ["TOPICS_SUBAGENT_CAP_USD", "TOPICS_SUBAGENT_CHAIN_CAP_USD", "TOPICS_SUBAGENT_PARENT_CAP_USD"].iter().any(|n| env_number(env, n).is_some());
    let stored_unit = match row.as_ref().map(|r| &r.0) {
        Some(Sql::Text(u)) => CapUnit::parse(u),
        _ => None,
    };
    let unit = env("TOPICS_SUBAGENT_CAP_UNIT")
        .and_then(|u| CapUnit::parse(&u))
        .or(stored_unit)
        .unwrap_or(if legacy_usd { CapUnit::Currency } else { CapUnit::Pct });
    let unit = if unit == CapUnit::Points { CapUnit::Pct } else { unit };
    let suffix = if unit == CapUnit::Currency { "USD" } else { "PCT" };
    let pick = |name: &str, stored: Option<&Sql>, fallback: f64| {
        env_number(env, &format!("{name}_{suffix}")).unwrap_or_else(|| match stored {
            Some(Sql::Integer(n)) if *n >= 0 => *n as f64,
            Some(Sql::Real(n)) if n.is_finite() && *n >= 0.0 => *n,
            _ => fallback,
        })
    };
    let (child, chain, parent) = if unit == CapUnit::Currency { (15.0, 40.0, 50.0) } else { (4.0, 10.0, 12.0) };
    SpendCaps {
        unit: Some(unit),
        child: pick("TOPICS_SUBAGENT_CAP", row.as_ref().map(|r| &r.1), child),
        chain: pick("TOPICS_SUBAGENT_CHAIN_CAP", row.as_ref().map(|r| &r.2), chain),
        parent: Some(pick("TOPICS_SUBAGENT_PARENT_CAP", row.as_ref().map(|r| &r.3), parent)),
    }
}

fn marks(n: usize) -> String {
    vec!["?"; n].join(",")
}

/// Every native descendant under `session_key`, itself excluded.
fn descendants(db: &Connection, session_key: &str) -> rusqlite::Result<Vec<String>> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::from([session_key.to_string()]);
    let mut frontier = vec![session_key.to_string()];
    while !frontier.is_empty() {
        let sql = format!("SELECT session_key sk FROM subagents WHERE parent_session_key IN ({}) AND session_key IS NOT NULL", marks(frontier.len()));
        let rows: Vec<String> = db.prepare(&sql)?.query_map(params_from_iter(frontier.iter()), |r| r.get(0))?.collect::<Result<_, _>>()?;
        frontier = Vec::new();
        for sk in rows {
            if seen.insert(sk.clone()) {
                out.push(sk.clone());
                frontier.push(sk);
            }
        }
    }
    Ok(out)
}

/// `None`: no row. `Some(None)`: a row with no parent.
fn parent_of(db: &Connection, session_key: &str) -> rusqlite::Result<Option<Option<String>>> {
    db.query_row("SELECT parent_session_key p FROM subagents WHERE session_key = ?", [session_key], |r| r.get(0)).optional()
}

/// The topmost ancestor that is itself a child (the chat above it is not one).
fn chain_root(db: &Connection, session_key: &str) -> rusqlite::Result<String> {
    let mut cur = session_key.to_string();
    for _ in 0..32 {
        let Some(parent) = parent_of(db, &cur)?.flatten().filter(|p| !p.is_empty()) else { break };
        if parent_of(db, &parent)?.is_none() {
            break;
        }
        cur = parent;
    }
    Ok(cur)
}

/// The chat that started the chain.
fn chat_above(db: &Connection, session_key: &str) -> rusqlite::Result<Option<String>> {
    let top = chain_root(db, session_key)?;
    Ok(parent_of(db, &top)?.flatten())
}

/// A database without the table has raised nothing.
fn raised_steps(db: &Connection, parent: Option<&str>, now_ms: i64) -> i64 {
    let Some(parent) = parent.filter(|p| !p.is_empty()) else { return 0 };
    db.query_row("SELECT steps, raised_at at FROM subagent_cap_raise WHERE parent_session_key = ?", [parent], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
        .ok()
        .filter(|(_, at)| now_ms - at < PARENT_WINDOW_MS)
        .map_or(0, |(steps, _)| steps)
}

/// Points of the week per unit of token weight, from the shared project reading.
fn points_per_weight(reading: Option<Vec<(Option<f64>, f64)>>) -> Option<f64> {
    let rows = reading.unwrap_or_default();
    let points: f64 = rows.iter().map(|r| r.0.unwrap_or(0.0)).sum();
    let weight: f64 = rows.iter().map(|r| r.1).sum();
    (points > 0.0 && weight > 0.0).then(|| points / weight)
}

#[derive(Clone)]
pub struct Spend {
    db: Db,
    host: Arc<dyn SpendHost>,
    env: Env,
    clock: Arc<dyn Clock>,
}

impl Spend {
    pub fn new(db: Db, host: Arc<dyn SpendHost>, env: Env, clock: Arc<dyn Clock>) -> Self {
        Self { db, host, env, clock }
    }

    pub fn caps(&self) -> Result<SpendCaps, DbError> {
        self.db.read_blocking(|c| Ok(caps(c, &self.env)))
    }

    /// One ledger row for the assistant rows of a finished turn; whether it wrote.
    pub fn record_child_turn_usage(&self, session_key: &str, cwd: Option<&str>, model: Option<&str>, rows: &[StoredMessage]) -> Result<bool, String> {
        let (mut prompt, mut completion, mut read, mut write, mut write_1h, mut cents) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
        let mut model = model.map(str::to_string);
        for m in rows {
            prompt += m.usage_prompt_tokens.unwrap_or(0.0);
            completion += m.usage_completion_tokens.unwrap_or(0.0);
            read += m.cache_read_tokens.unwrap_or(0.0);
            write += m.cache_creation_tokens.unwrap_or(0.0);
            write_1h += m.cache_creation_1h_tokens.unwrap_or(0.0);
            cents += m.cost_cents.unwrap_or(0.0);
            if let Some(own) = m.model.as_deref().filter(|m| !m.is_empty()) {
                model = Some(own.to_string());
            }
        }
        if prompt + completion == 0.0 {
            return Ok(false);
        }
        let key = session_key.to_string();
        let topic_id = self
            .db
            .read_blocking(move |c| c.query_row("SELECT id FROM topics WHERE session_key = ?", [key], |r| r.get::<_, String>(0)).optional())
            .map_err(|e| e.to_string())?;
        let row = UsageRow {
            timestamp: self.clock.now_ms(),
            session_key: session_key.to_string(),
            topic_id,
            model: model.unwrap_or_else(|| "unknown".to_string()),
            input_tokens: prompt,
            output_tokens: completion,
            total_tokens: prompt + completion,
            cost_usd: cents / 100.0,
            purpose: "subagent",
            provider: "topics",
            cache_read_tokens: read,
            cache_creation_tokens: write,
            cache_creation_1h_tokens: write_1h,
            measured: 1,
            project_path: cwd.map(str::to_string),
        };
        self.host.file_usage_row(&row).map_err(|e| e.message)?;
        Ok(true)
    }

    /// What these sessions spent, in the unit of the ceiling, read from
    /// `messages` so that a turn is stopped while it runs.
    fn spent(&self, db: &Connection, unit: CapUnit, session_keys: &[String], since_ms: Option<i64>) -> rusqlite::Result<f64> {
        if session_keys.is_empty() {
            return Ok(0.0);
        }
        let since = if since_ms.is_some() { " AND timestamp >= ?" } else { "" };
        // The text of the TypeScript query: its covering index has to answer it.
        let sql = format!(
            "SELECT COALESCE(SUM(cost_cents), 0) c,
      COALESCE(SUM(MAX(0, COALESCE(usage_prompt_tokens,0) - COALESCE(cache_read_tokens,0) - COALESCE(cache_creation_tokens,0))
        + 5 * COALESCE(usage_completion_tokens,0) + 1.25 * COALESCE(cache_creation_tokens,0) + 0.1 * COALESCE(cache_read_tokens,0)), 0) w
    FROM messages WHERE role = 'assistant' AND session_key IN ({}){since}",
            marks(session_keys.len())
        );
        let mut params: Vec<String> = session_keys.to_vec();
        params.extend(since_ms.map(js::iso_time));
        let (cents, weight): (f64, f64) = db.query_row(&sql, params_from_iter(params.iter()), |r| Ok((r.get(0)?, r.get(1)?)))?;
        if unit == CapUnit::Currency {
            return Ok(cents / 100.0);
        }
        Ok(match points_per_weight(self.host.quota_reading()) {
            Some(ratio) => weight * ratio,
            None => cents / 100.0 / USD_PER_POINT,
        })
    }

    /// Whether the child, or the chain it belongs to, is past its ceiling. A
    /// grandchild's burn counts as its parent's.
    pub fn verdict(&self, session_key: &str, given: Option<SpendCaps>) -> Result<CapVerdict, String> {
        self.db
            .read_blocking(|db| {
                let caps = given.unwrap_or_else(|| caps(db, &self.env));
                let unit = caps.unit.unwrap_or(CapUnit::Currency);
                let now = self.clock.now_ms();
                let chat = chat_above(db, session_key)?;
                let mult = 1.0 + raised_steps(db, chat.as_deref(), now) as f64;
                let over = |scope: &str, used: f64, cap: f64| CapVerdict { over: true, detail: cap_detail(unit, scope, used, cap) };
                let with_descendants = |root: String| -> rusqlite::Result<Vec<String>> {
                    let mut keys = vec![root.clone()];
                    keys.extend(descendants(db, &root)?);
                    Ok(keys)
                };
                if caps.child > 0.0 {
                    let own = self.spent(db, unit, &with_descendants(session_key.to_string())?, None)?;
                    if own > caps.child * mult {
                        return Ok(over("per sub-agent, grandchildren included", own, caps.child * mult));
                    }
                }
                if caps.chain > 0.0 {
                    let total = self.spent(db, unit, &with_descendants(chain_root(db, session_key)?)?, None)?;
                    if total > caps.chain * mult {
                        return Ok(over("per chain of sub-agents", total, caps.chain * mult));
                    }
                }
                let parent_cap = caps.parent.unwrap_or(0.0);
                if let Some(chat) = chat.as_deref().filter(|c| !c.is_empty()) {
                    if parent_cap > 0.0 {
                        let total = self.spent(db, unit, &descendants(db, chat)?, Some(now - PARENT_WINDOW_MS))?;
                        if total > parent_cap * mult {
                            return Ok(over("per parent chat in 24 hours", total, parent_cap * mult));
                        }
                    }
                }
                Ok(CapVerdict::default())
            })
            .map_err(|e| e.to_string())
    }

    /// One unblock of a parent chat: its ceilings are multiplied by 1 + steps
    /// for the next 24 hours.
    pub async fn raise(&self, owner_session_key: &str) -> Result<i64, DbError> {
        let owner = owner_session_key.to_string();
        let now = self.clock.now_ms();
        self.db
            .write(move |db| {
                // The owner may itself be a child: the ceilings belong to the chat above.
                let parent = chat_above(db, &owner)?.unwrap_or(owner);
                let steps = raised_steps(db, Some(&parent), now) + 1;
                db.execute(
                    "INSERT INTO subagent_cap_raise (parent_session_key, steps, raised_at) VALUES (?, ?, ?)
    ON CONFLICT(parent_session_key) DO UPDATE SET steps = excluded.steps, raised_at = excluded.raised_at",
                    (parent, steps, now),
                )?;
                Ok(steps)
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_as_to_fixed_does() {
        assert_eq!(fixed(0.125, 2), "0.13");
        assert_eq!(fixed(0.25, 1), "0.3");
        assert_eq!(fixed(1.005, 2), "1");
        assert_eq!(fixed(2.5, 1), "2.5");
        assert_eq!(fixed(9.999, 2), "10");
        assert_eq!(fixed(0.0, 1), "0");
    }

    #[test]
    fn env_numbers_are_those_of_number() {
        let env: Env = Arc::new(|n| Some(n.to_string()));
        assert_eq!(env_number(&env, " 0x10 "), Some(16.0));
        assert_eq!(env_number(&env, "1e3"), Some(1000.0));
        for bad in ["inf", "nan", "Infinity", "-1", "  ", "5 usd"] {
            assert_eq!(env_number(&env, bad), None, "{bad}");
        }
    }
}
