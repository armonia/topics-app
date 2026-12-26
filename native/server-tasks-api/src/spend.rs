//! `task-spend-caps.ts`: everything of `/api/all-boards/settings` that is money.

use serde_json::{json, Value};

use crate::call::{number_of, object, spread, Call};
use crate::ports::PortError;

pub(crate) fn spend_cap_fields(call: &Call) -> Result<Value, PortError> {
    let caps = call.ports.svc_get_spend_caps()?;
    Ok(json!({
        "agentCostCapCents": caps["perTaskCents"],
        "agentCostCapCents24h": caps["perDayCents"],
        "agentCostLimit24h": { "value": caps["perDayCents"], "unit": "currency" },
    }))
}

pub(crate) fn spend_snapshot(call: &Call) -> Result<Value, PortError> {
    let spend = call.ports.svc_agent_spend()?;
    Ok(spread(
        &spend_cap_fields(call)?,
        json!({
            "agentSpendCents24h": spend["cents24h"],
            "agentSpendCentsTotal": spend["centsTotal"],
            "agentUnpricedCostTokens24h": spend["unpricedCostTokens24h"],
            "agentUnpricedCostTokensTotal": spend["unpricedCostTokensTotal"],
            "agentPayment": call.ports.machine_payment()?,
        }),
    ))
}

/// The 24h limit as `{value, unit}`: the number, or `None` when absent or not in currency.
fn limit_patch(body: &Value) -> Option<&Value> {
    let limit = body.get("agentCostLimit24h")?;
    (limit.get("unit").and_then(Value::as_str) == Some("currency")).then(|| number_of(limit, "value")).flatten()
}

pub(crate) fn has_spend_cap_patch(body: &Value) -> bool {
    number_of(body, "agentCostCapCents").is_some() || number_of(body, "agentCostCapCents24h").is_some() || limit_patch(body).is_some()
}

/// Only the caps the body carries are written.
pub(crate) fn apply_spend_cap_patch(call: &Call, body: &Value) -> Result<(), PortError> {
    call.ports.svc_set_spend_caps(object([
        ("perTaskCents", number_of(body, "agentCostCapCents").cloned()),
        ("perDayCents", limit_patch(body).or_else(|| number_of(body, "agentCostCapCents24h")).cloned()),
    ]))?;
    Ok(())
}
