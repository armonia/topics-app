//! The list behind `GET /api/needs-you` (`server/attention/needs-you.ts`,
//! `shared/needs-you.ts`).

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use topics_server_core::card_questions::waits_beside_questions;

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

/// One row per question: a card with two asks two things.
fn question_row(q: &Value, task_id: Option<&str>) -> Value {
    let pick = q["options"].as_array().and_then(|o| o.iter().find(|o| o["recommended"] == true));
    json!({ "key": format!("question:{}", q["id"].as_str().unwrap_or("")), "source": if task_id.is_some() { "card" } else { "chat" },
        "title": q["question"], "reason": "question", "class": q["class"], "due": null, "since": ms(&q["createdAt"]),
        "link": task_id.map(|id| format!("#task={id}")), "taskId": task_id, "recommended": pick.map(|o| o["label"].clone()) })
}

/// `STALE_AFTER_MS`: a wait nobody touched for this long, with no deadline ahead, is history.
const STALE_AFTER_MS: i64 = 7 * 86_400_000;

/// The classes of a question only a person can answer (`PERSON_ASK_CLASSES`).
const PERSON_ASK_CLASSES: [&str; 6] = ["visual", "money", "public", "people", "irreversible", "decision"];

/// `cardCallOf(..) === "person"`: a class only a person can answer, and a decision not older than seven days.
fn is_persons_call(row: &Value, now: i64) -> bool {
    let class = row["class"].as_str().unwrap_or("").trim().to_lowercase();
    let old = class == "decision" && row["since"].as_i64().is_some_and(|since| now - since > STALE_AFTER_MS);
    PERSON_ASK_CLASSES.contains(&class.as_str()) && !old
}

/// `countsOnBell`: the cards only a person can decide, the chats that ask, the entries not gone stale.
pub fn counts_on_bell(row: &Value, now: i64) -> bool {
    if row["source"] == "card" {
        return row["reason"] != "parked" && is_persons_call(row, now);
    }
    let stale = row["since"].as_i64().is_some_and(|since| now - since > STALE_AFTER_MS) && !row["due"].as_i64().is_some_and(|due| due > now);
    row["source"] != "entry" || !stale
}

fn ms(iso: &Value) -> Option<i64> {
    iso.as_str().and_then(parse_date)
}

/// Cards of every board, entries of the waiting registry and chats that wait
/// for an answer, one row per thing.
///
/// `questions`: what the agents of live chats asked without stopping; the ones of a card come with the card.
pub fn collect_needs_you(cards: &[Value], entries: &[Value], snapshots: &[Value], questions: &[Value], name_of: &dyn Fn(&str) -> Option<String>) -> Vec<Value> {
    let mut rows = Vec::new();
    for c in cards {
        let asked = c["openQuestions"].as_array().map(Vec::as_slice).unwrap_or_default();
        rows.extend(asked.iter().map(|q| question_row(q, c["id"].as_str())));
        if !waits_beside_questions(true, &c["waitOnPerson"], &c["openQuestions"]) {
            continue;
        }
        let Some(reason) = c["waitOnPerson"]["reason"].as_str().filter(|r| CARD_REASONS.contains(r)) else { continue };
        let id = c["id"].as_str().unwrap_or("");
        rows.push(json!({ "key": format!("task:{id}"), "source": "card", "title": c["text"], "reason": reason,
            "class": c["humanAskClass"], "due": null, "since": ms(&c["since"]), "link": format!("#task={id}"), "taskId": id }));
    }
    rows.extend(questions.iter().filter(|q| q["taskId"].is_null()).map(|q| question_row(q, None)));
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
