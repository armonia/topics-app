//! Account logic of switchboard, ported from modules/switchboard/lib.mjs: per-token state read from the
//! rate-limit headers, usage caps, availability, the pickers and the rotation strategies.
//! Pure functions over plain data: the proxy and the API hold the lock and call these.
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub type Headers = HashMap<String, String>;

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// A JS number as JSON: integers without the ".0" that serde would print for an f64.
pub fn num(v: f64) -> Value {
    if v.is_finite() && v.fract() == 0.0 && v.abs() < 9.0e15 {
        json!(v as i64)
    } else if v.is_finite() {
        json!(v)
    } else {
        Value::Null
    }
}

pub fn fingerprint(token: &str) -> String {
    let d = Sha256::digest(token.as_bytes());
    d.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// parseFloat/Number on a header value: garbage reads as NaN in JS, here as 0 (it only feeds comparisons).
fn parse_num(s: &str) -> f64 {
    s.trim().parse::<f64>().unwrap_or(0.0)
}

pub const WINDOW_FULL: f64 = 0.9;
/// The weekly reserve left out of the proxy: the last 5% of each account (owner decision; it was 10%). Below it the
/// account is still picked. `WINDOW_FULL` stays the 5 h wall and the line that tells a model limit from a plan limit.
pub const WEEK_FULL: f64 = 0.95;
pub const MODEL_LIMIT_MIN_RETRY_SEC: f64 = 3600.0;
pub const CAP_LAST_RESORT: f64 = 0.95;
pub const MARGIN_HYSTERESIS: f64 = 1.25;
const WEEK_SEC: f64 = 7.0 * 86400.0;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AcctState {
    pub name: String,
    pub limited: bool,
    pub expired: bool,
    pub block_kind: Option<String>,
    pub reset_at: f64,
    pub reset_at7d: f64,
    pub retry_after: f64,
    pub utilization5h: f64,
    pub utilization7d: f64,
    pub no_five_hour: bool,
    /// When the use figures were last read: a refusal does not move it. Shown to the person as `fetchedAt`.
    pub updated_at: f64,
    /// When the account last said anything, reading or refusal: paces the probes.
    pub checked_at: f64,
}

/// A response that carries how much of a window is used: the only kind that counts as a reading.
pub fn is_reading(h: &Headers) -> bool {
    ["5h", "7d"].iter().any(|w| h.contains_key(&format!("anthropic-ratelimit-unified-{w}-utilization")))
}

impl AcctState {
    pub fn to_json(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("name".into(), json!(self.name));
        m.insert("limited".into(), json!(self.limited));
        m.insert("expired".into(), json!(self.expired));
        m.insert("blockKind".into(), self.block_kind.as_ref().map(|b| json!(b)).unwrap_or(Value::Null));
        m.insert("resetAt".into(), num(self.reset_at));
        m.insert("resetAt7d".into(), num(self.reset_at7d));
        m.insert("retryAfter".into(), num(self.retry_after));
        m.insert("utilization5h".into(), num(self.utilization5h));
        m.insert("utilization7d".into(), num(self.utilization7d));
        m.insert("noFiveHour".into(), json!(self.no_five_hour));
        m.insert("updatedAt".into(), num(self.updated_at));
        m
    }
}

pub const LIMIT_HEADERS: [&str; 5] = [
    "anthropic-ratelimit-unified-status",
    "anthropic-ratelimit-unified-5h-utilization",
    "anthropic-ratelimit-unified-7d-utilization",
    "anthropic-ratelimit-unified-5h-reset",
    "anthropic-ratelimit-unified-7d-reset",
];

/// fiveHourWindowGone: Some(true) when a full reading says the plan has no 5h window, Some(false) when a 5h header
/// is there, None when the response says nothing either way.
pub fn five_hour_window_gone(h: &Headers) -> Option<bool> {
    if ["utilization", "status", "reset"].iter().any(|f| h.contains_key(&format!("anthropic-ratelimit-unified-5h-{f}"))) {
        return Some(false);
    }
    let allowed = matches!(h.get("anthropic-ratelimit-unified-status").map(|s| s.as_str()), Some("allowed") | Some("allowed_warning"));
    if allowed && h.contains_key("anthropic-ratelimit-unified-7d-utilization") { Some(true) } else { None }
}

/// The 5h and 7d use a response shows by itself, when it says the account is allowed and leaves no window out:
/// None on a partial or refused reading, which proves nothing about a block.
fn allowed_windows(h: &Headers) -> Option<(f64, f64)> {
    if !matches!(h.get("anthropic-ratelimit-unified-status").map(|s| s.as_str()), Some("allowed") | Some("allowed_warning")) {
        return None;
    }
    let read = |k: &str| h.get(k).and_then(|v| v.trim().parse::<f64>().ok()).filter(|v| *v >= 0.0);
    let u7 = read("anthropic-ratelimit-unified-7d-utilization")?;
    let u5 = if five_hour_window_gone(h) == Some(true) { 0.0 } else { read("anthropic-ratelimit-unified-5h-utilization")? };
    Some((u5, u7))
}

#[derive(Clone, Default)]
pub struct StateManager {
    pub map: HashMap<String, AcctState>,
}

impl StateManager {
    pub fn get(&self, token: &str) -> Option<&AcctState> {
        self.map.get(token)
    }

    pub fn update(&mut self, token: &str, name: &str, h: &Headers, raw: Option<&Headers>, preserve_extra_usage: bool, forced_no_five: Option<bool>, now: f64) {
        let known = self.map.get(token).cloned();
        if !LIMIT_HEADERS.iter().any(|k| h.contains_key(*k)) {
            if let Some(mut k) = known {
                k.name = name.to_string();
                k.expired = false;
                self.map.insert(token.to_string(), k);
            }
            return;
        }
        let keep = |key: &str, prev: Option<f64>| h.get(key).map(|v| parse_num(v)).unwrap_or(prev.unwrap_or(0.0));
        let no_five = forced_no_five.or_else(|| five_hour_window_gone(raw.unwrap_or(h))).unwrap_or(known.as_ref().is_some_and(|k| k.no_five_hour));
        let u5h = if no_five { 0.0 } else { keep("anthropic-ratelimit-unified-5h-utilization", known.as_ref().map(|k| k.utilization5h)) };
        let u7d = keep("anthropic-ratelimit-unified-7d-utilization", known.as_ref().map(|k| k.utilization7d));
        let r5 = if no_five { 0.0 } else { keep("anthropic-ratelimit-unified-5h-reset", known.as_ref().map(|k| k.reset_at)) };
        let r7 = keep("anthropic-ratelimit-unified-7d-reset", known.as_ref().map(|k| k.reset_at7d));
        let prev = known.unwrap_or_default();
        let read_at = if is_reading(h) { now } else { prev.updated_at };
        let retain_extra = preserve_extra_usage && prev.block_kind.as_deref() == Some("extra-usage");
        let status = h.get("anthropic-ratelimit-unified-status").map(|s| s.as_str());
        // A long model block that the windows just read contradict (a quota reset, a plan limit filed as a model
        // one) ends with this reading. `raw` is what the upstream said, `h` may be the probe's digest of it.
        let lifted = status != Some("limited")
            && allowed_windows(raw.unwrap_or(h)).is_some_and(|(a, b)| {
                is_misfiled_model_cooldown(&json!({"blockKind": prev.block_kind, "retryAfter": prev.retry_after, "utilization5h": a, "utilization7d": b}), now)
            });
        let active = if !lifted && prev.retry_after > 0.0 && prev.retry_after > now { prev.retry_after } else { 0.0 };
        self.map.insert(
            token.to_string(),
            AcctState {
                name: name.to_string(),
                limited: status == Some("limited") || active > 0.0,
                expired: false,
                block_kind: if active > 0.0 {
                    prev.block_kind.clone()
                } else if retain_extra {
                    Some("extra-usage".into())
                } else {
                    None
                },
                reset_at: r5,
                reset_at7d: r7,
                retry_after: active,
                utilization5h: u5h,
                utilization7d: u7d,
                no_five_hour: no_five,
                updated_at: read_at,
                checked_at: now,
            },
        );
    }

    pub fn hydrate(&mut self, token: &str, name: &str, ps: &Value) {
        let f = |k: &str| ps.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
        self.map.insert(
            token.to_string(),
            AcctState {
                name: name.to_string(),
                limited: ps.get("limited").and_then(|v| v.as_bool()).unwrap_or(false),
                expired: false,
                block_kind: ps.get("blockKind").and_then(|v| v.as_str()).map(String::from),
                reset_at: f("resetAt"),
                reset_at7d: f("resetAt7d"),
                retry_after: f("retryAfter"),
                utilization5h: f("utilization5h"),
                utilization7d: f("utilization7d"),
                no_five_hour: ps.get("noFiveHour").and_then(|v| v.as_bool()).unwrap_or(false),
                updated_at: f("updatedAt"),
                checked_at: f("checkedAt").max(f("updatedAt")),
            },
        );
    }

    pub fn mark_limited(&mut self, token: &str, name: &str, retry_after_sec: f64, block_kind: Option<&str>, now: f64) {
        let e = self.map.entry(token.to_string()).or_default();
        e.name = name.to_string();
        e.limited = true;
        if let Some(b) = block_kind {
            e.block_kind = Some(b.to_string());
        }
        if retry_after_sec != 0.0 {
            e.retry_after = now + retry_after_sec * 1000.0;
        }
        e.checked_at = now;
    }

    pub fn mark_expired(&mut self, token: &str, name: &str, now: f64) {
        let e = self.map.entry(token.to_string()).or_default();
        e.name = name.to_string();
        e.expired = true;
        e.checked_at = now;
    }

    pub fn clear_billing_cooldown(&mut self, token: &str, now: f64) {
        if let Some(e) = self.map.get_mut(token) {
            if e.retry_after > 0.0 {
                e.retry_after = 0.0;
                e.block_kind = None;
                e.checked_at = now;
            }
        }
    }
}

#[derive(Clone, Debug)]
pub struct Account {
    pub name: String,
    pub label: String,
    pub token: String,
    pub creds: Value,
    pub expires_at: f64,
    pub priority: f64,
    pub disabled: bool,
    pub cap5: Option<f64>,
    pub cap7: Option<f64>,
    pub cap_override: (Option<i64>, Option<i64>),
    pub cap_softened: bool,
}

impl Account {
    pub fn display(&self) -> &str {
        if self.label.is_empty() { &self.name } else { &self.label }
    }
}

pub fn effective_utilization(st: Option<&AcctState>, five: bool, now: f64) -> f64 {
    let Some(st) = st else { return 0.0 };
    let now_sec = (now / 1000.0).floor();
    if five {
        if st.reset_at != 0.0 && st.reset_at < now_sec { 0.0 } else { st.utilization5h }
    } else if st.reset_at7d != 0.0 && st.reset_at7d < now_sec {
        0.0
    } else {
        st.utilization7d
    }
}

fn as_number(v: &Value) -> Option<f64> {
    match v {
        Value::Null => None,
        Value::String(s) if s.trim().is_empty() => None,
        Value::String(s) => s.trim().parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(f64::from(u8::from(*b))),
        _ => None,
    }
}

/// normalizeCapPercent: a percent in (0, 100) becomes a fraction, anything else means "no cap".
pub fn normalize_cap(v: &Value) -> Option<f64> {
    let n = as_number(v)?;
    if !n.is_finite() || n <= 0.0 || n >= 100.0 { None } else { Some(n / 100.0) }
}

/// Math.round: halves go up, also for negatives.
pub fn js_round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// sanitizeCapPercent of dashboard.mjs: an integer 1..99 or null.
pub fn sanitize_cap_percent(v: &Value) -> Option<i64> {
    let r = js_round(as_number(v)?);
    if !r.is_finite() || r <= 0.0 || r >= 100.0 { None } else { Some(r as i64) }
}

pub fn resolve_caps(own: (Option<i64>, Option<i64>), global: (Option<i64>, Option<i64>)) -> (Option<f64>, Option<f64>) {
    let pick = |o: Option<i64>, g: Option<i64>| match o {
        Some(v) => normalize_cap(&json!(v)),
        None => g.and_then(|g| normalize_cap(&json!(g))),
    };
    (pick(own.0, global.0), pick(own.1, global.1))
}

/// A weekly cap is a reserve for the rest of the week, and what it holds back is lost at the reset: it shrinks pro
/// rata with the time left, so a 60% cap holds back 40% with a week to go and 4% with 17 h (25/11: 35% of a week
/// that reset the next day sat idle behind a 60% cap while the proxy burned a fresh account). Unknown reset = whole.
pub fn cap7_now(cap7: f64, st: Option<&AcctState>, now: f64) -> f64 {
    let now_sec = (now / 1000.0).floor();
    match st.map(|s| s.reset_at7d).filter(|r| *r > now_sec) {
        Some(reset) => 1.0 - (1.0 - cap7) * ((reset - now_sec) / WEEK_SEC).min(1.0),
        None => cap7,
    }
}

pub fn is_over_cap(a: &Account, sm: &StateManager, now: f64) -> bool {
    if a.cap5.is_none() && a.cap7.is_none() {
        return false;
    }
    let st = sm.get(&a.token);
    if a.cap5.is_some_and(|c| effective_utilization(st, true, now) >= c) {
        return true;
    }
    a.cap7.is_some_and(|c| effective_utilization(st, false, now) >= cap7_now(c, st, now))
}

pub struct CapState {
    pub over5h: bool,
    pub over7d: bool,
    pub free_at: f64,
}

pub fn usage_cap_state(a: &Account, sm: &StateManager, now: f64) -> CapState {
    let st = sm.get(&a.token);
    let over5h = a.cap5.is_some_and(|c| effective_utilization(st, true, now) >= c);
    let over7d = a.cap7.is_some_and(|c| effective_utilization(st, false, now) >= cap7_now(c, st, now));
    let mut free_at = 0.0;
    if over5h || over7d {
        let mut resets = Vec::new();
        if over5h {
            resets.push(st.map(|s| s.reset_at).unwrap_or(0.0) * 1000.0);
        }
        if over7d {
            resets.push(st.map(|s| s.reset_at7d).unwrap_or(0.0) * 1000.0);
        }
        free_at = if resets.iter().any(|r| *r == 0.0) { 0.0 } else { resets.iter().cloned().fold(f64::MIN, f64::max) };
    }
    CapState { over5h, over7d, free_at }
}

pub fn is_available(token: &str, expires_at: f64, sm: &StateManager, now: f64) -> bool {
    let now_sec = (now / 1000.0).floor();
    if expires_at != 0.0 && expires_at < now {
        return false;
    }
    let Some(st) = sm.get(token) else { return true };
    if st.expired {
        return false;
    }
    if st.limited {
        if st.retry_after != 0.0 && st.retry_after >= now {
            return false;
        }
        if st.reset_at != 0.0 && st.reset_at >= now_sec {
            return false;
        }
    }
    true
}

pub fn is_selectable(a: &Account, sm: &StateManager, exclude: &HashSet<String>, now: f64) -> bool {
    !exclude.contains(&a.token) && !a.disabled && is_available(&a.token, a.expires_at, sm, now) && !is_over_cap(a, sm, now)
}

pub fn soften_caps_when_alone(accounts: Vec<Account>, sm: &StateManager, now: f64) -> Vec<Account> {
    let none = HashSet::new();
    if accounts.iter().any(|a| is_selectable(a, sm, &none, now)) {
        return accounts;
    }
    accounts
        .into_iter()
        .map(|mut a| {
            if a.cap5.is_some() || a.cap7.is_some() {
                a.cap5 = a.cap5.map(|c| c.max(CAP_LAST_RESORT));
                a.cap7 = a.cap7.map(|c| c.max(CAP_LAST_RESORT));
                a.cap_softened = true;
            }
            a
        })
        .collect()
}

pub fn is_misfiled_model_cooldown(ps: &Value, now: f64) -> bool {
    let f = |k: &str| ps.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
    ps.get("blockKind").and_then(|v| v.as_str()) == Some("model")
        && f("retryAfter") - now >= MODEL_LIMIT_MIN_RETRY_SEC * 1000.0
        && f("utilization5h").max(f("utilization7d")) < WINDOW_FULL
}

pub fn account_free_at(st: Option<&AcctState>) -> f64 {
    let Some(st) = st else { return 0.0 };
    let after_cooldown = if st.retry_after != 0.0 { st.retry_after + 1.0 } else { 0.0 };
    let after_reset = if st.reset_at != 0.0 { (st.reset_at + 1.0) * 1000.0 } else { 0.0 };
    after_cooldown.max(after_reset)
}

pub fn hold_after_429(st: Option<&AcctState>, now_sec: f64) -> f64 {
    let Some(st) = st else { return 300.0 };
    let until = if st.utilization7d >= 1.0 && st.reset_at7d > now_sec { st.reset_at7d } else { st.reset_at };
    if until > now_sec { js_round(until - now_sec) } else { 300.0 }
}

fn score(token: &str, sm: &StateManager) -> f64 {
    sm.get(token).map(|s| s.utilization5h).unwrap_or(0.0)
}

fn score_conserve(token: &str, sm: &StateManager) -> f64 {
    sm.get(token).map(|s| s.utilization7d * 100.0 + s.utilization5h).unwrap_or(0.0)
}

fn candidates<'a>(accounts: &'a [Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Vec<&'a Account> {
    accounts.iter().filter(|a| is_selectable(a, sm, exclude, now)).collect()
}

fn cmp(a: f64, b: f64) -> std::cmp::Ordering {
    a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal)
}

