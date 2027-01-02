//! `shared/waits-on-person.ts`: the one definition of «waits for the person».

use std::sync::{Mutex, PoisonError};

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use super::ask_class::{parse_ask_class, read_list};
use super::provider_hold::{is_js_space, js_date_parse, js_trim, truthy};
use super::workflow::awaits_human;
use crate::ports::BoardQuestions;

/// `PARKED_WAITED_OUT` of `shared/board-base.ts` (card of the board).
const PARKED_WAITED_OUT: &str = "waited_out";

pub const REVIEW_STALE_INTERVALS: f64 = 2.0;

/// "question", "human_ask", "waits", "review" or "parked".
pub type WaitReason = &'static str;

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct WaitOnPerson {
    pub reason: WaitReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn answer(reason: WaitReason, detail: Option<String>) -> Option<WaitOnPerson> {
    Some(WaitOnPerson { reason, detail })
}

/// The `ownerNames` setting as a clean list.
pub fn parse_owner_names(raw: &Value) -> Vec<String> {
    let list = match raw {
        Value::String(s) => read_list(s),
        Value::Array(items) => items.clone(),
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for item in &list {
        let name = item.as_str().map(js_trim).unwrap_or("");
        if !name.is_empty() && !out.iter().any(|n| n.to_lowercase() == name.to_lowercase()) {
            out.push(name.to_string());
        }
    }
    out
}

/// The pattern of the last names asked: they are a setting, and a list of cards asks for every card.
fn waits_line_regex(owner_names: &[String]) -> Option<Regex> {
    type Last = Option<(Vec<String>, Option<Regex>)>;
    static LAST: Mutex<Last> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((_, compiled)) = last.as_ref().filter(|(names, _)| names == owner_names) {
        return compiled.clone();
    }
    let compiled = compile_waits_line(owner_names);
    *last = Some((owner_names.to_vec(), compiled.clone()));
    compiled
}

fn compile_waits_line(owner_names: &[String]) -> Option<Regex> {
    let names: Vec<String> = owner_names.iter().map(|n| js_trim(n)).filter(|n| !n.is_empty()).map(regex::escape).collect();
    if names.is_empty() {
        return None;
    }
    // `\b` is the ASCII one of a JavaScript regex without the `u` flag.
    let space = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    let pattern = format!(
        r"(?i)aspetta:[{space}]*(?:{})(?-u:\b)[{space}\u{{2013}}\u{{2014}}:\-]*([^\n\r\u{{2028}}\u{{2029}}]*)", // allow-italian: data written by users into task text
        names.join("|")
    );
    Regex::new(&pattern).ok()
}

/// The question on the waits line: `""` for a bare line, `None` for none.
pub fn waits_line(description: Option<&str>, owner_names: &[String]) -> Option<String> {
    let re = waits_line_regex(owner_names)?;
    let text = description.filter(|d| !d.is_empty())?;
    // Written as `code`, the sentence names the line: it asks nobody.
    let named = |at: usize| text[text[..at].rfind('\n').map_or(0, |i| i + 1)..at].matches('`').count() % 2 == 1;
    let mut from = 0;
    let captures = loop {
        let found = re.captures_at(text, from)?;
        let at = found.get(0)?.start();
        if !named(at) {
            break found;
        }
        from = at + 1;
    };
    let rest = captures.get(1).map_or("", |m| m.as_str());
    let rest = rest.trim_end_matches(|c| matches!(c, '»' | '"' | '”' | '\'' | '.') || is_js_space(c));
    Some(js_trim(rest).to_string())
}

pub fn waits_line_ask(description: Option<&str>, owner_names: &[String]) -> Option<String> {
    waits_line(description, owner_names).filter(|w| !w.is_empty())
}

fn text<'a>(task: &'a Value, key: &str) -> Option<&'a str> {
    task.get(key).and_then(Value::as_str)
}

