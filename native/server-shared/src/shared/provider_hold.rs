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

pub(crate) use topics_server_js::is_space as is_js_space;

pub(crate) use topics_server_js::js_trim;

pub(crate) use topics_server_js::truthy_opt as truthy;


/// `Date.parse` for the ISO forms (`YYYY[-MM[-DD]]`, then `T` or a space, the
/// time and `Z` or an offset). `NaN` for anything else. A date-time without an
/// offset is read as UTC (JavaScript reads it in the process's zone), and the
/// free-form dates JavaScript also accepts are not.
pub(crate) fn js_date_parse(s: &str) -> f64 {
    topics_server_js::parse_iso(s).map_or(f64::NAN, |date| date.utc_ms() as f64)
}
