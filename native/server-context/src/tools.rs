//! `POST /api/tool-sources/park` of `server/routes/tool-sources.ts`: parks or
//! mounts one child of a configured gateway.

use std::time::Duration;

use serde_json::{json, Value};

use crate::{fail, ok, Host, Reply, Request};

const TIMEOUT: Duration = Duration::from_millis(1500);

struct Gateway {
    url: String,
    park: String,
    mount: String,
}

fn word(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The entry of `tool-sources.json` for this server, when it is complete.
fn gateway(config: &Value, server: &str) -> Option<Gateway> {
    config["gateways"].as_array()?.iter().find_map(|g| {
        let text = |key: &str| g[key].as_str().unwrap_or("").to_string();
        let url = text("url");
        let http = url.starts_with("http://") || url.starts_with("https://");
        let (list, park, mount) = (text("listOp"), text("parkOp"), text("mountOp"));
        let whole = word(&text("server")) && http && !list.is_empty() && !park.is_empty() && !mount.is_empty();
        (whole && text("server") == server).then_some(Gateway { url, park, mount })
    })
}

/// A 2xx answer with a JSON body, within the time limit.
fn call(url: &str, body: &Value) -> bool {
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(TIMEOUT)).build().into();
    let Ok(mut response) = agent.post(url).header("content-type", "application/json").send(body.to_string()) else {
        return false;
    };
    response
        .body_mut()
        .read_to_string()
        .is_ok_and(|text| serde_json::from_str::<Value>(&text).is_ok())
}

pub fn handle<H: Host>(host: &H, req: &Request) -> Option<Reply> {
    if (req.method.as_str(), req.path.as_str()) != ("POST", "/api/tool-sources/park") {
        return None;
    }
    if req.guest {
        return Some(fail(403, "guest_forbidden"));
    }
    let Some(body) = req.json() else {
        return Some(fail(400, "invalid JSON body"));
    };
    let (Some(server), Some(child), Some(parked)) = (
        body["gateway"].as_str(),
        body["child"].as_str().filter(|c| word(c)),
        body["parked"].as_bool(),
    ) else {
        return Some(fail(400, "expected { gateway, child, parked }"));
    };
    let file = host.paths().app_data_dir.join("tool-sources.json");
    let config = std::fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null);
    let Some(gw) = gateway(&config, server) else {
        return Some(fail(404, "unknown gateway"));
    };
    let op = if parked { &gw.park } else { &gw.mount };
    if !call(&gw.url, &json!({ "op": op, "child": child })) {
        return Some(fail(502, "gateway did not answer"));
    }
    Some(ok(json!({ "ok": true, "parked": parked })))
}
