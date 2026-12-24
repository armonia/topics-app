//! Which lines of a broker store are a row's own turn
//! (`providers/claude/row-turn.ts`).

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use super::js;

pub const DELIVERY_MARK: &str = "topics_delivered";

/// Just past the row's mark, and just past its `result` once that came.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct RowTurn {
    pub from: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowTurns {
    pub by_row: BTreeMap<String, RowTurn>,
    /// A task notification came after the last mark.
    pub notified: bool,
    /// Where every turn-closing `result` ends, in order.
    pub results: Vec<f64>,
}

pub fn is_delivery_mark(event: &Value) -> bool {
    event["type"] == DELIVERY_MARK
}

/// A wake's mark, left by its adopter: it opens no turn.
pub fn is_wake_mark(event: &Value) -> bool {
    is_delivery_mark(event) && event["mark"].as_str().is_some_and(|m| m.contains('@'))
}

/// The mark a wake's adopter leaves for `row_id`, whose turn starts at byte `at`.
pub fn wake_mark(row_id: &str, at: u64) -> String {
    format!("{row_id}@{at}")
}

/// The end of a task notification's own turn.
pub fn is_notification_turn_end(event: &Value) -> bool {
    event["result"].as_str().is_none_or(str::is_empty)
        && event["num_turns"].as_f64() == Some(0.0)
        && event["subtype"] == "success"
        && event["is_error"] != true
}

/// Folds one store line ending at byte `end`. `None` stays `None` for a line
/// that says nothing about turns.
pub fn fold_row_turns(turns: &mut Option<RowTurns>, event: &Value, end: f64) {
    if let (true, Some(mark)) = (is_delivery_mark(event), event["mark"].as_str()) {
        let wake = mark.rfind('@').and_then(|at| {
            let from = js::to_number(&mark[at + 1..]);
            (from.is_finite() && from.fract() == 0.0 && from >= 0.0).then_some((&mark[..at], from))
        });
        let t = turns.get_or_insert_default();
        match wake {
            Some((row, from)) => {
                let done = t.results.iter().copied().find(|r| *r > from);
                t.by_row.insert(row.to_owned(), RowTurn { from, end: done });
            }
            None => {
                t.by_row.insert(mark.to_owned(), RowTurn { from: end, end: None });
                t.notified = false;
            }
        }
    } else if event["type"] == "system" && event["subtype"] == "task_notification" {
        turns.get_or_insert_default().notified = true;
    } else if event["type"] == "system" && event["subtype"] == "compact_boundary" {
        turns.get_or_insert_default().notified = false;
    } else if event["type"] == "result" && event["result"] != "waiting for message" {
        let t = turns.get_or_insert_default();
        let own = t.notified && is_notification_turn_end(event);
        t.notified = false;
        if !own {
            t.results.push(end);
            for turn in t.by_row.values_mut() {
                turn.end.get_or_insert(end);
            }
        }
    }
}

/// The turn the row's own message started, if the store has its mark.
pub fn row_turn(turns: Option<&RowTurns>, row_id: Option<&str>) -> Option<RowTurn> {
    let row = row_id.filter(|r| !r.is_empty())?;
    turns?.by_row.get(row).copied()
}
