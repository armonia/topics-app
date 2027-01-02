//! `lib/command-background.ts`, `ghost-script.ts` and the close claim of `shared/close-phrase.ts`.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::command_services::{is_service_row, ListenAddress};
use super::jsish;
use super::ports::FramePort;

/// The part of a registry row the background line reads.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRow {
    pub process_id: String,
    pub script_name: String,
    pub started_at: String,
    pub status: String,
    #[serde(default)]
    pub cmd: Option<CommandRef>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRef {
    pub session_key: String,
    pub wake: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTask {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub description: String,
    pub process_id: String,
    pub wakes: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
}

fn running<'a>(rows: &'a [CommandRow], listen_of: &'a dyn Fn(&str) -> Option<Vec<ListenAddress>>) -> impl Iterator<Item = (&'a CommandRow, &'a CommandRef)> {
    rows.iter().filter_map(move |r| {
        let cmd = r.cmd.as_ref()?;
        let server = is_service_row(Some(cmd.wake), listen_of(&r.process_id).as_deref());
        (r.status == "running" && !server).then_some((r, cmd))
    })
}

/// The sessions with a command the chat still waits for.
pub fn command_sessions(rows: &[CommandRow], listen_of: &dyn Fn(&str) -> Option<Vec<ListenAddress>>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (_, cmd) in running(rows, listen_of) {
        if !out.contains(&cmd.session_key) {
            out.push(cmd.session_key.clone());
        }
    }
    out
}

pub fn command_tasks(rows: &[CommandRow], listen_of: &dyn Fn(&str) -> Option<Vec<ListenAddress>>, session_key: &str) -> Vec<BackgroundTask> {
    let mut out: Vec<BackgroundTask> = running(rows, listen_of)
        .filter(|(_, cmd)| cmd.session_key == session_key)
        .map(|(r, cmd)| BackgroundTask {
            kind: "command",
            description: r.script_name.clone(),
            process_id: r.process_id.clone(),
            wakes: cmd.wake,
            started_at: jsish::parse_date(&r.started_at),
        })
        .collect();
    out.sort_by_key(|t| t.started_at.unwrap_or(0));
    out
}

/// Tells every window to read the chat's background line again.
pub fn push_background_changed(frames: &dyn FramePort, topic_id: Option<&str>, session_key: &str, observer: Option<&dyn Fn(&str)>) {
    let Some(topic_id) = topic_id.filter(|t| !t.is_empty()) else { return };
    frames.broadcast(json!({ "type": "background:changed", "topicId": topic_id, "sessionKey": session_key }));
    if let Some(observer) = observer {
        observer(session_key);
    }
}

/// The name of a `run_command` process: the agent's description, else the first line.
pub fn command_label(command: &str, description: Option<&Value>) -> String {
    let given = description
        .and_then(Value::as_str)
        .map(|d| jsish::trim(&jsish::collapse_spaces(&d.replace('`', "'"))).to_string())
        .unwrap_or_default();
    if !given.is_empty() {
        return if jsish::len16(&given) > 80 { format!("{}…", jsish::head16(&given, 79)) } else { given };
    }
    let line = command.split('\n').find(|l| !jsish::trim(l).is_empty()).unwrap_or(command);
    let first = jsish::trim(&jsish::collapse_spaces(line)).to_string();
    if jsish::len16(&first) > 48 {
        format!("{}…", jsish::head16(&first, 47))
    } else if first.is_empty() {
        "shell".into()
    } else {
        first
    }
}

/// Spawned by Topics itself (`lib/ghost-script.ts`).
pub fn is_topics_spawned(source: Option<&str>) -> bool {
    matches!(source, None | Some("script") | Some("command"))
}

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("static pattern")
}

/// Every way a report claims the chat can go (`CLAIM_PHRASES`).
const CLAIM_PHRASES: [&str; 12] = [
    "you can close this", "puoi chiuderla", "you can close it", "you can close the session", // allow-italian: phrases chats really end with
    "puoi chiuderle", "puoi chiudere la sessione", "potete chiuderla", "potete chiuderle", // allow-italian: phrases chats really end with
    "potete chiudere la sessione", "si può chiuderla", "si può chiuderle", "si può chiudere la sessione", // allow-italian: phrases chats really end with
];
/// The phrases that say not to close (`RULES.keepOpen`).
const KEEP_OPEN: [&str; 9] = [
    "non chiuderla", "non puoi chiuderla", "do not close", "don't close", "dont close", "can't close", "cannot close", "resta aperto:", "stays open:", // allow-italian: the opposite phrases chats write
];
const QUOTES: [char; 8] = ['"', '\'', '«', '»', '“', '”', '‘', '’'];

