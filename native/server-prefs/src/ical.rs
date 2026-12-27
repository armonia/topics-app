//! iCalendar, read for what is on in a window of a few days: the port of
//! `server/services/ical.ts`, its limits and choices included. A recurring event
//! repeats on the wall clock of its own zone.

use std::collections::HashMap;
use std::sync::OnceLock;

use chrono_tz::Tz;
use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed};
use regex::Regex;

use crate::{js, zone};

#[derive(Clone, Debug, PartialEq)]
enum Zone {
    /// The clock of whoever reads: a floating time, or an all-day date.
    Floating,
    Utc,
    Named(String),
}

#[derive(Clone, Debug)]
pub struct IcsDate {
    pub ms: i64,
    pub date_only: bool,
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    zone: Zone,
}

#[derive(Clone, Debug)]
pub struct Event {
    pub uid: String,
    pub summary: String,
    pub start: IcsDate,
    pub end_ms: i64,
    pub location: Option<String>,
    description: Option<String>,
    url: Option<String>,
    conference: Option<String>,
    rrule: Option<String>,
    exdates: Vec<i64>,
    recurrence_id: Option<i64>,
    cancelled: bool,
}

pub struct Calendar {
    pub name: Option<String>,
    events: Vec<Event>,
}

pub struct Occurrence<'a> {
    pub event: &'a Event,
    pub start: i64,
    pub end: i64,
}

/// Wall-clock fields to an instant. `device` is the zone of the reader.
fn instant_of(date: &IcsDate, device: Tz) -> i64 {
    let naive = js::date_utc(date.year, date.month, date.day, date.hour, date.minute, date.second);
    match &date.zone {
        Zone::Floating => zone::wall_to_ms(js::date_utc(date.year, date.month, date.day, date.hour, date.minute, 0), device) + date.second * 1000,
        Zone::Utc => naive,
        Zone::Named(name) => {
            // A name nobody knows is read on the reader's own clock.
            let tz = Tz::from_str_insensitive(name).unwrap_or(device);
            // Two passes: the offset must be the one in force at the resulting instant.
            let guess = naive - zone::offset_ms(naive, tz);
            naive - zone::offset_ms(guess, tz)
        }
    }
}

/// Content lines, with the folding undone.
fn unfold(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in text.split("\r\n").flat_map(|chunk| chunk.split(['\n', '\r'])) {
        match out.last_mut() {
            Some(last) if raw.starts_with(' ') || raw.starts_with('\t') => last.push_str(&raw[1..]),
            _ => out.push(raw.to_string()),
        }
    }
    out
}

fn decode_text(value: &str) -> String {
    value.replace("\\n", "\n").replace("\\N", "\n").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\")
}

struct Line {
    name: String,
    params: HashMap<String, String>,
    value: String,
}

fn parse_line(line: &str) -> Option<Line> {
    // The first colon outside a quoted parameter value.
    let mut quoted = false;
    let colon = line.char_indices().find_map(|(i, c)| {
        if c == '"' {
            quoted = !quoted;
        }
        (c == ':' && !quoted).then_some(i)
    })?;
    let mut pieces = line[..colon].split(';');
    let name = pieces.next().unwrap_or("").to_uppercase();
    if name.is_empty() {
        return None;
    }
    let params = pieces
        .filter_map(|piece| {
            let (key, value) = piece.split_once('=')?;
            let value = value.strip_prefix('"').unwrap_or(value);
            Some((key.to_uppercase(), value.strip_suffix('"').unwrap_or(value).to_string()))
        })
        .collect();
    Some(Line { name, params, value: line[colon + 1..].to_string() })
}

fn date_time() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^([0-9]{4})([0-9]{2})([0-9]{2})(?:T([0-9]{2})([0-9]{2})([0-9]{2})(Z)?)?$").expect("a constant pattern"))
}

fn parse_date(value: &str, params: &HashMap<String, String>, device: Tz) -> Option<IcsDate> {
    let m = date_time().captures(js::trim(value))?;
    let number = |i: usize| m.get(i).and_then(|g| g.as_str().parse::<i64>().ok()).unwrap_or(0);
    let date_only = params.get("VALUE").is_some_and(|v| v == "DATE") || m.get(4).is_none();
    let zone = if date_only {
        Zone::Floating
    } else if m.get(7).is_some() {
        Zone::Utc
    } else {
        params.get("TZID").map_or(Zone::Floating, |name| Zone::Named(name.clone()))
    };
    let mut date = IcsDate { ms: 0, date_only, year: number(1), month: number(2), day: number(3), hour: number(4), minute: number(5), second: number(6), zone };
    date.ms = instant_of(&date, device);
    Some(date)
}

