//! `board-list.ts`: the rows a project board draws, answered as JSON text.

use serde_json::{json, Value};
use topics_server_core::js;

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
    let Value::String(tasks) = call.ports.svc_project_list_json(input.clone())? else {
        return Err(PortError::new("the board list is not text"));
    };
    Ok(match q.done_limit {
        None => format!("{{\"tasks\":{tasks}}}"),
        Some(_) => format!("{{\"tasks\":{tasks},\"doneTotal\":{}}}", js::stringify(&call.ports.svc_count_done(input)?)),
    })
}
