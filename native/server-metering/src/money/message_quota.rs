//! `server/usage/message-quota.ts`: what one message took of an account's week,
//! in points (100 = one whole week). One factor per hour (hour points / hour
//! weight) prices any message; an hour the history cannot speak for has none.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_shared::shared::direct_endpoints::is_direct_provider_name;
use topics_server_shared::shared::model_maker::{engine_maker, model_maker};

use super::history::{HourPoints, QuotaSample, HOUR_MS, QUOTA_RESET_MIN_DROP};
use super::js::{self, column_f64, column_text, filled, num, opt_num};
use super::project_calls::{call_weight, CallTokens};

/// A weight is a list price in micro-dollars.
const MICRO_USD: f64 = 1_000_000.0;

/// Billed per call on an API key: not on a plan.
const METERED_PROVIDERS: [&str; 2] = ["claude", "openai"];

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Spend {
    pub ts: f64,
    pub weight: f64,
}

/// Which hours (since epoch) the history can speak for.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct QuotaHours {
    /// Hours with at least one weekly reading of a Claude account.
    pub read: HashSet<i64>,
    /// Hours holding the rise of an account not read in the hour before.
    pub jumped: HashSet<i64>,
}

impl QuotaHours {
    /// A closed hour whose lost points are its own.
    fn is_priced(&self, hour: i64) -> bool {
        self.read.contains(&hour) && self.read.contains(&(hour - 1)) && !self.jumped.contains(&hour)
    }
}

pub fn quota_hours(lines: &[QuotaSample]) -> QuotaHours {
    let mut ordered: Vec<&QuotaSample> = lines.iter().collect();
    ordered.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
    let mut hours = QuotaHours::default();
    let mut previous: HashMap<&str, (i64, f64)> = HashMap::new();
    for line in ordered {
        let hour = ((line.t * 1000.0) / HOUR_MS).floor() as i64;
        for (key, v) in &line.s {
            let Some(pct) = v.as_f64().filter(|v| v.is_finite()) else { continue };
            if !key.starts_with("claude|") || !key.ends_with("|7d") {
                continue;
            }
            // A rise, or the value after a weekly reset.
            if let Some(&(at, before)) = previous.get(key.as_str()) {
                if hour - at > 1 && (pct > before || before - pct >= QUOTA_RESET_MIN_DROP) {
                    hours.jumped.insert(hour);
                }
            }
            hours.read.insert(hour);
            previous.insert(key, (hour, pct));
        }
    }
    hours
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaRates {
    /// First and last whole hour the reading covers; the last one is still running.
    pub first_hour: i64,
    pub last_hour: i64,
    pub hours: QuotaHours,
    /// Points per unit of weight, only the hours read that lost something.
    pub by_hour: HashMap<i64, f64>,
    /// The same over the hours read of the last 24.
    pub recent: Option<f64>,
    /// Points per dollar of list price over the whole window.
    pub points_per_usd: Option<f64>,
    /// The fallback price of an unknown model, as the count used it.
    pub newest_opus: String,
}

impl QuotaRates {
    /// As Bun serialises it: a `Set` is `{}`.
    pub fn to_value(&self) -> Value {
        let mut hours: Vec<&i64> = self.by_hour.keys().collect();
        hours.sort();
        let by_hour: Map<String, Value> = hours.into_iter().map(|h| (h.to_string(), num(self.by_hour[h]))).collect();
        let empty = || Value::Object(Map::new());
        Value::Object(js::object([
            ("firstHour", self.first_hour.into()),
            ("lastHour", self.last_hour.into()),
            ("hours", Value::Object(js::object([("read", empty()), ("jumped", empty())]))),
            ("byHour", Value::Object(by_hour)),
            ("recent", opt_num(self.recent)),
            ("pointsPerUsd", opt_num(self.points_per_usd)),
        ]))
    }
}

/// The columns of a message a share is priced from.
struct Figures<'a> {
    timestamp: &'a str,
    model: Option<&'a str>,
    prompt: f64,
    completion: f64,
    cache_read: f64,
    cache_creation: f64,
    cache_creation_1h: f64,
}

impl<'a> Figures<'a> {
    fn of(message: &'a Value) -> Self {
        let n = |key: &str| message[key].as_f64().unwrap_or(0.0);
        Figures {
            timestamp: message["timestamp"].as_str().unwrap_or_default(),
            model: message["model"].as_str(),
            prompt: n("usagePromptTokens"),
            completion: n("usageCompletionTokens"),
            cache_read: n("cacheReadTokens"),
            cache_creation: n("cacheCreationTokens"),
            cache_creation_1h: n("cacheCreation1hTokens"),
        }
    }
}

fn on_claude_plan(provider: Option<&str>, model: Option<&str>) -> bool {
    let name = provider.unwrap_or("");
    if METERED_PROVIDERS.contains(&name) || is_direct_provider_name(name) {
        return false;
    }
    match filled(model) {
        Some(model) => model_maker(model, name, None).id == "anthropic",
        None => engine_maker(name) == Some("anthropic"),
    }
}

