//! `server/digest/apply.ts`: applying a digest reply, one answer at a time.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::items::{option_label, DigestItem};
use super::reply::{parse_reply, DigestAnswer, ParsedReply};
use super::state::DigestState;
use crate::ports::{BoxFuture, CommentPoster};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct CardCommentResult {
    pub ok: bool,
    pub status: u16,
    pub delivery: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AppliedAnswer {
    pub n: String,
    pub title: String,
    /// `answered`, `commented` or `shown`.
    pub action: &'static str,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ApplyResult {
    pub ok: bool,
    /// False: not a digest reply at all, a bridge lets it go on as a normal message.
    pub understood: bool,
    pub applied: Vec<AppliedAnswer>,
    pub errors: Vec<String>,
}

fn detail_of(item: &DigestItem) -> String {
    let mut lines = vec![item.title.clone()];
    if let Some(question) = item.question.as_ref().filter(|q| !q.is_empty() && **q != item.title) {
        lines.push(question.clone());
    }
    lines.extend(item.options.iter().enumerate().map(|(i, o)| format!("{}) {}", i + 1, option_label(o))));
    lines.join("\n")
}

fn not_understood(reason: String) -> ApplyResult {
    ApplyResult { ok: false, understood: false, applied: Vec::new(), errors: vec![reason] }
}

/// `text` names a number (`/\d{1,2}\.[1-9]/`).
fn names_a_number(text: &str) -> bool {
    text.as_bytes().windows(3).any(|w| w[0].is_ascii_digit() && w[1] == b'.' && (b'1'..=b'9').contains(&w[2]))
}

pub async fn apply_reply<'a>(
    text: &str,
    state: Option<&DigestState>,
    current: impl FnOnce() -> Vec<DigestItem>,
    poster: &'a dyn CommentPoster,
) -> ApplyResult {
    let Some(state) = state else { return not_understood("No digest has been sent yet.".into()) };
    let answers = match parse_reply(text, &state.map) {
        ParsedReply::Ok { answers, .. } => answers,
        ParsedReply::Refused { reason, .. } => return not_understood(reason),
    };
    let now: HashMap<String, DigestItem> = current().into_iter().map(|i| (i.key.clone(), i)).collect();
    let mut applied = Vec::new();
    let mut errors = Vec::new();
    for answer in answers {
        let n = answer.n().to_string();
        let Some(sent) = state.map.iter().find(|e| e.n == n) else { continue };
        let Some(item) = now.get(&sent.key) else {
            errors.push(format!("{n} ({}) no longer waits for you.", sent.title));
            continue;
        };
        if item.signature != sent.signature {
            errors.push(format!("{n} changed since the digest: open it in the app."));
            continue;
        }
        let content = match answer {
            DigestAnswer::Show { .. } => {
                applied.push(AppliedAnswer { n, title: item.title.clone(), action: "shown", content: detail_of(item), delivery: None });
                continue;
            }
            DigestAnswer::Option { option, .. } => option,
            DigestAnswer::No { reason, .. } if reason.is_empty() => "no".into(),
            DigestAnswer::No { reason, .. } => format!("no: {reason}"),
            DigestAnswer::Note { text, .. } => text,
        };
        let present = |v: &Option<String>| v.clone().filter(|s| !s.is_empty());
        let (Some(task), Some(project), "card") = (present(&item.task_id), present(&item.project_id), item.source.as_str()) else {
            errors.push(format!("{n} ({}) is not answerable from the digest: open it in the app.", item.title));
            continue;
        };
        let ask = present(&item.ask_id).filter(|_| !item.options.is_empty());
        let mut body = json!({ "content": content });
        if let Some(ask) = &ask {
            body["answerTo"] = Value::String(ask.clone());
        }
        let posted: BoxFuture<'a, Result<CardCommentResult, String>> = poster.post_card_comment(project, task, body);
        match posted.await {
            Ok(result) if result.ok => {
                let action = if ask.is_some() { "answered" } else { "commented" };
                applied.push(AppliedAnswer { n, title: item.title.clone(), action, content, delivery: result.delivery });
            }
            Ok(result) => errors.push(format!("{n}: the card refused the answer ({}).", result.error.unwrap_or_else(|| result.status.to_string()))),
            Err(error) => errors.push(format!("{n}: {error}")),
        }
    }
    let understood = !applied.is_empty() || names_a_number(text);
    ApplyResult { ok: errors.is_empty(), understood, applied, errors }
}
