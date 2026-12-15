//! The hub's delegated jobs at work (the `delega` rows of `/api/board`'s `work`), with the machine each one runs on: one submenu whose label
//! counts them by place («Deleghe in corso: 2 · 1 sul cloud, 1 sul Mac») and one line per job. // allow-italian: quoted UI string
//! The place is the hub's own `where`; a job without one gets no place word, never a guessed one.

use crate::tray_menu::{note, parse, sub, Node};
use crate::tray_node_health::span;
use serde_json::Value;

/// The hub's `where` to the words the menu says; anything else (missing, `wait`, a new word) is no place.
pub(crate) fn place_word(where_: &str) -> Option<&'static str> {
    match where_.trim().to_ascii_lowercase().as_str() {
        "mac" => Some("sul Mac"),
        "pc" => Some("sul PC"),
        "cloud" => Some("sul cloud"),
        _ => None,
    }
}

/// The delegations at work: the board already reads the queue, the tray never downloads it whole.
fn running(board: &Value) -> Vec<&Value> {
    let work = board.get("work").and_then(Value::as_array);
    work.into_iter()
        .flatten()
        .filter(|w| w.get("kind").and_then(Value::as_str) == Some("delega") && w.get("state").and_then(Value::as_str) == Some("in corso"))
        .collect()
}

fn where_of(i: &Value) -> &str {
    i.get("where").and_then(Value::as_str).unwrap_or("")
}

/// How many running jobs each place has, cloud first (the one paid by the hour), then PC, then Mac; places with none are left out.
pub(crate) fn place_counts(board: &Value) -> Vec<(&'static str, usize)> {
    let jobs = running(board);
    ["cloud", "pc", "mac"]
        .into_iter()
        .filter_map(|p| {
            let n = jobs.iter().filter(|i| where_of(i).trim().eq_ignore_ascii_case(p)).count();
            (n > 0).then(|| (place_word(p).unwrap_or(""), n))
        })
        .collect()
}

/// The board's title of the job, short enough for a menu row.
fn title_of(i: &Value) -> String {
    let task = i.get("title").and_then(Value::as_str).unwrap_or("");
    let line = task.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("lavoro senza titolo");
    let mut t: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        t.push('…');
    }
    t
}

/// The submenu of the delegated jobs at work; nothing when the hub did not answer or runs none.
pub fn delegated_nodes(board: &Option<String>, now_secs: i64) -> Vec<Node> {
    let v = parse(board);
    let jobs = running(&v);
    if jobs.is_empty() {
        return Vec::new();
    }
    let counts = place_counts(&v);
    let by_place = counts.iter().map(|(w, n)| format!("{n} {w}")).collect::<Vec<_>>().join(", ");
    let label = if by_place.is_empty() { format!("Deleghe in corso: {}", jobs.len()) } else { format!("Deleghe in corso: {} · {by_place}", jobs.len()) };
    let children = jobs
        .iter()
        .map(|i| {
            let mut parts: Vec<String> = Vec::new();
            if let Some(p) = i.get("project").and_then(Value::as_str).filter(|p| !p.is_empty()) {
                parts.push(p.to_string());
            }
            parts.push(title_of(i));
            if let Some(w) = place_word(where_of(i)) {
                parts.push(w.to_string());
            }
            if let Some(t) = i.get("startedAt").and_then(Value::as_f64).filter(|t| *t > 0.0) {
                let secs = if t > 1e11 { (t / 1000.0) as i64 } else { t as i64 };
                parts.push(format!("da {}", span((now_secs - secs).max(0))));
            }
            note(parts.join(" · "))
        })
        .collect();
    vec![sub(label, children)]
}

#[cfg(test)]
#[path = "tray_menu_delegated_tests.rs"]
mod tests;
