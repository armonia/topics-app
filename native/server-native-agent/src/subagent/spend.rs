//! What a native `spawn_agent` child spends: the ledger row of each turn and the
//! ceiling that stops it (`native-subagent-spend.ts`).
//!
//! `usage_records` has other writers, so a row goes through [`SpendHost`].
//! `subagent_cap_raise` and `subagent_remote_spend` are written here only: they
//! are this module's own tables.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::{self, params, params_from_iter, types::Value as Sql, Connection, OptionalExtension};
use topics_server_core::{js, Db, DbError};
use topics_server_shared::shared::model_pricing::model_price;

use super::clock::Clock;
use super::types::{StoredMessage, UsageRow};
use crate::ports::SpendHost;

/// Tables a host must declare as Rust's before switching this on.
pub const OWNED_TABLES: &[&str] = &["subagent_cap_raise", "subagent_remote_spend"];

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

fn fmt(n: f64) -> String {
    format!("{}%", fixed(n, 1))
}

/// `toLocaleString("en", { minimumFractionDigits, maximumFractionDigits })`:
/// ties of the shortest decimal form go up, thousands are grouped.
fn en_number(n: f64, min: usize, max: usize) -> String {
    let shortest = n.abs().to_string();
    let (whole, fraction) = shortest.split_once('.').unwrap_or((&shortest, ""));
    let mut digits: Vec<u8> = whole.bytes().chain(fraction.bytes().chain(std::iter::repeat(b'0')).take(max)).collect();
    if fraction.as_bytes().get(max).is_some_and(|d| *d >= b'5') {
        let nines = digits.iter().rev().take_while(|d| **d == b'9').count();
        let at = digits.len() - nines;
        digits[at..].fill(b'0');
        match at.checked_sub(1) {
            Some(last) => digits[last] += 1,
            None => digits.insert(0, b'1'),
        }
    }
    let point = digits.len() - max;
    let mut out = String::from(if n < 0.0 { "-" } else { "" });
    for (i, d) in digits[..point].iter().enumerate() {
        if i > 0 && (point - i) % 3 == 0 {
            out.push(',');
        }
        out.push(char::from(*d));
    }
    let keep = digits[point..].iter().rposition(|d| *d != b'0').map_or(0, |last| last + 1).max(min);
    if keep > 0 {
        out.push('.');
        out.extend(digits[point..point + keep].iter().map(|d| char::from(*d)));
    }
    out
}

/// `Math.round`: ties go up.
fn math_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// `quotaShare` of `shared/usage-amount.ts`.
fn quota_share(pct: f64) -> String {
    if pct < 0.01 {
        return "<0.01%".to_string();
    }
    let digits = if math_round(pct * 100.0) >= 100.0 { 1 } else { 2 };
    format!("≈{}%", en_number(pct, digits, digits))
}

/// `shortTokens`.
fn short_tokens(n: f64) -> String {
    let rounded = math_round(n);
    if rounded >= 999_500.0 {
        format!("{} M", en_number(n / 1e6, 0, 1))
    } else if rounded >= 10_000.0 {
        format!("{} k", js::number(math_round(n / 1e3)))
    } else if rounded >= 1_000.0 {
        format!("{} k", en_number(n / 1e3, 0, 1))
    } else {
        js::number(rounded)
    }
}

fn positive(n: Option<f64>) -> Option<f64> {
    n.filter(|n| n.is_finite() && *n > 0.0)
}

/// `usageWords` of work nobody pays per call: a share of the week when the list
/// price can be turned into one, the tokens otherwise.
fn usage_words(list_cents: Option<f64>, points_per_usd: Option<f64>, tokens: Option<f64>) -> Option<String> {
    let pct = positive(list_cents).zip(positive(points_per_usd)).map(|(cents, rate)| cents / 100.0 * rate);
    match pct.filter(|p| p.is_finite()) {
        Some(pct) => Some(format!("{} wk", quota_share(pct))),
        None => positive(tokens).map(|t| format!("{} tokens", short_tokens(t))),
    }
}