/// The message as spend of a Claude plan, or `None`: a GPT turn, an API key or a
/// direct endpoint took nothing from those accounts.
fn spend_of(m: &Figures<'_>, provider: Option<&str>, newest_opus: &str) -> Option<Spend> {
    if (m.prompt == 0.0 && m.completion == 0.0) || !on_claude_plan(provider, m.model) {
        return None;
    }
    let ts = js::parse_date(m.timestamp);
    if !ts.is_finite() {
        return None;
    }
    // The cache columns are disjoint shares of the prompt; a call's `cache_write` holds the one-hour part.
    let cache_write = m.cache_creation + m.cache_creation_1h;
    let input = (m.prompt - m.cache_read - cache_write).max(0.0);
    let tokens = CallTokens { input, output: m.completion, cache_write, cache_read: m.cache_read, cache_write1h: m.cache_creation_1h };
    Some(Spend { ts, weight: call_weight(m.model, &tokens, newest_opus) })
}

/// Every message of the window that took from a Claude plan.
pub fn message_spend(db: &Connection, since_ms: f64, until_ms: f64, newest_opus: &str) -> rusqlite::Result<Vec<Spend>> {
    let mut stmt = db.prepare(
        "SELECT m.timestamp timestamp, m.model model, t.provider provider, m.usage_prompt_tokens, m.usage_completion_tokens,
        m.cache_read_tokens, m.cache_creation_tokens, m.cache_creation_1h_tokens
     FROM messages m LEFT JOIN topics t ON t.session_key = m.session_key
     WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ? AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)",
    )?;
    let mut rows = stmt.query([js::iso(since_ms), js::iso(until_ms)])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        let timestamp = column_text(r, 0)?.unwrap_or_default();
        let model = column_text(r, 1)?;
        let provider = column_text(r, 2)?;
        let figures = Figures {
            timestamp: &timestamp,
            model: model.as_deref(),
            prompt: column_f64(r, 3)?,
            completion: column_f64(r, 4)?,
            cache_read: column_f64(r, 5)?,
            cache_creation: column_f64(r, 6)?,
            cache_creation_1h: column_f64(r, 7)?,
        };
        out.extend(spend_of(&figures, provider.as_deref(), newest_opus));
    }
    Ok(out)
}

pub fn quota_rates(spend: &[Spend], points: &HourPoints, hours: QuotaHours, since_ms: f64, until_ms: f64, newest_opus: &str) -> QuotaRates {
    let hour_of = |ms: f64| (ms / HOUR_MS).floor() as i64;
    let last_hour = hour_of(until_ms);
    // In the order first seen: the sums are those of Bun's `Map`, to the last bit.
    let mut weights: Vec<(i64, f64)> = Vec::new();
    let mut index: HashMap<i64, usize> = HashMap::new();
    for c in spend {
        let hour = hour_of(c.ts);
        if !hours.is_priced(hour) {
            continue;
        }
        let at = *index.entry(hour).or_insert_with(|| {
            weights.push((hour, 0.0));
            weights.len() - 1
        });
        weights[at].1 += c.weight;
    }
    let mut by_hour = HashMap::new();
    let (mut recent_points, mut recent_weight, mut all_points, mut all_weight) = (0.0, 0.0, 0.0, 0.0);
    for (hour, weight) in weights {
        let p = points.get(hour as f64);
        all_points += p;
        all_weight += weight;
        if weight > 0.0 && p > 0.0 {
            by_hour.insert(hour, p / weight);
        }
        if hour > last_hour - 24 {
            recent_points += p;
            recent_weight += weight;
        }
    }
    QuotaRates {
        first_hour: hour_of(since_ms),
        last_hour,
        hours,
        by_hour,
        recent: (recent_points > 0.0).then(|| recent_points / recent_weight),
        points_per_usd: (all_points > 0.0).then(|| (all_points / all_weight) * MICRO_USD),
        newest_opus: newest_opus.to_string(),
    }
}

/// The message's points, or `None` when the week's history cannot price it.
/// `message` is a stored row or the figures of a frame, in camelCase.
pub fn message_quota_pct(message: &Value, rates: &QuotaRates, provider: Option<&str>) -> Option<f64> {
    let spend = spend_of(&Figures::of(message), provider, &rates.newest_opus)?;
    let hour = (spend.ts / HOUR_MS).floor() as i64;
    if hour < rates.first_hour {
        return None;
    }
    let running = hour >= rates.last_hour;
    if running && !rates.hours.read.contains(&(hour - 1)) || !running && !rates.hours.is_priced(hour) {
        return None;
    }
    let rate = if running { rates.recent } else { rates.by_hour.get(&hour).copied().or(rates.recent) };
    rate.map(|rate| spend.weight * rate)
}

/// Four decimals, as `Math.round(pct * 10_000) / 10_000`.
pub fn rounded(pct: f64) -> f64 {
    js::round(pct * 10_000.0) / 10_000.0
}
