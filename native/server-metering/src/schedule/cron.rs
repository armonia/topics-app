//! `shared/schedule.ts`: a five-field cron parser plus `every` and `at`.

use std::collections::{BTreeSet, HashSet};

use chrono::{Datelike, NaiveDate};
use serde_json::Value;

use crate::schedule::api::{JobSchedule, ScheduleError};
use crate::schedule::time::{date_utc, iso, js_trim, parse_date, Wall, Zone};

pub const LOCAL_TIME_ZONE: &str = "local";
/// First run of a new `every` job: creation + min(N, this).
pub const EVERY_FIRST_RUN_CAP_MINUTES: f64 = 5.0;

/// Turns `local` into a zone name, now.
pub type Resolve<'a> = &'a dyn Fn() -> String;

fn error(message: &str) -> ScheduleError {
    ScheduleError(message.into())
}

pub fn is_local_zone(tz: &str) -> bool {
    js_trim(tz).to_lowercase() == LOCAL_TIME_ZONE
}

pub fn resolve_zone(tz: &str, local: Resolve) -> String {
    if is_local_zone(tz) {
        local()
    } else {
        tz.to_string()
    }
}

/// The zone to save next to `next_run_at`: only a `local` cron has one.
pub fn zone_used_by(schedule: &JobSchedule, local: Resolve) -> Option<String> {
    match schedule {
        JobSchedule::Cron { tz, .. } if is_local_zone(tz) => Some(local()),
        _ => None,
    }
}

const FIELDS: [(u32, u32); 5] = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];

fn digits(text: &str) -> Option<u64> {
    (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().unwrap_or(u64::MAX))
}

fn fields_of(expression: &str) -> Vec<&str> {
    js_trim(expression).split(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}').filter(|p| !p.is_empty()).collect()
}

fn parse_cron(expression: &str) -> Result<Vec<BTreeSet<u32>>, ScheduleError> {
    let parts = fields_of(expression);
    if parts.len() != 5 {
        return Err(error("A cron rule needs five fields."));
    }
    parts
        .iter()
        .zip(FIELDS)
        .enumerate()
        .map(|(index, (part, (min, max)))| {
            let mut values = BTreeSet::new();
            for term in part.split(',') {
                let mut split = term.split('/');
                let range = split.next().unwrap_or("");
                let step_text = split.next().filter(|s| !s.is_empty());
                if term.split('/').count() > 2 || step_text.is_some_and(|s| digits(s).is_none()) {
                    return Err(error("Invalid cron field."));
                }
                let step = step_text.and_then(digits).unwrap_or(1);
                if step < 1 {
                    return Err(error("The cron step must be positive."));
                }
                let (start, end) = if range == "*" {
                    (u64::from(min), u64::from(max))
                } else if let Some(value) = digits(range) {
                    (value, if term.contains('/') { u64::from(max) } else { value })
                } else {
                    let pair = range.split_once('-').and_then(|(a, b)| Some((digits(a)?, digits(b)?)));
                    pair.ok_or_else(|| error("Invalid cron field."))?
                };
                if start < u64::from(min) || end > u64::from(max) || start > end {
                    return Err(error("Cron value out of range."));
                }
                let mut value = start;
                while value <= end {
                    values.insert(value as u32);
                    value = value.saturating_add(step);
                }
            }
            if index == 4 && values.contains(&7) {
                values.insert(0);
            }
            if values.is_empty() {
                return Err(error("Empty cron field."));
            }
            Ok(values)
        })
        .collect()
}

/// First minute strictly after `after` that matches the rule in `time_zone`.
pub fn next_cron_occurrence(expression: &str, time_zone: &str, after: i64, local: Resolve) -> Result<i64, ScheduleError> {
    let parsed = parse_cron(expression)?;
    let bad = || error("Invalid time zone or cron rule.");
    let zone = Zone::parse(&resolve_zone(time_zone, local)).ok_or_else(bad)?;
    let start = zone.wall(after).ok_or_else(bad)?;
    let mut date = NaiveDate::from_ymd_opt(start.year, start.month, start.day).and_then(|d| d.pred_opt()).ok_or_else(bad)?;
    let fields = fields_of(expression);
    let (any_day, any_weekday) = (fields[2] == "*", fields[4] == "*");
    let (minutes, hours, days, months, weekdays) = (&parsed[0], &parsed[1], &parsed[2], &parsed[3], &parsed[4]);
    for _ in 0..=(8 * 366 + 3) {
        let current = date;
        date = date.succ_opt().ok_or_else(bad)?;
        let (year, month, day) = (current.year(), current.month(), current.day());
        if !months.contains(&month) {
            continue;
        }
        let date_matches = days.contains(&day);
        let weekday_matches = weekdays.contains(&current.weekday().num_days_from_sunday());
        let matches = if any_day { weekday_matches } else if any_weekday { date_matches } else { date_matches || weekday_matches };
        if !matches {
            continue;
        }

        // Sample nearby offsets to handle DST transitions without scanning every minute.
        let wall_noon = date_utc(year, month, day, 12, 0).ok_or_else(bad)?;
        let mut offsets = HashSet::new();
        for delta in (-36..=36).step_by(6) {
            let sample = wall_noon + i64::from(delta) * 3_600_000;
            let seen = zone.wall(sample).ok_or_else(bad)?;
            let as_utc = date_utc(seen.year, seen.month, seen.day, seen.hour, seen.minute).ok_or_else(bad)?;
            offsets.insert(as_utc - sample.div_euclid(60_000) * 60_000);
        }

        let mut first: Option<i64> = None;
        for &hour in hours {
            for &minute in minutes {
                let wanted = Wall { year, month, day, hour, minute };
                let as_utc = date_utc(year, month, day, hour, minute).ok_or_else(bad)?;
                for offset in &offsets {
                    let timestamp = as_utc - offset;
                    if timestamp <= after || first.is_some_and(|f| timestamp >= f) {
                        continue;
                    }
                    if zone.wall(timestamp) == Some(wanted) {
                        first = Some(timestamp);
                    }
                }
            }
        }
        if let Some(found) = first {
            return Ok(found);
        }
    }
    Err(error("The rule has no run in the next eight years."))
}

