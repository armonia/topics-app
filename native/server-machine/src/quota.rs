//! `server/usage/quota-readings.ts`: the last reading of each account in the
//! quota history file.

use std::path::PathBuf;

use serde_json::{Map, Value};

use crate::js::{num, object};
use crate::Env;

const FIVE_HOUR_MS: f64 = 5.0 * 3_600_000.0;
const FIVE_HOUR_RESET_MIN_DROP: f64 = 5.0;

pub fn history_file(env: &Env) -> PathBuf {
    env.get("TOPICS_USAGE_HISTORY_DIR")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| env.user_home.join(".topics").join("usage-history"))
        .join("history.jsonl")
}

#[derive(Clone, Copy)]
struct Reading {
    pct: f64,
    t: f64,
    resets_at: Option<f64>,
}

impl Reading {
    fn json(reading: Option<Reading>) -> Value {
        let Some(r) = reading else { return Value::Null };
        let mut map = Map::new();
        map.insert("pct".into(), num(r.pct));
        map.insert("t".into(), num(r.t));
        if let Some(at) = r.resets_at {
            map.insert("resetsAtMs".into(), num(at));
        }
        Value::Object(map)
    }
}

/// `latestReadings` over the file's lines. A line that is not a reading with a time is skipped.
pub fn latest_readings(text: &str) -> Value {
    let mut samples: Vec<(f64, Value)> = text
        .split('\n')
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|sample| Some((sample.get("t")?.as_f64()?, sample)))
        .collect();
    // Stable: at the same time the later line wins.
    samples.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut rows: Vec<(String, String, Option<Reading>, Option<Reading>)> = Vec::new();
    for (t, sample) in &samples {
        for (key, value) in sample.get("s").and_then(Value::as_object).into_iter().flatten() {
            let mut parts = key.split('|');
            let (provider, account, window) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
            let Some(pct) = value.as_f64() else { continue };
            if provider.is_empty() || account.is_empty() || (window != "7d" && window != "5h") {
                continue;
            }
            let at = match rows.iter().position(|r| r.0 == provider && r.1 == account) {
                Some(at) => at,
                None => {
                    rows.push((provider.to_owned(), account.to_owned(), None, None));
                    rows.len() - 1
                }
            };
            let recorded = sample.get("r").and_then(|r| r.get(key)).and_then(Value::as_f64).map(|v| v * 1000.0);
            if window == "7d" {
                rows[at].2 = Some(Reading { pct, t: *t, resets_at: recorded });
                continue;
            }
            let at_ms = t * 1000.0;
            let same_window = rows[at]
                .3
                .and_then(|p| p.resets_at.filter(|r| *r > at_ms && pct >= p.pct - FIVE_HOUR_RESET_MIN_DROP));
            let resets_at = recorded.or(same_window).unwrap_or(at_ms + FIVE_HOUR_MS);
            rows[at].3 = Some(Reading { pct, t: *t, resets_at: Some(resets_at) });
        }
    }
    Value::Array(
        rows.into_iter()
            .map(|(provider, account, week, five)| {
                object([
                    ("provider", Value::from(provider)),
                    ("account", Value::from(account)),
                    ("week", Reading::json(week)),
                    ("fiveH", Reading::json(five)),
                ])
            })
            .collect(),
    )
}

/// `None` when there is no history on this machine.
pub fn read_quota_readings(env: &Env) -> Option<Value> {
    let bytes = std::fs::read(history_file(env)).ok()?;
    Some(latest_readings(&String::from_utf8_lossy(&bytes)))
}