/// `spendWords`: a spend and the cap it hit in one unit. Without a rate the cap
/// is the tokens those cents would have bought at this spend's own mix.
fn spend_words(spent_cents: f64, cap_cents: f64, tokens: Option<f64>, points_per_usd: Option<f64>) -> Option<(String, String)> {
    let spent = usage_words(Some(spent_cents), points_per_usd, tokens)?;
    let cap = if positive(points_per_usd).is_some() {
        usage_words(Some(cap_cents), points_per_usd, None)?
    } else {
        let bought = positive(tokens).zip(positive(Some(spent_cents))).map(|(t, cents)| t * cap_cents / cents);
        format!("≈{}", usage_words(None, None, bought)?)
    };
    Some((spent, cap))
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

/// What a node says its run has spent so far, absolute.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct RemoteRunUsage {
    pub tokens: f64,
    pub cache_read_tokens: f64,
    pub cost_cents: f64,
}

/// Files what a node child spent since its previous report. The same report
/// twice files nothing. The node counts per run, so the rise is measured within
/// `run_id`: a follow-up starts again from zero.
pub fn record_remote_child_spend(db: &Connection, subagent_id: &str, usage: RemoteRunUsage, now_ms: i64, run_id: Option<&str>) -> rusqlite::Result<()> {
    let seen: (f64, f64, f64) = db.query_row(
        "SELECT TOTAL(cents), TOTAL(tokens), TOTAL(cache_read_tokens) FROM subagent_remote_spend WHERE subagent_id = ?1 AND (?2 IS NULL OR run_id IS NULL OR run_id = ?2)",
        params![subagent_id, run_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let cents = (usage.cost_cents - seen.0).max(0.0);
    let tokens = (usage.tokens - seen.1).max(0.0);
    let cache_read = (usage.cache_read_tokens - seen.2).max(0.0);
    if cents + tokens + cache_read == 0.0 {
        return Ok(());
    }
    db.execute(
        "INSERT INTO subagent_remote_spend (subagent_id, at, cents, tokens, cache_read_tokens, run_id) VALUES (?, ?, ?, ?, ?, ?)",
        params![subagent_id, now_ms, cents as i64, tokens as i64, cache_read as i64, run_id],
    )?;
    Ok(())
}

/// Cents, token weight and tokens of the node children these sessions started. A report
/// does not split output from input: cost over the input price is the weight,
/// the tokens at weight 1 its floor.
fn remote_spent(db: &Connection, parent_keys: &[String], since_ms: i64) -> rusqlite::Result<(f64, f64, f64)> {
    let sql = format!(
        "SELECT s.model, TOTAL(r.cents), TOTAL(r.tokens), TOTAL(r.cache_read_tokens)
    FROM subagents s JOIN subagent_remote_spend r ON r.subagent_id = s.id
    WHERE s.parent_session_key IN ({}) AND r.at >= {since_ms} GROUP BY s.model",
        marks(parent_keys.len())
    );
    let mut statement = db.prepare(&sql)?;
    let mut rows = statement.query(params_from_iter(parent_keys.iter()))?;
    let (mut cents, mut weight, mut tokens) = (0.0, 0.0, 0.0);
    while let Some(row) = rows.next()? {
        let model: Option<String> = row.get(0)?;
        let (c, t, read): (f64, f64, f64) = (row.get(1)?, row.get(2)?, row.get(3)?);
        let price = model.as_deref().and_then(model_price).map(|p| p.input).filter(|p| *p > 0.0);
        cents += c;
        tokens += t;
        weight += (t + 0.1 * read).max(price.map_or(0.0, |p| c / 100.0 / p * 1_000_000.0));
    }
    Ok((cents, weight, tokens))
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
    /// The last ratio a reading could tell, shared by every clone.
    last_ratio: Arc<Mutex<Option<f64>>>,
}

impl Spend {
    pub fn new(db: Db, host: Arc<dyn SpendHost>, env: Env, clock: Arc<dyn Clock>) -> Self {
        Self { db, host, env, clock, last_ratio: Arc::default() }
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

    /// The ratio of the reading there is now; one that cannot tell keeps the
    /// last that could, and `None` says there never was one.
    fn ratio(&self) -> Option<f64> {
        let now = points_per_weight(self.host.quota_reading());
        let mut last = self.last_ratio.lock().unwrap_or_else(PoisonError::into_inner);
        *last = now.or(*last);
        *last
    }

    /// What these sessions spent, plus the node children `remote_parents`
    /// started, in the unit of the ceiling, read from `messages` so that a turn
    /// is stopped while it runs. `None`: no ratio was ever measured, and a
    /// fixed exchange rate would invent a figure and stop chats that spent little.
    fn spent(&self, db: &Connection, unit: CapUnit, session_keys: &[String], since_ms: Option<i64>, remote_parents: &[String]) -> rusqlite::Result<Option<f64>> {
        let remote = remote_spent(db, remote_parents, since_ms.unwrap_or(0))?;
        let local = if session_keys.is_empty() { (0.0, 0.0) } else { self.local_spent(db, session_keys, since_ms)? };
        let (cents, weight) = (local.0 + remote.0, local.1 + remote.1);
        if unit == CapUnit::Currency {
            return Ok(Some(cents / 100.0));
        }
        Ok(self.ratio().map(|ratio| weight * ratio))
    }

    /// Cents and token weight of the local turns.
    fn local_spent(&self, db: &Connection, session_keys: &[String], since_ms: Option<i64>) -> rusqlite::Result<(f64, f64)> {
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
        db.query_row(&sql, params_from_iter(params.iter()), |r| Ok((r.get(0)?, r.get(1)?)))
    }

    /// The tokens these sessions read fresh and produced: what is said when no
    /// rate can turn a currency ceiling into quota.
    fn tokens_of(&self, db: &Connection, session_keys: &[String], since_ms: i64, remote_parents: &[String]) -> rusqlite::Result<f64> {
        let sql = format!(
            "SELECT COALESCE(SUM(MAX(0, COALESCE(usage_prompt_tokens,0) - COALESCE(cache_read_tokens,0)) + COALESCE(usage_completion_tokens,0)), 0) n
    FROM messages WHERE role = 'assistant' AND session_key IN ({}) AND timestamp >= ?",
            marks(session_keys.len())
        );
        let mut params: Vec<String> = session_keys.to_vec();
        params.push(js::iso_time(since_ms));
        let local: f64 = db.query_row(&sql, params_from_iter(params.iter()), |r| r.get(0))?;
        Ok(local + remote_spent(db, remote_parents, since_ms)?.2)
    }

    /// The sentence the parent reads: never money, whatever unit the ceiling is
    /// saved in. `figures` is what was spent and the ceiling, in that unit.
    fn cap_detail(&self, db: &Connection, unit: CapUnit, scope: &str, figures: (f64, f64), keys: &[String], since_ms: Option<i64>, remote_parents: &[String]) -> rusqlite::Result<String> {
        let (used, cap) = figures;
        let said = if unit == CapUnit::Currency {
            let rate = self.host.points_per_usd();
            // A second sum over `messages`: read only when the tokens are what gets said.
            let tokens = match rate {
                Some(_) => None,
                None => Some(self.tokens_of(db, keys, since_ms.unwrap_or(0), remote_parents)?),
            };
            spend_words(used * 100.0, cap * 100.0, tokens, rate).map_or_else(String::new, |(spent, cap)| format!(": {spent} (ceiling {cap})"))
        } else {
            format!(": {} of the week (ceiling {})", fmt(used), fmt(cap))
        };
        Ok(format!("sub-agent ceiling {scope} reached{said}. To go on, the parent chat can raise it: send_to_agent with raise_cap:true"))
    }

    /// Whether all the sub-agents of one chat, node children included, passed
    /// its ceiling over the last 24 hours.
    fn parent_verdict(&self, db: &Connection, unit: CapUnit, chat: &str, cap: f64) -> rusqlite::Result<CapVerdict> {
        if cap > 0.0 {
            let keys = descendants(db, chat)?;
            let mut remote_parents = vec![chat.to_string()];
            remote_parents.extend(keys.iter().cloned());
            let since = Some(self.clock.now_ms() - PARENT_WINDOW_MS);
            let total = self.spent(db, unit, &keys, since, &remote_parents)?;
            if let Some(total) = total.filter(|t| *t > cap) {
                let detail = self.cap_detail(db, unit, "per parent chat in 24 hours", (total, cap), &keys, since, &remote_parents)?;
                return Ok(CapVerdict { over: true, detail });
            }
        }
        Ok(CapVerdict::default())
    }

    /// The verdict asked before a child exists: may this session start one more?
    /// A parent that is itself a child answers with its own ceilings.
    pub fn spawn_verdict(&self, parent_session_key: &str) -> Result<CapVerdict, String> {
        let is_child = self.db.read_blocking(|db| Ok(parent_of(db, parent_session_key)?.is_some())).map_err(|e| e.to_string())?;
        if is_child {
            return self.verdict(parent_session_key, None);
        }
        self.db
            .read_blocking(|db| {
                let caps = caps(db, &self.env);
                let mult = 1.0 + raised_steps(db, Some(parent_session_key), self.clock.now_ms()) as f64;
                self.parent_verdict(db, caps.unit.unwrap_or(CapUnit::Currency), parent_session_key, caps.parent.unwrap_or(0.0) * mult)
            })
            .map_err(|e| e.to_string())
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
                let over = |scope: &str, used: f64, cap: f64, keys: &[String]| -> rusqlite::Result<CapVerdict> {
                    Ok(CapVerdict { over: true, detail: self.cap_detail(db, unit, scope, (used, cap), keys, None, keys)? })
                };
                let with_descendants = |root: String| -> rusqlite::Result<Vec<String>> {
                    let mut keys = vec![root.clone()];
                    keys.extend(descendants(db, &root)?);
                    Ok(keys)
                };
                if caps.child > 0.0 {
                    let keys = with_descendants(session_key.to_string())?;
                    let own = self.spent(db, unit, &keys, None, &keys)?;
                    if let Some(own) = own.filter(|o| *o > caps.child * mult) {
                        return over("per sub-agent, grandchildren included", own, caps.child * mult, &keys);
                    }
                }
                if caps.chain > 0.0 {
                    let keys = with_descendants(chain_root(db, session_key)?)?;
                    let total = self.spent(db, unit, &keys, None, &keys)?;
                    if let Some(total) = total.filter(|t| *t > caps.chain * mult) {
                        return over("per chain of sub-agents", total, caps.chain * mult, &keys);
                    }
                }
                match chat.as_deref().filter(|c| !c.is_empty()) {
                    Some(chat) => self.parent_verdict(db, unit, chat, caps.parent.unwrap_or(0.0) * mult),
                    None => Ok(CapVerdict::default()),
                }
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

    /// Recorded from `toLocaleString` and `shared/usage-amount.ts` on Bun.
    #[test]
    fn figures_print_as_usage_amount_does() {
        assert_eq!(quota_share(0.005), "<0.01%");
        assert_eq!(quota_share(0.01), "≈0.01%");
        assert_eq!(quota_share(0.0149), "≈0.01%");
        assert_eq!(quota_share(0.285), "≈0.29%");
        assert_eq!(quota_share(0.995), "≈1.0%");
        assert_eq!(quota_share(0.996), "≈1.0%");
        assert_eq!(quota_share(1.005), "≈1.0%");
        assert_eq!(quota_share(2.5), "≈2.5%");
        assert_eq!(quota_share(9.95), "≈10.0%");
        assert_eq!(quota_share(99.99), "≈100.0%");
        assert_eq!(quota_share(1234.55), "≈1,234.6%");
        assert_eq!(short_tokens(1.0), "1");
        assert_eq!(short_tokens(999.4), "999");
        assert_eq!(short_tokens(999.5), "1 k");
        assert_eq!(short_tokens(1000.0), "1 k");
        assert_eq!(short_tokens(1050.0), "1.1 k");
        assert_eq!(short_tokens(4949.0), "4.9 k");
        assert_eq!(short_tokens(9999.0), "10 k");
        assert_eq!(short_tokens(10500.0), "11 k");
        assert_eq!(short_tokens(999499.0), "999 k");
        assert_eq!(short_tokens(999500.0), "1 M");
        assert_eq!(short_tokens(1250000.0), "1.3 M");
        assert_eq!(short_tokens(2000000000.0), "2,000 M");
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
