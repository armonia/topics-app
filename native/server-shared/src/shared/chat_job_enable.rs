//! `server/lib/chat-job-enable.ts`: the answer of `ask_user_question` that
//! switches scheduled jobs on.

use serde_json::Value;

/// The most jobs one option names.
pub const MAX_ENABLE_JOB_IDS: usize = 20;

/// The job ids of one option: trimmed, unique, capped.
pub fn clean_enable_job_ids(raw: &Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for id in raw.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::trim) {
        if !id.is_empty() && !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    }
    ids.truncate(MAX_ENABLE_JOB_IDS);
    ids
}

/// The questions whose picked option names jobs, with those jobs.
pub fn jobs_in_answer(args: &Value, answers: &Value) -> Vec<(String, Vec<String>)> {
    let parsed = args.as_str().and_then(|text| serde_json::from_str::<Value>(text).ok());
    let args = parsed.as_ref().unwrap_or(args);
    let mut found = Vec::new();
    for question in args["questions"].as_array().into_iter().flatten() {
        let Some(text) = question["question"].as_str() else { continue };
        let Some(answer) = answers[text].as_str() else { continue };
        let listed = format!(", {answer}, ");
        let multi = question["multiSelect"] == Value::Bool(true);
        let mut ids: Vec<String> = Vec::new();
        for option in question["options"].as_array().into_iter().flatten() {
            let Some(label) = option["label"].as_str() else { continue };
            if answer == label || (multi && listed.contains(&format!(", {label}, "))) {
                for id in clean_enable_job_ids(&option["enable_job_ids"]) {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
            }
        }
        if !ids.is_empty() {
            found.push((text.to_string(), ids));
        }
    }
    found
}

/// The line appended to the answer, from the outcomes `{jobId, name?, outcome}`.
pub fn switch_note(outcomes: &[Value]) -> String {
    let name = |o: &Value| match o["name"].as_str() {
        Some(name) => name.to_string(),
        None => o["jobId"].as_str().unwrap_or_default().chars().take(8).collect(),
    };
    let (mut on, mut off) = (Vec::new(), Vec::new());
    for outcome in outcomes {
        match outcome["outcome"].as_str() {
            Some("switched_on" | "already_on") => on.push(name(outcome)),
            Some(other) => {
                let why = match other {
                    "changed" => "cambiato dopo la domanda", // allow-italian: line read by the person
                    "not_found" => "lavoro inesistente",     // allow-italian: line read by the person
                    _ => outcome["reason"].as_str().unwrap_or(other),
                };
                off.push(format!("{} ({why})", name(outcome)));
            }
            None => {}
        }
    }
    let mut parts = Vec::new();
    if !on.is_empty() {
        parts.push(format!("Accesi: {}", on.join(", "))); // allow-italian: line read by the person
    }
    if !off.is_empty() {
        parts.push(format!("NON accesi: {}", off.join(", "))); // allow-italian: line read by the person
    }
    parts.join(". ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_picked_option_names_jobs() {
        let args = json!({ "questions": [
            { "question": "One?", "options": [{ "label": "Yes", "enable_job_ids": [" a ", "a", "", 3] }, { "label": "No" }] },
            { "question": "Many?", "multiSelect": true, "options": [{ "label": "X", "enable_job_ids": ["x"] }, { "label": "Y", "enable_job_ids": ["y"] }] },
        ] });
        let answers = json!({ "One?": "Yes", "Many?": "X, Y" });
        let found = jobs_in_answer(&Value::from(args.to_string()), &answers);
        assert_eq!(found, vec![("One?".into(), vec!["a".into()]), ("Many?".into(), vec!["x".into(), "y".into()])]);
        assert!(jobs_in_answer(&args, &json!({ "One?": "No" })).is_empty());
    }

    #[test]
    fn the_note_says_what_went_on_and_what_did_not() {
        let note = switch_note(&[json!({ "jobId": "1", "name": "A", "outcome": "switched_on" }), json!({ "jobId": "123456789", "outcome": "not_found" })]);
        assert_eq!(note, "Accesi: A. NON accesi: 12345678 (lavoro inesistente)"); // allow-italian: line read by the person
    }
}
