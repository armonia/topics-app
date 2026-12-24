//! `server/digest/items.ts`: the needs-you rows plus the failing automations.

use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha1::{Digest, Sha1};

use crate::post::js;

/// The fields of a needs-you row the digest reads (`NeedsYouRow`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DigestRow {
    pub key: String,
    /// `card`, `entry` or `chat`.
    pub source: String,
    pub title: String,
    pub recommended: Option<String>,
    pub since: Value,
    pub due: Value,
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardQuestion {
    pub text: String,
    pub options: Vec<String>,
    pub ask_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardDetail {
    pub project_id: String,
    pub group: String,
    pub question: Option<CardQuestion>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JobRun {
    pub status: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JobSummary {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub last_run: Option<JobRun>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DigestItem {
    pub key: String,
    pub source: String,
    pub group: String,
    pub title: String,
    pub question: Option<String>,
    pub options: Vec<String>,
    pub recommended: Option<String>,
    pub signature: String,
    pub since: Value,
    pub due: Value,
    pub task_id: Option<String>,
    pub project_id: Option<String>,
    pub ask_id: Option<String>,
}

pub const GROUP_CHATS: &str = "Chat";
pub const GROUP_WAITING: &str = "In attesa";
pub const GROUP_AUTOMATIONS: &str = "Automazioni";
const GROUP_BOARD: &str = "Altro";

/// The suffix an agent puts on the option it recommends.
fn suffix() -> Option<&'static Regex> {
    static SUFFIX: OnceLock<Option<Regex>> = OnceLock::new();
    SUFFIX.get_or_init(|| Regex::new(r"(?i)\s*\((?:consigliata|consigliato|recommended)\)\s*$").ok()).as_ref() // allow-italian: matched by value
}

pub fn option_label(option: &str) -> String {
    let bare = suffix().map_or_else(|| option.into(), |re| re.replace(option, ""));
    js::trim(&bare).to_string()
}

/// The marked option, else the one the producer named, else the first.
pub fn recommended_option(options: &[String], named: Option<&str>) -> Option<String> {
    if let Some(marked) = options.iter().find(|o| suffix().is_some_and(|re| re.is_match(o))) {
        return Some(marked.clone());
    }
    if let Some(wanted) = named.map(|n| js::trim(n).to_lowercase()).filter(|w| !w.is_empty()) {
        if let Some(hit) = options.iter().find(|o| option_label(o).to_lowercase() == wanted) {
            return Some(hit.clone());
        }
    }
    options.first().cloned()
}

pub fn signature_of(parts: &[Option<&str>]) -> String {
    let joined = parts.iter().map(|p| p.unwrap_or("")).collect::<Vec<_>>().join("\0");
    Sha1::digest(joined.as_bytes()).iter().take(5).map(|b| format!("{b:02x}")).collect()
}

pub fn failing_jobs(jobs: &[JobSummary]) -> Vec<&JobSummary> {
    jobs.iter()
        .filter(|j| j.enabled && j.last_run.as_ref().is_some_and(|r| matches!(r.status.as_str(), "error" | "timeout" | "failed_to_start")))
        .collect()
}

pub fn collect_digest_items(rows: &[DigestRow], card_of: impl Fn(&str) -> Option<CardDetail>, jobs: &[JobSummary]) -> Vec<DigestItem> {
    let mut items = Vec::new();
    for row in rows {
        let card = row.task_id.as_deref().filter(|id| !id.is_empty()).and_then(&card_of);
        let question = card.as_ref().and_then(|c| c.question.clone());
        let options = question.as_ref().map(|q| q.options.clone()).unwrap_or_default();
        let recommended = if options.is_empty() { row.recommended.clone() } else { recommended_option(&options, row.recommended.as_deref()) };
        let section = match row.source.as_str() {
            "chat" => GROUP_CHATS,
            "entry" => GROUP_WAITING,
            _ => GROUP_BOARD,
        };
        let text = question.as_ref().map(|q| q.text.clone());
        let mut parts = vec![Some(row.title.as_str()), text.as_deref()];
        parts.extend(options.iter().map(|o| Some(o.as_str())));
        let signature = signature_of(&parts);
        items.push(DigestItem {
            key: row.key.clone(),
            source: row.source.clone(),
            group: card.as_ref().map(|c| c.group.clone()).filter(|g| !g.is_empty()).unwrap_or_else(|| section.into()),
            title: row.title.clone(),
            question: text,
            options,
            recommended,
            signature,
            since: row.since.clone(),
            due: row.due.clone(),
            task_id: row.task_id.clone(),
            project_id: card.map(|c| c.project_id),
            ask_id: question.and_then(|q| q.ask_id),
        });
    }
    for job in failing_jobs(jobs) {
        items.push(DigestItem {
            key: format!("job:{}", job.id),
            source: "job".into(),
            group: GROUP_AUTOMATIONS.into(),
            title: job.name.clone(),
            signature: signature_of(&[Some(&job.name), job.last_run.as_ref().map(|r| r.status.as_str())]),
            ..DigestItem::default()
        });
    }
    items
}
