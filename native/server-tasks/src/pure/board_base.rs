//! `shared/board-base.ts`. `splitDeliverySummary` is read by the client only and
//! is not here.

use super::js_text::{collapse_spaces, head, trim};

pub use super::board_text::*;

/// The id of the board of a project folder.
pub fn project_id_for_path(project_path: &str) -> String {
    let dir = project_path.trim_end_matches(['\\', '/']).split(['\\', '/']).next_back().filter(|d| !d.is_empty()).unwrap_or("project");
    let hash = project_path.encode_utf16().fold(0i32, |h, c| h.wrapping_shl(5).wrapping_sub(h).wrapping_add(i32::from(c)));
    let mut n = i64::from(hash).unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    let code: String = digits.into_iter().rev().take(6).collect();
    format!("{dir}-{code}")
}

pub fn format_status_event(from: &str, to: &str, reason: Option<&str>) -> String {
    let collapsed = collapse_spaces(reason.unwrap_or(""));
    let cut = head(trim(&collapsed), STATUS_EVENT_REASON_MAX);
    match trim(&cut) {
        "" => format!("{from}→{to}"),
        clean => format!("{from}→{to}{STATUS_EVENT_SEP}{clean}"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StatusEvent {
    pub from: String,
    pub to: String,
    pub reason: Option<String>,
}

pub fn parse_status_event(content: &str) -> Option<StatusEvent> {
    let (from, rest) = content.split_once('→')?;
    let (to, reason) = match rest.split_once(STATUS_EVENT_SEP) {
        Some((to, reason)) => (to, Some(trim(reason)).filter(|r| !r.is_empty())),
        None => (rest, None),
    };
    Some(StatusEvent { from: trim(from).into(), to: trim(to).into(), reason: reason.map(Into::into) })
}

pub fn status_event_enters(content: &str, status: &str) -> bool {
    parse_status_event(content).is_some_and(|e| e.to == status)
}

pub fn missing_review_card_fields(text: &str) -> Vec<&'static str> {
    REVIEW_CARD_FIELDS.iter().copied().filter(|h| !text.contains(h)).collect()
}

pub fn format_kickoff_rules(rules: &str) -> Vec<String> {
    rules
        .split('\n')
        .filter(|l| !trim(l).is_empty())
        .map(|l| {
            if l.starts_with(super::js_text::is_space) || l.starts_with("- ") {
                l.to_string()
            } else {
                format!("- {l}")
            }
        })
        .collect()
}

pub fn acceptance_bar_line(bar: &str) -> String {
    format!("Acceptance bar (how this card is known to be done): {bar}")
}

/// `light`, `heavy` or nothing.
pub fn read_task_weight(raw: Option<&str>) -> Option<&str> {
    raw.filter(|w| TASK_WEIGHTS.contains(w))
}

pub fn is_agent_working(dispatch_state: Option<&str>) -> bool {
    ACTIVE_DISPATCH_STATES.contains(&dispatch_state.unwrap_or(""))
}
