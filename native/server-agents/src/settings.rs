//! The routes that only read the app's own files: the MCP gateway settings
//! (`mcp/gateway/config.ts`), the direct endpoints
//! (`services/direct-endpoint-store.ts`, `shared/direct-endpoints.ts`), a
//! skill's body (`lib/slash-command-source.ts`) and the daemon token
//! (`lib/agent-auth.ts`).

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};
use unicode_normalization::UnicodeNormalization;

use crate::env::Env;
use crate::{fsx, js, registry};

/// `agentAuthOk`: the daemon token, read fresh, out of a whole state file.
pub fn daemon_authorized(env: &Env, authorization: Option<&str>, token_header: Option<&str>) -> bool {
    let Some(state) = fsx::json(&env.topics_home.join("daemon-state.json")) else { return false };
    let whole = state["pid"].is_number() && state["port"].is_number() && state["startedAt"].is_string();
    let Some(token) = state["token"].as_str().filter(|t| whole && js::length(t) == 64) else { return false };
    let bearer = authorization.and_then(|value| {
        let rest = value.get(..6).filter(|scheme| scheme.eq_ignore_ascii_case("bearer")).map(|_| &value[6..])?;
        let presented = rest.trim_start();
        (presented.len() < rest.len() && presented.len() == 64 && presented.bytes().all(|b| b.is_ascii_hexdigit())).then_some(presented)
    });
    same(bearer.unwrap_or(""), token) || same(token_header.unwrap_or(""), token)
}

/// Equality in constant time over equal lengths.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |seen, (x, y)| seen | (x ^ y)) == 0
}

/// `readGatewaySettings`.
pub fn gateway(env: &Env) -> Value {
    let empty = json!({ "children": [], "skillsDir": "", "distilledDir": "", "idleParkMinutes": 15 });
    let path = env.app_data.join("mcp-gateway.json");
    let Some(raw) = fsx::json(&path) else { return empty };
    let children: Vec<Value> = raw
        .get("children")
        .and_then(Value::as_array)
        .map(|all| all.iter().filter(|c| c.get("name").and_then(Value::as_str).is_some_and(|n| !n.is_empty())).cloned().collect())
        .unwrap_or_default();
    let text = |key: &str| raw.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    let idle = js::to_number(raw.get("idleParkMinutes"));
    let idle = if raw.get("idleParkMinutes").is_none() || !idle.is_finite() || idle < 0.0 { 15.0 } else { idle };
    json!({ "children": children, "skillsDir": text("skillsDir"), "distilledDir": text("distilledDir"), "idleParkMinutes": js::value(idle) })
}

/// `slugifyEndpointLabel`.
fn endpoint_id(label: &str) -> String {
    let plain: String = label.to_lowercase().nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    registry::slug(&plain).chars().take(40).collect()
}

fn base_url(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.query().is_some_and(|q| !q.is_empty()) || url.fragment().is_some_and(|f| !f.is_empty()) {
        return None;
    }
    Some(format!("{}{}", url.origin().ascii_serialization(), url.path().trim_end_matches('/')))
}

fn whole(value: &Value) -> Option<f64> {
    value.as_f64().filter(|f| f.fract() == 0.0)
}

/// `validateDirectEndpoint`: the endpoint as Bun would keep it, or nothing.
pub fn endpoint(input: &Value) -> Option<Map<String, Value>> {
    let record = input.as_object()?;
    let trimmed = |key: &str| record.get(key).and_then(Value::as_str).map(js::trim).unwrap_or("");
    let label = trimmed("label");
    if label.is_empty() || js::length(label) > 60 {
        return None;
    }
    let id = endpoint_id(Some(trimmed("id")).filter(|i| !i.is_empty()).unwrap_or(label));
    let url = base_url(trimmed("baseUrl")).filter(|_| !trimmed("baseUrl").is_empty())?;
    if id.is_empty() {
        return None;
    }
    let auth = record.get("auth").cloned().unwrap_or_else(|| "none".into());
    if !matches!(auth.as_str(), Some("none" | "bearer")) {
        return None;
    }
    let mut out = Map::new();
    out.insert("id".into(), id.into());
    out.insert("label".into(), label.into());
    out.insert("baseUrl".into(), url.into());
    out.insert("auth".into(), auth);
    if let Some(filter) = record.get("modelFilter") {
        let all = filter.as_array()?;
        let models: Vec<&str> = all.iter().filter_map(Value::as_str).map(js::trim).filter(|m| !m.is_empty()).collect();
        if models.len() != all.len() {
            return None;
        }
        if !models.is_empty() {
            out.insert("modelFilter".into(), json!(models));
        }
    }
    if let Some(timeout) = record.get("timeoutMs").filter(|v| !v.is_null()) {
        whole(timeout).filter(|t| (1_000.0..=600_000.0).contains(t))?;
        out.insert("timeoutMs".into(), timeout.clone());
    }
    let include_usage = record.get("includeUsage").is_none_or(|v| *v == Value::Bool(true));
    out.insert("includeUsage".into(), include_usage.into());
    if let Some(windows) = record.get("contextWindows").filter(|v| !v.is_null()) {
        let windows = windows.as_object()?;
        if !windows.iter().all(|(model, size)| !js::trim(model).is_empty() && whole(size).is_some_and(|s| s > 0.0)) {
            return None;
        }
        if !windows.is_empty() {
            out.insert("contextWindows".into(), Value::Object(windows.clone()));
        }
    }
    Some(out)
}

