//! The API's health, read off the CLI's own stream
//! (`providers/claude/api-outage.ts`).

use serde::Serialize;
use serde_json::Value;

use super::events::{read_api_retry, ApiRetryLine, StreamLineKind};
use crate::ports::provider::ProviderHold;

/// The CLI's last retry of the API: when, and whether the API itself was down.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ApiRetryMark {
    #[serde(flatten)]
    pub line: ApiRetryLine,
    pub at: i64,
}

/// How a turn ends (`TurnEndInfo` of `providers/stop-reason.ts`, the two shapes
/// this module produces).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TurnEnd {
    pub end: &'static str,
    pub cause: &'static str,
    pub detail: String,
}

/// One live line of any child. Returns the retry to keep on the child.
pub fn note_api_health(kind: StreamLineKind, event: &Value, now_ms: i64, hold: &dyn ProviderHold) -> Option<ApiRetryMark> {
    if kind == StreamLineKind::Partial {
        hold.lift_api_down_hold(now_ms);
    }
    let retry = (kind == StreamLineKind::Noise).then(|| read_api_retry(event)).flatten()?;
    if retry.outage {
        hold.hold_for_api_down(now_ms);
    }
    Some(ApiRetryMark { line: retry, at: now_ms })
}

/// How a turn the send watchdog closed ends. `retry` is `(at, outage)` of the
/// child's mark.
pub fn silent_turn_end(retry: Option<(i64, bool)>, last_event_at: i64, detail: &str, now_ms: i64, hold: &dyn ProviderHold) -> TurnEnd {
    let detail = detail.to_owned();
    match retry {
        Some((at, true)) if at >= last_event_at => {
            hold.hold_for_api_down(now_ms);
            TurnEnd { end: "error", cause: "api-unavailable", detail }
        }
        _ => TurnEnd { end: "cancelled", cause: "watchdog", detail },
    }
}
