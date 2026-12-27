//! What woke the CLI: the source of a turn nobody asked for. A Monitor's event
//! never reaches stdout; it is read from the tail of the CLI's own transcript,
//! else from the last `task_notification`. Unknown stays unnamed.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::background_work::BackgroundWork;
use super::text::{head16, len16, parse_iso, str_of, trim};
use crate::ports::turn::Transcripts;

const TAIL_BYTES: u64 = 256 * 1024;
const EVENT_TEXT_MAX: usize = 2_000;
const SLACK_MS: i64 = 1_000;
const FIRST_WAKE_WINDOW_MS: i64 = 30_000;

/// `WakeEvent` of `shared/types.ts`; `source` is `monitor` or `task`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WakeEvent {
    pub source: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

static MONITOR_END: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"^Monitor "([\s\S]*)" (stream ended|stopped|script failed(?: \(exit -?[0-9]+\))?|ended without producing output(?: \(exit -?[0-9]+\))?)$"#).ok()
});
static MONITOR_EVENT: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"^Monitor event:[\s\x{feff}]*"([\s\S]*)"$"#).ok());

/// The Monitor's name and how it ended, when `summary` is a Monitor's end.
pub fn read_monitor_end(summary: &str) -> Option<(String, String)> {
    let m = MONITOR_END.as_ref()?.captures(summary)?;
    Some((m.get(1)?.as_str().to_owned(), m.get(2)?.as_str().to_owned()))
}

fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let open = format!("<{name}>");
    let body = text.split_once(open.as_str())?.1;
    Some(trim(body.split_once(format!("</{name}>").as_str())?.0))
}

/// One `<task-notification>` as the chat names it.
fn parse_task_notification(text: &str) -> Option<WakeEvent> {
    if !text.contains("<task-notification>") {
        return None;
    }
    let summary = tag(text, "summary").unwrap_or("");
    let event_text = tag(text, "event").filter(|e| !e.is_empty()).map(|e| {
        if len16(e) > EVENT_TEXT_MAX {
            format!("{}…", head16(e, EVENT_TEXT_MAX))
        } else {
            e.to_owned()
        }
    });
    let monitor = MONITOR_EVENT.as_ref().and_then(|re| re.captures(summary)).and_then(|m| m.get(1));
    if let Some(label) = monitor {
        return Some(WakeEvent { source: "monitor".into(), label: label.as_str().into(), end: None, text: event_text });
    }
    if let Some((label, end)) = read_monitor_end(summary) {
        return Some(WakeEvent { source: "monitor".into(), label, end: Some(end), text: event_text });
    }
    (!summary.is_empty()).then(|| WakeEvent { source: "task".into(), label: summary.into(), end: None, text: None })
}

fn read_tail(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let len = size.min(TAIL_BYTES);
    file.seek(SeekFrom::Start(size - len))?;
    let mut tail = Vec::new();
    file.take(len).read_to_end(&mut tail)?;
    let mut text = String::from_utf8_lossy(&tail).into_owned();
    // The first line of a cut tail is partial.
    if len < size {
        if let Some(at) = text.find('\n') {
            text.drain(..=at);
        }
    }
    Ok(text)
}

/// The notifications that opened turns since `since`. Only `user` lines count.
fn read_wake_notifications(path: &Path, since: i64) -> Vec<(i64, WakeEvent)> {
    let Ok(text) = read_tail(path) else { return Vec::new() };
    text.split('\n')
        .filter(|line| line.contains("task-notification") && line.contains(r#""type":"user""#))
        .filter_map(|line| {
            let entry: Value = serde_json::from_str(line).ok()?;
            if str_of(&entry, "type") != Some("user") {
                return None;
            }
            let content = str_of(entry.get("message")?, "content")?;
            let at = str_of(&entry, "timestamp").and_then(parse_iso).filter(|at| *at >= since)?;
            Some((at, parse_task_notification(content)?))
        })
        .collect()
}

/// The source of the wake whose turn is starting. Each source is spent by it.
pub fn resolve_wake_source(work: Option<&mut BackgroundWork>, transcripts: &dyn Transcripts) -> Vec<WakeEvent> {
    let Some(work) = work else { return Vec::new() };
    let since = if work.turn_ended_at > 0 { work.turn_ended_at } else { work.init_at - FIRST_WAKE_WINDOW_MS } - SLACK_MS;
    let report = work.last_report.take();
    if let (Some(cwd), Some(session)) = (&work.cli_cwd, &work.cli_session_id) {
        let read = transcripts
            .find_claude_transcript(cwd, session)
            .map(|file| read_wake_notifications(&file, since.max(work.wake_read_up_to + 1)))
            .unwrap_or_default();
        if let Some(latest) = read.iter().map(|r| r.0).max() {
            work.wake_read_up_to = latest;
            return read.into_iter().map(|r| r.1).collect();
        }
    }
    match report.filter(|r| r.at >= since) {
        Some(r) => vec![WakeEvent {
            source: if r.monitor { "monitor" } else { "task" }.into(),
            label: r.description,
            end: r.end,
            text: None,
        }],
        None => Vec::new(),
    }
}
