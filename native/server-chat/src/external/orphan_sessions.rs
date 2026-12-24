//! `server/lib/orphan-sessions.ts`: which live terminal sessions no interface
//! shows. It only counts.

use std::collections::HashSet;

use serde_json::{Map, Value};

#[derive(Debug, Default)]
pub struct OrphanScanInput {
    pub live_session_ids: Vec<String>,
    /// From every structure of the interface together.
    pub referenced_ids: HashSet<String>,
    /// A client is attached right now.
    pub attached_ids: HashSet<String>,
    /// They have a parent, not a tab.
    pub sub_agent_ids: HashSet<String>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanScanResult {
    pub orphans: Vec<String>,
    pub examined: usize,
    /// How many were spared, per reason.
    pub spared_reasons: Map<String, Value>,
}

const ATTACHED: &str = "qualcuno è attaccato adesso"; // allow-italian: reason keys of the original
const SUB_AGENT: &str = "sotto-agente: ha un padre, non una tab"; // allow-italian: reason keys of the original
const REFERENCED: &str = "referenziata da una struttura dell'interfaccia"; // allow-italian: reason keys of the original

pub fn scan_orphan_sessions(input: &OrphanScanInput) -> OrphanScanResult {
    let mut orphans = Vec::new();
    let mut spared = Map::new();
    for id in &input.live_session_ids {
        let why = if input.attached_ids.contains(id) {
            ATTACHED
        } else if input.sub_agent_ids.contains(id) {
            SUB_AGENT
        } else if input.referenced_ids.contains(id) {
            REFERENCED
        } else {
            orphans.push(id.clone());
            continue;
        };
        let count = spared.get(why).and_then(Value::as_u64).unwrap_or(0) + 1;
        spared.insert(why.to_string(), count.into());
    }
    OrphanScanResult { orphans, examined: input.live_session_ids.len(), spared_reasons: spared }
}

/// The session ids written anywhere inside a `ui_state` value, in order of first
/// appearance. Deliberately generous.
pub fn referenced_session_ids_in(value: &str) -> Vec<String> {
    let Ok(re) = regex::Regex::new(
        r#"terminal:([0-9a-fA-F-]{8,})|"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})""#,
    ) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    re.captures_iter(value)
        .filter_map(|c| c.get(1).or_else(|| c.get(2)))
        .map(|m| m.as_str().to_string())
        .filter(|id| seen.insert(id.clone()))
        .collect()
}
