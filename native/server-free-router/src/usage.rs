//! What the free channels spent, per channel and per UTC day (`usage.ts`). The
//! database is the host's: this module owns the statements, not the connection.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use crate::channels::{free_channels, CapUnit, FreeCap, FreeChannel};
use crate::js;

/// Days kept in the table.
pub const USAGE_DAYS_KEPT: i64 = 14;

/// Counts as JavaScript holds them: a provider may send any number.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TokenUsage {
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
}

/// UTC day of a timestamp in milliseconds, `YYYY-MM-DD`; `None` outside the range
/// of a JavaScript `Date`, where Bun throws.
pub fn utc_day(now_ms: i64) -> Option<String> {
    if now_ms.unsigned_abs() > 8_640_000_000_000_000 {
        return None;
    }
    // Civil date from the days since 1970-01-01 (proleptic Gregorian).
    let z = now_ms.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    Some(if (0..=9999).contains(&year) {
        format!("{year:04}-{month:02}-{day:02}")
    } else {
        // `toISOString().slice(0, 10)` of an expanded year loses the day.
        let sign = if year < 0 { '-' } else { '+' };
        format!("{sign}{:06}-{month:02}", year.unsigned_abs())
    })
}

/// The last non-null `usage` of a JSON answer or of an SSE stream.
pub fn extract_usage(data: &[u8]) -> Option<TokenUsage> {
    let text = js::decode_utf8(data);
    let lines = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter_map(|line| line.strip_prefix("data:"))
        .map(js::trim);
    let mut found = None;
    for piece in std::iter::once(text.as_str()).chain(lines) {
        let Some(parsed) = js::parse(piece) else {
            continue;
        };
        let Some(usage) = parsed.get("usage").and_then(Value::as_object) else {
            continue;
        };
        let (prompt, completion) = (usage.get("prompt_tokens"), usage.get("completion_tokens"));
        if prompt.is_none() && completion.is_none() {
            continue;
        }
        found = Some(TokenUsage {
            prompt_tokens: or_zero(js::number(prompt)),
            completion_tokens: or_zero(js::number(completion)),
        });
    }
    found
}

/// `x || 0`.
fn or_zero(x: f64) -> f64 {
    if x.is_nan() || x == 0.0 {
        0.0
    } else {
        x
    }
}

/// Cloudflare Workers AI neurons for one request to gpt-oss-120b.
pub fn neurons_estimate(body: &Map<String, Value>) -> f64 {
    let size = |key: &str| match body.get(key) {
        None | Some(Value::Null) => 2.0,
        Some(value) => js::length(&js::stringify(value)) as f64,
    };
    let tokens_in = size("messages") / 4.0 + size("tools") / 4.0;
    let limit = match body.get("max_tokens") {
        None | Some(Value::Null) => body.get("max_completion_tokens"),
        some => some,
    };
    // `|| 2000`: zero and not-a-number both mean "not said".
    let asked = Some(or_zero(js::number(limit)))
        .filter(|x| *x != 0.0)
        .unwrap_or(2000.0);
    tokens_in * 0.0318 + asked.min(4000.0) * 0.0682
}

#[derive(Clone, Debug, PartialEq)]
pub enum SqlValue {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
}

impl SqlValue {
    /// Binds a JavaScript number the way `bun:sqlite` does.
    fn number(x: f64) -> Self {
        if x.fract() == 0.0 && x.abs() < 9.0e15 {
            Self::Int(x as i64)
        } else {
            Self::Real(x)
        }
    }

