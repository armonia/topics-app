//! The plan's usage windows and what a 429 means in their light
//! (`usage-window.ts`): a spent window has a published end, a per-minute limit
//! does not.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::{json, Value};

use super::auth::{http_client, lock, token_url_from_env, Auth};
use super::env::{number_value, Env};
use crate::ports::ProviderHolds;

pub const USAGE_URL_DEFAULT: &str = "https://api.anthropic.com/api/oauth/usage";
/// Utilization is rounded: 100 is at the wall, a hair below still is.
pub const EXHAUSTED_AT: f64 = 99.0;
/// How long an engine lift keeps the CLI's readings from re-arming the same wall.
pub const ENGINE_LIFT_TRUST_MS: i64 = 10 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Window {
    pub utilization: f64,
    pub resets_at_ms: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Usage {
    pub five_hour: Option<Window>,
    pub seven_day: Option<Window>,
}

impl Usage {
    pub fn to_json(&self) -> Value {
        let window = |w: Option<Window>| {
            w.map_or(Value::Null, |w| {
                json!({ "utilization": number_value(w.utilization), "resetsAtMs": w.resets_at_ms.map_or(Value::Null, number_value) })
            })
        };
        json!({ "fiveHour": window(self.five_hour), "sevenDay": window(self.seven_day) })
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PlanHold {
    pub until_ms: f64,
    pub window: &'static str,
    pub reason: &'static str,
}

/// `Date.parse` for the ISO forms the endpoint and the CLI write; anything else
/// is no date.
pub fn parse_iso(text: &str) -> Option<f64> {
    // `t` and `z` are read like `T` and `Z`.
    let upper = text.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let number = |from: usize, len: usize| -> Option<i64> {
        let part = bytes.get(from..from + len)?;
        part.iter().all(u8::is_ascii_digit).then(|| part.iter().fold(0, |n, b| n * 10 + i64::from(b - b'0')))
    };
    let is = |at: usize, c: u8| bytes.get(at) == Some(&c);
    let (year, month, day) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
    if !is(4, b'-') || !is(7, b'-') || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Days from 1970-01-01 (Howard Hinnant).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let date_ms = days * 86_400_000;
    if bytes.len() == 10 {
        return Some(date_ms as f64);
    }
    if !(is(10, b'T') || is(10, b' ')) || !is(13, b':') {
        return None;
    }
    let (hour, minute) = (number(11, 2)?, number(14, 2)?);
    let (mut at, mut second, mut milli) = (16, 0, 0);
    if is(at, b':') {
        second = number(17, 2)?;
        at = 19;
        if is(at, b'.') {
            let digits = bytes.get(at + 1..)?.iter().take_while(|b| b.is_ascii_digit()).count();
            if digits == 0 {
                return None;
            }
            for i in 0..3 {
                milli = milli * 10 + if i < digits { number(at + 1 + i, 1)? } else { 0 };
            }
            at += 1 + digits;
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && minute + second + milli > 0) {
        return None;
    }
    let time = date_ms + hour * 3_600_000 + minute * 60_000 + second * 1000 + milli;
    let offset = match bytes.get(at) {
        // No offset is local time.
        None => return local_offset_ms(time).map(|o| (time - o) as f64),
        Some(b'Z') if at + 1 == bytes.len() => 0,
        Some(sign @ (b'+' | b'-')) => {
            let hours = number(at + 1, 2)?;
            let minutes_at = if is(at + 3, b':') { at + 4 } else { at + 3 };
            let minutes = number(minutes_at, 2)?;
            if minutes_at + 2 != bytes.len() {
                return None;
            }
            let ms = (hours * 60 + minutes) * 60_000;
            if *sign == b'+' { ms } else { -ms }
        }
        _ => return None,
    };
    Some((time - offset) as f64)
}

#[cfg(unix)]
fn local_offset_ms(utc_ms: i64) -> Option<i64> {
    let seconds = utc_ms.div_euclid(1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: both pointers refer to live locals.
    let ok = unsafe { !libc::localtime_r(&seconds, &mut tm).is_null() };
    // `tm_gmtoff` is a `c_long`, 32 bits wide on some targets.
    #[allow(clippy::useless_conversion)]
    ok.then(|| i64::from(tm.tm_gmtoff) * 1000)
}

#[cfg(not(unix))]
fn local_offset_ms(_utc_ms: i64) -> Option<i64> {
    Some(0)
}

fn read_window(raw: Option<&Value>) -> Option<Window> {
    let utilization = raw?.get("utilization")?.as_f64()?;
    let resets_at_ms = raw?.get("resets_at").and_then(Value::as_str).and_then(parse_iso);
    Some(Window { utilization, resets_at_ms })
}

/// The two windows out of the endpoint's JSON; anything unreadable is `None`.
pub fn parse_usage(json: &Value) -> Usage {
    Usage { five_hour: read_window(json.get("five_hour")), seven_day: read_window(json.get("seven_day")) }
}

/// The hold a 429 deserves, or `None` for the per-minute kind. The longer wall wins.
pub fn hold_from_usage(usage: &Usage, now_ms: f64) -> Option<PlanHold> {
    let windows = [
        (usage.seven_day, "seven_day", "finestra settimanale del piano esaurita"), // allow-italian: hold reason shown to the user
        (usage.five_hour, "five_hour", "finestra di 5 ore del piano esaurita"), // allow-italian: hold reason shown to the user
    ];
    let mut latest: Option<PlanHold> = None;
    for (window, name, reason) in windows {
        let Some(w) = window.filter(|w| w.utilization >= EXHAUSTED_AT) else { continue };
        let Some(until_ms) = w.resets_at_ms.filter(|t| *t > now_ms) else { continue };
        if latest.is_none_or(|l| until_ms > l.until_ms) {
            latest = Some(PlanHold { until_ms, window: name, reason });
        }
    }
    latest
}

/// "Does the engine have a free account?" (`engineHasFreeAccount`).
pub type EngineProbe = Arc<dyn Fn() -> BoxFuture<'static, Option<bool>> + Send + Sync>;

#[derive(Clone)]
struct Lift {
    id: u64,
    window: String,
    until_ms: f64,
    at_ms: i64,
    probe: EngineProbe,
}

struct Inner {
    url: String,
    holds: Arc<dyn ProviderHolds>,
    lift: Mutex<(u64, Option<Lift>)>,
}

#[derive(Clone)]
pub struct UsageWindows {
    inner: Arc<Inner>,
}

impl UsageWindows {
    pub fn new(env: &Env, holds: Arc<dyn ProviderHolds>) -> Self {
        // The override gets the access token: loopback only.
        let url = token_url_from_env(env.var("OAUTH_USAGE_URL_OVERRIDE").as_deref(), "OAUTH_USAGE_URL_OVERRIDE", "l'access token")
            .unwrap_or_else(|| USAGE_URL_DEFAULT.to_string());
        Self { inner: Arc::new(Inner { url, holds, lift: Mutex::new((0, None)) }) }
    }

    fn set(&self, hold: PlanHold, now_ms: i64) {
        self.inner.holds.set_provider_hold(hold.until_ms, hold.window, hold.reason, now_ms);
    }

    fn record(&self, usage: &Usage, now_ms: i64) {
        self.inner.holds.record_plan_usage(&usage.to_json(), now_ms);
    }

    /// A reading from the endpoint or the CLI's `rate_limit_event`.
    pub fn observe_plan_usage(&self, usage: Option<&Usage>, now_ms: i64) {
        let Some(usage) = usage else { return };
        self.record(usage, now_ms);
        let Some(hold) = hold_from_usage(usage, now_ms as f64) else { return };
        // The wall the engine just rotated past is not re-armed on the CLI's
        // word alone: the engine is asked again.
        let lift = lock(&self.inner.lift).1.clone();
        let lifted = lift.filter(|l| now_ms - l.at_ms < ENGINE_LIFT_TRUST_MS && hold.window == l.window && hold.until_ms <= l.until_ms);
        match (lifted, tokio::runtime::Handle::try_current()) {
            (Some(lift), Ok(runtime)) => {
                let this = self.clone();
                runtime.spawn(async move {
                    let free = (lift.probe)().await;
                    let current = lock(&this.inner.lift).1.as_ref().map(|l| l.id);
                    if free != Some(true) && current == Some(lift.id) {
                        this.set(hold, now_ms);
                    }
                });
            }
            _ => self.set(hold, now_ms),
        }
    }

    /// Reads the windows with the session's token. Never fails: an endpoint
    /// that is down decides nothing. A 401 recovers the token once.
    pub async fn fetch_usage<R, F>(&self, token: &str, recover: R) -> Option<Usage>
    where
        R: FnOnce(String) -> F,
        F: std::future::Future<Output = Option<String>>,
    {
        let client = http_client(&self.inner.url);
        let read = |t: &str| {
            client
                .get(&self.inner.url)
                .header("Authorization", format!("Bearer {t}"))
                .header("anthropic-beta", "oauth-2025-04-20")
                .timeout(Duration::from_secs(10))
                .send()
        };
        let mut res = read(token).await.ok()?;
        if res.status().as_u16() == 401 {
            let Some(fresh) = recover(token.to_string()).await.filter(|t| !t.is_empty()) else {
                eprintln!("[usage] the OAuth token is expired and could not be renewed: the plan usage is unreadable until a new /login");
                return None;
            };
            res = read(&fresh).await.ok()?;
        }
        if !res.status().is_success() {
            eprintln!("[usage] the usage endpoint answered {}: the plan usage is unreadable", res.status().as_u16());
            return None;
        }
        Some(parse_usage(&res.json::<Value>().await.ok()?))
    }

    /// `fetch_usage` with the engine's own recovery.
    pub async fn fetch_usage_as(&self, token: &str, auth: &Auth) -> Option<Usage> {
        self.fetch_usage(token, |stale| async move { auth.recover_after_401(&stale).await.ok().flatten() }).await
    }

    /// On a 429: the reset time (and the server-wide hold) when a window is spent.
    pub async fn saturation_hold(&self, token: &str, auth: &Auth, now_ms: i64) -> Option<f64> {
        let usage = self.fetch_usage_as(token, auth).await?;
        self.record(&usage, now_ms);
        let hold = hold_from_usage(&usage, now_ms as f64)?;
        self.set(hold, now_ms);
        Some(hold.until_ms)
    }

    /// A round went through under a hold: lifted only when the windows say so.
    pub async fn release_hold_if_freed(&self, token: &str, auth: &Auth, now_ms: i64) -> bool {
        match self.inner.holds.provider_hold(now_ms) {
            // An API outage is no spent window: this endpoint says nothing about it.
            Some(hold) if hold.window != "api-down" => {}
            _ => return false,
        }
        let Some(usage) = self.fetch_usage_as(token, auth).await else { return false };
        self.record(&usage, now_ms);
        if hold_from_usage(&usage, now_ms as f64).is_some() {
            return false;
        }
        self.inner.holds.clear_provider_hold();
        true
    }

    /// A plan hold is one account's; a free account behind the engine lifts it.
    pub async fn release_hold_if_engine_free(&self, probe: EngineProbe, now_ms: i64) -> bool {
        let Some(hold) = self.inner.holds.provider_hold(now_ms).filter(|h| h.window != "api-down") else {
            return false;
        };
        if probe().await != Some(true) {
            return false;
        }
        // Only the hold that was asked about: a newer one stays.
        if self.inner.holds.provider_hold(now_ms).map(|h| h.since_ms) != Some(hold.since_ms) {
            return false;
        }
        self.inner.holds.clear_provider_hold();
        let mut lift = lock(&self.inner.lift);
        let id = lift.0 + 1;
        *lift = (id, Some(Lift { id, window: hold.window, until_ms: hold.until_ms, at_ms: now_ms, probe }));
        true
    }
}