/// `GET /api/providers/endpoints`: every endpoint, never its token.
pub fn endpoints(env: &Env) -> Value {
    let stored = fsx::json(&env.state_dir.join(".state").join("direct-endpoints.json"));
    let secrets = fsx::json(&env.state_dir.join(".topics-secrets").join("direct-endpoint-secrets.json"));
    let mut out: Vec<Map<String, Value>> = Vec::new();
    for entry in stored.as_ref().and_then(Value::as_array).into_iter().flatten() {
        let Some(mut found) = endpoint(entry) else { continue };
        if out.iter().any(|seen| seen["id"] == found["id"]) {
            continue;
        }
        let secret = secrets.as_ref().and_then(|s| s.get(found["id"].as_str()?)).and_then(Value::as_str);
        found.insert("hasToken".into(), secret.is_some_and(|t| !js::trim(t).is_empty()).into());
        out.push(found);
    }
    json!(out)
}

fn valid_skill_name(name: &str) -> bool {
    name.len() <= 128
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-'))
}

/// `realpathSync` as text, without the verbatim prefix of Windows.
fn real(path: &Path) -> Option<String> {
    let text = std::fs::canonicalize(path).ok()?.to_string_lossy().into_owned();
    Some(text.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(text))
}

fn contained(file: &Path, roots: &[PathBuf]) -> bool {
    let Some(file) = real(file) else { return false };
    roots.iter().filter_map(|r| real(r)).any(|root| {
        // Bun joins with `/` on every system; the same test, the same answer.
        let inside = if root.ends_with('/') { root.clone() } else { format!("{root}/") };
        file == root || file.starts_with(&inside)
    })
}

/// A skill folder that is a link out of the root is still a skill.
fn linked_skill(file: &Path, name: &str) -> bool {
    let Ok(found) = std::fs::canonicalize(file) else { return false };
    found.file_name().is_some_and(|f| f == "SKILL.md") && found.parent().and_then(Path::file_name).is_some_and(|d| d == name)
}

/// The body of the skill called `name`; `None` when it is unknown, or a command
/// of that name wins over it.
fn skill_body(env: &Env, cwd: &Path, name: &str) -> Option<String> {
    if !valid_skill_name(name) {
        return None;
    }
    let commands = vec![env.home.join(".claude").join("commands"), cwd.join(".claude").join("commands")];
    let hub = env.home.join(".agents").join("skills");
    let skills = if hub.exists() {
        vec![hub]
    } else {
        // The second folder is the older layout Bun still reads.
        vec![env.home.join(".claude").join("skills"), env.home.join("jarvis").join("skills-marketplace").join("skills")]
    };
    let candidates = commands
        .iter()
        .map(|dir| (dir.join(format!("{name}.md")), false, &commands))
        .chain(skills.iter().map(|dir| (dir.join(name).join("SKILL.md"), true, &skills)));
    for (file, is_skill, roots) in candidates {
        if !file.exists() || !(contained(&file, roots) || (is_skill && linked_skill(&file, name))) {
            continue;
        }
        let Ok(body) = fsx::text(&file) else { continue };
        return is_skill.then(|| js::head(&body, 256 * 1024).to_string());
    }
    None
}

/// `loadSkill`: the answer of the `skill` tool, `name` of any type.
pub fn load_skill(env: &Env, name: Option<&Value>, cwd: Option<&str>) -> Value {
    let cwd = cwd.filter(|c| !c.is_empty()).map_or_else(|| env.root.clone(), |c| env.root.join(c));
    let asked = name.filter(|v| !v.is_null()).map(|v| js::string(Some(v))).unwrap_or_default();
    let Some(body) = skill_body(env, &cwd, &asked) else {
        let content = format!("skill sconosciuta: {}. Usa solo i nomi elencati nel prompt di sistema.", js::string(name)); // allow-italian: literal answer of Bun
        return json!({ "content": content, "isError": true });
    };
    const MAX: usize = 60_000;
    let length = js::length(&body);
    if length <= MAX {
        return json!({ "content": body });
    }
    let content = format!("{}\n\n[...troncato: altri {} caratteri]", js::head(&body, MAX), length - MAX); // allow-italian: literal answer of Bun
    json!({ "content": content })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_endpoint_is_kept_or_dropped_as_bun_does() {
        let kept = endpoint(&json!({ "label": " Città Uno ", "baseUrl": "HTTP://Example.com:80/v1//" })).unwrap();
        assert_eq!(
            js::stringify(&Value::Object(kept)),
            r#"{"id":"citta-uno","label":"Città Uno","baseUrl":"http://example.com/v1","auth":"none","includeUsage":true}"#
        );
        assert!(endpoint(&json!({ "label": "a", "baseUrl": "http://u:p@example.com" })).is_none());
        assert!(endpoint(&json!({ "label": "a", "baseUrl": "http://example.com", "timeoutMs": 10 })).is_none());
    }

    #[test]
    fn a_skill_name_never_climbs() {
        assert!(!valid_skill_name("../x"));
        assert!(!valid_skill_name("a/b"));
        assert!(valid_skill_name("opsx:propose"));
    }
}
