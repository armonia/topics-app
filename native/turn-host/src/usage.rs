//! The plan's usage windows and the hold they ask for (port of
//! `usage-window.ts` and of what `provider-hold.ts` keeps for a host). A 429
//! says the same words for a per-minute limit and for a window spent for
//! hours; the usage endpoint tells them apart.
//!
//! The hold is the process's, as in the Bun host: a pooled host serves several
//! turns and each spawn brings the server's view of it. Every change is a
//! journal event the server applies (`turn-effects.ts`), written at once on the
//! journal of every turn the process serves (`listen`), as `journalHostEffects`
//! does: a turn busy in a long command, or already over, delays no one.

use crate::turn::now_ms;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
/// The API reports utilization rounded: a hair below 100 is already at the wall.
const EXHAUSTED_AT: f64 = 99.0;
const API_DOWN: &str = "api-down";

/// The journal of one turn: writes one event out at once.
pub type Journal = Arc<dyn Fn(&Value) + Send + Sync>;

static LISTENING: Mutex<Vec<(u64, Journal)>> = Mutex::new(Vec::new());

/// While it lives, the turn's journal gets what the process learns about the plan.
pub struct Listening(u64);

pub fn listen(journal: Journal) -> Listening {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    crate::lock(&LISTENING).push((id, journal));
    Listening(id)
}

impl Drop for Listening {
    fn drop(&mut self) {
        crate::lock(&LISTENING).retain(|(id, _)| *id != self.0);
    }
}

