//! `deliver/settings.ts`: the delivery setting of the app and its fallback.

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::schedule::time::{js_trim, Zone};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AdapterConfig {
    pub argv: Vec<String>,
    pub env: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Destination {
    pub channel: String,
    pub chat: String,
    pub thread: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct QuietHours {
    pub from: String,
    pub to: String,
    pub tz: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestSettings {
    pub hours: Vec<u32>,
    pub max_decisions: i64,
    pub max_lines: i64,
    pub tz: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySettings {
    pub adapter: Option<AdapterConfig>,
    pub owner: Option<Destination>,
    pub quiet_hours: Option<QuietHours>,
    pub agent_jobs: &'static str,
    pub digest: Option<DigestSettings>,
}

pub const OWNER_ALERT_ENV: &str = "TOPICS_OWNER_ALERT_COMMAND";

fn text(value: &Value) -> String {
    value.as_str().unwrap_or("").to_string()
}

/// `^([01]?\d|2[0-3]):([0-5]\d)$`
fn clock_minutes(clock: &str) -> Option<u32> {
    let (h, m) = clock.split_once(':')?;
    let digits = |s: &str| (!s.is_empty() && s.len() <= 2 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse::<u32>().ok()).flatten();
    let (hour, minute) = (digits(h)?, digits(m)?);
    (m.len() == 2 && hour <= 23 && minute <= 59).then_some(hour * 60 + minute)
}

fn zone_is_valid(tz: &str) -> bool {
    Zone::parse(tz).is_some()
}

fn adapter_of(value: &Value) -> Option<AdapterConfig> {
    let argv = value["argv"].as_array()?;
    let items: Vec<String> = argv.iter().map(|i| i.as_str().map(str::to_string)).collect::<Option<_>>()?;
    if items.first().is_none_or(|first| js_trim(first).is_empty()) {
        return None;
    }
    let env = value["env"].as_object().map(|m| m.iter().filter(|(_, v)| v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default();
    Some(AdapterConfig { argv: items, env })
}

fn bounded(value: &Value, min: i64, max: i64, fallback: i64) -> i64 {
    value.as_f64().filter(|v| v.fract() == 0.0 && *v >= min as f64 && *v <= max as f64).map_or(fallback, |v| v as i64)
}

fn digest_of(value: &Value) -> Option<DigestSettings> {
    let mut hours: Vec<u32> = value["hours"]
        .as_array()?
        .iter()
        .filter_map(|h| h.as_f64().filter(|h| h.fract() == 0.0 && (0.0..=23.0).contains(h)).map(|h| h as u32))
        .collect();
    hours.sort_unstable();
    hours.dedup();
    if hours.is_empty() {
        return None;
    }
    let zone = text(&value["tz"]);
    Some(DigestSettings {
        hours,
        max_decisions: bounded(&value["maxDecisions"], 1, 20, 5),
        max_lines: bounded(&value["maxLines"], 8, 200, 28),
        tz: (!zone.is_empty() && zone_is_valid(&zone)).then_some(zone),
    })
}

/// Two clocks and a time zone (absent = the device's). `None` when any of them cannot be read.
pub fn parse_quiet_hours(raw: &Value) -> Option<QuietHours> {
    let zone = text(&raw["tz"]);
    let (from, to) = (text(&raw["from"]), text(&raw["to"]));
    let valid = clock_minutes(&from).is_some() && clock_minutes(&to).is_some() && (zone.is_empty() || zone_is_valid(&zone));
    valid.then(|| QuietHours { from, to, tz: (!zone.is_empty()).then_some(zone) })
}

/// `env_command`: the value of `TOPICS_OWNER_ALERT_COMMAND`, a JSON argv.
pub fn parse_delivery_settings(raw: Option<&str>, env_command: Option<&str>) -> DeliverySettings {
    let value: Value = raw.filter(|r| !r.is_empty()).and_then(|r| serde_json::from_str(r).ok()).unwrap_or(Value::Null);
    let configured = adapter_of(&value["adapter"]);
    let from_env = match &configured {
        Some(_) => None,
        None => env_command
            .map(js_trim)
            .filter(|c| !c.is_empty())
            .and_then(|c| serde_json::from_str::<Value>(c).ok())
            .and_then(|argv| adapter_of(&json!({ "argv": argv }))),
    };
    let owner = &value["owner"];
    let owner = if owner.is_object() || owner.is_array() {
        Some(Destination { channel: text(&owner["channel"]), chat: text(&owner["chat"]), thread: text(&owner["thread"]) })
    } else {
        from_env.as_ref().map(|_| Destination::default())
    };
    DeliverySettings {
        adapter: configured.or(from_env),
        owner,
        quiet_hours: parse_quiet_hours(&value["quietHours"]),
        agent_jobs: if value["agentJobs"] == "auto" { "auto" } else { "ask" },
        digest: digest_of(&value["digest"]),
    }
}

/// The wall-clock minute and day of `at` in `tz` (the device's when none is set).
pub fn local_clock(at: i64, tz: Option<&str>, device_zone: &str) -> Result<(u32, String), String> {
    let name = tz.unwrap_or(device_zone);
    let zone = Zone::parse(name).ok_or_else(|| format!("Invalid time zone specified: {name}"))?;
    let wall = zone.wall(at).ok_or("Invalid time value")?;
    Ok((wall.hour * 60 + wall.minute, wall.day_text()))
}

/// The window may cross midnight.
pub fn is_quiet_now(quiet: Option<&QuietHours>, at: i64, device_zone: &str) -> Result<bool, String> {
    let Some(quiet) = quiet else { return Ok(false) };
    let (Some(from), Some(to)) = (clock_minutes(&quiet.from), clock_minutes(&quiet.to)) else { return Ok(false) };
    if from == to {
        return Ok(false);
    }
    let (minute, _) = local_clock(at, quiet.tz.as_deref(), device_zone)?;
    Ok(if from < to { minute >= from && minute < to } else { minute >= from || minute < to })
}
