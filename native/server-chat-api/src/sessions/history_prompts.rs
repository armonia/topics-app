//! `POST /api/history-prompts`: the person's prompts on the active branch, one
//! short line each, or one of them whole (CHAT-MYPROMPTS-01). The words are those
//! of `shared/prompt-index.ts`.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use topics_server_chat::resume::shared_open_questions::readable_answers;
use topics_server_chat::turn::js_values::date_parse;

use super::{js_trim, text_of, truthy, Answer};
use crate::ports::HistoryPorts;
use crate::topics::previews::not_person_row_sql;

/// Raw text read per prompt: past the composer's wrapping (attached paths, quotes) the excerpt still has words.
const HEAD_CHARS: usize = 1_500;
/// In UTF-16 units, as `length`.
const EXCERPT_CHARS: usize = 120;

/// What the composer wrapped around a prompt, in the order it is taken off.
static WRAPPING: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"^(?s:\[Context files\].*?\[/Context files\])[\s\x{feff}]*",
        r"^(?:\[Attached file: [^\]\n]*\]\n?)+",
        r"^(?:> [^\n\r\x{2028}\x{2029}]*\n)+\n",
    ]
    .iter()
    .filter_map(|pattern| Regex::new(pattern).ok())
    .collect()
});
static ATTACHED: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?m)^\[Attached file: ([^\]\n]*)\]").ok());

fn unwrap_prompt(content: &str) -> String {
    WRAPPING.iter().fold(content.to_string(), |text, wrapping| wrapping.replace(&text, "").into_owned())
}

/// The words to read: a prompt made of attachments alone says their names.
fn prompt_text(content: &str) -> String {
    let readable = topics_server_shared::shared::mention::plain_mentions(&readable_answers(&unwrap_prompt(content)));
    let typed = js_trim(&readable);
    if !typed.is_empty() {
        return typed.to_string();
    }
    let names = ATTACHED.iter().flat_map(|attached| attached.captures_iter(content)).filter_map(|found| found.get(1)?.as_str().split('/').next_back());
    names.collect::<Vec<_>>().join(", ")
}

/// One line of at most `EXCERPT_CHARS` characters.
fn prompt_excerpt(content: &str) -> String {
    let text = prompt_text(content);
    let line = text.split(|c: char| js_trim(c.encode_utf8(&mut [0; 4])).is_empty()).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ");
    if line.encode_utf16().count() <= EXCERPT_CHARS {
        return line;
    }
    let mut units = 0;
    let head: String = line
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units < EXCERPT_CHARS
        })
        .collect();
    format!("{}…", js_trim(&head))
}

struct Row {
    timestamp: String,
    head: String,
}

fn list(ports: &dyn HistoryPorts, db: &Connection, key: &str) -> rusqlite::Result<Vec<Value>> {
    let not_person = not_person_row_sql("blocks");
    let mut statement = db.prepare(&format!(
        "SELECT id, timestamp, substr(content, 1, {HEAD_CHARS}) AS head FROM messages WHERE session_key = ? AND role = 'user' AND NOT {not_person}"
    ))?;
    let read = statement.query_map([key], |r| {
        let text = |at: usize| r.get::<_, Option<String>>(at).map(Option::unwrap_or_default);
        Ok((r.get::<_, String>(0)?, Row { timestamp: text(1)?, head: text(2)? }))
    })?;
    let rows: HashMap<String, Row> = read.collect::<rusqlite::Result<_>>()?;
    let mut prompts = Vec::new();
    // Numbered as the history numbers the bubbles.
    for node in ports.load_thread_skeleton(key) {
        if node["role"] != "user" || truthy(&node["ctxPrefix"]) {
            continue;
        }
        let Some(row) = rows.get(text_of(&node, "id")) else { continue };
        prompts.push(json!({
            "id": node["id"], "at": date_parse(&row.timestamp).unwrap_or(0), "n": prompts.len() + 1, "text": prompt_excerpt(&row.head),
        }));
    }
    Ok(prompts)
}

pub fn history_prompts(ports: &dyn HistoryPorts, db: &Connection, method: &str, path: &str, body: &Value) -> Option<Answer> {
    if path != "/api/history-prompts" || method != "POST" {
        return None;
    }
    let key = text_of(body, "sessionKey");
    if key.is_empty() {
        return Some(Answer::status(400, json!({ "error": "sessionKey required" })));
    }
    let answered = match body["id"].as_str() {
        Some(id) => db
            .query_row("SELECT content FROM messages WHERE id = ? AND session_key = ? AND role = 'user'", [id, key], |r| r.get::<_, Option<String>>(0))
            .optional()
            .map(|row| match row {
                Some(content) => Answer::ok(json!({ "text": prompt_text(&content.unwrap_or_default()) })),
                None => Answer::error(404, "prompt not found"),
            }),
        None => list(ports, db, key).map(|prompts| Answer::ok(json!({ "prompts": prompts }))),
    };
    Some(answered.unwrap_or_else(|error| Answer::error(500, &error.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_loses_what_the_composer_wrapped_around_it() {
        for (content, said) in [
            ("[Attached file: /tmp/a.png]\nlook\n\n  here", "look here"),
            ("> quoted\n> twice\n\nthe rest", "the rest"),
            ("[Context files]\na\nb\n[/Context files]\n  go on", "go on"),
            ("[Attached file: /tmp/up/a.png]\n[Attached file: /tmp/up/b.pdf]", "a.png, b.pdf"),
            ("one\u{a0}\ttwo\u{feff}three", "one two three"),
        ] {
            assert_eq!(prompt_excerpt(content), said, "{content}");
        }
    }

    #[test]
    fn an_excerpt_counts_as_javascript_and_says_it_was_cut() {
        assert_eq!(prompt_excerpt(&"x".repeat(120)), "x".repeat(120));
        assert_eq!(prompt_excerpt(&"x".repeat(500)), format!("{}…", "x".repeat(119)));
        assert_eq!(prompt_excerpt(&format!("{} tail", "x".repeat(118))), format!("{}…", "x".repeat(118)));
        assert_eq!(prompt_excerpt(&"😀".repeat(100)).encode_utf16().count(), 119);
    }
}
