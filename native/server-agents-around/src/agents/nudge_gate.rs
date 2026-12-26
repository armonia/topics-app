//! One interruption, one nudge (`server/services/nudge-gate.ts`).

use super::js;
use serde::Serialize;

pub const NUDGE_CLAIM_MS: f64 = 120_000.0;

/// What the task remembers of the previous nudge.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct NudgeClaim {
    pub at: Option<String>,
    pub fingerprint: Option<String>,
    pub repeats: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct NudgeVerdict {
    pub text: String,
    /// The full text (first time in the window).
    pub fresh: bool,
    pub claim: NudgeClaim,
}

/// A stable fingerprint of the text (djb2 over UTF-16 units).
pub fn nudge_fingerprint(text: &str) -> String {
    let normal = js::trim(text).split(js::is_space).filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ").to_lowercase();
    let mut h: u32 = 5381;
    let mut length = 0usize;
    for c in normal.encode_utf16() {
        h = (h << 5).wrapping_add(h) ^ u32::from(c);
        length += 1;
    }
    format!("{h:08x}:{length:x}")
}

pub fn short_nudge(repeat: f64, task_id: Option<&str>) -> String {
    let card = task_id.filter(|t| !t.is_empty()).map_or_else(String::new, |t| format!(" on `{t}`"));
    format!(
        "Interrupted again (resume #{}{card}): same nudge as above, not repeated in full. Carry on exactly where you were, then deliver with a summary comment and status=\"review\".",
        js::number(repeat)
    )
}

/// `now` as the caller has it: epoch ms, or a date string.
pub enum Now<'a> {
    Ms(f64),
    Iso(&'a str),
}

pub fn gate_nudge(
    text: &str,
    claim: Option<&NudgeClaim>,
    now: Now,
    window_ms: Option<f64>,
    task_id: Option<&str>,
) -> NudgeVerdict {
    let claim = claim.cloned().unwrap_or_default();
    let parsed = match now {
        Now::Ms(ms) => Some(ms).filter(|m| m.is_finite()),
        Now::Iso(s) => js::date_parse(s),
    };
    let now_ms = parsed.unwrap_or_else(js::now_ms);
    let verdict = |text: String, fresh, claim| NudgeVerdict { text, fresh, claim };
    if js::trim(text).is_empty() {
        return verdict(text.into(), true, claim);
    }
    let fingerprint = nudge_fingerprint(text);
    let age = claim.at.as_deref().and_then(js::date_parse).map(|at| now_ms - at);
    let inside = age.is_some_and(|a| a >= 0.0 && a < window_ms.unwrap_or(NUDGE_CLAIM_MS));
    if inside && claim.fingerprint.as_deref() == Some(&fingerprint) {
        let repeats = claim.repeats.max(1.0) + 1.0;
        let next = NudgeClaim { at: claim.at, fingerprint: Some(fingerprint), repeats };
        return verdict(short_nudge(repeats, task_id), false, next);
    }
    let next = NudgeClaim { at: Some(js::iso_time(now_ms as i64)), fingerprint: Some(fingerprint), repeats: 1.0 };
    verdict(text.into(), true, next)
}
