//! The `configOptions` negotiation: what the agent says about itself and the two
//! levers Topics asks it to move, model and effort (`acp/config-options.ts`).

use std::time::Duration;

use serde_json::{json, Value};

use super::jsonrpc::{Peer, RpcError, METHOD_NOT_FOUND};

fn model_option(res: &Value) -> Option<&Value> {
    res["configOptions"].as_array()?.iter().find(|o| o["id"] == "model")
}

/// The model names declared, if any.
pub fn model_options(res: &Value) -> Option<Vec<String>> {
    let names: Vec<String> = model_option(res)?["options"]
        .as_array()?
        .iter()
        .filter_map(|o| o["value"].as_str().filter(|v| !v.is_empty()).map(str::to_string))
        .collect();
    (!names.is_empty()).then_some(names)
}

/// The model the agent says is active.
pub fn current_model(res: &Value) -> Option<String> {
    model_option(res)?["currentValue"].as_str().filter(|v| !v.is_empty()).map(str::to_string)
}

pub enum Applied {
    /// The agent's answer.
    Yes(Value),
    /// The agent does not have the method: stop asking.
    Unsupported,
    Refused(String),
}

/// `session/<method>` with a bound: a preference never kills a turn.
pub async fn set_option(peer: &Peer, method: &str, session_id: &str, key: &str, value: &str, wait: Duration, timeout_marker: &str) -> Applied {
    let mut params = json!({"sessionId": session_id});
    params[key] = value.into();
    match tokio::time::timeout(wait, peer.request(method, params)).await {
        Ok(Ok(res)) => Applied::Yes(res),
        Ok(Err(RpcError { code: Some(METHOD_NOT_FOUND), .. })) => Applied::Unsupported,
        Ok(Err(error)) => Applied::Refused(error.message),
        Err(_) => Applied::Refused(timeout_marker.to_string()),
    }
}
