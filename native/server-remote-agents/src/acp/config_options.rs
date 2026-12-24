//! What an agent says of its models in `configOptions`, and the two levers the
//! server asks it to move: model and effort.
//!
//! Neither is standard in ACP v1, so an agent without them is not broken: the
//! server stops asking and warns once. A turn never dies for a preference.

use std::time::Duration;

use serde_json::{json, Value};

use super::js;
use super::jsonrpc::{JsonRpcPeer, RpcError, RpcResult};

/// What the agent said it cannot do. It belongs to the agent, not to a turn.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Unsupported {
    pub model: bool,
    pub effort: bool,
}

fn model_option(res: &Value) -> Option<&Value> {
    res.get("configOptions")?.as_array()?.iter().find(|option| js::text(option, "id") == "model")
}

/// The names of the declared models, `None` when there are none.
pub fn parse_model_options(res: &Value) -> Option<Vec<String>> {
    let names: Vec<_> = model_option(res)?
        .get("options")?
        .as_array()?
        .iter()
        .map(|option| js::text(option, "value"))
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    (!names.is_empty()).then_some(names)
}

/// The model the agent says is active.
pub fn current_model_from(res: &Value) -> Option<String> {
    let current = js::text(model_option(res)?, "currentValue");
    (!current.is_empty()).then(|| current.to_owned())
}

/// An empty catalogue means "we do not know", and then the name is tried.
/// `session/set_model` accepts a name that does not exist and the turn fails
/// later, so a name out of a known catalogue is refused here.
pub fn model_is_known(model: &str, known: &[String]) -> bool {
    known.is_empty() || known.iter().any(|k| k == model)
}

/// What came of a lever.
#[derive(Clone, Debug, PartialEq)]
pub enum Applied {
    /// Nothing to ask.
    Skipped,
    /// The agent's whole answer: it also says the model it really runs on.
    Accepted(Value),
    /// Not applied, with the line for the log.
    Warned(String),
}

async fn within(limit: Duration, marker: &str, request: impl std::future::Future<Output = RpcResult>) -> RpcResult {
    tokio::time::timeout(limit, request).await.unwrap_or_else(|_| Err(RpcError::Local(marker.to_owned())))
}

/// Moves the session to the model asked for by whoever opened the turn.
pub async fn apply_model(
    peer: &JsonRpcPeer,
    (name, session_id): (&str, &str),
    (model, current): (Option<&str>, Option<&str>),
    known: &[String],
    unsupported: &mut Unsupported,
    limit: Duration,
) -> Applied {
    let Some(model) = model.filter(|m| !m.is_empty() && Some(*m) != current) else { return Applied::Skipped };
    if unsupported.model {
        return Applied::Skipped;
    }
    if !model_is_known(model, known) {
        let mut sample = known.iter().take(5).map(String::as_str).collect::<Vec<_>>().join(", ");
        if known.len() > 5 {
            sample += &format!(", +{} altri", known.len() - 5);
        }
        return Applied::Warned(format!(
            "[ACP:{name}] modello \"{model}\" non e' fra i {} che l'agente dichiara ({sample}): \
             il turno gira sul modello di default. \
             Un nome sbagliato costa un turno sul modello sbagliato, non una card ferma.",
            known.len(),
        ));
    }
    let request = peer.request("session/set_model", Some(json!({ "sessionId": session_id, "model": model })));
    match within(limit, "ACP_SET_MODEL_TIMEOUT", request).await {
        Ok(res) => Applied::Accepted(res),
        Err(error) if error.is_method_not_found() => {
            unsupported.model = true;
            Applied::Warned(format!(
                "[ACP:{name}] non sa cambiare modello (session/set_model assente): \
                 i turni girano sul modello scelto dall'agente, la scelta per task non si applica",
            ))
        }
        // The refusal is of THIS name: another task may still ask for another model.
        Err(error) => Applied::Warned(format!("[ACP:{name}] modello \"{model}\" non applicato: {}", error.message())),
    }
}

/// Moves the session to the topic's effort. A refused value counts as applied:
/// it is normal on a model with no thinking, and must not be asked every turn.
/// The caller therefore stores the effort unless `unsupported.effort` is set.
pub async fn apply_effort(
    peer: &JsonRpcPeer,
    (name, session_id): (&str, &str),
    (effort, current): (Option<&str>, Option<&str>),
    unsupported: &mut Unsupported,
    limit: Duration,
) -> Applied {
    if unsupported.effort {
        return Applied::Skipped;
    }
    let Some(effort) = effort.filter(|e| !e.is_empty() && Some(*e) != current) else { return Applied::Skipped };
    let params = json!({ "sessionId": session_id, "effort": effort });
    let request = peer.request("session/set_reasoning_effort", Some(params));
    match within(limit, "ACP_SET_EFFORT_TIMEOUT", request).await {
        Ok(res) => Applied::Accepted(res),
        Err(error) if error.is_method_not_found() => {
            unsupported.effort = true;
            Applied::Warned(format!(
                "[ACP:{name}] non sa cambiare l'effort (session/set_reasoning_effort assente): \
                 i turni girano sull'effort scelto dall'agente",
            ))
        }
        Err(error) => Applied::Warned(format!("[ACP:{name}] effort \"{effort}\" non applicato: {}", error.message())),
    }
}