/// Lowercase, no code, no URL, one space between words, one "\n" between lines.
fn normalize_message(text: &str) -> String {
    static FENCE: LazyLock<Regex> = LazyLock::new(|| pattern(r"```(?s:.*?)(?:```|\z)"));
    static CODE: LazyLock<Regex> = LazyLock::new(|| pattern(r"`[^`\n]*`"));
    static URL: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)https?://\S+"));
    static BLANKS: LazyLock<Regex> = LazyLock::new(|| pattern(r"[ \t]+"));
    static LINE_END: LazyLock<Regex> = LazyLock::new(|| pattern(r" ?\n\s*"));
    let text = text.to_lowercase();
    let text = FENCE.replace_all(&text, "\n");
    let text = CODE.replace_all(&text, " ");
    let text = URL.replace_all(&text, " ");
    let text = BLANKS.replace_all(&text, " ");
    jsish::trim(&LINE_END.replace_all(&text, "\n")).to_string()
}

/// Whether one of the phrases is said, quoted occurrences left out. A phrase may wrap across a line.
fn spoken(low: &str, phrases: &[&str]) -> bool {
    let flat = low.replace('\n', " ");
    phrases.iter().any(|phrase| {
        flat.match_indices(phrase).any(|(at, _)| !low[..at].trim_end_matches(['*', '_']).ends_with(QUOTES))
    })
}

/// The open items a report that claims "you can close it" contradicts
/// (`closeClaimConflicts` of `shared/close-phrase.ts`).
pub fn close_claim_conflicts(text: &str) -> Vec<String> {
    static OPEN: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"(?i)(?-u:\b)non (ancora )?(provat|verificat|testat|finit|chius|atterrat|mergiat)[oaie](?-u:\b)|(?-u:\b)ancora (apert|in corso|da)(?-u:\w)*|(?-u:\b)(apert|bloccat)[oaie]\s*:|(?-u:\b)bloccat[oaie] (su|da|in attesa)(?-u:\b)|(?-u:\b)rest(a|ano) (da|apert)(?-u:\w)*|(?-u:\b)da fare(?-u:\b)|(?-u:\b)in sospeso(?-u:\b)|(?-u:\b)manca(no)? ancora(?-u:\b)|(?-u:\b)in attesa(?-u:\b)|(?-u:\b)aspett(a|ano)(?-u:\b)|(?-u:\b)not (yet )?(tested|verified|done|landed|merged)(?-u:\b)|(?-u:\b)still (open|waiting)(?-u:\b)|(?-u:\b)blocked on(?-u:\b)|(?-u:\b)waiting (for|on)(?-u:\b)",
        )
    });
    static NEGATED: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?i)(?-u:\b)(niente|nulla|nessun(?-u:\w)*|no|nothing)(?-u:\b)[^.\n]{0,12}$"));

    let low = normalize_message(text);
    if spoken(&low, &KEEP_OPEN) || !spoken(&low, &CLAIM_PHRASES) {
        return Vec::new();
    }
    let mut found: Vec<String> = Vec::new();
    for m in OPEN.find_iter(text) {
        let mut units = 0;
        let start = text[..m.start()]
            .char_indices()
            .rev()
            .take_while(|(_, c)| {
                units += c.len_utf16();
                units <= 40
            })
            .last()
            .map_or(m.start(), |(i, _)| i);
        if !NEGATED.is_match(&text[start..m.start()]) {
            found.push(m.as_str().to_string());
        }
    }
    let last = jsish::trim(text).split('\n').next_back().unwrap_or("");
    if last.trim_end_matches(['*', '_', ' ']).ends_with('?') {
        found.push("a question left at the end".into());
    }
    let mut out: Vec<String> = Vec::new();
    for item in found {
        let item = jsish::trim(&item).to_string();
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}
