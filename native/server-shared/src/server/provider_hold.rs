//! `server/lib/provider-hold.ts`: is the model provider worth calling right
//! now? The module's memo is [`ProviderHolds`].

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{Map, Value};
use topics_server_core::js;

use crate::ports::{AnthropicBaseUrl, Clock, QuotaReadings};
use crate::server::device_time_zone::zoned_parts;
use crate::shared::provider_hold::{
    provider_hold_key, read_declared_reset, DispatchBrake, PlanUsage, PlanUsageWindow, ProviderHold, PLAN_CLIENT_MARGIN_AT,
    PLAN_DISPATCH_HOLD_AT,
};

const DEFAULT_KEY: &str = "claude";
/// The wall only the board obeys.
pub const BOARD_HOLD_KEY: &str = "claude-board";
pub const BILLING_HOLD_MS: f64 = 3_600_000.0;
pub const API_DOWN_HOLD_MS: f64 = 600_000.0;
pub const API_DOWN_HOLD_MAX_MS: f64 = 3_600_000.0;
pub const HOLD_ASKS_A_PERSON_MS: f64 = 86_400_000.0;
const ROTATION_PROBE_TTL_MS: f64 = 60_000.0;

/// What the memo reads of code owned elsewhere.
pub struct ProviderHoldDeps {
    /// The name `device_time_zone` answers now, from the settings the host holds.
    pub zone: Arc<dyn Fn() -> String + Send + Sync>,
    pub quota: Arc<dyn QuotaReadings>,
    pub base_url: Arc<dyn AnthropicBaseUrl>,
}

#[derive(Clone, Copy, Debug)]
pub struct HoldRequest<'a> {
    pub until_ms: f64,
    pub window: &'a str,
    pub reason: &'a str,
    pub provider: Option<&'a str>,
}

#[derive(Clone, Debug, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredHold {
    pub until_ms: f64,
    pub window: &'static str,
    pub reason: &'static str,
}

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EarlyStop {
    pub utilization: f64,
    pub resets_at_ms: f64,
}

type HoldListener = Arc<dyn Fn(Option<&ProviderHold>) + Send + Sync>;
type UsageListener = Arc<dyn Fn(Option<&PlanUsage>) + Send + Sync>;

#[derive(Default)]
struct State {
    /// In insertion order, as the `Map` of Bun.
    holds: Vec<(String, ProviderHold)>,
    store: Option<PathBuf>,
    listeners: Vec<(u64, HoldListener)>,
    usage_listeners: Vec<(u64, UsageListener)>,
    next_listener: u64,
    expired: i32,
    held_until_ms: f64,
    last_answer_ms: f64,
    usage: Option<PlanUsage>,
    rotation: Option<(f64, bool)>,
    early_stop_lifted_until: Option<f64>,
}

impl State {
    fn hold(&self, key: &str) -> Option<&ProviderHold> {
        self.holds.iter().find(|(k, _)| k == key).map(|(_, h)| h)
    }

    fn set(&mut self, key: &str, hold: ProviderHold) {
        match self.holds.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = hold,
            None => self.holds.push((key.to_string(), hold)),
        }
    }

    /// The hold in force; an expired one is forgotten.
    fn live_hold(&mut self, now: f64, key: &str) -> Option<ProviderHold> {
        if self.hold(key).is_some_and(|h| h.until_ms <= now) {
            self.holds.retain(|(k, _)| k != key);
            return None;
        }
        self.hold(key).cloned()
    }

    /// Mirrors the holds on disk; a failure there never fails the hold.
    fn persist(&self) {
        let Some(path) = &self.store else { return };
        if self.holds.is_empty() {
            let _ = std::fs::remove_file(path);
            return;
        }
        let map: Map<String, Value> =
            self.holds.iter().filter_map(|(k, h)| Some((k.clone(), serde_json::to_value(h).ok()?))).collect();
        let written = path
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(path, js::stringify(&Value::Object(map))));
        let _ = written;
    }
}

/// `isValidHold`, and the copy the store adopts.
fn stored_hold(raw: &Value, now: f64) -> Option<ProviderHold> {
    let until_ms = raw.get("untilMs")?.as_f64()?;
    let reason = raw.get("reason")?.as_str()?;
    let window = raw.get("window")?.as_str().filter(|w| matches!(*w, "five_hour" | "seven_day" | "usage_limit" | "api-down"))?;
    let since_ms = raw.get("sinceMs").and_then(Value::as_f64).unwrap_or(now);
    Some(ProviderHold { until_ms, window: window.to_string(), reason: reason.to_string(), since_ms })
}

