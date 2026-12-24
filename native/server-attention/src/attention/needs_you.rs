//! The list behind `GET /api/needs-you` (`server/attention/needs-you.ts`,
//! `shared/needs-you.ts`).

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use super::js::{parse_date, truthy};

/// Why a row is there.
pub const NEEDS_YOU_REASONS: [&str; 10] = ["question", "human_ask", "waits", "review", "parked", "decision", "spend", "public", "sign-off", "chat"];
const CARD_REASONS: [&str; 5] = ["question", "human_ask", "waits", "review", "parked"];

fn entry_reason(kind: &str) -> &'static str {
    match kind {
        "spesa" => "spend",      // allow-italian: the registry's wire values
        "pubblico" => "public",  // allow-italian: the registry's wire values
        "vista" => "sign-off",   // allow-italian: the registry's wire values
        _ => "decision",
    }
}

/// One row per card: when a card and an entry name the same task, the card wins.
pub fn merge_needs_you(rows: &[Value]) -> Vec<Value> {
    let task = |r: &Value| r["taskId"].as_str().filter(|t| !t.is_empty()).map(str::to_string);
    let cards: HashSet<String> = rows.iter().filter(|r| r["source"] == "card").filter_map(task).collect();
    // What the entry knows that the card does not: its deadline and its recommended answer.
    let lent: HashMap<String, &Value> = rows.iter().filter(|r| r["source"] != "card").filter_map(|r| Some((task(r).filter(|t| cards.contains(t))?, r))).collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in rows {
        if r["source"] != "card" && task(r).is_some_and(|t| cards.contains(&t)) {
            continue;
        }
        if !seen.insert(r["key"].as_str().unwrap_or("").to_string()) {
            continue;
        }
        let mut row = r.clone();
        if let Some(from) = (r["source"] == "card").then(|| task(r).and_then(|t| lent.get(&t))).flatten() {
            if row["due"].is_null() {
                row["due"] = from["due"].clone();
            }
            if row["recommended"].is_null() {
                row["recommended"] = from["recommended"].clone();
            }
        }
        out.push(row);
    }
    // Deadlines first (nearest first), then the longest wait.
    out.sort_by(|a, b| {
        let key = |r: &Value| (r["due"].as_f64(), r["since"].as_f64().unwrap_or(9_007_199_254_740_991.0));
        match (key(a), key(b)) {
            ((Some(x), _), (Some(y), _)) => x.total_cmp(&y),
            ((Some(_), _), _) => std::cmp::Ordering::Less,
            (_, (Some(_), _)) => std::cmp::Ordering::Greater,
            ((_, x), (_, y)) => x.total_cmp(&y),
        }
    });
    out
}

fn ms(iso: &Value) -> Option<i64> {
    iso.as_str().and_then(parse_date)
}

/// Cards of every board, entries of the waiting registry and chats that wait
/// for an answer, one row per thing.
pub fn collect_needs_you(cards: &[Value], entries: &[Value], snapshots: &[Value], name_of: &dyn Fn(&str) -> Option<String>) -> Vec<Value> {
    let mut rows = Vec::new();
    for c in cards {
        let Some(reason) = c["waitOnPerson"]["reason"].as_str().filter(|r| CARD_REASONS.contains(r)) else { continue };
        let id = c["id"].as_str().unwrap_or("");
        rows.push(json!({ "key": format!("task:{id}"), "source": "card", "title": c["text"], "reason": reason,
            "class": c["humanAskClass"], "due": null, "since": ms(&c["since"]), "link": format!("#task={id}"), "taskId": id }));
    }
    for e in entries {
        let id = e["id"].as_str().unwrap_or("");
        rows.push(json!({ "key": format!("entry:{id}"), "source": "entry", "title": e["title"], "reason": entry_reason(e["tipo"].as_str().unwrap_or("")), // allow-italian: wire field of the hub
            "class": null, "due": e["due"], "since": e["at"], "link": e["link"], "taskId": e["taskId"], "recommended": e["recommended"] }));
    }
    for s in snapshots {
        let subject = s["subject"].as_str().unwrap_or("");
        if s["state"] != "needs-you" || !(subject.starts_with("topic:") || subject.starts_with("terminal:")) {
            continue;
        }
        let title = name_of(subject).or_else(|| s["detail"].as_str().map(str::to_string)).unwrap_or_else(|| subject.to_string());
        rows.push(json!({ "key": subject, "source": "chat", "title": title, "reason": "chat",
            "class": null, "due": null, "since": if truthy(s.get("since")) { json!(ms(&s["since"])) } else { Value::Null }, "link": null, "taskId": null }));
    }
    merge_needs_you(&rows)
}
