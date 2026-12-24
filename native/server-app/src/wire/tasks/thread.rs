//! The rules of `shared/*` that the card reads need and no crate has: owner
//! names, what waits for a person, the question left in a thread.

use serde_json::{json, Value};
use topics_server_tasks::pure::board_parking::{normalize_action_label, LAND_ACTION_LABEL, PLAN_REVISE_LABEL};
use topics_server_tasks::pure::board_questions::{
    is_thread_speech, parse_question_block, pending_question_comment, question_asks_human, ThreadRow,
};
use topics_server_tasks::pure::comment_author::comment_author_label;

/// `REVIEW_STALE_INTERVALS`.
const REVIEW_STALE_INTERVALS: f64 = 2.0;
const ASK_CLASSES: [&str; 8] = ["visual", "money", "public", "people", "irreversible", "decision", "technical", "system"];
/// The prefix of a waits line: data people write into task text.
const WAITS: &str = "aspetta:";

/// `parseOwnerNames` of the `ownerNames` setting.
pub(super) fn owner_names_from(raw: &Value) -> Vec<String> {
    let list: Vec<Value> = match raw {
        Value::String(text) => {
            let text = text.trim();
            if text.starts_with('[') {
                serde_json::from_str::<Vec<Value>>(text).unwrap_or_default()
            } else {
                text.split(',').map(|s| json!(s)).collect()
            }
        }
        Value::Array(items) => items.clone(),
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for name in list.iter().filter_map(Value::as_str).map(str::trim) {
        if !name.is_empty() && !out.iter().any(|n| n.to_lowercase() == name.to_lowercase()) {
            out.push(name.to_string());
        }
    }
    out
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// The length in bytes of `prefix` at the start of `text`, ignoring case.
fn starts_folded(text: &str, prefix: &str) -> Option<usize> {
    let mut rest = text.char_indices();
    for p in prefix.chars() {
        let (_, c) = rest.next()?;
        if !c.to_lowercase().eq(p.to_lowercase()) {
            return None;
        }
    }
    Some(rest.next().map_or(text.len(), |(i, _)| i))
}

/// `waitsLine`: the question on the waits line (`""` for a bare line), `None` for none.
pub(super) fn waits_line(description: Option<&str>, owners: &[String]) -> Option<String> {
    let names: Vec<&str> = owners.iter().map(|n| n.trim()).filter(|n| !n.is_empty()).collect();
    let description = description.filter(|d| !d.is_empty() && !names.is_empty())?;
    for (at, _) in description.char_indices() {
        let Some(skip) = starts_folded(&description[at..], WAITS) else { continue };
        let after = description[at + skip..].trim_start();
        for name in &names {
            let Some(len) = starts_folded(after, name) else { continue };
            let tail = &after[len..];
            // `\b` after the name.
            let last = after[..len].chars().next_back().is_some_and(is_word);
            if last == tail.chars().next().is_some_and(is_word) {
                continue;
            }
            let rest = tail.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '\u{2013}' | '\u{2014}' | ':' | '-'));
            let line = rest.split(['\n', '\r']).next().unwrap_or("");
            let line = line.trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '»' | '"' | '\u{201d}' | '\'' | '.'));
            return Some(line.trim().to_string());
        }
    }
    None
}

fn row_of(comment: &Value) -> ThreadRow {
    serde_json::from_value(comment.clone()).unwrap_or_default()
}

fn rows_of(comments: &Value) -> Vec<ThreadRow> {
    comments.as_array().map(|list| list.iter().map(row_of).collect()).unwrap_or_default()
}