/// Durations as calendars write them (`PT30M`, `P1D`, `-PT15M`).
fn parse_duration(value: &str) -> Option<i64> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^(-)?P(?:([0-9]+)W)?(?:([0-9]+)D)?(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9]+)S)?)?$").expect("a constant pattern")
    });
    let m = re.captures(js::trim(value))?;
    let part = |i: usize, unit: i64| m.get(i).and_then(|g| g.as_str().parse::<i64>().ok()).unwrap_or(0).saturating_mul(unit);
    let ms = [(2, 604_800_000), (3, 86_400_000), (4, 3_600_000), (5, 60_000), (6, 1000)].iter().fold(0i64, |sum, (i, unit)| sum.saturating_add(part(*i, *unit)));
    Some(if m.get(1).is_some() { -ms } else { ms })
}

#[derive(Default)]
struct Draft {
    uid: Option<String>,
    summary: Option<String>,
    start: Option<IcsDate>,
    end_ms: Option<i64>,
    location: Option<String>,
    description: Option<String>,
    url: Option<String>,
    conference: Option<String>,
    rrule: Option<String>,
    exdates: Vec<i64>,
    recurrence_id: Option<i64>,
    cancelled: bool,
}

fn apply(draft: &mut Draft, line: Line, device: Tz) {
    let text = || Some(js::trim(&decode_text(&line.value)).to_string()).filter(|s| !s.is_empty());
    let raw = js::trim(&line.value).to_string();
    let filled = || Some(raw.clone()).filter(|s| !s.is_empty());
    let date = || parse_date(&line.value, &line.params, device);
    match line.name.as_str() {
        "UID" => draft.uid = Some(raw.clone()),
        "SUMMARY" => draft.summary = Some(js::trim(&decode_text(&line.value)).to_string()),
        "LOCATION" => draft.location = text(),
        "DESCRIPTION" => draft.description = text(),
        "URL" => draft.url = filled(),
        "X-GOOGLE-CONFERENCE" => draft.conference = filled(),
        "RRULE" => draft.rrule = Some(raw.clone()),
        "STATUS" => draft.cancelled = raw.to_uppercase() == "CANCELLED",
        "DTSTART" => draft.start = date().or(draft.start.take()),
        "DTEND" => draft.end_ms = date().map(|d| d.ms).or(draft.end_ms),
        "DURATION" => {
            if let (Some(ms), Some(start)) = (parse_duration(&line.value), &draft.start) {
                draft.end_ms = Some(start.ms.saturating_add(ms));
            }
        }
        "RECURRENCE-ID" => draft.recurrence_id = date().map(|d| d.ms).or(draft.recurrence_id),
        "EXDATE" => draft.exdates.extend(line.value.split(',').filter_map(|piece| parse_date(piece, &line.params, device)).map(|d| d.ms)),
        _ => {}
    }
}

fn finish(draft: Draft) -> Option<Event> {
    let start = draft.start?;
    // No end at all: an all-day event lasts the day, a timed one an hour.
    let end_ms = draft.end_ms.unwrap_or(start.ms + if start.date_only { 86_400_000 } else { 3_600_000 });
    Some(Event {
        uid: draft.uid.unwrap_or_else(|| format!("{}-{}", start.ms, draft.summary.as_deref().unwrap_or(""))),
        summary: draft.summary.unwrap_or_default(),
        start,
        end_ms,
        location: draft.location,
        description: draft.description,
        url: draft.url,
        conference: draft.conference,
        rrule: draft.rrule,
        exdates: draft.exdates,
        recurrence_id: draft.recurrence_id,
        cancelled: draft.cancelled,
    })
}

/// The feed as events. What is not a VEVENT is skipped, VTIMEZONE included: the
/// zone name is enough.
pub fn parse(text: &str, device: Tz) -> Calendar {
    let mut events = Vec::new();
    let mut name = None;
    let mut draft = Draft::default();
    let mut in_event = false;
    for raw in unfold(text) {
        let Some(line) = parse_line(&raw) else { continue };
        if line.name == "BEGIN" && line.value == "VEVENT" {
            in_event = true;
            draft = Draft::default();
        } else if line.name == "END" && line.value == "VEVENT" {
            in_event = false;
            events.extend(finish(std::mem::take(&mut draft)));
        } else if in_event {
            apply(&mut draft, line, device);
        } else if line.name == "X-WR-CALNAME" {
            name = Some(js::trim(&decode_text(&line.value)).to_string()).filter(|s| !s.is_empty());
        }
    }
    Calendar { name, events }
}

