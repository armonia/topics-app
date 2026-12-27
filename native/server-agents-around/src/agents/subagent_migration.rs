//! A child born on the CLI comes back on the Topics engine
//! (`server/lib/subagent-migration.ts`).

use super::js;
use serde_json::Value;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const TASK_MAX: usize = 6_000;
const REPORT_MAX: usize = 4_000;
const HEAD_BYTES: u64 = 256 * 1024;
const TAIL_BYTES: u64 = 512 * 1024;

/// The transcript of a CLI session, in any project folder.
pub fn find_cli_transcript(claude_session_id: &str, projects_dir: &Path) -> Option<PathBuf> {
    let valid = claude_session_id.len() == 36 && claude_session_id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if !valid {
        return None;
    }
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(projects_dir).ok()?.filter_map(|e| Some(e.ok()?.path())).collect();
    dirs.sort();
    dirs.into_iter().map(|d| d.join(format!("{claude_session_id}.jsonl"))).find(|p| p.exists())
}

fn text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .map(|b| js::join_item(b.get("text")))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn clip(s: &str, max: usize) -> String {
    if js::len16(s) > max {
        format!("{}\n[…tagliato]", js::head16(s, max))
    } else {
        s.to_string()
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct TranscriptSummary {
    pub task: Option<String>,
    pub last_report: Option<String>,
}

/// The first message (the task) and the assistant's last text. `None` where the
/// source throws: a line that is the JSON `null`.
pub fn cli_transcript_summary(jsonl: &str) -> Option<TranscriptSummary> {
    let mut out = TranscriptSummary::default();
    for line in jsonl.split('\n') {
        if js::trim(line).is_empty() {
            continue;
        }
        let Some(row) = js::parse(line) else { continue };
        if row.is_null() {
            return None;
        }
        let text = text_of(row.get("message").and_then(|m| m.get("content")));
        let text = js::trim(&text);
        if text.is_empty() {
            continue;
        }
        match row.get("type").and_then(Value::as_str) {
            Some("user") if out.task.is_none() => out.task = Some(text.to_string()),
            Some("assistant") => out.last_report = Some(text.to_string()),
            _ => {}
        }
    }
    Some(out)
}

pub struct MigratedPrompt<'a> {
    pub name: &'a str,
    pub task: Option<&'a str>,
    pub last_report: Option<&'a str>,
    pub transcript_path: Option<&'a str>,
    pub prompt_snippet: Option<&'a str>,
    pub new_input: &'a str,
}

/// The migrated child's first turn.
pub fn migrated_child_prompt(p: &MigratedPrompt) -> String {
    let task = p.task.or(p.prompt_snippet).filter(|t| !t.is_empty());
    let parts = [
        Some(format!(
            "Continui il lavoro del sotto-agente «{}», che finora girava come Claude Code e ora gira sul motore di Topics.",
            p.name
        )),
        task.map(|t| format!("Il suo compito di partenza:\n<compito>\n{}\n</compito>", clip(t, TASK_MAX))),
        p.last_report
            .filter(|r| !r.is_empty())
            .map(|r| format!("Il suo ultimo resoconto:\n<resoconto>\n{}\n</resoconto>", clip(r, REPORT_MAX))),
        p.transcript_path
            .filter(|t| !t.is_empty())
            .map(|t| format!("Tutta la sua storia, se ti serve un dettaglio: {t} (JSONL della CLI).")),
        Some(format!("Il nuovo messaggio di chi ti ha delegato:\n{}", p.new_input)),
    ];
    parts.into_iter().flatten().collect::<Vec<_>>().join("\n\n")
}

/// The task from the head of the transcript, the last report from its tail.
fn read_summary(path: &Path) -> Option<TranscriptSummary> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let mut read = |start: u64, length: u64| -> Option<String> {
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut chunk = Vec::new();
        (&mut file).take(length).read_to_end(&mut chunk).ok()?;
        Some(String::from_utf8_lossy(&chunk).into_owned())
    };
    if size <= HEAD_BYTES + TAIL_BYTES {
        return cli_transcript_summary(&read(0, size)?);
    }
    let head = cli_transcript_summary(&read(0, HEAD_BYTES)?)?;
    let tail = cli_transcript_summary(&read(size - TAIL_BYTES, TAIL_BYTES)?)?;
    Some(TranscriptSummary { task: head.task, last_report: tail.last_report.or(head.last_report) })
}

pub struct ChildRow<'a> {
    pub name: &'a str,
    pub claude_session_id: Option<&'a str>,
    pub prompt_snippet: Option<&'a str>,
}

pub fn migrated_child_prompt_for(row: &ChildRow, new_input: &str, projects_dir: &Path) -> String {
    let path = row.claude_session_id.and_then(|id| find_cli_transcript(id, projects_dir));
    // Unreadable: the prompt snippet stands in for the task.
    let summary = path.as_deref().and_then(read_summary).unwrap_or_default();
    let shown = path.map(|p| p.to_string_lossy().into_owned());
    migrated_child_prompt(&MigratedPrompt {
        name: row.name,
        task: summary.task.as_deref(),
        last_report: summary.last_report.as_deref(),
        transcript_path: shown.as_deref(),
        prompt_snippet: row.prompt_snippet,
        new_input,
    })
}
