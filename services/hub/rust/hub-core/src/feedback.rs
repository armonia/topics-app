//! Letture del registro del feedback sulle automazioni (src/automations/feedback.mjs): righe JSONL mensili,
//! append-only; lo stato si ricostruisce rileggendole tutte. Qui solo ciò che serve alle letture dell'hub
//! (le righe «aperte»); la scrittura sta in `store::append_feedback`.
use crate::js::{self, truthy};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// Chi scrive le righe: USAGE_HUB_OPERATORE, poi `operatore` della config locale, poi un nome neutro.
pub fn operator() -> String {
    std::env::var("USAGE_HUB_OPERATORE").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).unwrap_or_else(|| {
        let home = std::env::var("HOME").unwrap_or_default();
        std::fs::read_to_string(Path::new(&home).join(".config/claude-usage-hub/config.json")).ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.get("operatore").and_then(|o| o.as_str().map(|s| s.trim().to_string())))
            .filter(|s| !s.is_empty()).unwrap_or_else(|| "operatore".into())
    })
}

/// Tutte le righe di tutti i mensili, in ordine di file e di riga; una riga illeggibile si salta.
pub fn read_all(dir: &Path) -> Vec<Value> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut names: Vec<String> = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| n.ends_with(".jsonl")).collect();
    names.sort();
    let mut rows = Vec::new();
    for n in names {
        let text = std::fs::read_to_string(dir.join(&n)).unwrap_or_default();
        rows.extend(text.split('\n').filter(|l| !l.trim().is_empty()).filter_map(|l| js::parse_json(l).ok()));
    }
    rows
}

const CONTENT: [&str; 5] = ["vote", "note", "complaint", "mute", "fix"];

fn field<'a>(r: &'a Value, k: &str) -> Option<&'a Value> {
    js::get(Some(r), k)
}

fn kind(r: &Value) -> String {
    js::to_str(field(r, "kind"))
}

/// Segue la catena di migration fino alla chiave finale, senza girare in tondo.
fn resolve_key(key: &str, jumps: &HashMap<String, String>) -> String {
    let mut k = key.to_string();
    let mut seen = HashSet::from([k.clone()]);
    while let Some(next) = jumps.get(&k) {
        k = next.clone();
        if !seen.insert(k.clone()) {
            break;
        }
    }
    k
}

/// openItems(buildState(rows)): per ogni chiave (nell'ordine in cui compare) le righe ancora aperte, come `{key, row}`.
pub fn open_items(rows: &[Value]) -> Vec<Value> {
    let undone: Vec<&Value> = rows.iter().filter(|r| kind(r) == "undo" && truthy(field(r, "ref"))).filter_map(|r| field(r, "ref")).collect();
    let live: Vec<&Value> = rows.iter().filter(|r| kind(r) != "undo" && !field(r, "id").is_some_and(|id| undone.contains(&id))).collect();
    let mut jumps = HashMap::new();
    for r in &live {
        if kind(r) == "migration" && truthy(field(r, "from")) && truthy(field(r, "to")) {
            jumps.insert(js::to_str(field(r, "from")), js::to_str(field(r, "to")));
        }
    }
    let closed: Vec<&Value> = live.iter().filter(|r| kind(r) == "resolve" && truthy(field(r, "ref"))).filter_map(|r| field(r, "ref")).collect();
    // i gruppi restano nell'ordine della prima riga, come una Map di JS
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<&Value>> = HashMap::new();
    for r in &live {
        if !CONTENT.contains(&kind(r).as_str()) || !truthy(field(r, "key")) {
            continue;
        }
        let fk = resolve_key(&js::to_str(field(r, "key")), &jumps);
        if !groups.contains_key(&fk) {
            order.push(fk.clone());
        }
        groups.entry(fk).or_default().push(r);
    }
    let mut out = Vec::new();
    for key in order {
        let list = &groups[&key];
        // il voto più recente: a parità vince l'ultimo; una data illeggibile (NaN) non scalza mai quello di prima
        let mut best: Option<&Value> = None;
        for r in list.iter().filter(|r| kind(r) == "vote") {
            let newer = best.is_none_or(|b| js::date_parse(&js::to_str(field(r, "at"))) >= js::date_parse(&js::to_str(field(b, "at"))));
            if newer {
                best = Some(r);
            }
        }
        for r in list {
            if field(r, "id").is_some_and(|id| closed.contains(&id)) {
                continue;
            }
            let k = kind(r);
            let open_vote = k == "vote" && best.is_some_and(|b| std::ptr::eq(b, *r)) && (js::is_str(field(r, "v"), "cambia") || js::is_str(field(r, "v"), "indietro"));
            if open_vote || k == "note" || k == "complaint" {
                out.push(json!({ "key": key, "row": r }));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(v: Value) -> Vec<Value> {
        v.as_array().cloned().unwrap_or_default()
    }

    #[test]
    fn note_open_until_resolved() {
        let r = rows(json!([{"kind":"note","key":"a","note":"x","id":"n1","at":"2026-01-01T00:00:00Z"}]));
        assert_eq!(open_items(&r).len(), 1);
        let mut r2 = r.clone();
        r2.push(json!({"kind":"resolve","ref":"n1","id":"r1"}));
        assert!(open_items(&r2).is_empty());
        let mut r3 = r2.clone();
        r3.push(json!({"kind":"undo","ref":"r1","id":"u1"}));
        assert_eq!(open_items(&r3).len(), 1);
    }

    #[test]
    fn only_the_latest_vote_counts_and_migration_moves_the_key() {
        let r = rows(json!([
            {"kind":"vote","key":"old","v":"cambia","note":"n","id":"v1","at":"2026-01-01T00:00:00Z"},
            {"kind":"vote","key":"old","v":"ok","id":"v2","at":"2026-01-02T00:00:00Z"},
            {"kind":"vote","key":"b","v":"indietro","id":"v3","at":"2026-01-02T00:00:00Z"},
            {"kind":"migration","from":"b","to":"c","id":"m1"}
        ]));
        let o = open_items(&r);
        assert_eq!(o.len(), 1);
        assert_eq!(o[0]["key"], "c");
    }
}