#[derive(PartialEq)]
enum Frequency {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

struct Rule {
    frequency: Frequency,
    interval: i64,
    count: Option<f64>,
    until: Option<i64>,
    by_day: Vec<(i64, Option<i64>)>,
    by_month_day: Vec<i64>,
}

const WEEKDAYS: [&str; 7] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

fn parse_rule(rrule: &str, device: Tz) -> Option<Rule> {
    let parts: HashMap<String, &str> = rrule.split(';').filter_map(|p| p.split_once('=')).filter(|p| !p.0.is_empty()).map(|(k, v)| (k.to_uppercase(), v)).collect();
    let frequency = match parts.get("FREQ")?.to_uppercase().as_str() {
        "DAILY" => Frequency::Daily,
        "WEEKLY" => Frequency::Weekly,
        "MONTHLY" => Frequency::Monthly,
        "YEARLY" => Frequency::Yearly,
        _ => return None,
    };
    let interval = js::to_number(parts.get("INTERVAL").copied().unwrap_or("1"));
    let interval = if interval.is_nan() || interval == 0.0 { 1.0 } else { interval };
    let list = |key: &str| parts.get(key).copied().unwrap_or("").split(',').map(|t| js::trim(t).to_string()).collect::<Vec<_>>();
    let by_day = list("BYDAY")
        .iter()
        .filter_map(|token| {
            let token = token.to_uppercase();
            let split = token.len().checked_sub(2).filter(|i| token.is_char_boundary(*i))?;
            let (nth, name) = token.split_at(split);
            let digits = nth.strip_prefix('-').unwrap_or(nth);
            if !nth.is_empty() && (digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit())) {
                return None;
            }
            let day = WEEKDAYS.iter().position(|w| *w == name)? as i64;
            Some((day, nth.parse().ok()))
        })
        .collect();
    let by_month_day = list("BYMONTHDAY").iter().map(|v| js::to_number(v)).filter(|v| v.fract() == 0.0 && *v != 0.0 && v.abs() < 1e6).map(|v| v as i64).collect();
    Some(Rule {
        frequency,
        // A step longer than this leaves every window anyway.
        interval: interval.clamp(1.0, 1e6) as i64,
        count: parts.get("COUNT").filter(|c| !c.is_empty()).map(|c| js::to_number(c)),
        until: parts.get("UNTIL").filter(|u| !u.is_empty()).and_then(|u| parse_date(u, &HashMap::new(), device)).map(|d| d.ms),
        by_day,
        by_month_day,
    })
}

/// A hard stop on the walk: a malformed rule costs a bounded amount of work.
const MAX_STEPS: usize = 20_000;
/// Past this year no window reaches, and the arithmetic stays far from its limits.
const LAST_YEAR: i64 = 300_000;

fn days_in_month(year: i64, month: i64) -> i64 {
    let next = if month == 12 { js::days_from_civil(year + 1, 1, 1) } else { js::days_from_civil(year, month + 1, 1) };
    next - js::days_from_civil(year, month, 1)
}

fn add_days(date: &IcsDate, days: i64) -> IcsDate {
    let (year, month, day) = js::civil_from_days(js::days_from_civil(date.year, date.month, 1) + date.day - 1 + days);
    IcsDate { year, month, day, ..date.clone() }
}

/// A day the month does not have becomes -1: there is no such occurrence.
fn add_months(date: &IcsDate, months: i64) -> IcsDate {
    let total = date.year * 12 + date.month - 1 + months;
    let (year, month) = (total.div_euclid(12), total.rem_euclid(12) + 1);
    let day = if date.day > days_in_month(year, month) { -1 } else { date.day };
    IcsDate { year, month, day, ..date.clone() }
}

fn weekday(date: &IcsDate, day: i64) -> i64 {
    (js::days_from_civil(date.year, date.month, 1) + day - 1 + 4).rem_euclid(7)
}

fn days_matching(anchor: &IcsDate, rule: &Rule) -> Vec<i64> {
    let in_month = days_in_month(anchor.year, anchor.month);
    let mut days: Vec<i64> = rule.by_month_day.iter().map(|w| if *w > 0 { *w } else { in_month + w + 1 }).filter(|d| (1..=in_month).contains(d)).collect();
    for (wanted, nth) in &rule.by_day {
        let matching: Vec<i64> = (1..=in_month).filter(|d| weekday(anchor, *d) == *wanted).collect();
        match nth {
            None => days.extend(matching),
            Some(nth) => {
                let at = if *nth > 0 { nth - 1 } else { matching.len() as i64 + nth };
                // `-0` is nobody's place.
                if *nth != 0 {
                    days.extend(usize::try_from(at).ok().and_then(|i| matching.get(i)));
                }
            }
        }
    }
    days.sort_unstable();
    days.dedup();
    days
}

