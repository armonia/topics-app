//! Which ACP agents are known and how they are started (`acp/agents.ts`).

use serde_json::{json, Map, Value};

/// The names and command lines Topics knows.
pub fn known_agents() -> Vec<Value> {
    vec![
        json!({"name": "gemini", "command": "gemini", "args": ["--acp"]}),
        json!({"name": "jcode", "command": "jcode", "args": ["acp"]}),
    ]
}

/// The agents declared in `ACP_AGENTS` and how many entries could not be read.
pub fn parse_agents_env(raw: Option<&str>) -> (Vec<Value>, usize) {
    let Some(raw) = raw.filter(|r| !r.trim().is_empty()) else { return (Vec::new(), 0) };
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else { return (Vec::new(), 1) };
    let list = match parsed {
        Value::Array(list) => list,
        other => vec![other],
    };
    let agents: Vec<Value> = list.iter().filter_map(spec).collect();
    let skipped = list.len() - agents.len();
    (agents, skipped)
}

fn spec(entry: &Value) -> Option<Value> {
    let entry = entry.as_object()?;
    let text = |key: &str| entry.get(key).and_then(Value::as_str).map(str::trim).unwrap_or("");
    let command = text("command");
    if command.is_empty() {
        return None;
    }
    let name = Some(text("name")).filter(|n| !n.is_empty()).unwrap_or_else(|| command.rsplit('/').next().unwrap_or("")).trim();
    if name.is_empty() {
        return None;
    }
    let args: Vec<&str> = entry.get("args").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    let mut spec = json!({"name": name, "command": command, "args": args});
    let env: Map<String, Value> =
        entry.get("env").and_then(Value::as_object).into_iter().flatten().filter(|(_, v)| v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect();
    if !env.is_empty() {
        spec["env"] = Value::Object(env);
    }
    Some(spec)
}

/// Known plus declared; a declared agent replaces the known one of the same name, in its place.
pub fn merge_agents(known: Vec<Value>, declared: &[Value]) -> Vec<Value> {
    let mut all = known;
    for spec in declared {
        match all.iter_mut().find(|k| k["name"] == spec["name"]) {
            Some(existing) => *existing = spec.clone(),
            None => all.push(spec.clone()),
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_broken_variable_is_skipped_and_a_declared_agent_wins() {
        assert_eq!(parse_agents_env(Some("{nope")), (vec![], 1));
        let (declared, skipped) = parse_agents_env(Some(r#"[{"command":"/opt/x/goose","env":{"A":"1","B":2}},{"name":"gemini","command":"g2"},{}]"#));
        assert_eq!(skipped, 1);
        assert_eq!(declared[0], json!({"name": "goose", "command": "/opt/x/goose", "args": [], "env": {"A": "1"}}));
        let all = merge_agents(known_agents(), &declared);
        assert_eq!(all.iter().map(|a| a["name"].as_str().unwrap()).collect::<Vec<_>>(), ["gemini", "jcode", "goose"]);
        assert_eq!(all[0]["command"], "g2");
    }
}
