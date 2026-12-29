//! `board-list.ts`: the rows a project board draws, answered as JSON text.

use std::collections::HashSet;

use serde_json::{json, Value};
use topics_server_core::{js, page};

use crate::call::{object, Call};
use crate::ports::PortError;

const MAX_DONE_LIMIT: f64 = 5000.0;

/// `?doneLimit=` as a cap; `None` for the whole list.
pub(crate) fn parse_done_limit(raw: Option<&str>) -> Option<u64> {
    let raw = crate::patch::js_trim(raw?);
    if raw.is_empty() {
        return None;
    }
    let n = js_number(raw)?;
    (n.fract() == 0.0 && n >= 0.0).then(|| n.min(MAX_DONE_LIMIT) as u64)
}

/// `Number(text)` for a trimmed, non-empty text; `None` when it is not finite.
pub(crate) fn js_number(text: &str) -> Option<f64> {
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if text.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            let digits = &text[2..];
            return (!digits.is_empty() && digits.chars().all(|c| c.is_digit(radix)))
                .then(|| digits.chars().fold(0.0, |n, c| n * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))));
        }
    }
    // Rust also reads "inf", "nan" and "infinity", which `Number` does not or which are not finite.
    let plain = text.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c));
    plain.then(|| text.parse::<f64>().ok()).flatten().filter(|n| n.is_finite())
}

pub(crate) struct ListQuery<'a> {
    pub project_id: &'a str,
    pub status: Value,
    pub labels: Option<Vec<String>>,
    pub archived: bool,
    pub done_limit: Option<u64>,
    /// The page to answer; `None` = the whole list at once.
    pub from: Option<usize>,
}

pub(crate) fn board_list_body(call: &Call, q: ListQuery) -> Result<String, PortError> {
    let input = object([
        ("scope", Some(json!("project"))),
        ("projectId", Some(json!(q.project_id))),
        ("status", (!q.status.is_null()).then_some(q.status)),
        ("rootsOnly", Some(json!(true))),
        ("includeOrphanSubtasks", Some(json!(true))),
        // The parent's board also shows the projects merged into it.
        ("includeChildBoards", Some(json!(true))),
        ("labels", q.labels.map(|l| json!(l))),
        ("archived", Some(json!(q.archived))),
        ("doneLimit", q.done_limit.map(|n| json!(n))),
        ("keepReadDone", Some(json!(q.done_limit.unwrap_or(0) > 0))),
    ]);
    let tasks = list_text(call, input.clone())?;
    let done_total = match q.done_limit {
        None => None,
        Some(_) => Some(call.ports.svc_count_done(input.clone())?),
    };
    let count = done_total.as_ref().map(|n| format!(",\"doneTotal\":{}", js::stringify(n))).unwrap_or_default();
    match q.from {
        None => Ok(format!("{{\"tasks\":{tasks}{count}}}")),
        Some(from) => {
            // `doneLimit=0` has no older closed cards to walk: its pages end with the open ones.
            let done_total = if q.done_limit == Some(0) { None } else { done_total.and_then(|n| n.as_u64()) };
            one_page(call, input, &tasks, done_total, &count, from)
        }
    }
}

fn list_text(call: &Call, input: Value) -> Result<String, PortError> {
    match call.ports.svc_project_list_json(input)? {
        Value::String(tasks) => Ok(tasks),
        _ => Err(PortError::new("the board list is not text")),
    }
}

fn rows_of(text: &str) -> Result<Vec<Value>, PortError> {
    serde_json::from_str(text).map_err(|e| PortError::new(&e.to_string()))
}

/// The pages walk the list above first (the head, `headEnd` rows of it), then the
/// closed cards the cap left out, newest first. No `done_total` = the head alone.
fn one_page(call: &Call, input: Value, head_text: &str, done_total: Option<u64>, count: &str, from: usize) -> Result<String, PortError> {
    let head = rows_of(head_text)?;
    let head_end = head.len();
    let body = |rows: &[Value], next: Option<usize>| {
        let rows = js::stringify(&Value::Array(rows.to_vec()));
        let next = next.map_or_else(|| "null".to_string(), |n| n.to_string());
        format!("{{\"tasks\":{rows}{count},\"next\":{next},\"headEnd\":{head_end}}}")
    };
    if from < head_end || done_total.is_none() {
        let (rows, next) = page::take_page(&head, from);
        let closed = head.iter().filter(|t| t["status"] == "done").count() as u64;
        return Ok(body(rows, next.or((done_total.unwrap_or(0) > closed).then_some(head_end))));
    }
    let held: HashSet<&str> = head.iter().filter_map(|t| t["id"].as_str()).collect();
    let mut all = input;
    if let Value::Object(fields) = &mut all {
        fields.shift_remove("doneLimit");
        fields.insert("keepReadDone".into(), json!(false));
    }
    let mut older = rows_of(&list_text(call, all)?)?;
    older.retain(|t| !t["id"].as_str().is_some_and(|id| held.contains(id)));
    let closed_at = |t: &Value| t["completedAt"].as_str().or_else(|| t["updatedAt"].as_str()).unwrap_or_default().to_string();
    older.sort_by_cached_key(|t| std::cmp::Reverse(closed_at(t)));
    let (rows, next) = page::take_page(&older, from - head_end);
    Ok(body(rows, next.map(|n| head_end + n)))
}
