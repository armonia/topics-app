//! `server/usage/message-quota.ts`: what one message took of an account's week,
//! in points (100 = one whole week). A call's share is hour points * its weight
//! / hour weight, so one factor per hour prices any message. NO READING, NO
//! NUMBER: an hour nobody read stays without a share.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_shared::shared::direct_endpoints::is_direct_provider_name;
use topics_server_shared::shared::model_maker::{engine_maker, model_maker};

use super::history::{HourPoints, QuotaSample, HOUR_MS, QUOTA_RESET_MIN_DROP};
use super::js::{self, column_f64, column_text, filled, num, opt_num};
use super::model_pricing::CLAUDE_NEWEST_OPUS;
use super::project_calls::{call_weight, CallTokens};

/// A weight is a list price in micro-dollars.
const MICRO_USD: f64 = 1_000_000.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Spend {
    pub ts: f64,
    pub weight: f64,
}

/// Which hours (since epoch) the history can speak for.
#[derive(Debug, Default)]
pub struct QuotaHours {
    /// Hours with at least one weekly reading of a Claude account.
    pub read: HashSet<i64>,
    /// Hours holding the rise of an account that had not been read in the hour before.
    pub jumped: HashSet<i64>,
}

impl QuotaHours {
    /// A closed hour whose lost points are its own.
    fn is_priced(&self, hour: i64) -> bool {
        self.read.contains(&hour) && self.read.contains(&(hour - 1)) && !self.jumped.contains(&hour)
    }
}

fn hour_of(ms: f64) -> i64 {
    (ms / HOUR_MS).floor() as i64
}

pub fn quota_hours(lines: &[QuotaSample]) -> QuotaHours {
    let mut hours = QuotaHours::default();
    let mut previous: HashMap<&str, (i64, f64)> = HashMap::new();
    let mut ordered: Vec<&QuotaSample> = lines.iter().collect();
    ordered.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
    for line in ordered {
        let hour = hour_of(line.t * 1000.0);
        for (key, pct) in &line.s {
            let Some(pct) = pct.as_f64().filter(|p| p.is_finite()) else { continue };
            if !key.starts_with("claude|") || !key.ends_with("|7d") {
                continue;
            }
            // What `points_per_hour` counts as points: a rise, or the value after a weekly reset.
            if let Some((at, before)) = previous.get(key.as_str()) {
                if hour - at > 1 && (pct > *before || before - pct >= QUOTA_RESET_MIN_DROP) {
                    hours.jumped.insert(hour);
                }
            }
            hours.read.insert(hour);
            previous.insert(key, (hour, pct));
        }
    }
    hours
}

#[derive(Debug)]
pub struct QuotaRates {
    /// First and last whole hour (since epoch) the reading covers; the last one is still running.
    pub first_hour: i64,
    pub last_hour: i64,
    pub hours: QuotaHours,
    /// Points per unit of weight, by hour: only the hours read that lost something.
    pub by_hour: BTreeMap<i64, f64>,
    /// The same over the hours read of the last 24.
    pub recent: Option<f64>,
    /// Points per dollar of list price over the whole window.
    pub points_per_usd: Option<f64>,
}

impl QuotaRates {
    pub fn to_value(&self) -> Value {
        let by_hour: Map<String, Value> = self.by_hour.iter().map(|(h, v)| (h.to_string(), num(*v))).collect();
        Value::Object(js::object([
            ("firstHour", self.first_hour.into()),
            ("lastHour", self.last_hour.into()),
            // Two `Set`s in Bun: `JSON.stringify` writes each as `{}`.
            ("hours", serde_json::json!({ "read": {}, "jumped": {} })),
            ("byHour", Value::Object(by_hour)),
            ("recent", opt_num(self.recent)),
            ("pointsPerUsd", opt_num(self.points_per_usd)),
        ]))
    }
}

pub fn quota_rates(spend: &[Spend], points: &HourPoints, hours: &QuotaHours, since_ms: f64, until_ms: f64) -> QuotaRates {
    let last_hour = hour_of(until_ms);
    // In the order the hours first appear: Bun sums a `Map`, and the last bit follows the order.
    let mut weights: Vec<(i64, f64)> = Vec::new();
    let mut at: HashMap<i64, usize> = HashMap::new();
    for call in spend {
        let hour = hour_of(call.ts);
        if hours.is_priced(hour) {
            let at = *at.entry(hour).or_insert_with(|| {
                weights.push((hour, 0.0));
                weights.len() - 1
            });
            weights[at].1 += call.weight;
        }
    }
    let mut by_hour = BTreeMap::new();
    let (mut recent_points, mut recent_weight, mut all_points, mut all_weight) = (0.0, 0.0, 0.0, 0.0);
    for (hour, weight) in weights {
        let lost = points.get(hour as f64);
        all_points += lost;
        all_weight += weight;
        if weight > 0.0 && lost > 0.0 {
            by_hour.insert(hour, lost / weight);
        }
        if hour > last_hour - 24 {
            recent_points += lost;
            recent_weight += weight;
        }
    }
    QuotaRates {
        first_hour: hour_of(since_ms),
        last_hour,
        hours: QuotaHours { read: hours.read.clone(), jumped: hours.jumped.clone() },
        by_hour,
        recent: (recent_points > 0.0).then(|| recent_points / recent_weight),
        points_per_usd: (all_points > 0.0).then(|| (all_points / all_weight) * MICRO_USD),
    }
}

/// `onClaudePlan` (`shared/provider-labels.ts`): a GPT turn, an API key or a
/// direct endpoint took nothing from a Claude account's week.
pub(super) fn on_claude_plan(provider: Option<&str>, model: Option<&str>) -> bool {
    let name = provider.unwrap_or("");
    if matches!(name, "claude" | "openai") || is_direct_provider_name(name) {
        return false;
    }
    match filled(model) {
        Some(model) => model_maker(model, name, None).id == "anthropic",
        None => engine_maker(name) == Some("anthropic"),
    }
}

