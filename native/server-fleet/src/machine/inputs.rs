//! The shape checks of what a person or another machine sends to the machine
//! routes: broker settings, worktree policy, repository address, query string.

use serde_json::{Map, Value};
use url::Url;

/// `parseOffloadConfig` of `scripts/offload-broker-core.ts`: whether the broker
/// would accept it. These are commands the broker later runs.
pub fn offload_config_is_valid(v: &Value) -> bool {
    let text = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let option = |s: &str| s.starts_with('-');
    let port = |v: &Value| v.as_f64().is_some_and(|n| n.fract() == 0.0 && (1.0..=65_535.0).contains(&n));
    let ssh = &v["ssh"];
    if !text(&ssh["host"]).is_some_and(|h| !option(&h)) {
        return false;
    }
    if ssh.get("user").is_some_and(|u| !u.as_str().is_some_and(|u| !option(u))) {
        return false;
    }
    if ssh.get("port").is_some_and(|p| !port(p)) {
        return false;
    }
    if !v["runnerSlots"].as_f64().is_some_and(|n| n.fract() == 0.0 && n >= 1.0) {
        return false;
    }
    if let Some(t) = v.get("tunnel") {
        let host = text(&t["remoteHost"]).is_some_and(|h| !option(&h));
        if !(port(&t["localPort"]) && port(&t["remotePort"]) && host) {
            return false;
        }
    }
    if let Some(c) = v.get("commands") {
        if !["list", "start", "drop"].iter().all(|k| text(&c[*k]).is_some()) {
            return false;
        }
    }
    !v.get("queueCommand").is_some_and(|q| text(q).is_none())
}

/// The wire names of a worktree policy (`shared/worktree-summary.ts`).
pub const POLICY_KEYS: [&str; 7] = ["root", "maxPerProject", "diskFloorGb", "gcForeign", "gcMode", "abandonDays", "cargoTargetMode"];

#[derive(Debug, PartialEq)]
pub struct Policy {
    pub fields: Map<String, Value>,
    pub dry_run: bool,
}

/// `parsePolicyShape`: `Err` carries the `errors` array of the answer.
pub fn parse_policy_shape(body: Option<&Value>) -> Result<Policy, Vec<Value>> {
    let problem = |field: &str, message: String| serde_json::json!({ "field": field, "message": message });
    let Some(Value::Object(body)) = body else {
        return Err(vec![problem("", "body must be a JSON object".into())]);
    };
    let expected = POLICY_KEYS.join(", ");
    let mut errors = Vec::new();
    let mut policy = Policy { fields: Map::new(), dry_run: false };
    for (key, value) in body {
        if key == "dryRun" {
            match value.as_bool() {
                Some(b) => policy.dry_run = b,
                None => errors.push(problem(key, "expected a boolean".into())),
            }
        } else if !POLICY_KEYS.contains(&key.as_str()) {
            errors.push(problem(key, format!("unknown field; expected one of: {expected}")));
        } else if !(value.is_null() || value.is_string() || value.is_number()) {
            errors.push(problem(key, "expected a string, a number or null".into()));
        } else {
            policy.fields.insert(key.clone(), value.clone());
        }
    }
    if errors.is_empty() && policy.fields.is_empty() {
        errors.push(problem("", format!("no policy field; expected one of: {expected}")));
    }
    if errors.is_empty() {
        Ok(policy)
    } else {
        Err(errors)
    }
}

/// `normalizeRepositoryKey`: `host/path`, the same for an scp address and a URL.
pub fn normalize_repository_key(raw: &str) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let scp = value.split_once(':').filter(|(_, path)| !path.is_empty() && !path.starts_with("//")).and_then(|(head, path)| {
        let (user, host) = match head.split_once('@') {
            Some((user, host)) => (Some(user), host),
            None => (None, head),
        };
        let fine = !host.is_empty() && host.chars().all(word) && user.is_none_or(|u| !u.is_empty() && u.chars().all(word));
        fine.then(|| (host.to_string(), path.to_string()))
    });
    let (host, path) = match scp {
        Some(found) => found,
        None => {
            let url = Url::parse(value).ok()?;
            (url.host_str().unwrap_or_default().to_string(), url.path().to_string())
        }
    };
    let mut path = path.trim_matches('/').to_string();
    if path.to_ascii_lowercase().ends_with(".git") {
        path.truncate(path.len() - 4);
    }
    (!host.is_empty() && !path.is_empty()).then(|| format!("{}/{}", host.to_lowercase(), path.to_lowercase()))
}

/// `url.searchParams.get(name)`.
pub fn query_value(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query?.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

/// `new URL(base).host`: the name and the port, when it is not the default one.
pub fn url_host(base_url: &str) -> String {
    let Ok(u) = Url::parse(base_url) else { return String::new() };
    let host = u.host_str().unwrap_or_default();
    match u.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_broker_config_never_carries_an_option_as_a_host() {
        assert!(offload_config_is_valid(&json!({ "ssh": { "host": "node" }, "runnerSlots": 1 })));
        for bad in [
            json!({ "ssh": { "host": "-oProxyCommand=x" }, "runnerSlots": 1 }),
            json!({ "ssh": { "host": "node", "user": "-l" }, "runnerSlots": 1 }),
            json!({ "ssh": { "host": "node" }, "runnerSlots": 0 }),
            json!({ "ssh": { "host": "node" }, "runnerSlots": 1, "commands": { "list": "a" } }),
        ] {
            assert!(!offload_config_is_valid(&bad), "{bad}");
        }
    }

    #[test]
    fn a_policy_needs_known_scalar_fields() {
        assert!(parse_policy_shape(Some(&json!({ "maxPerProject": 3, "dryRun": true }))).is_ok_and(|p| p.dry_run));
        let errors = parse_policy_shape(Some(&json!({ "nothing": 1 }))).err().unwrap_or_default();
        assert_eq!(errors[0]["field"], "nothing");
        assert!(parse_policy_shape(None).is_err());
    }

    #[test]
    fn two_spellings_of_a_repository_are_one_key() {
        let key = Some("example.invalid/team/repo".to_string());
        assert_eq!(normalize_repository_key("git@example.invalid:Team/Repo.git\n"), key);
        assert_eq!(normalize_repository_key("https://example.invalid/team/repo/"), key);
        assert_eq!(normalize_repository_key("not an address"), None);
    }
}