fn review_is_persons(t: &Value, now: f64) -> bool {
    if truthy(t.get("reviewVerdictPerson")) {
        return true;
    }
    let every = t.get("reviewIntervalMinutes").and_then(Value::as_f64).unwrap_or(0.0) * 60_000.0;
    let since = js_date_parse(text(t, "lastPassAt").or_else(|| text(t, "reviewAt")).unwrap_or(""));
    since.is_finite() && now - since > REVIEW_STALE_INTERVALS * every
}

/// `task` carries the fields of `WaitTask`, under their TypeScript names.
pub fn wait_on_person(t: &Value, comments: &[Value], owner_names: &[String], now: i64, questions: &dyn BoardQuestions) -> Option<WaitOnPerson> {
    let status = text(t, "status");
    if status == Some("done") {
        return None;
    }
    let reviewer_on = t.get("reviewIntervalMinutes").and_then(Value::as_f64).unwrap_or(0.0) > 0.0;
    if let Some((question, _)) = questions.pending_question_comment(comments).and_then(|c| questions.parse_question_block(&c)) {
        return answer("question", Some(question));
    }
    if truthy(t.get("awaitingAnswer")) {
        return answer("question", None);
    }
    // Asked without stopping (`ask_open_question`).
    if let Some(open) = text(t, "openQuestion").filter(|q| !q.is_empty()) {
        return answer("question", Some(open.to_string()));
    }
    if let Some(ask) = text(t, "human_ask").map(js_trim).filter(|a| !a.is_empty()) {
        let ask_class = t.get("human_ask_class").and_then(parse_ask_class);
        // A `technical` doubt is the system's to settle: it is never quoted to a person.
        let technical = t.get("human_ask_class").and_then(Value::as_str).is_some_and(|c| c.trim().eq_ignore_ascii_case("technical"));
        if !technical && (ask_class.is_some() || !(reviewer_on && status == Some("review"))) {
            return answer("human_ask", Some(ask.to_string()));
        }
    }
    if let Some(waits) = waits_line(text(t, "description"), owner_names) {
        return answer("waits", Some(waits).filter(|w| !w.is_empty()));
    }
    if awaits_human(status.unwrap_or(""), text(t, "stage")) {
        return if !reviewer_on || review_is_persons(t, now as f64) { answer("review", None) } else { None };
    }
    if status == Some("backlog") && text(t, "dispatch_state") == Some(PARKED_WAITED_OUT) {
        let why = text(t, "dispatch_error").map(js_trim).filter(|w| !w.is_empty());
        return answer("parked", why.map(str::to_string));
    }
    None
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    /// @covers PERF-IDLE-READS-01
    #[test]
    fn a_list_of_cards_compiles_the_waits_line_once() {
        let names = vec!["Ada".to_owned(), "Grace".to_owned()];
        let card = Some("Aspetta: Grace: which colour?"); // allow-italian: data written by users into task text
        assert_eq!(waits_line(card, &names).as_deref(), Some("which colour?"));
        // Other names, another pattern, and back.
        assert_eq!(waits_line(card, &["Ada".to_owned()]), None);
        assert_eq!(waits_line(card, &names).as_deref(), Some("which colour?"));
        let started = Instant::now();
        (0..200).for_each(|_| drop(compile_waits_line(&names)));
        let compiling = started.elapsed();
        let started = Instant::now();
        (0..200).for_each(|_| drop(waits_line(card, &names)));
        let asking = started.elapsed();
        assert!(asking * 3 < compiling, "{asking:?} for 200 cards, {compiling:?} to compile 200 times");
    }

    #[test]
    fn a_sentence_that_names_the_line_is_not_the_line() {
        let owners = vec!["attilio".to_string()];
        let named = "39 hanno una domanda o la riga `aspetta: attilio`: a posto.";
        assert_eq!(waits_line(Some(named), &owners), None);
        assert_eq!(waits_line(Some(&format!("{named}\naspetta: attilio — quale delle due?")), &owners).as_deref(), Some("quale delle due?"));
    }
}
