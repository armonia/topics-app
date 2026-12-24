//! `shared/provider-hold.ts`: the provider hold as it crosses the wire. Also
//! holds the few JavaScript semantics the modules of group g6 share.

use serde::{Deserialize, Serialize};

/// `five_hour`, `seven_day`, `usage_limit` or `api-down`.
pub type UsageWindowKind = String;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanUsageWindow {
    pub utilization: f64,
    pub resets_at_ms: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanUsage {
    pub five_hour: Option<PlanUsageWindow>,
    pub seven_day: Option<PlanUsageWindow>,
    pub observed_at_ms: f64,
}

pub const PLAN_USAGE_WARN_AT: f64 = 50.0;
pub const PLAN_DISPATCH_HOLD_AT: f64 = 90.0;
pub const PLAN_CLIENT_MARGIN_AT: f64 = 70.0;
pub const PLAN_PRIORITY_CARD_MIN: u32 = 3;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHold {
    pub until_ms: f64,
    pub window: UsageWindowKind,
    pub reason: String,
    pub since_ms: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DispatchBrake {
    /// "claude" or "codex".
    pub provider: String,
    pub window: UsageWindowKind,
    pub utilization: Option<f64>,
    pub until_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub liftable: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HeldCard {
    pub task_id: String,
    pub project_id: String,
    pub provider: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DispatchSpendStop {
    pub spent_cents: f64,
    pub cap_cents: f64,
    pub until_ms: Option<f64>,
    pub task_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DispatchWork {
    pub held: Vec<HeldCard>,
    pub working: std::collections::BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spend: Option<DispatchSpendStop>,
}

/// "claude", "codex" or none.
pub fn provider_hold_key(provider: &str) -> Option<&'static str> {
    match provider {
        "codex" => Some("codex"),
        "topics" | "claude-code" | "claude-code-team" | "jcode" => Some("claude"),
        _ => None,
    }
}

pub fn provider_hold_label(key: &str) -> &'static str {
    if key == "codex" {
        "Codex"
    } else {
        "Claude"
    }
}

pub fn is_plan_wait_reason(error: Option<&str>) -> bool {
    let Some(error) = error else { return false };
    ["claude", "codex"].iter().any(|k| error.starts_with(&format!("{}: ", provider_hold_label(k))))
}

/// The instant of `(resets_at: <ISO UTC>)`, or `None`.
pub fn read_declared_reset(text: Option<&str>) -> Option<f64> {
    let text = text.unwrap_or("");
    let mut from = 0;
    while let Some(at) = text[from..].find("resets_at:") {
        let after = from + at + "resets_at:".len();
        if let Some(instant) = utc_instant_prefix(text[after..].trim_start_matches(is_js_space)) {
            let ms = js_date_parse(instant);
            return ms.is_finite().then_some(ms);
        }
        from = from + at + 1;
    }
    None
}

/// The leading `\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z` of `s`.
fn utc_instant_prefix(s: &str) -> Option<&str> {
    let b = s.as_bytes();
    let shape = b"dddd-dd-ddTdd:dd:dd";
    if b.len() <= shape.len() || !shape.iter().zip(b).all(|(p, c)| if *p == b'd' { c.is_ascii_digit() } else { p == c }) {
        return None;
    }
    let mut end = shape.len();
    if b[end] == b'.' {
        let digits = b[end + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        end += 1 + digits;
    }
    (b.get(end) == Some(&b'Z')).then(|| &s[..=end])
}

// ── JavaScript semantics shared by the modules of group g6 ────────────────

/// What `\s` and `String.prototype.trim` call white space.
pub(crate) fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// JavaScript truthiness of a JSON value; absent is `undefined`.
pub(crate) fn truthy(v: Option<&serde_json::Value>) -> bool {
    use serde_json::Value;
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// Days since 1970-01-01 of a civil date (`day` may overflow the month).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// `Date.parse` for the ISO forms (`YYYY[-MM[-DD]]`, then `T` or a space, the
/// time and `Z` or an offset). `NaN` for anything else. A date-time without an
/// offset is read as UTC (JavaScript reads it in the process's zone), and the
/// free-form dates JavaScript also accepts are not.
pub(crate) fn js_date_parse(s: &str) -> f64 {
    parse_iso(s).unwrap_or(f64::NAN)
}

fn parse_iso(s: &str) -> Option<f64> {
    fn number(b: &[u8], at: &mut usize, len: usize) -> Option<i64> {
        let part = b.get(*at..*at + len)?;
        if !part.iter().all(u8::is_ascii_digit) {
            return None;
        }
        *at += len;
        Some(part.iter().fold(0, |n, c| n * 10 + i64::from(c - b'0')))
    }
    let b = s.as_bytes();
    let mut at = 0;
    let year = match b.first() {
        Some(&sign @ (b'+' | b'-')) => {
            at = 1;
            let y = number(b, &mut at, 6)?;
            if sign == b'-' {
                -y
            } else {
                y
            }
        }
        _ => number(b, &mut at, 4)?,
    };
    let (mut month, mut day) = (1, 1);
    if b.get(at) == Some(&b'-') {
        at += 1;
        month = number(b, &mut at, 2)?;
        if b.get(at) == Some(&b'-') {
            at += 1;
            day = number(b, &mut at, 2)?;
        }
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (mut h, mut m, mut sec, mut milli, mut offset) = (0, 0, 0, 0, 0);
    if matches!(b.get(at), Some(b'T' | b't' | b' ')) {
        at += 1;
        h = number(b, &mut at, 2)?;
        if b.get(at) != Some(&b':') {
            return None;
        }
        at += 1;
        m = number(b, &mut at, 2)?;
        if b.get(at) == Some(&b':') {
            at += 1;
            sec = number(b, &mut at, 2)?;
            if b.get(at) == Some(&b'.') {
                at += 1;
                let digits = b[at..].iter().take_while(|c| c.is_ascii_digit()).count();
                if digits == 0 {
                    return None;
                }
                for i in 0..3 {
                    milli = milli * 10 + if i < digits { i64::from(b[at + i] - b'0') } else { 0 };
                }
                at += digits;
            }
        }
        match b.get(at) {
            Some(b'Z' | b'z') => at += 1,
            Some(&sign @ (b'+' | b'-')) => {
                at += 1;
                let oh = number(b, &mut at, 2)?;
                if b.get(at) == Some(&b':') {
                    at += 1;
                }
                let om = number(b, &mut at, 2)?;
                offset = (oh * 60 + om) * if sign == b'-' { -1 } else { 1 };
            }
            _ => {}
        }
        if h > 24 || m > 59 || sec > 59 || (h == 24 && (m, sec, milli) != (0, 0, 0)) {
            return None;
        }
    }
    if at != b.len() {
        return None;
    }
    let ms = days_from_civil(year, month, day) * 86_400_000 + (h * 3600 + (m - offset) * 60 + sec) * 1000 + milli;
    Some(ms as f64)
}
