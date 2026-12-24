//! `server/lib/chat-fork.ts`: the pure half of "fork into a new chat". Rows are
//! the JSON of a stored message.

use serde_json::{Map, Value};

use super::util::{js_trim, truthy, JS_WS};
use crate::ports::MachineMarks;

/// Index of the fork point in the active branch, or `None` with no finished answer.
pub fn fork_point_index(thread: &[Value], marks: &dyn MachineMarks) -> Option<usize> {
    thread.iter().rposition(|row| {
        row.get("role").and_then(Value::as_str) == Some("assistant") && !truthy(row.get("partial")) && !marks.has_machine_mark(row.get("blocks"))
    })
}

fn new_uuid() -> Result<String, String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    b[6] = (b[6] & 0x0F) | 0x40;
    b[8] = (b[8] & 0x3F) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

const SPEND: [&str; 6] = ["costCents", "usagePromptTokens", "usageCompletionTokens", "cacheReadTokens", "cacheCreationTokens", "cacheCreation1hTokens"];

/// The branch's copy of the rows up to the point: new ids, a linear chain,
/// no spend, `partial` rows left out.
pub fn copy_thread_for_fork(rows: &[Value]) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let mut previous = Value::Null;
    for row in rows {
        if truthy(row.get("partial")) {
            continue;
        }
        let mut copy: Map<String, Value> = row
            .as_object()
            .map(|m| m.iter().filter(|(k, _)| !SPEND.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default();
        let id = new_uuid()?;
        copy.insert("id".into(), id.clone().into());
        copy.insert("parentId".into(), previous);
        copy.insert("branchIndex".into(), 0.into());
        out.push(Value::Object(copy));
        previous = id.into();
    }
    Ok(out)
}

/// The last answer of the main conversation in a Claude Code transcript.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct TranscriptPoint {
    pub uuid: String,
    pub text: String,
}

fn text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect(),
        _ => String::new(),
    }
}

/// The main-conversation assistant lines, last first. A line that does not parse
/// is skipped; a line that is `null` throws, as it does in Bun.
fn assistant_lines(jsonl: &str) -> impl Iterator<Item = Result<Value, String>> + '_ {
    jsonl.split('\n').rev().filter_map(|line| {
        let entry: Value = serde_json::from_str(js_trim(line)).ok()?;
        if entry.is_null() {
            return Some(Err("null is not an object (evaluating 'entry.type')".to_string()));
        }
        let wanted = entry.get("type").and_then(Value::as_str) == Some("assistant")
            && entry.get("isSidechain") != Some(&Value::Bool(true))
            && entry.get("uuid").is_some_and(Value::is_string);
        wanted.then_some(Ok(entry))
    })
}

fn point_of(entry: &Value) -> TranscriptPoint {
    TranscriptPoint {
        uuid: entry.get("uuid").and_then(Value::as_str).unwrap_or("").to_string(),
        text: text_of(entry.get("message").and_then(|m| m.get("content"))),
    }
}

pub fn last_main_assistant(jsonl: &str) -> Result<Option<TranscriptPoint>, String> {
    Ok(assistant_lines(jsonl).next().transpose()?.map(|e| point_of(&e)))
}

/// The latest transcript answer whose text matches a finished Topics row.
pub fn main_assistant_for_text(jsonl: &str, text: &str) -> Result<Option<TranscriptPoint>, String> {
    let row = without_media_suffix(text);
    let target = js_trim(&row);
    if target.is_empty() {
        return Ok(None);
    }
    for entry in assistant_lines(jsonl) {
        let entry = entry?;
        if entry.get("message").and_then(|m| m.get("stop_reason")).and_then(Value::as_str) != Some("end_turn") {
            continue;
        }
        let point = point_of(&entry);
        if !js_trim(&point.text).is_empty() && target.ends_with(js_trim(&without_media_suffix(&point.text))) {
            return Ok(Some(point));
        }
    }
    Ok(None)
}

/// A background notice that is not a stop line: the only row allowed after the point.
fn is_background_notice_only(row: &Value) -> bool {
    let has = |kind: &str| {
        row.get("blocks").and_then(Value::as_array).is_some_and(|b| b.iter().any(|b| b.get("kind").and_then(Value::as_str) == Some(kind)))
    };
    has("background-notice") && !has("machine-stop")
}

/// The content without the trailing `MEDIA:` lines the server appends.
fn without_media_suffix(content: &str) -> std::borrow::Cow<'_, str> {
    static PATTERN: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    match PATTERN.get_or_init(|| regex::Regex::new(&format!(r"(?:\nMEDIA:[^\n]*)+{JS_WS}*$")).ok()) {
        Some(re) => re.replace(content, ""),
        None => content.into(),
    }
}

/// Why the CLI's memory would not match the copied history, or `None` when it
/// does. `transcript` is given for Claude Code only: its last answer.
pub fn cli_fork_blocker(thread: &[Value], point: usize, transcript: Option<Option<&TranscriptPoint>>) -> Option<&'static str> {
    let branched = |row: &Value| row.get("branchIndex").and_then(Value::as_f64).unwrap_or(0.0) > 0.0;
    if thread.iter().take(point + 1).any(branched) {
        return Some("edited-or-regenerated");
    }
    if thread.iter().skip(point + 1).any(|row| !is_background_notice_only(row)) {
        return Some("rows-after-point");
    }
    let last = transcript?;
    let answer = without_media_suffix(last.map(|p| p.text.as_str()).unwrap_or(""));
    let answer = js_trim(&answer);
    if answer.is_empty() {
        return Some("transcript-without-answer");
    }
    let content = thread.get(point).and_then(|r| r.get("content")).and_then(Value::as_str).unwrap_or("");
    (!js_trim(&without_media_suffix(content)).ends_with(answer)).then_some("transcript-ahead")
}

/// The fork of a branch as `chat_forks` keeps it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkOrigin {
    pub runtime: String,
    pub parent_ref: Option<String>,
    pub parent_at: Option<String>,
    pub branch_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkStart {
    pub session_id: String,
    pub at_uuid: String,
}

/// The Claude Code session this spawn forks from, or `None` for an ordinary spawn.
pub fn fork_start_for(origin: Option<&ForkOrigin>, claude_session_id: &str, branch_transcript_exists: bool) -> Option<ForkStart> {
    let origin = origin?;
    if origin.runtime != "claude-cli" || origin.branch_ref.as_deref() != Some(claude_session_id) || branch_transcript_exists {
        return None;
    }
    let parent = origin.parent_ref.as_deref().filter(|s| !s.is_empty())?;
    let at = origin.parent_at.as_deref().filter(|s| !s.is_empty())?;
    Some(ForkStart { session_id: parent.to_string(), at_uuid: at.to_string() })
}
