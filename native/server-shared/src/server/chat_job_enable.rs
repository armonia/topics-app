//! `server/lib/chat-job-enable.ts`: a person's answer in a chat that switches on
//! named scheduled jobs (SCHED-16).
//!
//! An `ask_user_question` option may carry `enable_job_ids`. The agent only names
//! the jobs; the person's click switches them on, as they were when it asked.

use serde_json::Value;

/// At most this many jobs per option: a longer list is no longer something a person reads.
const MAX_ENABLE_JOB_IDS: usize = 20;

fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// The ids of an option, trimmed and once each.
pub fn clean_enable_job_ids(raw: &Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for id in raw.as_array().into_iter().flatten().filter_map(Value::as_str).map(js_trim) {
        if !id.is_empty() && !ids.iter().any(|known| known == id) {
            ids.push(id.to_string());
        }
    }
    ids.truncate(MAX_ENABLE_JOB_IDS);
    ids
}

/// The jobs of the options one answer picked.
#[derive(Debug, Clone, PartialEq)]
pub struct JobsOfAnswer {
    pub question: String,
    pub job_ids: Vec<String>,
}

/// A single choice must BE the label, so words typed by hand that merely contain
/// it switch nothing on.
pub fn jobs_in_answer(args: &Value, answers: &Value) -> Vec<JobsOfAnswer> {
    let parsed = args.as_str().map(|text| serde_json::from_str(text).unwrap_or(Value::Null));
    let args = parsed.as_ref().unwrap_or(args);
    let mut found = Vec::new();
    for asked in args["questions"].as_array().into_iter().flatten() {
        let (Some(question), Some(options)) = (asked["question"].as_str(), asked["options"].as_array()) else { continue };
        let Some(answer) = answers[question].as_str().filter(|a| !a.is_empty()) else { continue };
        let several = asked["multiSelect"] == true;
        let picked = |label: &str| answer == label || (several && format!(", {answer}, ").contains(&format!(", {label}, ")));
        let named: Vec<Value> = options
            .iter()
            .filter(|o| o["label"].as_str().is_some_and(picked))
            .filter_map(|o| o["enable_job_ids"].as_array())
            .flatten()
            .cloned()
            .collect();
        let job_ids = clean_enable_job_ids(&Value::Array(named));
        if !job_ids.is_empty() {
            found.push(JobsOfAnswer { question: question.to_string(), job_ids });
        }
    }
    found
}

/// The line added under the answer: what was switched on, what was not and why.
/// An outcome is `{jobId, name?, outcome, reason?}`.
pub fn switch_note(outcomes: &[Value]) -> String {
    let name = |o: &Value| match o["name"].as_str() {
        Some(name) => name.to_string(),
        None => o["jobId"].as_str().unwrap_or_default().chars().take(8).collect(),
    };
    let (mut on, mut off) = (Vec::new(), Vec::new());
    for o in outcomes {
        match o["outcome"].as_str().unwrap_or_default() {
            "switched_on" | "already_on" => on.push(name(o)),
            "changed" => off.push(format!("{} (cambiato dopo la domanda)", name(o))), // allow-italian: line shown in the chat
            "not_found" => off.push(format!("{} (lavoro inesistente)", name(o))), // allow-italian: line shown in the chat
            "refused" => off.push(format!("{} ({})", name(o), o["reason"].as_str().unwrap_or_default())),
            _ => {}
        }
    }
    let mut lines = Vec::new();
    if !on.is_empty() {
        lines.push(format!("Accesi: {}", on.join(", "))); // allow-italian: line shown in the chat
    }
    if !off.is_empty() {
        lines.push(format!("NON accesi: {}", off.join(", "))); // allow-italian: line shown in the chat
    }
    lines.join(". ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_listed_label_counts_and_whole() {
        let args = json!({ "questions": [{ "question": "Q", "multiSelect": true, "options": [{ "label": "A", "enable_job_ids": ["1", " 1 ", 4, ""] }, { "label": "B", "enable_job_ids": ["2"] }] }] });
        let both = vec![JobsOfAnswer { question: "Q".into(), job_ids: vec!["1".into(), "2".into()] }];
        assert_eq!(jobs_in_answer(&args, &json!({ "Q": "A, B" })), both);
        assert_eq!(jobs_in_answer(&Value::String(args.to_string()), &json!({ "Q": "A, B" })), both);
        for answer in [json!({ "Q": "C" }), json!({ "Q": "A later" }), json!({ "Q": 1 }), json!({})] {
            assert!(jobs_in_answer(&args, &answer).is_empty(), "{answer}");
        }
        let single = json!({ "questions": [{ "question": "Q", "options": [{ "label": "A", "enable_job_ids": ["1"] }] }] });
        assert!(jobs_in_answer(&single, &json!({ "Q": "no, A" })).is_empty());
    }

    #[test]
    fn the_note_says_what_went_on_and_what_did_not() {
        let note = switch_note(&[
            json!({ "jobId": "a", "name": "Nightly", "outcome": "switched_on" }),
            json!({ "jobId": "0123456789", "outcome": "not_found" }),
            json!({ "jobId": "c", "name": "Mail", "outcome": "changed" }),
            json!({ "jobId": "d", "name": "Late", "outcome": "refused", "reason": "in the past" }),
        ]);
        assert_eq!(note, "Accesi: Nightly. NON accesi: 01234567 (lavoro inesistente), Mail (cambiato dopo la domanda), Late (in the past)"); // allow-italian: line shown in the chat
    }
}