/// The starts of one series from DTSTART, walking from the beginning: COUNT is
/// defined on the whole series.
fn starts(event: &Event, window_end: i64, device: Tz) -> Vec<i64> {
    let Some(rule) = event.rrule.as_deref().and_then(|r| parse_rule(r, device)) else {
        return vec![event.start.ms];
    };
    let mut out = Vec::new();
    let mut emitted = 0u32;
    let mut cursor = event.start.clone();
    // `false`: the walk is over.
    let mut emit = |fields: &IcsDate, out: &mut Vec<i64>| {
        if fields.day < 1 || fields.day > days_in_month(fields.year, fields.month) {
            return true;
        }
        let ms = instant_of(fields, device);
        if ms < event.start.ms {
            return true;
        }
        if rule.until.is_some_and(|until| ms > until) {
            return false;
        }
        emitted += 1;
        if rule.count.is_some_and(|count| f64::from(emitted) > count) {
            return false;
        }
        out.push(ms);
        ms <= window_end
    };
    'walk: for _ in 0..MAX_STEPS {
        if cursor.year > LAST_YEAR {
            break;
        }
        match rule.frequency {
            Frequency::Daily => {
                if !emit(&cursor, &mut out) {
                    break;
                }
                cursor = add_days(&cursor, rule.interval);
            }
            Frequency::Weekly => {
                let today = weekday(&cursor, cursor.day);
                let mut wanted: Vec<i64> = if rule.by_day.is_empty() { vec![today] } else { rule.by_day.iter().map(|d| d.0).collect() };
                wanted.sort_unstable();
                let week = add_days(&cursor, -today);
                for day in wanted {
                    if !emit(&add_days(&week, day), &mut out) {
                        break 'walk;
                    }
                }
                cursor = add_days(&cursor, 7 * rule.interval);
            }
            Frequency::Monthly => {
                let days = if rule.by_day.is_empty() && rule.by_month_day.is_empty() { vec![event.start.day] } else { days_matching(&cursor, &rule) };
                for day in days {
                    if !emit(&IcsDate { day, ..cursor.clone() }, &mut out) {
                        break 'walk;
                    }
                }
                cursor = add_months(&IcsDate { day: event.start.day, ..cursor.clone() }, rule.interval);
            }
            Frequency::Yearly => {
                if !emit(&cursor, &mut out) {
                    break;
                }
                cursor = add_months(&cursor, 12 * rule.interval);
            }
        }
    }
    out
}

fn collator() -> Option<&'static CollatorBorrowed<'static>> {
    static ROOT: OnceLock<Option<CollatorBorrowed<'static>>> = OnceLock::new();
    ROOT.get_or_init(|| Collator::try_new(Default::default(), CollatorOptions::default()).ok()).as_ref()
}

impl Calendar {
    /// Every occurrence overlapping `[from, to)`, by start and then title.
    pub fn occurrences(&self, from: i64, to: i64, device: Tz) -> Vec<Occurrence<'_>> {
        // An override replaces the instance its RECURRENCE-ID names.
        let overrides: HashMap<(&str, i64), &Event> = self.events.iter().filter_map(|e| e.recurrence_id.map(|at| ((e.uid.as_str(), at), e))).collect();
        let mut out = Vec::new();
        for event in self.events.iter().filter(|e| e.recurrence_id.is_none()) {
            let duration = event.end_ms.saturating_sub(event.start.ms).max(0);
            for start in starts(event, to, device) {
                if event.exdates.contains(&start) {
                    continue;
                }
                let replaced = overrides.get(&(event.uid.as_str(), start)).copied();
                let instance = replaced.unwrap_or(event);
                if instance.cancelled {
                    continue;
                }
                let real_start = replaced.map_or(start, |o| o.start.ms);
                let real_end = replaced.map_or(start.saturating_add(duration), |o| o.end_ms);
                if real_end <= from || real_start >= to {
                    continue;
                }
                out.push(Occurrence { event: instance, start: real_start, end: real_end });
            }
        }
        out.sort_by(|a, b| {
            a.start.cmp(&b.start).then_with(|| match collator() {
                Some(c) => c.compare(&a.event.summary, &b.event.summary),
                None => a.event.summary.cmp(&b.event.summary),
            })
        });
        out
    }
}

/// The video call to join, where the vendors put it.
pub fn meeting_url(event: &Event) -> Option<String> {
    if event.conference.is_some() {
        return event.conference.clone();
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r#"(?i-u:https?://)[^\s<>"]*(?i-u:meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|whereby\.com|meet\.jit\.si)[^\s<>"]*"#).expect("a constant pattern")
    });
    [&event.location, &event.url, &event.description].into_iter().flatten().find_map(|field| re.find(field).map(|m| m.as_str().to_string()))
}
