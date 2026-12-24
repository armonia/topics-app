//! The CLI's "usage limit is spent" message, read into the instant the plan
//! opens again (`providers/claude/usage-limit.ts`).

use std::str::FromStr;
use std::sync::LazyLock;

use chrono::{Datelike, NaiveDate, Offset, TimeZone};
use chrono_tz::Tz;
use regex::Regex;
use serde::Serialize;

use super::js::trim;

// Matched on the ASCII-lowercased message: the `/i` of a JavaScript pattern
// folds ASCII only, and the byte offsets stay those of the original.
static LIMIT_MARKER: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new("you[^\n\r\u{2028}\u{2029}]ve hit your (?:[a-z0-9-]+ ){0,3}limit").ok());
static RESETS_AT: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"resets\s+(?:([a-z]+)\s+([0-9]{1,2})(?:st|nd|rd|th)?,?\s+)?(?:at\s+)?([0-9]{1,2})(?::([0-9]{2}))?\s*([ap]m)\s*(?:\(([^)]*)\))?").ok()
});
const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/// The hold when the message names no instant we can read.
const FALLBACK_MS: i64 = 30 * 60_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUsageLimit {
    pub until_ms: i64,
    pub reason: &'static str,
}

/// `Date.UTC`, fields allowed to overflow into the next unit. `month0` is 0-11.
fn utc_ms(year: i64, month0: i64, day: i64, hour: i64, minute: i64) -> Option<i64> {
    let first = NaiveDate::from_ymd_opt(i32::try_from(year).ok()?, u32::try_from(month0).ok()? + 1, 1)?;
    let days = first.signed_duration_since(NaiveDate::from_ymd_opt(1970, 1, 1)?).num_days() + day - 1;
    Some(((days * 24 + hour) * 60 + minute) * 60_000)
}

/// Offset of `zone` from UTC at `at_ms`; `None` when the zone is unknown.
fn zone_offset_ms(zone: &str, at_ms: i64) -> Option<i64> {
    // `Intl` also takes a fixed offset as a zone name.
    if let Some(sign) = zone.chars().next().filter(|c| matches!(c, '+' | '-')) {
        let digits = zone[1..].replace(':', "");
        if !matches!(digits.len(), 2 | 4) || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let hours: i64 = digits[..2].parse().ok()?;
        let minutes: i64 = digits.get(2..).filter(|m| !m.is_empty()).map_or(Some(0), |m| m.parse().ok())?;
        let offset = (hours * 60 + minutes) * 60_000;
        return (hours < 24 && minutes < 60).then_some(if sign == '-' { -offset } else { offset });
    }
    let tz = Tz::from_str_insensitive(zone).ok().or_else(|| Tz::from_str(zone).ok())?;
    let utc = chrono::DateTime::from_timestamp(at_ms.div_euclid(1000), 0)?.naive_utc();
    Some(i64::from(tz.offset_from_utc_datetime(&utc).fix().local_minus_utc()) * 1000)
}

/// The instant at which the zone's wall clock reads the fields.
fn zoned_instant(zone: &str, year: i64, month0: i64, day: i64, hour: i64, minute: i64) -> Option<i64> {
    let naive = utc_ms(year, month0, day, hour, minute)?;
    let first = zone_offset_ms(zone, naive)?;
    let second = zone_offset_ms(zone, naive - first).unwrap_or(first);
    Some(naive - second)
}

/// The hold a message asks for, or `None` when it is not the usage-limit wall.
pub fn parse_claude_usage_limit(message: &str, now_ms: i64) -> Option<ClaudeUsageLimit> {
    let lower = message.to_ascii_lowercase();
    if !LIMIT_MARKER.as_ref()?.is_match(&lower) {
        return None;
    }
    let limit = |until_ms| ClaudeUsageLimit { until_ms, reason: "Claude plan usage limit reached" };
    let until = reset_instant(message, &lower, now_ms).filter(|u| *u > now_ms);
    Some(limit(until.unwrap_or(now_ms + FALLBACK_MS)))
}

fn reset_instant(message: &str, lower: &str, now_ms: i64) -> Option<i64> {
    let found = RESETS_AT.as_ref()?.captures(lower)?;
    let group = |i| found.get(i).map(|m| m.as_str());
    let zone = found.get(6).and_then(|m| message.get(m.range())).map(trim).filter(|z| !z.is_empty()).unwrap_or("UTC");
    let hour = group(3)?.parse::<i64>().ok()? % 12 + if group(5)? == "pm" { 12 } else { 0 };
    let minutes = group(4).map_or(Some(0), |m| m.parse::<i64>().ok())?;
    let local = chrono::DateTime::from_timestamp_millis(now_ms + zone_offset_ms(zone, now_ms).unwrap_or(0))?.naive_utc();
    let year = i64::from(local.year());
    let next = |until: Option<i64>, later: Option<i64>| match until {
        Some(u) if u <= now_ms => later,
        other => other,
    };
    match group(1) {
        Some(name) => {
            let prefix = name.get(..3).unwrap_or(name);
            let month = MONTHS.iter().position(|m| *m == prefix)? as i64;
            let day = group(2)?.parse::<i64>().ok()?;
            let at = |y| zoned_instant(zone, y, month, day, hour, minutes);
            next(at(year), at(year + 1))
        }
        None => {
            let at = |day: u32| zoned_instant(zone, year, i64::from(local.month0()), i64::from(day), hour, minutes);
            next(at(local.day()), at(local.day() + 1))
        }
    }
}