    fn as_number(&self) -> f64 {
        match self {
            Self::Int(i) => *i as f64,
            Self::Real(f) => *f,
            _ => 0.0,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DbError(pub String);

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DbError {}

/// The server database, as far as this crate needs it. Parameters are `?1`, `?2`…
pub trait Database: Send + Sync {
    fn execute(&self, sql: &str, params: &[SqlValue]) -> Result<(), DbError>;
    fn query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<Vec<SqlValue>>, DbError>;
}

#[derive(Clone, Debug, Default)]
pub struct UsageRow {
    pub channel: String,
    pub requests: f64,
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
    pub estimated_tokens: f64,
}

pub trait FreeUsageStore: Send + Sync {
    /// Sum one answer. With no `usage`, `estimate` counts as estimated tokens.
    fn record(
        &self,
        channel: &str,
        usage: Option<TokenUsage>,
        estimate: f64,
        day: &str,
    ) -> Result<(), DbError>;
    /// True when the channel still has free budget on `day`, and takes the
    /// request's share of it.
    fn budget_take(
        &self,
        channel: &FreeChannel,
        body: &Map<String, Value>,
        day: &str,
    ) -> Result<bool, DbError>;
    fn rows(&self, day: &str) -> Result<HashMap<String, UsageRow>, DbError>;
}

#[derive(Default)]
struct Sums {
    requests: f64,
    prompt: f64,
    completion: f64,
    estimated: f64,
    neurons: f64,
}

/// The store over a [`Database`] holding the `free_router_usage` table.
pub struct SqlUsageStore<D> {
    db: D,
    /// The budget is read, then taken: one request at a time.
    budget: Mutex<()>,
}

impl<D: Database> SqlUsageStore<D> {
    pub fn new(db: D) -> Self {
        Self {
            db,
            budget: Mutex::new(()),
        }
    }

    fn upsert(&self, day: &str, channel: &str, sums: Sums) -> Result<(), DbError> {
        self.db.execute(
            "INSERT INTO free_router_usage (day, channel, requests, prompt_tokens, completion_tokens, estimated_tokens, neurons)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(day, channel) DO UPDATE SET
               requests = requests + excluded.requests,
               prompt_tokens = prompt_tokens + excluded.prompt_tokens,
               completion_tokens = completion_tokens + excluded.completion_tokens,
               estimated_tokens = estimated_tokens + excluded.estimated_tokens,
               neurons = neurons + excluded.neurons",
            &[
                SqlValue::Text(day.to_owned()),
                SqlValue::Text(channel.to_owned()),
                SqlValue::number(sums.requests),
                SqlValue::number(sums.prompt),
                SqlValue::number(sums.completion),
                SqlValue::number(sums.estimated),
                SqlValue::number(sums.neurons),
            ],
        )
    }
}

impl<D: Database> FreeUsageStore for SqlUsageStore<D> {
    fn record(
        &self,
        channel: &str,
        usage: Option<TokenUsage>,
        estimate: f64,
        day: &str,
    ) -> Result<(), DbError> {
        let sums = match usage {
            Some(u) => Sums {
                requests: 1.0,
                prompt: u.prompt_tokens,
                completion: u.completion_tokens,
                ..Sums::default()
            },
            None => Sums {
                requests: 1.0,
                estimated: estimate.trunc(),
                ..Sums::default()
            },
        };
        self.upsert(day, channel, sums)?;
        self.db.execute(
            "DELETE FROM free_router_usage WHERE day NOT IN
               (SELECT DISTINCT day FROM free_router_usage ORDER BY day DESC LIMIT ?1)",
            &[SqlValue::Int(USAGE_DAYS_KEPT)],
        )
    }

    fn budget_take(
        &self,
        channel: &FreeChannel,
        body: &Map<String, Value>,
        day: &str,
    ) -> Result<bool, DbError> {
        let Some(cap) = channel.daily_neurons else {
            return Ok(true);
        };
        let _one = self
            .budget
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let rows = self.db.query(
            "SELECT neurons FROM free_router_usage WHERE day = ?1 AND channel = ?2",
            &[
                SqlValue::Text(day.to_owned()),
                SqlValue::Text(channel.id.to_string()),
            ],
        )?;
        let spent = rows
            .first()
            .and_then(|r| r.first())
            .map_or(0.0, SqlValue::as_number);
        let cost = neurons_estimate(body);
        if spent + cost > f64::from(cap) {
            return Ok(false);
        }
        self.upsert(
            day,
            &channel.id,
            Sums {
                neurons: cost,
                ..Sums::default()
            },
        )?;
        Ok(true)
    }

    fn rows(&self, day: &str) -> Result<HashMap<String, UsageRow>, DbError> {
        let rows = self.db.query(
            "SELECT channel, requests, prompt_tokens, completion_tokens, estimated_tokens
               FROM free_router_usage WHERE day = ?1",
            &[SqlValue::Text(day.to_owned())],
        )?;
        Ok(rows
            .iter()
            .filter_map(|r| match r.as_slice() {
                [SqlValue::Text(channel), requests, prompt, completion, estimated] => Some((
                    channel.clone(),
                    UsageRow {
                        channel: channel.clone(),
                        requests: requests.as_number(),
                        prompt_tokens: prompt.as_number(),
                        completion_tokens: completion.as_number(),
                        estimated_tokens: estimated.as_number(),
                    },
                )),
                _ => None,
            })
            .collect())
    }
}

/// One channel of the usage report.
#[derive(Clone, Debug)]
pub struct FreeUsageChannel {
    pub id: String,
    pub requests: f64,
    pub tokens: f64,
    pub estimated: f64,
    pub cap: Option<FreeCap>,
    pub remaining: Option<f64>,
    pub benched: Option<String>,
}

#[derive(Clone, Debug)]
pub struct FreeUsageReport {
    pub day: String,
    pub total_tokens: f64,
    pub channels: Vec<FreeUsageChannel>,
}

impl FreeUsageReport {
    /// The shape of `FreeUsageReport` in `shared/free-models.ts`.
    pub fn to_json(&self) -> Value {
        let channels: Vec<Value> = self
            .channels
            .iter()
            .map(|c| {
                let cap = c.cap.map(|cap| {
                    let unit = match cap.unit {
                        CapUnit::Tokens => "tokens",
                        CapUnit::Requests => "requests",
                    };
                    json!({ "unit": unit, "limit": cap.limit, "period": "day" })
                });
                json!({
                    "id": c.id, "requests": js::num(c.requests), "tokens": js::num(c.tokens),
                    "estimated": js::num(c.estimated), "cap": cap,
                    "remaining": c.remaining.map(js::num), "benched": c.benched,
                })
            })
            .collect();
        json!({ "day": self.day, "total_tokens": js::num(self.total_tokens), "channels": channels })
    }
}

pub fn free_usage_report(
    store: &dyn FreeUsageStore,
    day: &str,
    benched: &dyn Fn(&str) -> Option<String>,
) -> Result<FreeUsageReport, DbError> {
    let rows = store.rows(day)?;
    let channels: Vec<FreeUsageChannel> = free_channels()
        .into_iter()
        .map(|channel| {
            let row = rows.get(channel.id.as_ref()).cloned().unwrap_or_default();
            let tokens = row.prompt_tokens + row.completion_tokens + row.estimated_tokens;
            let remaining = channel.cap.map(|cap| {
                let used = match cap.unit {
                    CapUnit::Tokens => tokens,
                    CapUnit::Requests => row.requests,
                };
                (f64::from(cap.limit) - used).max(0.0)
            });
            FreeUsageChannel {
                benched: benched(&channel.id),
                id: channel.id.into_owned(),
                requests: row.requests,
                tokens,
                estimated: row.estimated_tokens,
                cap: channel.cap,
                remaining,
            }
        })
        .collect();
    Ok(FreeUsageReport {
        day: day.to_owned(),
        total_tokens: channels.iter().fold(0.0, |sum, c| sum + c.tokens),
        channels,
    })
}