/// The figures of one message, in the column order of [`FIGURES`].
struct Figures {
    timestamp: String,
    model: Option<String>,
    provider: Option<String>,
    prompt: f64,
    completion: f64,
    cache_read: f64,
    cache_creation: f64,
    cache_creation_1h: f64,
}

const FIGURES: &str = "m.timestamp, m.model, t.provider, m.usage_prompt_tokens, m.usage_completion_tokens, m.cache_read_tokens, m.cache_creation_tokens, m.cache_creation_1h_tokens";

fn figures(r: &rusqlite::Row<'_>) -> rusqlite::Result<Figures> {
    Ok(Figures {
        timestamp: column_text(r, 0)?.unwrap_or_default(),
        model: column_text(r, 1)?,
        provider: column_text(r, 2)?,
        prompt: column_f64(r, 3)?,
        completion: column_f64(r, 4)?,
        cache_read: column_f64(r, 5)?,
        cache_creation: column_f64(r, 6)?,
        cache_creation_1h: column_f64(r, 7)?,
    })
}

/// The message as spend of a Claude plan, or `None`.
fn spend_of(m: &Figures) -> Option<Spend> {
    if (m.prompt == 0.0 && m.completion == 0.0) || !on_claude_plan(m.provider.as_deref(), m.model.as_deref()) {
        return None;
    }
    let ts = js::parse_date(&m.timestamp);
    if !ts.is_finite() {
        return None;
    }
    // The message's cache columns are disjoint shares of the prompt; a call's `cache_write` contains the one-hour part.
    let cache_write = m.cache_creation + m.cache_creation_1h;
    let tokens = CallTokens {
        input: (m.prompt - m.cache_read - cache_write).max(0.0),
        output: m.completion,
        cache_write,
        cache_read: m.cache_read,
        cache_write1h: m.cache_creation_1h,
    };
    Some(Spend { ts, weight: call_weight(m.model.as_deref(), &tokens, CLAUDE_NEWEST_OPUS) })
}

fn window(db: &Connection, sql: &str, since_ms: f64, until_ms: f64) -> rusqlite::Result<Vec<(Figures, Option<String>)>> {
    let mut statement = db.prepare(sql)?;
    let columns = statement.column_count();
    let rows = statement.query_map([js::iso(since_ms), js::iso(until_ms)], |r| {
        Ok((figures(r)?, if columns > 8 { column_text(r, 8)? } else { None }))
    })?;
    rows.collect()
}

/// Every message of the window that took from a Claude plan.
pub fn message_spend(db: &Connection, since_ms: f64, until_ms: f64) -> rusqlite::Result<Vec<Spend>> {
    let sql = format!(
        "SELECT {FIGURES} FROM messages m LEFT JOIN topics t ON t.session_key = m.session_key
         WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ? AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)"
    );
    Ok(window(db, &sql, since_ms, until_ms)?.iter().filter_map(|(m, _)| spend_of(m)).collect())
}

/// The message's points, or `None` when the week's history cannot price it.
fn message_quota_pct(m: &Figures, rates: &QuotaRates) -> Option<f64> {
    let spend = spend_of(m)?;
    let hour = hour_of(spend.ts);
    if hour < rates.first_hour {
        return None;
    }
    let running = hour >= rates.last_hour;
    let priced = if running { rates.hours.read.contains(&(hour - 1)) } else { rates.hours.is_priced(hour) };
    if !priced {
        return None;
    }
    let rate = if running { rates.recent } else { rates.by_hour.get(&hour).copied().or(rates.recent) };
    rate.map(|rate| spend.weight * rate)
}

/// `messageQuotaField` of a message or of the figures of a frame, to four
/// decimals; `None` when the history cannot price it.
pub fn message_quota_field(message: &Value, provider: Option<&str>, rates: &QuotaRates) -> Option<f64> {
    let text = |key: &str| message[key].as_str().map(str::to_string);
    let n = |key: &str| message[key].as_f64().unwrap_or(0.0);
    let figures = Figures {
        timestamp: text("timestamp").unwrap_or_default(),
        model: text("model"),
        provider: provider.map(str::to_string),
        prompt: n("usagePromptTokens"),
        completion: n("usageCompletionTokens"),
        cache_read: n("cacheReadTokens"),
        cache_creation: n("cacheCreationTokens"),
        cache_creation_1h: n("cacheCreation1hTokens"),
    };
    message_quota_pct(&figures, rates).map(|pct| (pct * 10_000.0).round() / 10_000.0)
}

/// The share of each chat that has messages of its own, summed exactly as the
/// chat shows them, one by one. `None`: its messages cannot be priced, which
/// drops the split figure.
pub fn message_shares(db: &Connection, rates: Option<&QuotaRates>, since_ms: f64, until_ms: f64) -> rusqlite::Result<HashMap<String, Option<f64>>> {
    let sql = format!(
        "SELECT {FIGURES}, t.id FROM messages m JOIN topics t ON t.session_key = m.session_key
         WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ? AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)"
    );
    let mut shares: HashMap<String, Option<f64>> = HashMap::new();
    for (m, topic) in window(db, &sql, since_ms, until_ms)? {
        let pct = rates.and_then(|rates| message_quota_pct(&m, rates));
        let sum = shares.entry(topic.unwrap_or_default()).or_default();
        if let Some(pct) = pct {
            *sum = Some(sum.unwrap_or(0.0) + (pct * 10_000.0).round() / 10_000.0);
        }
    }
    Ok(shares)
}
