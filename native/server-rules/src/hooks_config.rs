//! `parseHooksConfig` of `services/lifecycle-hooks.ts`: what `hooks.json` declares.

use serde_json::Value;
use topics_server_js::js_trim;

pub const HOOK_EVENTS: [&str; 7] = ["pre-tool", "post-tool", "session-start", "turn-end", "task-deliver", "worktree-create", "node-run"];

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEntry {
    pub event: String,
    pub cmd: String,
    #[serde(default)]
    pub timeout_ms: Option<f64>,
    /// `pre-tool` and `post-tool` only: tool names joined by `|`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// `turn-end` only: the turn this hook asks for is the install's end-of-work
    /// turn, the one the automatic archive waits for (CHAT-CLOSE-02).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub end_of_work: bool,
}

pub const DEFAULT_HOOK_TIMEOUT_MS: f64 = 10_000.0;
pub const MAX_HOOK_TIMEOUT_MS: f64 = 60_000.0;
/// `node-run` wakes a sleeping machine: a higher ceiling.
pub const MAX_NODE_RUN_HOOK_TIMEOUT_MS: f64 = 300_000.0;

pub fn is_hook_event(name: &str) -> bool {
    HOOK_EVENTS.contains(&name)
}

pub fn max_timeout_for(event: &str) -> f64 {
    if event == "node-run" {
        MAX_NODE_RUN_HOOK_TIMEOUT_MS
    } else {
        MAX_HOOK_TIMEOUT_MS
    }
}

pub fn clamp_timeout(ms: Option<f64>, event: &str) -> f64 {
    match ms {
        // `Math.round`: halves go up.
        Some(ms) if ms.is_finite() && ms > 0.0 => topics_server_js::round(ms).min(max_timeout_for(event)),
        _ => DEFAULT_HOOK_TIMEOUT_MS,
    }
}

/// The entries of a parsed `hooks.json`. Anything not of the expected shape costs
/// a warning and nothing else. `stringify` is the caller's `JSON.stringify`.
pub fn entries(parsed: &Value, stringify: impl Fn(&Value) -> String) -> (Vec<HookEntry>, Vec<String>) {
    let mut warnings = Vec::new();
    let mut hooks = Vec::new();
    let list = parsed.as_array().or_else(|| parsed.get("hooks").and_then(Value::as_array));
    let Some(list) = list else {
        return (hooks, vec!["hooks.json must be an object with a \"hooks\" array".into()]);
    };
    for (i, item) in list.iter().enumerate() {
        if !item.is_object() && !item.is_array() {
            warnings.push(format!("hooks[{i}] is not an object and was dropped"));
            continue;
        }
        let Some(event) = item.get("event").and_then(Value::as_str).filter(|e| is_hook_event(e)) else {
            let named = item.get("event").map_or_else(|| "undefined".into(), &stringify);
            warnings.push(format!("hooks[{i}] names an unknown event {named} and was dropped (known: {})", HOOK_EVENTS.join(", ")));
            continue;
        };
        let Some(cmd) = item.get("cmd").and_then(Value::as_str).filter(|c| !js_trim(c).is_empty()) else {
            warnings.push(format!("hooks[{i}] ({event}) has no \"cmd\" and was dropped"));
            continue;
        };
        let timeout = item.get("timeoutMs");
        if timeout.is_some_and(|t| !t.as_f64().is_some_and(|n| n > 0.0)) {
            warnings.push(format!("hooks[{i}] ({event}) has a \"timeoutMs\" that is not a positive number; the default applies"));
        }
        let tooled = event == "pre-tool" || event == "post-tool";
        let tool = item.get("tool");
        if tool.is_some_and(|t| !tooled || !t.is_string()) {
            warnings.push(format!("hooks[{i}] ({event}) declares \"tool\", which only a pre-tool or post-tool hook may use as a string; ignored"));
        }
        let closing = item.get("endOfWork");
        if closing.is_some_and(|e| event != "turn-end" || !e.is_boolean()) {
            warnings.push(format!("hooks[{i}] ({event}) declares \"endOfWork\", which only a turn-end hook may use as true or false; ignored"));
        }
        hooks.push(HookEntry {
            end_of_work: event == "turn-end" && closing == Some(&Value::Bool(true)),
            event: event.to_string(),
            cmd: cmd.to_string(),
            timeout_ms: Some(clamp_timeout(timeout.and_then(Value::as_f64), event)),
            tool: tool.and_then(Value::as_str).filter(|t| tooled && !t.is_empty()).map(str::to_string),
        });
    }
    (hooks, warnings)
}