/// `Object.entries` of a parsed file; `Err` where reading it throws.
fn entries(raw: Value) -> Result<Vec<(String, Value)>, ()> {
    if raw.is_null() {
        return Err(());
    }
    if raw.get("untilMs").is_some_and(Value::is_number) {
        return Ok(vec![(DEFAULT_KEY.to_string(), raw)]);
    }
    Ok(match raw {
        Value::Object(map) => {
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut all: Vec<_> = map.into_iter().collect();
            all.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
            all
        }
        Value::Array(items) => items.into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        Value::String(s) => s.encode_utf16().enumerate().map(|(i, _)| (i.to_string(), Value::String(String::new()))).collect(),
        _ => Vec::new(),
    })
}

/// The hold key of a runtime provider: its plan's, else one of its own.
fn runtime_hold_key(provider: &str) -> String {
    provider_hold_key(provider).map_or_else(|| format!("runtime:{provider}"), str::to_string)
}

/// The hold a turn's error text asks for when it declares its own reset.
pub fn hold_from_declared_reset(text: Option<&str>, now: f64) -> Option<DeclaredHold> {
    let until_ms = read_declared_reset(text).filter(|until| *until > now)?;
    Some(DeclaredHold { until_ms, window: "usage_limit", reason: "il piano è esaurito" }) // allow-italian: task queue reason
}

/// Is this hold long enough that it should be a question instead of a wait?
pub fn hold_asks_a_person(until_ms: f64, now: f64) -> bool {
    until_ms - now > HOLD_ASKS_A_PERSON_MS
}

fn live_window(w: &Option<PlanUsageWindow>, now: f64) -> Option<PlanUsageWindow> {
    w.clone().filter(|w| w.resets_at_ms.is_none_or(|r| r > now))
}

pub struct ProviderHolds {
    clock: Arc<dyn Clock>,
    deps: ProviderHoldDeps,
    state: Mutex<State>,
}

impl ProviderHolds {
    pub fn new(clock: Arc<dyn Clock>, deps: ProviderHoldDeps) -> Self {
        Self { clock, deps, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `Date.now()` of this memo's clock.
    pub fn now(&self) -> f64 {
        self.clock.now_ms() as f64
    }

    fn tell(&self, hold: Option<&ProviderHold>) {
        let listeners: Vec<HoldListener> = self.state().listeners.iter().map(|(_, l)| l.clone()).collect();
        for listener in listeners {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(hold)));
        }
    }

