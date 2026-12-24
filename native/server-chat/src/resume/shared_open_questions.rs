//! `shared/open-questions.ts`, the part the server calls.
//! `joinOpenQuestionParts` is used by the client only.

use std::sync::OnceLock;

use regex::Regex;

use super::{js_prefix, js_trim};

/// How the message that answers a question begins.
pub fn open_question_answer_lead(id: &str, question: &str) -> String {
    format!("Answer to open question {} «{question}»:", js_prefix(id, 8))
}

pub fn answers_open_question(content: &str, id: &str, question: &str) -> bool {
    content.contains(&open_question_answer_lead(id, question))
}

#[derive(Debug, PartialEq)]
pub enum OpenQuestionPart {
    Text(String),
    Answer { lead: String, question: String, answer: String },
}

/// Where a lead starts and where its question begins. A lead opens the message
/// or follows a blank line (both wordings, the older one in Italian).
fn lead_starts(text: &str) -> Vec<(usize, usize)> {
    static LEAD: OnceLock<Option<Regex>> = OnceLock::new();
    let lead = LEAD.get_or_init(|| Regex::new("(?:Answer to open question|Risposta alla domanda aperta) [0-9a-f]{8} «").ok());
    let Some(lead) = lead else { return Vec::new() };
    lead.find_iter(text).filter(|m| m.start() == 0 || text[..m.start()].ends_with("\n\n")).map(|m| (m.start(), m.end())).collect()
}

/// Where the question's own `»` closes; `None` when it never does.
fn question_end(text: &str, from: usize) -> Option<usize> {
    let mut depth = 1;
    for (i, c) in text[from..].char_indices() {
        if c == '«' {
            depth += 1;
        } else if c == '»' {
            depth -= 1;
            if depth == 0 {
                if text[from + i + c.len_utf8()..].starts_with(':') {
                    return Some(from + i);
                }
                break;
            }
        }
    }
    text[from..].find("»:").map(|i| from + i)
}

pub fn split_open_question_answers(content: &str) -> Vec<OpenQuestionPart> {
    const CLOSE: usize = "»:".len();
    let text = js_trim(content);
    let mut found: Vec<(usize, usize, usize)> = Vec::new();
    let mut past = 0;
    for (start, from) in lead_starts(text) {
        if start < past {
            continue;
        }
        let Some(end) = question_end(text, from) else { continue };
        found.push((start, from, end));
        past = end;
    }
    let mut parts = Vec::new();
    let typed = js_trim(&text[..found.first().map_or(text.len(), |f| f.0)]);
    if !typed.is_empty() {
        parts.push(OpenQuestionPart::Text(typed.to_string()));
    }
    for (i, &(start, from, end)) in found.iter().enumerate() {
        let after = end + CLOSE;
        let next = found.get(i + 1).map_or(text.len(), |f| f.0);
        parts.push(OpenQuestionPart::Answer {
            lead: text[start..after].to_string(),
            question: text[from..end].to_string(),
            answer: js_trim(&text[after..next.max(after)]).to_string(),
        });
    }
    parts
}

/// The message as plain text, «question → answer».
pub fn readable_answers(content: &str) -> String {
    if !content.contains('«') {
        return content.to_string();
    }
    let parts = split_open_question_answers(content);
    let text = if parts.iter().any(|p| matches!(p, OpenQuestionPart::Answer { .. })) {
        parts
            .iter()
            .map(|p| match p {
                OpenQuestionPart::Text(text) => text.clone(),
                OpenQuestionPart::Answer { question, answer, .. } => format!("{question} → {answer}"),
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    } else {
        content.to_string()
    };
    if !matches!(parts.last(), Some(OpenQuestionPart::Text(_))) {
        return text;
    }
    let mut out = String::new();
    let mut at = 0;
    for (start, end) in lead_starts(&text) {
        out.push_str(&text[at..start]);
        at = end;
    }
    out.push_str(&text[at..]);
    out
}
