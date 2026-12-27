//! `lib/saving-phase.ts`: the saving phase read from the usage hub's budgets
//! file. Fail open everywhere: an unusable file means no brake.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Serialize;
use serde_json::Value;

pub const CONFIRM_WORDS: [&str; 5] = ["procedi", "si", "sì", "ok", "vai"];
/// `bassa` is what the hub writes; `low` its English twin.
const LOW_LEVELS: [&str; 2] = ["bassa", "low"];
/// The key of the hub's file that holds the phase.
const PHASE_KEY: &str = "risparmio"; // allow-non-english: key of the shared budgets.json file

pub fn budgets_file(override_path: Option<&str>, home: &Path) -> PathBuf {
    match override_path.filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => home.join(".config/claude-usage-hub/budgets.json"),
    }
}

/// Parsed only when mtime or size change.
#[derive(Default)]
pub struct Budgets {
    cache: Mutex<Option<(PathBuf, SystemTime, u64, Option<Value>)>>,
}

impl Budgets {
    pub fn read(&self, file: &Path) -> Option<Value> {
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        let Ok(meta) = std::fs::metadata(file) else {
            *cache = None;
            return None;
        };
        let stamp = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if let Some((f, m, size, doc)) = cache.as_ref() {
            if f == file && *m == stamp && *size == meta.len() {
                return doc.clone();
            }
        }
        let doc = std::fs::read(file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).filter(Value::is_object);
        *cache = Some((file.to_owned(), stamp, meta.len(), doc.clone()));
        doc
    }
}

fn number(s: &str, len: usize) -> Option<i64> {
    (s.len() == len && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok())?
}

/// `Date.parse` for the ISO 8601 forms (`YYYY-MM-DD[THH:MM[:SS[.f]]][Z|±HH:MM]`).
/// A date alone is UTC, a date with a time and no zone is local time. The looser
/// forms JavaScript also reads ("December 3, 2026") give `None`: no brake.
pub fn parse_iso(text: &str) -> Option<i64> {
    if !text.is_ascii() {
        return None;
    }
    let (date, time) = match text.find(['T', ' ']) {
        Some(i) => (&text[..i], Some(&text[i + 1..])),
        None => (text, None),
    };
    let mut parts = date.split('-');
    let year = number(parts.next()?, 4)?;
    let month = parts.next().map_or(Some(1), |p| number(p, 2))?;
    let day = parts.next().map_or(Some(1), |p| number(p, 2))?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (mut hour, mut minute, mut second, mut milli, mut offset) = (0, 0, 0, 0, Some(0));
    if let Some(time) = time {
        let zone = time.find(['Z', '+', '-']).unwrap_or(time.len());
        let (clock, zone) = time.split_at(zone);
        let (clock, fraction) = clock.split_once('.').unwrap_or((clock, ""));
        let mut c = clock.split(':');
        hour = number(c.next()?, 2)?;
        minute = number(c.next()?, 2)?;
        second = c.next().map_or(Some(0), |s| number(s, 2))?;
        if !fraction.bytes().all(|b| b.is_ascii_digit()) || c.next().is_some() {
            return None;
        }
        milli = format!("{fraction:0<3}")[..3].parse().ok()?;
        if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute, second, milli) != (0, 0, 0)) {
            return None;
        }
        offset = match zone {
            "" => None,
            "Z" => Some(0),
            _ => {
                let (sign, rest) = zone.split_at(1);
                let (h, m) = rest.split_once(':').unwrap_or_else(|| rest.split_at(rest.len().min(2)));
                let total = number(h, 2)? * 60 + number(m, 2)?;
                Some(if sign == "-" { -total } else { total })
            }
        };
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let ms = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + milli;
    Some(match offset {
        Some(minutes) => ms - minutes * 60_000,
        None => ms - local_offset_ms(ms),
    })
}

#[cfg(unix)]
fn local_offset_ms(ms: i64) -> i64 {
    // The offset in force at that instant, read as if it were UTC: exact but for
    // the hours around a clock change.
    let secs = ms.div_euclid(1000) as libc::time_t;
    // SAFETY: `localtime_r` writes only into `out`, which is a plain struct of integers and a pointer.
    unsafe {
        let mut out: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&secs, &mut out).is_null() {
            return 0;
        }
        out.tm_gmtoff as i64 * 1000
    }
}

#[cfg(not(unix))]
fn local_offset_ms(_ms: i64) -> i64 {
    0
}

/// The end of the phase while it is on.
pub fn saving_until(doc: Option<&Value>, now: i64) -> Option<i64> {
    let until = doc?.get(PHASE_KEY)?.get("until")?.as_str()?;
    parse_iso(until).filter(|u| now < *u)
}

/// Project folders are named after the cwd with `/`, `\` and `.` replaced by `-`.
pub fn sanitize_folder(folder: &str) -> String {
    folder.replace(['\\', '/', '.'], "-")
}

/// The first project whose `match` is a substring of the folder.
pub fn match_project<'a>(folder: Option<&str>, doc: Option<&'a Value>) -> Option<(&'a str, &'a Value)> {
    let dir = sanitize_folder(folder.filter(|f| !f.is_empty())?);
    doc?.get("projects")?.as_object()?.iter().find_map(|(name, entry)| {
        let hit = entry.get("match")?.as_array()?.iter().filter_map(Value::as_str).any(|x| !x.is_empty() && dir.contains(x));
        hit.then_some((name.as_str(), entry))
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Verdict {
    pub until: i64,
    pub label: String,
}

/// Does a person's message in a chat of this folder have to ask first?
pub fn saving_verdict(folder: Option<&str>, now: i64, doc: Option<&Value>) -> Option<Verdict> {
    let until = saving_until(doc, now)?;
    let (name, entry) = match_project(folder, doc)?;
    if !LOW_LEVELS.contains(&entry.get("priority")?.as_str()?) {
        return None;
    }
    let label = entry.get("label").and_then(Value::as_str).filter(|l| !l.is_empty()).unwrap_or(name);
    Some(Verdict { until, label: label.to_owned() })
}

/// A typed confirm word, tolerant of quotes, a final dot or exclamation mark and case.
pub fn is_confirm_word(text: Option<&str>) -> bool {
    let lower = text.unwrap_or("").trim().to_lowercase();
    let lead = lower.trim_start_matches(['«', '"', '\'']);
    let cleaned = lead.trim_end_matches(|c: char| matches!(c, '«' | '»' | '"' | '\'' | '.' | '!') || c.is_whitespace());
    CONFIRM_WORDS.contains(&cleaned)
}
