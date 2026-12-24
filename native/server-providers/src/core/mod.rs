//! What every provider shares: how a turn ended, the small in-memory
//! registries and the history shape strict APIs accept.

pub mod exec_turn;
pub mod history;
pub mod procs;
pub mod stop_reason;
pub mod turn_end;

use serde_json::{json, Value};

use crate::api::{ChatMessage, StopCause, TurnEndInfo};

/// `utils/executable.ts`: what probing a CLI binary answers.
#[derive(Debug, Clone, Default)]
pub struct BinaryProbe {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

/// The parity driver's operations of this group (`core.*`).
pub async fn drive(op: &str, input: Value) -> Result<Value, String> {
    let info = || serde_json::from_value::<TurnEndInfo>(input.clone()).map_err(|e| e.to_string());
    let cause = |v: &Value| serde_json::from_value::<StopCause>(v.clone()).ok();
    let done = |v: TurnEndInfo| serde_json::to_value(v).map_err(|e| e.to_string());
    match op {
        "core.classifyResultEvent" => done(stop_reason::classify_result_event(&input)),
        "core.classifyTurnError" => done(stop_reason::classify_turn_error(input["message"].as_str().unwrap_or(""), cause(&input["fallback"]))),
        "core.describe" => Ok(Value::from(stop_reason::describe_turn_end(&info()?))),
        "core.verdicts" => {
            let i = info()?;
            Ok(json!({ "resume": stop_reason::should_resume(&i), "attempt": stop_reason::consumes_attempt(&i), "human": stop_reason::needs_human(&i) }))
        }
        "core.isAcpStopReason" => Ok(Value::from(stop_reason::is_acp_stop_reason(&input))),
        "core.isStopCause" => Ok(Value::from(cause(&input).is_some())),
        "core.normalizeAlternating" => {
            let messages: Vec<ChatMessage> = serde_json::from_value(input).map_err(|e| e.to_string())?;
            serde_json::to_value(history::normalize_alternating(&messages)).map_err(|e| e.to_string())
        }
        _ => Err(format!("unknown op {op}")),
    }
}