/// The words that only say "do you approve?" (`APPROVAL_WORDS` of `shared/workflow.ts`).
fn asks_only_approval(text: &str) -> bool {
    const WORDS: &str = "ok okay va bene vanno cosi così posso landare landa landala landarla su main a ci verde consigliata consigliato recommended \
                         rispondi oppure o dimmi dimmelo cosa cambiare approvi approva approvo procedo procedere ti tutto il la lo"; // allow-italian: the words agents write, matched by value
    let approval = normalize_action_label(WORDS);
    let approval: Vec<&str> = approval.split(' ').collect();
    let text = normalize_action_label(text);
    let mut words = text.split(' ').filter(|w| !w.is_empty()).peekable();
    words.peek().is_some() && words.all(|w| approval.contains(&w))
}

fn is_approval_only(question: &str, options: &[String]) -> bool {
    if options.is_empty() {
        return asks_only_approval(question);
    }
    // Every sentence that ends in "?" is approval words only.
    let mut start = 0;
    for (i, c) in question.char_indices() {
        if c == '?' && !asks_only_approval(&question[start..=i]) {
            return false;
        }
        if matches!(c, '.' | '?' | '!' | '\n') {
            start = i + c.len_utf8();
        }
    }
    let land = normalize_action_label(LAND_ACTION_LABEL);
    let send_back = normalize_action_label(PLAN_REVISE_LABEL);
    options.iter().all(|o| {
        let n = normalize_action_label(o);
        n == send_back || ((n.starts_with(&land) || n.contains("cosa cambiare")) && asks_only_approval(o)) // allow-italian: matched by value
    })
}

/// `agentAskInThread`.
pub(super) fn agent_ask_in_thread(comments: &Value) -> Option<String> {
    for row in rows_of(comments).iter().rev() {
        if !is_thread_speech(row.kind.as_deref()) {
            continue;
        }
        let who = comment_author_label(row.author.as_deref()).kind;
        if matches!(who, "system" | "dispatcher" | "verifier") {
            continue;
        }
        if who != "agent" {
            return None;
        }
        let q = parse_question_block(&row.content)?;
        return (question_asks_human(Some(&q.options)) && !is_approval_only(&q.question, &q.options)).then_some(q.question);
    }
    None
}

/// `waitOnPerson`: the one reason a card waits for a person, or nothing.
pub(super) fn wait_on_person(input: &Value, comments: &Value, owners: &[String], now_ms: f64) -> Option<Value> {
    let text = |key: &str| input[key].as_str();
    let status = text("status").unwrap_or("");
    if status == "done" {
        return None;
    }
    let said = |reason: &str, detail: Option<&str>| {
        Some(match detail.filter(|d| !d.is_empty()) {
            Some(detail) => json!({ "reason": reason, "detail": detail }),
            None => json!({ "reason": reason }),
        })
    };
    let interval = input["reviewIntervalMinutes"].as_f64().unwrap_or(0.0);
    let reviewer_on = interval > 0.0;
    let rows = rows_of(comments);
    if let Some(q) = pending_question_comment(&rows).and_then(|i| parse_question_block(&rows[i].content)) {
        return said("question", Some(&q.question));
    }
    if input["awaitingAnswer"] == Value::Bool(true) {
        return said("question", None);
    }
    if let Some(ask) = text("human_ask").map(str::trim).filter(|a| !a.is_empty()) {
        let classed = text("human_ask_class").is_some_and(|c| ASK_CLASSES.contains(&c.trim().to_lowercase().as_str()));
        if classed || !(reviewer_on && status == "review") {
            return said("human_ask", Some(ask));
        }
    }
    if let Some(line) = waits_line(text("description"), owners) {
        return said("waits", Some(&line));
    }
    if status == "review" && text("stage") != Some("ci") {
        let persons = input["reviewVerdictPerson"] == Value::Bool(true) || {
            let since = text("lastPassAt").or_else(|| text("reviewAt")).and_then(super::date_ms);
            since.is_some_and(|since| now_ms - since > REVIEW_STALE_INTERVALS * interval * 60_000.0)
        };
        return if !reviewer_on || persons { said("review", None) } else { None };
    }
    if status == "backlog" && text("dispatch_state") == Some("waited_out") {
        return said("parked", text("dispatch_error").map(str::trim));
    }
    None
}