fn tell(event: Value) {
    for (_, journal) in crate::lock(&LISTENING).iter() {
        journal(&event);
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Hold {
    until_ms: u64,
    window: String,
    reason: String,
}

static HOLD: Mutex<Option<Hold>> = Mutex::new(None);

/// `providerHold`: an expired hold is forgotten.
fn active(now: u64) -> Option<Hold> {
    let mut hold = crate::lock(&HOLD);
    if hold.as_ref().is_some_and(|h| h.until_ms <= now) {
        *hold = None;
    }
    hold.clone()
}

/// The server's hold at this turn's spawn is the truth: one it no longer has is dropped.
pub fn seed(hold: &Value) {
    let now = now_ms();
    let next = hold["untilMs"].as_f64().map(|until| Hold {
        until_ms: until as u64,
        window: hold["window"].as_str().unwrap_or("").into(),
        reason: hold["reason"].as_str().unwrap_or("").into(),
    });
    let next = next.filter(|h| h.until_ms > now);
    let current = active(now);
    // A later end already known here stays, as `setProviderHold` keeps the longer wall.
    if next.is_none() || current.is_none_or(|c| next.as_ref().is_some_and(|n| n.until_ms > c.until_ms)) {
        *crate::lock(&HOLD) = next;
    }
}

/// `setProviderHold`: a shorter wall never replaces a longer one.
fn set(hold: Hold, now: u64) {
    if active(now).is_some_and(|h| h.until_ms >= hold.until_ms) {
        return;
    }
    tell(json!({"e":"hold","at":now_ms(),"hold":{"untilMs":hold.until_ms,"window":hold.window,"reason":hold.reason}}));
    *crate::lock(&HOLD) = Some(hold);
}

/// `clearProviderHold`: a lift names what it lifted, so the server drops that one and no other.
fn clear() {
    if let Some(had) = crate::lock(&HOLD).take() {
        tell(json!({"e":"hold","at":now_ms(),"hold":null,"lifted":{"window":had.window,"untilMs":had.until_ms}}));
    }
}

/// An RFC 3339 instant in epoch milliseconds, the shape `resets_at` comes in.
pub fn instant_ms(s: &str) -> Option<u64> {
    let digits = |from: usize, to: usize| s.get(from..to).filter(|d| d.bytes().all(|b| b.is_ascii_digit())).and_then(|d| d.parse::<i64>().ok());
    let (year, month, day) = (digits(0, 4)?, digits(5, 7)?, digits(8, 10)?);
    let (hour, minute, second) = (digits(11, 13)?, digits(14, 16)?, digits(17, 19)?);
    let rest = s.get(19..)?;
    let (fraction, zone) = match rest.strip_prefix('.') {
        Some(f) => f.split_at(f.find(|c: char| !c.is_ascii_digit())?),
        None => ("", rest),
    };
    let millis: i64 = format!("{fraction:0<3}")[..3].parse().ok()?;
    let offset_min = match zone {
        "Z" | "z" => 0,
        _ => {
            let sign = match zone.as_bytes().first()? {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let (h, m) = zone.get(1..)?.split_once(':')?;
            sign * (h.parse::<i64>().ok()? * 60 + m.parse::<i64>().ok()?)
        }
    };
    // Days since the epoch from a civil date (Howard Hinnant's algorithm), the inverse of `iso_now`.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let secs = days * 86_400 + hour * 3_600 + (minute - offset_min) * 60 + second;
    u64::try_from(secs * 1_000 + millis).ok()
}

/// `readWindow`: utilization and reset, null when unreadable.
fn window(raw: &Value) -> Value {
    if !raw["utilization"].is_number() {
        return Value::Null;
    }
    json!({"utilization":raw["utilization"],"resetsAtMs":raw["resets_at"].as_str().and_then(instant_ms)})
}

/// `parseUsage`: the two windows in the shape the journal carries.
fn parse(body: &Value) -> Value {
    json!({"fiveHour":window(&body["five_hour"]),"sevenDay":window(&body["seven_day"])})
}

/// `holdFromUsage`: the spent window that ends last, none when both have room.
fn hold_from(usage: &Value, now: u64) -> Option<Hold> {
    let spent = |key: &str, window: &str, reason: &str| {
        let w = &usage[key];
        let until = w["resetsAtMs"].as_u64().filter(|t| *t > now)?;
        (w["utilization"].as_f64()? >= EXHAUSTED_AT).then(|| Hold { until_ms: until, window: window.into(), reason: reason.into() })
    };
    let week = spent("sevenDay", "seven_day", "finestra settimanale del piano esaurita");
    let short = spent("fiveHour", "five_hour", "finestra di 5 ore del piano esaurita");
    match (week, short) {
        (Some(w), Some(s)) => Some(if w.until_ms >= s.until_ms { w } else { s }),
        (w, s) => w.or(s),
    }
}

/// `fetchUsage`: the windows of the token's account, asked again once after a 401. Never decides on a failure.
async fn fetch(client: &reqwest::Client, token: &str) -> Option<Value> {
    let url = crate::auth::loopback_override("OAUTH_USAGE_URL_OVERRIDE", "the access token").unwrap_or_else(|| USAGE_URL.into());
    let read = |t: String| {
        let req = client.get(&url).header("authorization", format!("Bearer {t}")).header("anthropic-beta", "oauth-2025-04-20");
        req.timeout(Duration::from_secs(10)).send()
    };
    let mut res = read(token.to_string()).await.ok()?;
    if res.status().as_u16() == 401 {
        let Some(fresh) = crate::auth::recover_after_401(client, token).await.ok()? else {
            log("the OAuth token is expired and could not be renewed: the plan usage is unreadable until a new /login");
            return None;
        };
        res = read(fresh).await.ok()?;
    }
    if !res.status().is_success() {
        log(&format!("the usage endpoint answered {}: the plan usage is unreadable", res.status().as_u16()));
        return None;
    }
    Some(parse(&serde_json::from_slice(&res.bytes().await.ok()?).ok()?))
}

fn log(msg: &str) {
    eprintln!("[turn-host {}] [usage] {msg}", std::process::id());
}

/// The windows, recorded for the server at the time of the question.
async fn observe(client: &reqwest::Client, token: &str) -> Option<(Value, u64)> {
    let at = now_ms();
    let usage = fetch(client, token).await?;
    tell(json!({"e":"plan_usage","at":at,"u":usage}));
    Some((usage, at))
}

/// `saturationHold`: when does this 429 end? The reset of a spent window (held for the whole server), else none.
pub async fn saturation_hold(client: &reqwest::Client, token: &str) -> Option<u64> {
    let (usage, at) = observe(client, token).await?;
    let hold = hold_from(&usage, at)?;
    let until = hold.until_ms;
    set(hold, at);
    Some(until)
}

/// A round went through: an outage hold is over at once, a plan hold once the
/// windows read free (`releaseHoldIfFreed`), asked without making the turn wait.
pub fn round_answered(client: &reqwest::Client, token: &str) {
    let Some(hold) = active(now_ms()) else { return };
    if hold.window == API_DOWN {
        clear();
        return;
    }
    let (client, token) = (client.clone(), token.to_string());
    tokio::spawn(async move {
        if let Some((usage, at)) = observe(&client, &token).await {
            if hold_from(&usage, at).is_none() {
                clear();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reset_reads_as_date_parse_would() {
        assert_eq!(instant_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(instant_ms("2026-12-22T15:04:05.678901+00:00"), Some(1_797_951_845_678));
        assert_eq!(instant_ms("2026-12-22T17:04:05.6+02:00"), Some(1_797_951_845_600));
        assert_eq!(instant_ms("2024-02-29T00:00:00-01:30"), Some(1_709_170_200_000));
        assert_eq!(instant_ms("soon"), None);
        assert_eq!(instant_ms("2026-12-22"), None);
    }

    #[test]
    fn the_longer_spent_window_is_the_hold_and_a_reset_in_the_past_is_none() {
        let usage = |five: f64, five_at: u64, week: f64, week_at: u64| json!({"fiveHour":{"utilization":five,"resetsAtMs":five_at},"sevenDay":{"utilization":week,"resetsAtMs":week_at}});
        assert_eq!(hold_from(&usage(100.0, 50, 99.0, 90), 10).unwrap().window, "seven_day");
        assert_eq!(hold_from(&usage(100.0, 50, 98.9, 90), 10).unwrap().window, "five_hour");
        assert_eq!(hold_from(&usage(100.0, 5, 10.0, 90), 10), None);
        assert_eq!(hold_from(&parse(&json!({})), 10), None);
    }
}
