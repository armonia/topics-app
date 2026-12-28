//! The three sentences of the queue chip, from the key the server chose
//! (`shared/queue-reason-text.ts`). The translator is an argument.

use serde::Serialize;
use serde_json::{Map, Value};
use topics_server_core::js::number;

use super::queue_reason::QueueReason;
use super::text::units;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct QueueReasonText {
    /// First word of the chip.
    pub head: String,
    /// What follows it: a count, a clock, an id.
    pub detail: String,
    /// The tooltip: what happens next, and what the person has to do.
    pub title: String,
}

pub fn queue_reason_text(reason: &QueueReason, translate: &dyn Fn(&str, Option<&Map<String, Value>>) -> String) -> QueueReasonText {
    let params = reason.params.as_ref().map(|params| with_decimals(params, &translate("board.queue.decimalSeparator", None)));
    let say = |part: &str| translate(&format!("{}.{part}", reason.key), params.as_ref());
    QueueReasonText { head: say("head"), detail: say("detail"), title: say("title") }
}

/// A fractional number with the separator of the reader's language.
fn with_decimals(params: &Map<String, Value>, separator: &str) -> Map<String, Value> {
    let written = |value: &Value| match value.as_f64() {
        Some(n) if n.fract() != 0.0 && units(separator) == 1 => Value::from(number(n).replacen('.', separator, 1)),
        _ => value.clone(),
    };
    params.iter().map(|(name, value)| (name.clone(), written(value))).collect()
}
