//! `server/services/calendar-feed.ts`: a feed read when somebody is looking and
//! not otherwise. The last good agenda survives a failed read. The address is a
//! secret: no answer carries it.

use std::sync::Mutex;
use std::time::Duration;

use rusqlite::Connection;
use serde_json::{json, Value};
use url::Url;

use crate::{ical, js, settings, zone};

const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_FEED_UNITS: usize = 8 * 1024 * 1024;
const MAX_EVENTS: usize = 50;
const DEFAULT_HORIZON_DAYS: i64 = 7;
const DEFAULT_REFRESH_MINUTES: i64 = 15;
const NOT_A_FEED_URL: &str = "that address is not a valid calendar feed URL";

/// `webcal://` is the same feed; anything that is not http or https is refused.
pub fn normalize_url(raw: &str) -> Option<String> {
    let trimmed = js::trim(raw);
    if trimmed.is_empty() {
        return None;
    }
    let with_scheme = match trimmed.strip_prefix("webcal://") {
        Some(rest) => format!("https://{rest}"),
        None => trimmed.to_string(),
    };
    let parsed = Url::parse(&with_scheme).ok()?;
    matches!(parsed.scheme(), "http" | "https").then(|| parsed.to_string())
}

pub struct Config {
    url: Option<String>,
    enabled: bool,
    refresh_minutes: i64,
    horizon_days: i64,
    pub time_zone: Option<String>,
}

/// The configuration as the server sees it: settings first, code defaults else.
pub fn config(db: &Connection) -> rusqlite::Result<Config> {
    let s = settings::read(db)?;
    let text = |key: &str| s.get(key).and_then(Value::as_str).map(str::to_string);
    let number = |key: &str, default: i64| s.get(key).and_then(Value::as_i64).unwrap_or(default);
    let url = text("calendarFeedUrl").filter(|u| !u.is_empty());
    Ok(Config {
        enabled: s.get("calendarEnabled") == Some(&Value::Bool(true)) && url.is_some(),
        url,
        refresh_minutes: number("calendarRefreshMinutes", DEFAULT_REFRESH_MINUTES),
        horizon_days: number("calendarHorizonDays", DEFAULT_HORIZON_DAYS),
        time_zone: text("timeZone"),
    })
}

#[derive(Clone)]
struct Feed {
    /// What was read: a change of address or window has nothing to keep.
    key: (String, i64),
    events: Vec<Value>,
    ends: Vec<i64>,
    synced_at: Option<i64>,
    fetched_at: i64,
    error: Option<String>,
}

/// One slot: one person, one feed.
static CACHE: Mutex<Option<Feed>> = Mutex::new(None);

/// Why a read failed, in Bun's words. `Unknown`: words only Bun has; the text
/// is this reader's own, for when there is no Bun to ask.
pub enum Failure {
    Said(String),
    Unknown(String),
}

fn failure(error: &reqwest::Error) -> Failure {
    if error.is_timeout() {
        return Failure::Said("the calendar did not answer in time".into());
    }
    let mut causes = String::new();
    let mut next: Option<&dyn std::error::Error> = Some(error);
    while let Some(cause) = next {
        causes.push_str(&cause.to_string().to_ascii_lowercase());
        next = cause.source();
    }
    if error.is_connect() && causes.contains("refused") {
        Failure::Said("ECONNREFUSED: Unable to connect. Is the computer able to access the url?".into())
    } else {
        Failure::Unknown(error.without_url_text())
    }
}

/// The deepest cause of a failed request: never the address, which is a secret.
trait WithoutUrl {
    fn without_url_text(&self) -> String;
}

impl WithoutUrl for reqwest::Error {
    fn without_url_text(&self) -> String {
        let mut cause: &dyn std::error::Error = self;
        while let Some(deeper) = cause.source() {
            cause = deeper;
        }
        if std::ptr::addr_eq(cause, self) { "the calendar could not be read".into() } else { cause.to_string() }
    }
}