/// True on the second pass over a wall time that happens twice.
pub fn is_repeated_wall_time(time_zone: &str, instant: i64, local: Resolve) -> Result<bool, ScheduleError> {
    let zone = Zone::parse(&resolve_zone(time_zone, local)).ok_or_else(|| error("Invalid time zone specified"))?;
    let here = zone.wall(instant);
    Ok([30, 60].iter().any(|minutes| zone.wall(instant - minutes * 60_000) == here))
}

pub struct ValidateOptions<'a> {
    pub now: i64,
    pub reject_past: bool,
    pub require_zone: bool,
    pub local: Resolve<'a>,
}

/// Fails when the schedule cannot run; an `at` in the past only when `reject_past`.
pub fn validate_schedule(value: &Value, options: &ValidateOptions) -> Result<JobSchedule, ScheduleError> {
    if !(value.is_object() || value.is_array()) {
        return Err(error("Schedule missing."));
    }
    match value["kind"].as_str() {
        Some("cron") => {
            let expr = value["expr"].as_str().ok_or_else(|| error("The cron rule is required."))?;
            let tz = match value.get("tz") {
                None => None,
                Some(Value::String(tz)) => Some(tz.as_str()),
                Some(_) => return Err(error("Invalid time zone.")),
            };
            if options.require_zone && tz.is_none_or(str::is_empty) {
                return Err(error("Invalid time zone."));
            }
            // No zone given means "follows the user": stored as `local`.
            let given = tz.map(js_trim).filter(|t| !t.is_empty() && !is_local_zone(t));
            let tz = given.unwrap_or(LOCAL_TIME_ZONE).to_string();
            let expr = js_trim(expr).to_string();
            next_cron_occurrence(&expr, &tz, options.now, options.local)?;
            Ok(JobSchedule::Cron { expr, tz })
        }
        Some("every") => {
            let minutes = value["minutes"].as_f64().filter(|m| m.fract() == 0.0 && *m >= 1.0);
            minutes.map(|minutes| JobSchedule::Every { minutes }).ok_or_else(|| error("minutes must be a whole number above 0"))
        }
        Some("at") => {
            let parsed = value["at"].as_str().and_then(|at| parse_date(at, &(options.local)()));
            let parsed = parsed.ok_or_else(|| error("at must be a date and time"))?;
            if options.reject_past && parsed <= options.now {
                return Err(error("An `at` time in the past cannot be created."));
            }
            Ok(JobSchedule::At { at: iso(parsed).map_err(ScheduleError)? })
        }
        _ => Err(error("Unknown schedule kind.")),
    }
}

fn after_minutes(from: i64, minutes: f64) -> i64 {
    // Out of the range of `Date` it stays out of range: writing it then fails, as in JavaScript.
    (from as f64 + minutes * 60_000.0) as i64
}

/// The occurrence after `after`; a spent `at` has none.
pub fn next_occurrence(schedule: &JobSchedule, after: i64, local: Resolve) -> Result<Option<i64>, ScheduleError> {
    Ok(match schedule {
        JobSchedule::Cron { expr, tz } => Some(next_cron_occurrence(expr, tz, after, local)?),
        JobSchedule::Every { minutes } => Some(after_minutes(after, *minutes)),
        JobSchedule::At { at } => parse_date(at, &local()).filter(|at| *at > after),
    })
}

/// When a brand new job first runs.
pub fn first_occurrence(schedule: &JobSchedule, now: i64, local: Resolve) -> Result<Option<i64>, ScheduleError> {
    match schedule {
        JobSchedule::Every { minutes } => Ok(Some(after_minutes(now, minutes.min(EVERY_FIRST_RUN_CAP_MINUTES)))),
        other => next_occurrence(other, now, local),
    }
}