/// Array.prototype.sort is stable: so is sort_by, and ties keep directory order like in Node.
pub fn pick_best(accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Option<Account> {
    let week_full = |a: &Account| if effective_utilization(sm.get(&a.token), false, now) >= WEEK_FULL { 1.0 } else { 0.0 };
    let mut c = candidates(accounts, sm, exclude, now);
    c.sort_by(|a, b| cmp(week_full(a), week_full(b)).then(cmp(score(&a.token, sm), score(&b.token, sm))));
    c.first().map(|a| (*a).clone())
}

pub fn pick_drain_first(accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Option<Account> {
    let mut c = candidates(accounts, sm, exclude, now);
    c.sort_by(|a, b| cmp(score(&b.token, sm), score(&a.token, sm)));
    c.first().map(|a| (*a).clone())
}

pub fn pick_conserve(accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Option<Account> {
    let mut c = candidates(accounts, sm, exclude, now);
    c.sort_by(|a, b| cmp(score_conserve(&b.token, sm), score_conserve(&a.token, sm)));
    c.first().map(|a| (*a).clone())
}

pub fn pick_reset_first(accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Option<Account> {
    let now_sec = (now / 1000.0).floor();
    let reset_of = |a: &Account| sm.get(&a.token).filter(|s| s.reset_at7d != 0.0 && s.reset_at7d > now_sec).map(|s| s.reset_at7d).unwrap_or(f64::INFINITY);
    let mut c: Vec<&Account> = candidates(accounts, sm, exclude, now).into_iter().filter(|a| sm.get(&a.token).map(|s| s.utilization7d).unwrap_or(0.0) < WEEK_FULL).collect();
    c.sort_by(|a, b| cmp(reset_of(a), reset_of(b)).then(cmp(score(&a.token, sm), score(&b.token, sm))));
    c.first().map(|a| (*a).clone())
}

pub fn weekly_margin(st: Option<&AcctState>, now: f64) -> f64 {
    let now_sec = (now / 1000.0).floor();
    let used = st.map(|s| s.utilization7d).unwrap_or(0.0).clamp(0.0, 1.0);
    let reset = st.filter(|s| s.reset_at7d != 0.0 && s.reset_at7d > now_sec).map(|s| s.reset_at7d).unwrap_or(now_sec + WEEK_SEC);
    (1.0 - used) * 100.0 / ((reset - now_sec) / 86400.0).max(1.0 / 24.0)
}

pub fn pick_most_margin(accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Option<(Account, f64)> {
    let mut c: Vec<(&Account, f64)> = candidates(accounts, sm, exclude, now)
        .into_iter()
        .filter(|a| sm.get(&a.token).map(|s| s.utilization7d).unwrap_or(0.0) < WEEK_FULL)
        .map(|a| (a, weekly_margin(sm.get(&a.token), now)))
        .collect();
    c.sort_by(|a, b| cmp(b.1, a.1).then(cmp(score(&a.0.token, sm), score(&b.0.token, sm))));
    c.first().map(|(a, m)| ((*a).clone(), *m))
}

pub fn pick_any_untried(accounts: &[Account], exclude: &HashSet<String>, sm: Option<&StateManager>, now: f64) -> Option<Account> {
    // An account in a recorded 429 cooldown is skipped: asking it again only burns a request (card 2cee258d).
    let cooling = |a: &Account| sm.and_then(|sm| sm.get(&a.token)).is_some_and(|st| st.limited && st.retry_after != 0.0 && st.retry_after >= now);
    accounts.iter().find(|a| !exclude.contains(&a.token) && !a.disabled && !cooling(a) && !sm.is_some_and(|sm| is_over_cap(a, sm, now))).cloned()
}

pub fn pick_by_priority(accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Option<Account> {
    let mut c = candidates(accounts, sm, exclude, now);
    c.sort_by(|a, b| cmp(b.priority, a.priority).then(cmp(score(&a.token, sm), score(&b.token, sm))).then(a.name.cmp(&b.name)));
    c.first().map(|a| (*a).clone())
}

pub const ROTATION_STRATEGIES: [&str; 9] = ["sticky", "conserve", "round-robin", "spread", "drain-first", "balance", "priority", "reset-first", "margin"];
pub const ROTATION_INTERVALS: [f64; 4] = [15.0, 30.0, 60.0, 120.0];

pub struct StrategyPick {
    pub account: Option<Account>,
    pub rotated: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn pick_by_strategy(strategy: &str, interval_min: f64, current: Option<&str>, last_rotation: f64, accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> StrategyPick {
    let none = || StrategyPick { account: None, rotated: false };
    let current_acct = current.and_then(|t| accounts.iter().find(|a| a.token == t));
    let current_available = match (current, current_acct) {
        (Some(t), Some(a)) => !t.is_empty() && is_available(t, a.expires_at, sm, now) && !is_over_cap(a, sm, now),
        _ => false,
    };
    if !current_available {
        let best = if strategy == "priority" {
            pick_by_priority(accounts, sm, exclude, now)
        } else {
            (if strategy == "margin" { pick_most_margin(accounts, sm, exclude, now).map(|x| x.0) } else { None }).or_else(|| pick_best(accounts, sm, exclude, now))
        };
        let rotated = best.is_some();
        return StrategyPick { account: best, rotated };
    }
    let cur = current.unwrap_or("");
    let differs = |p: Option<Account>| match p {
        Some(a) if a.token != cur => StrategyPick { account: Some(a), rotated: true },
        _ => StrategyPick { account: None, rotated: false },
    };
    match strategy {
        "sticky" => none(),
        "conserve" => differs(pick_conserve(accounts, sm, exclude, now)),
        "round-robin" => {
            let interval = (if interval_min > 0.0 { interval_min } else { 60.0 }) * 60_000.0;
            if now - last_rotation < interval { none() } else { differs(pick_best(accounts, sm, exclude, now)) }
        }
        "spread" => differs(pick_best(accounts, sm, exclude, now)),
        "drain-first" => differs(pick_drain_first(accounts, sm, exclude, now)),
        "reset-first" => differs(pick_reset_first(accounts, sm, exclude, now)),
        "margin" => {
            let Some((best, margin)) = pick_most_margin(accounts, sm, exclude, now) else { return none() };
            if best.token == cur {
                return none();
            }
            let cs = sm.get(cur);
            let must_leave = exclude.contains(cur) || cs.map(|s| s.utilization7d).unwrap_or(0.0) >= WEEK_FULL;
            if !must_leave && margin <= weekly_margin(cs, now) * MARGIN_HYSTERESIS {
                return none();
            }
            StrategyPick { account: Some(best), rotated: true }
        }
        "priority" => differs(pick_by_priority(accounts, sm, exclude, now)),
        _ => none(),
    }
}

/// toLocaleTimeString('en-GB', {hour, minute}) in the machine's zone, through date(1): no tz database in the binary.
pub fn hhmm_local(epoch_sec: f64) -> String {
    let out = std::process::Command::new("date").args(["-r", &format!("{}", epoch_sec as i64), "+%H:%M"]).output();
    out.ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "unknown".into())
}

pub fn earliest_reset(sm: &StateManager, now: f64) -> Option<f64> {
    let now_sec = (now / 1000.0).floor();
    let mut earliest = f64::INFINITY;
    for st in sm.map.values() {
        if st.reset_at != 0.0 && st.reset_at > now_sec && st.reset_at < earliest {
            earliest = st.reset_at;
        }
        if st.reset_at7d != 0.0 && st.reset_at7d > now_sec && st.reset_at7d < earliest {
            earliest = st.reset_at7d;
        }
    }
    earliest.is_finite().then_some(earliest)
}

pub fn is_retryable_upstream(status: u16) -> bool {
    matches!(status, 529 | 500 | 502 | 503 | 504)
}

pub const UPSTREAM_RETRY_BACKOFF_MS: [u64; 3] = [1000, 2000, 4000];

/// The `mcp_` + letter tool names Anthropic rejects with a misleading "extra usage" 400.
pub fn is_reserved_tool_name(n: &str) -> bool {
    let b = n.as_bytes();
    b.len() > 4 && n.starts_with("mcp_") && b[4].is_ascii_alphabetic()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acct(name: &str, token: &str) -> Account {
        Account { name: name.into(), label: String::new(), token: token.into(), creds: Value::Null, expires_at: 0.0, priority: 0.0, disabled: false, cap5: None, cap7: None, cap_override: (None, None), cap_softened: false }
    }

    fn hdr(pairs: &[(&str, &str)]) -> Headers {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn fingerprint_matches_node() {
        // createHash('sha256').update('abc').digest('hex').slice(0, 16)
        assert_eq!(fingerprint("abc"), "ba7816bf8f01cfea");
    }

    #[test]
    fn headerless_response_keeps_the_last_reading() {
        let mut sm = StateManager::default();
        sm.update("t", "a", &hdr(&[("anthropic-ratelimit-unified-5h-utilization", "0.54"), ("anthropic-ratelimit-unified-5h-reset", "100")]), None, false, None, 1.0);
        sm.update("t", "a", &hdr(&[]), None, false, None, 2.0);
        assert_eq!(sm.get("t").unwrap().utilization5h, 0.54);
        assert_eq!(sm.get("t").unwrap().reset_at, 100.0);
    }

    #[test]
    fn plan_without_five_hour_window() {
        let h = hdr(&[("anthropic-ratelimit-unified-status", "allowed"), ("anthropic-ratelimit-unified-7d-utilization", "0.2")]);
        assert_eq!(five_hour_window_gone(&h), Some(true));
        let mut sm = StateManager::default();
        sm.update("t", "a", &h, None, false, None, 1.0);
        assert!(sm.get("t").unwrap().no_five_hour);
        assert_eq!(five_hour_window_gone(&hdr(&[("anthropic-ratelimit-unified-5h-reset", "1")])), Some(false));
    }

    /// 22/12: a week at 100% was held as a model block for five days; a quota reset took it back to 1% and the
    /// account stayed limited.
    #[test]
    fn fresh_reading_under_the_windows_lifts_a_long_model_block() {
        let now = 1_800_000_000_000.0;
        let no_five = hdr(&[("anthropic-ratelimit-unified-status", "allowed"), ("anthropic-ratelimit-unified-7d-utilization", "0.01")]);
        let warned = hdr(&[("anthropic-ratelimit-unified-status", "allowed_warning"), ("anthropic-ratelimit-unified-5h-utilization", "0.1"), ("anthropic-ratelimit-unified-7d-utilization", "0.8")]);
        for h in [no_five, warned] {
            let mut sm = StateManager::default();
            sm.mark_limited("t", "a", 5.0 * 86400.0, Some("model"), now);
            sm.update("t", "a", &h, None, false, None, now + 1000.0);
            let st = sm.get("t").unwrap();
            assert!(!st.limited, "{st:?}");
            assert_eq!(st.block_kind, None);
            assert_eq!(st.retry_after, 0.0);
        }
    }

    #[test]
    fn partial_refused_or_full_reading_keeps_the_block() {
        let now = 1_800_000_000_000.0;
        const S: &str = "anthropic-ratelimit-unified-status";
        const U5: &str = "anthropic-ratelimit-unified-5h-utilization";
        const R5: &str = "anthropic-ratelimit-unified-5h-reset";
        const U7: &str = "anthropic-ratelimit-unified-7d-utilization";
        let good = hdr(&[(S, "allowed"), (U5, "0.1"), (U7, "0.01")]);
        let kept = |kind: &str, retry_sec: f64, h: &Headers, why: &str| {
            let mut sm = StateManager::default();
            sm.mark_limited("t", "a", retry_sec, Some(kind), now);
            sm.update("t", "a", h, None, false, None, now + 1000.0);
            let st = sm.get("t").unwrap();
            assert!(st.limited, "{why}: {st:?}");
            assert_eq!(st.block_kind.as_deref(), Some(kind), "{why}");
            assert_eq!(st.retry_after, now + retry_sec * 1000.0, "{why}");
        };
        for (why, h) in [
            ("no status", hdr(&[(U5, "0.1"), (U7, "0.01")])),
            ("no weekly window", hdr(&[(S, "allowed"), (U5, "0.1")])),
            ("5h window there but not read", hdr(&[(S, "allowed"), (R5, "100"), (U7, "0.01")])),
            ("unreadable number", hdr(&[(S, "allowed"), (U5, "0.1"), (U7, "")])),
            ("rejected", hdr(&[(S, "rejected"), (U5, "0.1"), (U7, "0.01")])),
            ("limited", hdr(&[(S, "limited"), (U5, "0.1"), (U7, "0.01")])),
            ("5h full", hdr(&[(S, "allowed"), (U5, "0.9"), (U7, "0.01")])),
            ("week full", hdr(&[(S, "allowed"), (U5, "0.1"), (U7, "1")])),
        ] {
            kept("model", 5.0 * 86400.0, &h, why);
        }
        for kind in ["billing", "permission", "extra-usage"] {
            kept(kind, 6.0 * 3600.0, &good, kind);
        }
        kept("model", 600.0, &good, "a short cooldown runs its course");
    }

    #[test]
    fn last_resort_pick_skips_accounts_in_429_cooldown() {
        let mut sm = StateManager::default();
        sm.mark_limited("t1", "a", 3600.0, None, 1000.0);
        let accounts = vec![acct("a", "t1"), acct("b", "t2")];
        let none = HashSet::new();
        assert_eq!(pick_any_untried(&accounts, &none, Some(&sm), 2000.0).unwrap().name, "b");
        let only_a = vec![acct("a", "t1")];
        assert!(pick_any_untried(&only_a, &none, Some(&sm), 2000.0).is_none());
        assert!(pick_any_untried(&only_a, &none, Some(&sm), 1000.0 + 3_600_001.0).is_some());
    }

    #[test]
    fn caps_and_softening() {
        let mut sm = StateManager::default();
        sm.update("t", "a", &hdr(&[("anthropic-ratelimit-unified-5h-utilization", "0.92")]), None, false, None, 1.0);
        let mut a = acct("a", "t");
        a.cap5 = Some(0.9);
        assert!(is_over_cap(&a, &sm, 1.0));
        let soft = soften_caps_when_alone(vec![a], &sm, 1.0);
        assert!(soft[0].cap_softened);
        assert_eq!(soft[0].cap5, Some(0.95));
        assert!(!is_over_cap(&soft[0], &sm, 1.0));
    }

    #[test]
    fn strategies_follow_lib() {
        let mut sm = StateManager::default();
        let now = 1_800_000_000_000.0;
        sm.update("ta", "a", &hdr(&[("anthropic-ratelimit-unified-5h-utilization", "0.5"), ("anthropic-ratelimit-unified-7d-utilization", "0.5")]), None, false, None, now);
        sm.update("tb", "b", &hdr(&[("anthropic-ratelimit-unified-5h-utilization", "0.1"), ("anthropic-ratelimit-unified-7d-utilization", "0.1")]), None, false, None, now);
        let accts = vec![acct("a", "ta"), acct("b", "tb")];
        let ex = HashSet::new();
        assert_eq!(pick_best(&accts, &sm, &ex, now).unwrap().name, "b");
        assert_eq!(pick_conserve(&accts, &sm, &ex, now).unwrap().name, "a");
        assert_eq!(pick_drain_first(&accts, &sm, &ex, now).unwrap().name, "a");
        let p = pick_by_strategy("spread", 60.0, Some("ta"), 0.0, &accts, &sm, &ex, now);
        assert_eq!(p.account.unwrap().name, "b");
        let p = pick_by_strategy("sticky", 60.0, Some("ta"), 0.0, &accts, &sm, &ex, now);
        assert!(p.account.is_none());
        sm.mark_limited("ta", "a", 600.0, Some("model"), now);
        let p = pick_by_strategy("sticky", 60.0, Some("ta"), 0.0, &accts, &sm, &ex, now);
        assert_eq!(p.account.unwrap().name, "b");
    }

    /// 25/11, 20:23: the old account (65% used, 60% cap) resets in 16.6 h, the fresh one (24%) in 6.4 days.
    #[test]
    fn weekly_cap_shrinks_before_the_reset() {
        let now = 1_795_634_580_000.0;
        let now_sec = now / 1000.0;
        let week = |u: &str, reset: f64| hdr(&[("anthropic-ratelimit-unified-7d-utilization", u), ("anthropic-ratelimit-unified-7d-reset", &format!("{reset}"))]);
        let mut sm = StateManager::default();
        sm.update("told", "old", &week("0.65", now_sec + 16.6 * 3600.0), None, false, None, now);
        sm.update("tnew", "new", &week("0.24", now_sec + 6.36 * 86400.0), None, false, None, now);
        let mut old = acct("old", "told");
        old.cap7 = Some(0.6);
        let accts = vec![old.clone(), acct("new", "tnew")];
        let ex = HashSet::new();

        assert!((cap7_now(0.6, sm.get("told"), now) - 0.96).abs() < 0.005);
        assert!(!is_over_cap(&old, &sm, now));
        assert!(!usage_cap_state(&old, &sm, now).over7d);
        let p = pick_by_strategy("margin", 60.0, Some("tnew"), 0.0, &accts, &sm, &ex, now);
        assert_eq!(p.account.map(|a| a.name), Some("old".into()));

        // a week away the reserve is whole again
        sm.update("told", "old", &week("0.65", now_sec + WEEK_SEC), None, false, None, now);
        assert!(is_over_cap(&old, &sm, now));
        // no reset known: whole reserve, never a guess
        assert_eq!(cap7_now(0.6, None, now), 0.6);
        // the last 5% (WEEK_FULL) stays out of the proxy even under a shrunk cap; 10% is no longer held back
        sm.update("told", "old", &week("0.91", now_sec + 3600.0), None, false, None, now);
        assert!(!is_over_cap(&old, &sm, now));
        let p = pick_by_strategy("margin", 60.0, Some("tnew"), 0.0, &accts, &sm, &ex, now);
        assert_eq!(p.account.map(|a| a.name), Some("old".into()));
        sm.update("told", "old", &week("0.96", now_sec + 3600.0), None, false, None, now);
        assert!(!is_over_cap(&old, &sm, now));
        let p = pick_by_strategy("margin", 60.0, Some("told"), 0.0, &accts, &sm, &ex, now);
        assert_eq!(p.account.map(|a| a.name), Some("new".into()));
    }

    #[test]
    fn reserved_names() {
        assert!(is_reserved_tool_name("mcp_call"));
        assert!(!is_reserved_tool_name("mcp__gateway__x"));
        assert!(!is_reserved_tool_name("mcp_1"));
        assert!(!is_reserved_tool_name("mcp_"));
    }

    #[test]
    fn cap_percent_rounding() {
        assert_eq!(sanitize_cap_percent(&json!(49.5)), Some(50));
        assert_eq!(sanitize_cap_percent(&json!(100)), None);
        assert_eq!(sanitize_cap_percent(&json!("")), None);
    }
}
