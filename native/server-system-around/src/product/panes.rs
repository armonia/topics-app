//! Pane state of the windows: canonical project paths in the `pane-store-v2`
//! snapshot (`lib/canonical-pane-state.ts`) and what a closed tab retires
//! (`services/pane-retirement-cascade.ts`). Pure.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

use super::js;
use super::ports::PaneKeys;

const PROJECT_PANE_PREFIX: &str = "project:";
/// Tombstones name the id that was closed: they are never remapped.
const TOMBSTONE_KEYS: [&str; 3] = ["tombstones", "tombstoneSeqs", "tombstoneArchived"];

pub fn project_pane_id(project_path: &str) -> String {
    format!("{PROJECT_PANE_PREFIX}{}", js::encode_uri_component(project_path))
}

/// The path a `project:` pane id encodes, `None` for any other id or a corrupt encoding.
pub fn project_path_of_pane_id(id: &str) -> Option<String> {
    js::decode_uri_component(id.strip_prefix(PROJECT_PANE_PREFIX)?)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectPathPair {
    pub raw: String,
    pub canon: String,
}

fn rewrite(value: &Value, remap: &HashMap<String, String>) -> Value {
    match value {
        Value::String(s) => Value::String(remap.get(s).unwrap_or(s).clone()),
        Value::Array(items) => {
            let out: Vec<Value> = items.iter().map(|v| rewrite(v, remap)).collect();
            if out.iter().all(Value::is_string) {
                let mut seen = HashSet::new();
                Value::Array(out.into_iter().filter(|v| seen.insert(v.as_str().unwrap_or_default().to_string())).collect())
            } else {
                Value::Array(out)
            }
        }
        Value::Object(o) => {
            // Canonical keys first: an existing canonical pane wins over its raw twin.
            let mut out = Map::new();
            for (k, v) in o.iter().filter(|(k, _)| !remap.contains_key(*k)) {
                out.insert(k.clone(), rewrite(v, remap));
            }
            for (k, v) in o {
                let Some(new_key) = remap.get(k) else { continue };
                if !js::has_key(&out, new_key) {
                    out.insert(new_key.clone(), rewrite(v, remap));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Rewrites a snapshot so every project pane names its folder by the canonical
/// path. Without pairs the value is the input, unchanged.
pub fn canonical_pane_snapshot(value: &Value, canon: impl Fn(&str) -> String, now_ms: i64) -> (Value, Vec<ProjectPathPair>) {
    let unchanged = || (value.clone(), Vec::new());
    let Some(root) = value.as_object() else { return unchanged() };
    let Some(panes) = root.get("panes").and_then(Value::as_object) else { return unchanged() };

    let mut pairs = Vec::new();
    let mut remap = HashMap::new();
    for id in panes.keys() {
        let Some(raw) = project_path_of_pane_id(id) else { continue };
        let c = canon(&raw);
        if c.is_empty() || c == raw {
            continue;
        }
        remap.insert(id.clone(), project_pane_id(&c));
        remap.insert(raw.clone(), c.clone());
        pairs.push(ProjectPathPair { raw, canon: c });
    }
    if pairs.is_empty() {
        return unchanged();
    }

    let mut out: Map<String, Value> = root
        .iter()
        .map(|(k, v)| (k.clone(), if TOMBSTONE_KEYS.contains(&k.as_str()) { v.clone() } else { rewrite(v, &remap) }))
        .collect();

    // A pane lives in one group only.
    if let Some(groups) = out.get_mut("groups").and_then(Value::as_object_mut) {
        let canonical: HashSet<String> = pairs.iter().map(|p| project_pane_id(&p.canon)).collect();
        let mut claimed = HashSet::new();
        for group in groups.values_mut() {
            let Some(ids) = group.get_mut("paneIds").and_then(Value::as_array_mut) else { continue };
            ids.retain(|id| match id.as_str() {
                Some(id) if canonical.contains(id) => claimed.insert(id.to_string()),
                _ => true,
            });
        }
    }

    let mut tombstones = out.get("tombstones").and_then(Value::as_object).cloned().unwrap_or_default();
    for p in &pairs {
        let raw_id = project_pane_id(&p.raw);
        if !js::has_key(&tombstones, &raw_id) {
            tombstones.insert(raw_id, json!({ "at": now_ms, "seq": 0 }));
        }
    }
    out.insert("tombstones".into(), Value::Object(tombstones));
    (Value::Object(out), pairs)
}

/// The per-project `ui_state` rows that must follow the pane: (from, to).
pub fn project_panes_key_renames(pairs: &[ProjectPathPair], keys: &dyn PaneKeys) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    pairs
        .iter()
        .filter_map(|p| {
            let (from, to) = (keys.project_panes_key(&p.raw), keys.project_panes_key(&p.canon));
            (from != to && seen.insert(from.clone())).then_some((from, to))
        })
        .collect()
}

// ---- services/pane-retirement-cascade.ts ----

fn tombstone_at(raw: Option<&Value>) -> Option<&Value> {
    match raw? {
        n @ Value::Number(_) => Some(n),
        o => o.get("at").filter(|v| v.is_number()),
    }
}

fn non_empty(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn pane_contents(raw: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for key in ["topicId", "terminalSessionId"] {
        if let Some(value) = non_empty(raw.and_then(|p| p.get(key))) {
            out.insert(key.into(), value.into());
        }
    }
    out
}

/// What the pane held: the closing record first, the previous snapshot as a fallback.
fn find_contents(id: &str, next: &Map<String, Value>, prev: Option<&Map<String, Value>>) -> Map<String, Value> {
    let stack = next.get("closedStack").and_then(Value::as_array);
    for record in stack.into_iter().flatten() {
        let Some(r) = record.as_object() else { continue };
        if r.get("id").and_then(Value::as_str) != Some(id) {
            continue;
        }
        let mut out = pane_contents(r.get("pane"));
        if !out.contains_key("topicId") {
            if let Some(topic) = non_empty(r.get("topicId")) {
                out.insert("topicId".into(), topic.into());
            }
        }
        if !out.contains_key("terminalSessionId") {
            if let Some(session) = non_empty(r.get("terminal").and_then(|t| t.get("sessionId"))) {
                out.insert("terminalSessionId".into(), session.into());
            }
        }
        return out;
    }
    match prev.and_then(|p| p.get("panes")).and_then(Value::as_object).and_then(|p| p.get(id)) {
        Some(pane) => pane_contents(Some(pane)),
        None => Map::new(),
    }
}

/// The consequences of an incoming snapshot: {retire: [..], reopen: [..]}.
/// `already_retired` keeps the order of the caller.
pub fn compute_cascade(prev: &Value, next: &Value, already_retired: &[String]) -> Value {
    let Some(next) = next.as_object() else { return json!({ "retire": [], "reopen": [] }) };
    let empty = Map::new();
    let tombs = next.get("tombstones").and_then(Value::as_object).unwrap_or(&empty);
    let panes = next.get("panes").and_then(Value::as_object).unwrap_or(&empty);
    let retired: HashSet<&str> = already_retired.iter().map(String::as_str).collect();

    let mut retire = Vec::new();
    for (id, mark) in tombs {
        if retired.contains(id.as_str()) {
            continue;
        }
        let Some(at) = tombstone_at(Some(mark)) else { continue };
        // Still alive in this snapshot: a transit state, judged at the next one.
        if js::has_key(panes, id) {
            continue;
        }
        let mut row = Map::new();
        row.insert("paneId".into(), id.clone().into());
        row.insert("closedAt".into(), at.clone());
        row.extend(find_contents(id, next, prev.as_object()));
        retire.push(Value::Object(row));
    }

    let mut reopen = Vec::new();
    let mut seen = HashSet::new();
    for id in already_retired.iter().filter(|id| seen.insert(id.as_str())) {
        if !js::has_key(panes, id) || tombstone_at(tombs.get(id)).is_some() {
            continue;
        }
        let mut row = Map::new();
        row.insert("paneId".into(), id.clone().into());
        row.extend(pane_contents(panes.get(id)));
        reopen.push(Value::Object(row));
    }
    json!({ "retire": retire, "reopen": reopen })
}
