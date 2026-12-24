//! The order of a session's hooks, when they no longer arrive in order
//! (`server/lib/hook-order.ts`).

use super::js;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};

const FUTURE_SKEW_MS: f64 = 2_000.0;
const MAX_ENDED_CALLS: usize = 64;
const MAX_SESSIONS: usize = 500;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// When the hook fired: the script's stamp when it can be believed, the arrival time otherwise.
pub fn hook_event_time(fired_at: &Value, arrived_at: f64) -> f64 {
    let n = match fired_at {
        Value::String(s) => {
            let t = js::trim(s);
            if (10..=16).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit()) {
                t.parse().unwrap_or(f64::NAN)
            } else {
                f64::NAN
            }
        }
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        _ => f64::NAN,
    };
    let safe = n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER;
    if !safe || n <= 0.0 || n > arrived_at + FUTURE_SKEW_MS {
        return arrived_at;
    }
    n.min(arrived_at)
}

/// The dedup key of a hook: the tool call is part of it.
pub fn hook_dedup_key(claude_session_id: &str, event: &str, tool_use_id: Option<&str>) -> String {
    match tool_use_id.filter(|i| !i.is_empty()) {
        Some(id) => format!("{claude_session_id}|{event}|{id}"),
        None => format!("{claude_session_id}|{event}"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum HookOrderVerdict {
    InOrder,
    Stale,
    FinishedCall,
}

impl HookOrderVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InOrder => "in-order",
            Self::Stale => "stale",
            Self::FinishedCall => "finished-call",
        }
    }
}

struct SessionOrder {
    newest_at: f64,
    ended_calls: VecDeque<String>,
    last_started_call: Option<String>,
}

/// In memory only: after a restart the first hook of a session is in order.
#[derive(Default)]
pub struct HookOrder {
    sessions: HashMap<String, SessionOrder>,
    /// Insertion order, oldest first.
    order: VecDeque<String>,
}

impl HookOrder {
    fn order_of(&mut self, sid: &str) -> &mut SessionOrder {
        if !self.sessions.contains_key(sid) {
            self.order.push_back(sid.to_string());
            if self.order.len() > MAX_SESSIONS {
                if let Some(oldest) = self.order.pop_front() {
                    self.sessions.remove(&oldest);
                }
            }
        }
        self.sessions.entry(sid.to_string()).or_insert_with(|| SessionOrder {
            newest_at: f64::NEG_INFINITY,
            ended_calls: VecDeque::new(),
            last_started_call: None,
        })
    }

    pub fn admit(&mut self, sid: &str, event: &str, tool_use_id: Option<&str>, at: f64) -> HookOrderVerdict {
        let s = self.order_of(sid);
        let id = tool_use_id.filter(|i| !i.is_empty());
        let ended = |s: &SessionOrder, id: &str| s.ended_calls.iter().any(|c| c == id);
        if let Some(id) = id.filter(|_| event == "PostToolUse") {
            if !ended(s, id) {
                s.ended_calls.push_back(id.to_string());
                if s.ended_calls.len() > MAX_ENDED_CALLS {
                    s.ended_calls.pop_front();
                }
            }
        }
        if event == "PreToolUse" && id.is_some_and(|i| ended(s, i)) {
            return HookOrderVerdict::FinishedCall;
        }
        if event == "PostToolUse" && id.is_some() && id == s.last_started_call.as_deref() {
            s.last_started_call = None;
            return HookOrderVerdict::InOrder;
        }
        if at < s.newest_at {
            return HookOrderVerdict::Stale;
        }
        s.newest_at = at;
        s.last_started_call = if event == "PreToolUse" { id.map(str::to_string) } else { None };
        HookOrderVerdict::InOrder
    }

    /// A turn the transcript opened at `at`; true when it is the newest fact.
    pub fn opened(&mut self, sid: &str, at: f64) -> bool {
        let s = self.order_of(sid);
        if at <= s.newest_at {
            return false;
        }
        s.newest_at = at;
        s.last_started_call = None;
        true
    }
}
