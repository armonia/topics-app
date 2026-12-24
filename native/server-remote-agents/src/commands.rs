//! The command lists the engines announce (`recordEngineCommands` and
//! `engineCommandsFor` of `lib/slash-command-source.ts`). In memory only.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{Map, Value};

use crate::util::lock;

#[derive(Default)]
struct Lists {
    by_session: HashMap<String, Vec<Value>>,
    by_project: HashMap<(String, String), Vec<Value>>,
    by_provider: HashMap<String, Vec<Value>>,
}

#[derive(Default)]
pub struct EngineCommands(Mutex<Lists>);

impl EngineCommands {
    /// Each command is `{name, description?, argumentHint?, ...}`, its name already checked.
    pub fn record(&self, session_key: &str, commands: Vec<Value>, provider: &str, project_path: Option<&str>) {
        if commands.is_empty() {
            return;
        }
        let mut lists = lock(&self.0);
        let before: HashMap<String, Map<String, Value>> = lists
            .by_session
            .get(session_key)
            .into_iter()
            .flatten()
            .filter_map(|c| Some((c.get("name")?.as_str()?.to_string(), c.as_object()?.clone())))
            .collect();
        let merged: Vec<Value> = commands
            .into_iter()
            .map(|command| {
                let old = command.get("name").and_then(Value::as_str).and_then(|n| before.get(n));
                match (old, command.as_object()) {
                    // A list without descriptions keeps the ones heard earlier.
                    (Some(old), Some(new)) if new.get("description").is_none() => {
                        let mut all = old.clone();
                        all.extend(new.clone());
                        Value::Object(all)
                    }
                    _ => command,
                }
            })
            .collect();
        lists.by_session.insert(session_key.into(), merged.clone());
        if let Some(path) = project_path.filter(|p| !p.is_empty()) {
            lists.by_project.insert((provider.into(), path.into()), merged.clone());
        }
        lists.by_provider.insert(provider.into(), merged);
    }

    /// The list and where it came from: `session`, `project` or `engine`.
    pub fn commands_for(&self, session_key: Option<&str>, provider: &str, project_path: Option<&str>) -> Option<(Vec<Value>, &'static str)> {
        let lists = lock(&self.0);
        if let Some(own) = session_key.and_then(|k| lists.by_session.get(k)) {
            return Some((own.clone(), "session"));
        }
        if let Some(of_project) = project_path.and_then(|p| lists.by_project.get(&(provider.to_string(), p.to_string()))) {
            return Some((of_project.clone(), "project"));
        }
        lists.by_provider.get(provider).map(|c| (c.clone(), "engine"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_session_list_wins_and_keeps_its_descriptions() {
        let store = EngineCommands::default();
        store.record("a", vec![json!({"name": "model", "description": "pick"})], "jcode", Some("/p"));
        store.record("a", vec![json!({"name": "model"})], "jcode", Some("/p"));
        let (list, from) = store.commands_for(Some("a"), "jcode", None).unwrap();
        assert_eq!((list[0]["description"].as_str(), from), (Some("pick"), "session"));
        assert_eq!(store.commands_for(Some("b"), "jcode", Some("/p")).unwrap().1, "project");
        assert_eq!(store.commands_for(Some("b"), "jcode", Some("/q")).unwrap().1, "engine");
        assert!(store.commands_for(None, "gemini", None).is_none());
    }
}
