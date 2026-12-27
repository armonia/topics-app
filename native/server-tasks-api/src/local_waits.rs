//! `server/local-waits/routes.ts`: the agent's routes, the session proven by the
//! caller, and the screens'.

use serde_json::{json, Value};

use crate::call::{decode_component, field, match_route, not_found, object, ok, param, refuse, str_of, Call, Routed};
use crate::guards::{fail_in, proven_session};

fn down() -> Routed {
    refuse(503, "the local waits are not running", "unavailable")
}

fn cancel(call: &Call, wait_id: &str) -> Routed {
    let cancelled = call.ports.local_waits_cancel(json!(wait_id))?;
    ok(object([("waitId", Some(json!(wait_id))), ("cancelled", Some(cancelled))]))
}

fn create(call: &mut Call, session_key: &str) -> Routed {
    let body = call.body();
    let text = |key: &str| str_of(&body, key).filter(|t| !t.is_empty());
    let number = |key: &str| body.get(key).filter(|v| v.is_number()).cloned();
    let made = call.ports.local_waits_create(json!({
        "sessionKey": session_key, "path": text("path"), "pid": number("pid"), "launchdLabel": text("launchd_label"),
        "contains": str_of(&body, "contains"), "changed": body.get("changed") == Some(&Value::Bool(true)),
        "expiresAt": text("expires_at"), "expiresInMinutes": number("expires_in_minutes"),
    }));
    match made {
        Ok(made) => {
            let of = |key: &str| Some(made["wait"][key].clone());
            ok(object([("waitId", of("id")), ("status", of("state")), ("happened", Some(made["happened"].clone())), ("expiresAt", of("expiresAt"))]))
        }
        Err(error) if error.name == "LocalWaitRefused" => refuse(400, &error.message, "wait_refused"),
        Err(error) => Ok(Some(fail_in(call, &error))),
    }
}

/// `None`: not one of these routes.
pub(crate) fn routes(call: &mut Call, method: &str, path: &str) -> Routed {
    let declare = match_route(path, "/api/sessions/:sessionKey/local-waits")?;
    let own = match_route(path, "/api/sessions/:sessionKey/local-waits/:waitId")?;
    if let Some(agent) = declare.as_ref().or(own.as_ref()) {
        let key = decode_component(param(agent, "sessionKey"))?;
        if let Err(refusal) = proven_session(call, &key)? {
            return Ok(Some(refusal));
        }
        if !call.has("localWaits")? {
            return down();
        }
        return match (&own, method) {
            (Some(own), "DELETE") => {
                let id = param(own, "waitId");
                let wait = call.ports.local_waits_get(json!(id))?;
                // A wait is withdrawn by its own chat.
                if wait.is_null() || field(&wait, "sessionKey") != key {
                    return not_found("wait not found");
                }
                cancel(call, id)
            }
            (None, "POST") => create(call, &key),
            _ => Ok(None),
        };
    }

    if method == "GET" && path == "/api/local-waits" {
        let key = call.req.query.iter().find(|(name, _)| name == "session_key").map(|(_, key)| key.clone());
        let waits = if call.has("localWaits")? { call.ports.local_waits_open(json!(key))? } else { json!([]) };
        return ok(json!({ "waits": waits }));
    }
    let Some(one) = match_route(path, "/api/local-waits/:waitId")?.filter(|_| method == "DELETE") else { return Ok(None) };
    if !call.has("localWaits")? {
        return down();
    }
    let id = param(&one, "waitId");
    if call.ports.local_waits_get(json!(id))?.is_null() {
        return not_found("wait not found");
    }
    cancel(call, id)
}