async fn fetch(url: &str) -> Result<String, Failure> {
    let client = crate::outbound_client::client_builder().timeout(FETCH_TIMEOUT).build().map_err(|e| failure(&e))?;
    let mut response = client.get(url).header("Accept", "text/calendar, text/plain;q=0.9").header("User-Agent", "Topics").send().await.map_err(|e| failure(&e))?;
    if !response.status().is_success() {
        return Err(Failure::Said(format!("the calendar answered {}", response.status().as_u16())));
    }
    let too_large = || Failure::Said("the calendar feed is too large to read".into());
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| failure(&e))? {
        bytes.extend_from_slice(&chunk);
        // Three bytes per UTF-16 unit at most: past this it is too large whatever it holds.
        if bytes.len() > MAX_FEED_UNITS * 3 {
            return Err(too_large());
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
    if text.encode_utf16().count() > MAX_FEED_UNITS {
        return Err(too_large());
    }
    if !text.to_ascii_uppercase().contains("BEGIN:VCALENDAR") {
        return Err(Failure::Said("that address does not return a calendar feed".into()));
    }
    Ok(text)
}

struct Read {
    events: Vec<Value>,
    ends: Vec<i64>,
    name: Option<String>,
}

/// The feed text turned into the events of a window. `None` where JavaScript
/// would throw on an instant out of its range.
fn agenda_from(text: &str, now: i64, horizon_days: i64, device: chrono_tz::Tz) -> Option<Read> {
    let calendar = ical::parse(text, device);
    let to = now.saturating_add(horizon_days.saturating_mul(86_400_000));
    let mut read = Read { events: Vec::new(), ends: Vec::new(), name: calendar.name.clone() };
    for occurrence in calendar.occurrences(now, to, device).into_iter().take(MAX_EVENTS) {
        let event = occurrence.event;
        let mut out = json!({
            "id": format!("{}@{}", event.uid, occurrence.start),
            "title": if event.summary.is_empty() { "(no title)" } else { &event.summary },
            "start": js::iso(occurrence.start as f64)?,
            "end": js::iso(occurrence.end as f64)?,
            "allDay": event.start.date_only,
        });
        if let Some(location) = &event.location {
            out["location"] = Value::from(location.as_str());
        }
        if let Some(url) = ical::meeting_url(event) {
            out["meetingUrl"] = Value::from(url);
        }
        read.events.push(out);
        read.ends.push(occurrence.end);
    }
    Some(read)
}

fn empty(configured: bool, error: Option<&str>) -> Value {
    json!({ "events": [], "syncedAt": null, "configured": configured, "error": error })
}

/// Drops the cache: the address, the switch or the window changed.
pub fn reset_cache() {
    *CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

/// `GET /api/calendar/agenda`. `None`: Bun answers.
pub async fn agenda(config: Config, force: bool, now: i64) -> Option<Value> {
    agenda_with(config, force, now, false).await
}

/// The same when there is no Bun: every failure is said.
pub async fn agenda_served(config: Config, force: bool, now: i64) -> Value {
    agenda_with(config, force, now, true).await.unwrap_or_else(|| empty(true, Some("Invalid time value")))
}

async fn agenda_with(config: Config, force: bool, now: i64, alone: bool) -> Option<Value> {
    let Some(raw) = config.url.filter(|_| config.enabled) else { return Some(empty(false, None)) };
    let Some(url) = normalize_url(&raw) else { return Some(empty(true, Some(NOT_A_FEED_URL))) };
    let key = (url.clone(), config.horizon_days);
    let lock = || CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let kept = lock().clone().filter(|feed| feed.key == key);
    let max_age = config.refresh_minutes.saturating_mul(60_000);
    let feed = match kept {
        // The window moved: what ended while nobody was looking leaves the list.
        Some(mut feed) if !force && now - feed.fetched_at < max_age => {
            let mut ends = feed.ends.iter();
            feed.events.retain(|_| ends.next().is_some_and(|end| *end > now));
            feed.ends.retain(|end| *end > now);
            feed
        }
        kept => match fetch(&url).await {
            Ok(text) => {
                let read = agenda_from(&text, now, config.horizon_days, zone::device(config.time_zone.as_deref()))?;
                Feed { key, events: read.events, ends: read.ends, synced_at: Some(now), fetched_at: now, error: None }
            }
            Err(Failure::Unknown(_)) if !alone => return None,
            Err(Failure::Said(message) | Failure::Unknown(message)) => match kept {
                Some(feed) => Feed { fetched_at: now, error: Some(message), ..feed },
                None => Feed { key, events: Vec::new(), ends: Vec::new(), synced_at: None, fetched_at: now, error: Some(message) },
            },
        },
    };
    let synced_at = feed.synced_at.and_then(|ms| js::iso(ms as f64));
    let answer = json!({ "events": feed.events, "syncedAt": synced_at, "configured": true, "error": feed.error });
    *lock() = Some(feed);
    Some(answer)
}

/// `POST /api/calendar/probe`: does this address answer, before it is saved.
pub async fn probe(raw_url: &str, time_zone: Option<&str>, now: i64) -> Option<Value> {
    probe_with(raw_url, time_zone, now, false).await
}

pub async fn probe_served(raw_url: &str, time_zone: Option<&str>, now: i64) -> Value {
    probe_with(raw_url, time_zone, now, true).await.unwrap_or_else(|| json!({ "ok": false, "error": "Invalid time value" }))
}

async fn probe_with(raw_url: &str, time_zone: Option<&str>, now: i64, alone: bool) -> Option<Value> {
    let Some(url) = normalize_url(raw_url) else { return Some(json!({ "ok": false, "error": NOT_A_FEED_URL })) };
    match fetch(&url).await {
        Ok(text) => {
            let read = agenda_from(&text, now, DEFAULT_HORIZON_DAYS, zone::device(time_zone))?;
            Some(match read.name {
                Some(name) => json!({ "ok": true, "name": name, "events": read.events.len() }),
                None => json!({ "ok": true, "events": read.events.len() }),
            })
        }
        Err(Failure::Unknown(_)) if !alone => None,
        Err(Failure::Said(message) | Failure::Unknown(message)) => Some(json!({ "ok": false, "error": message })),
    }
}