    /// Name the mirror file and adopt what a previous process left there.
    pub fn configure_provider_hold_store(&self, path: &Path, now: f64) -> Option<ProviderHold> {
        self.state().store = Some(path.to_path_buf());
        if !path.exists() {
            return None;
        }
        let read = std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)).ok())
            .and_then(|raw| entries(raw).ok());
        let Some(read) = read else {
            let _ = std::fs::remove_file(path);
            return None;
        };
        let mut reported: Option<ProviderHold> = None;
        let mut any_kept = false;
        for (key, value) in read {
            let Some(hold) = stored_hold(&value, now).filter(|h| h.until_ms > now) else { continue };
            any_kept = true;
            {
                let mut state = self.state();
                if state.hold(&key).is_some_and(|old| old.until_ms >= hold.until_ms) {
                    continue;
                }
                state.set(&key, hold.clone());
            }
            if key == DEFAULT_KEY {
                self.tell(Some(&hold));
                reported = Some(hold);
            } else if reported.is_none() {
                reported = Some(hold);
            }
        }
        if !any_kept {
            let _ = std::fs::remove_file(path);
            return None;
        }
        self.state().persist();
        reported
    }

    /// The hold in force for this key (default "claude").
    pub fn provider_hold(&self, now: f64, key: Option<&str>) -> Option<ProviderHold> {
        self.state().live_hold(now, key.unwrap_or(DEFAULT_KEY))
    }

    pub fn is_provider_held(&self, provider: &str, now: f64) -> bool {
        self.provider_hold(now, Some(&runtime_hold_key(provider))).is_some()
    }

    pub fn hold_for_billing_failure(&self, provider: &str, now: f64) -> ProviderHold {
        let key = runtime_hold_key(provider);
        let reason = format!("{provider}: billing failed (HTTP 402)");
        self.set_provider_hold(HoldRequest { until_ms: now + BILLING_HOLD_MS, window: "usage_limit", reason: &reason, provider: Some(&key) }, now)
    }

    pub fn clear_runtime_hold(&self, provider: &str) {
        if provider_hold_key(provider).is_none() {
            self.clear_provider_hold(Some(&runtime_hold_key(provider)));
        }
    }

    /// A later end replaces an earlier one; a shorter one changes nothing.
    pub fn set_provider_hold(&self, hold: HoldRequest<'_>, now: f64) -> ProviderHold {
        let key = hold.provider.unwrap_or(DEFAULT_KEY);
        let next = ProviderHold { until_ms: hold.until_ms, window: hold.window.into(), reason: hold.reason.into(), since_ms: now };
        {
            let mut state = self.state();
            if let Some(active) = state.live_hold(now, key).filter(|a| a.until_ms >= next.until_ms) {
                return active;
            }
            state.set(key, next.clone());
            state.persist();
        }
        if key == DEFAULT_KEY {
            self.tell(Some(&next));
        }
        next
    }

    pub fn clear_provider_hold(&self, provider: Option<&str>) {
        let key = provider.unwrap_or(DEFAULT_KEY);
        {
            let mut state = self.state();
            if state.hold(key).is_none() {
                return;
            }
            state.holds.retain(|(k, _)| k != key);
            state.persist();
        }
        if key == DEFAULT_KEY {
            self.tell(None);
        }
    }

    /// The API is not answering: hold, longer for every hold the outage outlives.
    pub fn hold_for_api_down(&self, now: f64) -> ProviderHold {
        let active = self.provider_hold(now, None);
        if let Some(active) = active.as_ref().filter(|a| a.window != "api-down") {
            return active.clone();
        }
        let until_ms = {
            let mut state = self.state();
            if active.is_none() && state.held_until_ms > 0.0 {
                state.expired = state.expired.saturating_add(1);
            }
            state.held_until_ms = now + (API_DOWN_HOLD_MS * 2f64.powi(state.expired)).min(API_DOWN_HOLD_MAX_MS);
            state.held_until_ms
        };
        let reason = "l'API di Claude non risponde"; // allow-italian: stored hold reason
        self.set_provider_hold(HoldRequest { until_ms, window: "api-down", reason, provider: None }, now)
    }

    /// A child got an answer from the API.
    pub fn lift_api_down_hold(&self, now: f64) {
        {
            let mut state = self.state();
            state.expired = 0;
            state.held_until_ms = 0.0;
            state.last_answer_ms = now;
        }
        if self.provider_hold(now, None).is_some_and(|h| h.window == "api-down") {
            self.clear_provider_hold(None);
        }
    }

    pub fn last_api_answer_ms(&self) -> f64 {
        self.state().last_answer_ms
    }

    /// Every change to the Claude hold. Returns the id for [`Self::unsubscribe`].
    pub fn on_provider_hold(&self, listener: impl Fn(Option<&ProviderHold>) + Send + Sync + 'static) -> u64 {
        let mut state = self.state();
        state.next_listener += 1;
        let id = state.next_listener;
        state.listeners.push((id, Arc::new(listener)));
        id
    }

    /// Every recorded reading.
    pub fn on_plan_usage(&self, listener: impl Fn(Option<&PlanUsage>) + Send + Sync + 'static) -> u64 {
        let mut state = self.state();
        state.next_listener += 1;
        let id = state.next_listener;
        state.usage_listeners.push((id, Arc::new(listener)));
        id
    }

    pub fn unsubscribe(&self, id: u64) {
        let mut state = self.state();
        state.listeners.retain(|(n, _)| *n != id);
        state.usage_listeners.retain(|(n, _)| *n != id);
    }

    fn behind_rotation(&self, now: f64) -> bool {
        if let Some((at, value)) = self.state().rotation {
            if (now - at).abs() < ROTATION_PROBE_TTL_MS {
                return value;
            }
        }
        let value = url::Url::parse(&self.deps.base_url.anthropic_base_url())
            .is_ok_and(|u| matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")));
        self.state().rotation = Some((now, value));
        value
    }

    fn memo_usage(&self, now: f64) -> Option<PlanUsage> {
        let mut state = self.state();
        let usage = state.usage.as_ref()?;
        let (five_hour, seven_day) = (live_window(&usage.five_hour, now), live_window(&usage.seven_day, now));
        let observed_at_ms = usage.observed_at_ms;
        state.usage = (five_hour.is_some() || seven_day.is_some()).then_some(PlanUsage { five_hour, seven_day, observed_at_ms });
        state.usage.clone()
    }

    /// The reading in force, or `None` once both windows have reset.
    pub fn plan_usage(&self, now: f64) -> Option<PlanUsage> {
        let base = self.memo_usage(now);
        let rotating = self.behind_rotation(now);
        let Some(hist) = self.deps.quota.current_five_hour(now, rotating) else { return base };
        let memo_wins = !rotating && base.as_ref().is_some_and(|b| b.five_hour.is_some() && b.observed_at_ms >= hist.observed_at_ms);
        if memo_wins {
            return base;
        }
        Some(PlanUsage {
            five_hour: Some(PlanUsageWindow { utilization: hist.utilization, resets_at_ms: hist.resets_at_ms }),
            observed_at_ms: hist.observed_at_ms.max(base.as_ref().map_or(0.0, |b| b.observed_at_ms)),
            seven_day: base.and_then(|b| b.seven_day),
        })
    }

    fn tell_usage(&self, usage: Option<&PlanUsage>) {
        let listeners: Vec<UsageListener> = self.state().usage_listeners.iter().map(|(_, l)| l.clone()).collect();
        for listener in listeners {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(usage)));
        }
    }

    /// The newest reading wins.
    pub fn record_plan_usage(&self, five_hour: Option<PlanUsageWindow>, seven_day: Option<PlanUsageWindow>, now: f64) -> PlanUsage {
        let usage = PlanUsage { five_hour, seven_day, observed_at_ms: now };
        self.state().usage = Some(usage.clone());
        self.tell_usage(Some(&usage));
        usage
    }

    pub fn clear_plan_usage(&self) {
        {
            let mut state = self.state();
            state.rotation = None;
            if state.usage.take().is_none() {
                return;
            }
        }
        self.tell_usage(None);
    }

    /// `HH:MM` while the hold ends today, `DD/MM HH:MM` when it does not.
    pub fn hold_until_label(&self, until_ms: f64, now: f64) -> String {
        const INVALID: &str = "Invalid Date";
        // Beyond this a JavaScript `Date` is invalid.
        let zone = (self.deps.zone)();
        let valid = |ms: f64| (ms.is_finite() && ms.abs() <= 8.64e15).then(|| zoned_parts(ms as i64, &zone).ok()).flatten();
        let (until, today) = (valid(until_ms), valid(now));
        let time = until.map_or(INVALID.to_string(), |w| format!("{:02}:{:02}", w.hour, w.minute));
        if until.map(|w| (w.year, w.month, w.day)) == today.map(|w| (w.year, w.month, w.day)) {
            return time;
        }
        let day = until.map_or(INVALID.to_string(), |w| format!("{:02}/{:02}", w.day, w.month));
        format!("{day} {time}")
    }

    /// Claude's early stop, unless a person lifted it for this window.
    pub fn claude_early_stop(&self, now: f64, at_pct: Option<f64>) -> Option<EarlyStop> {
        let at_pct = at_pct.unwrap_or(PLAN_DISPATCH_HOLD_AT);
        let five = self.plan_usage(now)?.five_hour?;
        let resets_at_ms = five.resets_at_ms.filter(|r| *r > now)?;
        if five.utilization < at_pct || self.state().early_stop_lifted_until.is_some_and(|until| now < until) {
            return None;
        }
        Some(EarlyStop { utilization: five.utilization, resets_at_ms })
    }

    /// `false` when there is no margin to lift.
    /// A lift lasts until the window resets; a test that recorded that window takes it back.
    pub fn reset_claude_early_stop_lift(&self) {
        self.state().early_stop_lifted_until = None;
    }

    pub fn lift_claude_early_stop(&self, now: f64) -> bool {
        if self.provider_hold(now, None).is_some() {
            return false;
        }
        let Some(stop) = self.claude_early_stop(now, Some(PLAN_CLIENT_MARGIN_AT.min(PLAN_DISPATCH_HOLD_AT))) else { return false };
        self.state().early_stop_lifted_until = Some(stop.resets_at_ms);
        true
    }

    /// Who the dispatcher keeps in Todo, provider by provider.
    pub fn dispatch_brakes(&self, now: f64) -> Vec<DispatchBrake> {
        let mut out = Vec::new();
        let usage = self.plan_usage(now);
        let claude = self.provider_hold(now, None).or_else(|| self.provider_hold(now, Some(BOARD_HOLD_KEY)));
        let until = |h: &ProviderHold| (h.window != "api-down").then_some(h.until_ms);
        if let Some(claude) = claude {
            let read = match claude.window.as_str() {
                "five_hour" => usage.as_ref().and_then(|u| u.five_hour.as_ref()),
                "seven_day" => usage.as_ref().and_then(|u| u.seven_day.as_ref()),
                _ => None,
            };
            out.push(DispatchBrake {
                provider: "claude".into(),
                utilization: read.map(|r| r.utilization),
                until_ms: until(&claude),
                window: claude.window,
                liftable: None,
            });
        } else if let Some(five) = self.claude_early_stop(now, None).or_else(|| self.claude_early_stop(now, Some(PLAN_CLIENT_MARGIN_AT))) {
            out.push(DispatchBrake {
                provider: "claude".into(),
                window: "five_hour".into(),
                utilization: Some(five.utilization),
                until_ms: Some(five.resets_at_ms),
                liftable: Some(true),
            });
        }
        if let Some(codex) = self.provider_hold(now, Some("codex")) {
            out.push(DispatchBrake {
                provider: "codex".into(),
                utilization: None,
                until_ms: until(&codex),
                window: codex.window,
                liftable: None,
            });
        }
        out
    }
}
