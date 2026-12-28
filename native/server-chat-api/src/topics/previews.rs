//! `server/routes/topics-preview.ts`: the last thing said in every chat, cut to
//! the one line shown under its name. Bun keeps the answer for a few seconds;
//! here it is built at every call.

use std::sync::LazyLock;

use regex::Regex;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};

use topics_server_shared::shared::session_message::{received_from, without_formulas};

use super::js;

/// Raw characters read for one preview.
const SOURCE_CHARS: i64 = 600;
/// Rows looked at when the first prunes to nothing.
const FALLBACK_DEPTH: i64 = 6;
/// The client prunes again with the same limit.
const MAX_CHARS: usize = 120;
/// `CHAT_CONTEXT_PREFIX`: the envelope is scaffolding, not a message.
const CONTEXT_PREFIX: &str = "[Chat messages since your last reply";

/// `MACHINE_ROW_KINDS` (`shared/prompt-number.ts`).
const MACHINE_ROW_KINDS: [&str; 11] = [
    "goal-nudge",
    "hook-nudge",
    "goal-stop",
    "dispatched-envelope",
    "machine-stop",
    "background-notice",
    "process-exit",
    "subagent-result",
    "scheduled-job",
    "card-born",
    "request-audit",
];

/// `MACHINE_ROW_SQL` over `column`. The `typeof` guard keeps the `LIKE`s off the
/// compressed blobs, which never carry one of the marks.
pub(crate) fn machine_row_sql(column: &str) -> String {
    let marks: Vec<String> = MACHINE_ROW_KINDS.iter().map(|k| format!("{column} LIKE '%\"kind\":\"{k}\"%'")).collect();
    format!("(typeof({column}) = 'text' AND ({}))", marks.join(" OR "))
}

/// `NOT_PERSON_ROW_SQL`: the rows `isPersonPrompt` refuses by their blocks.
pub fn not_person_row_sql(column: &str) -> String {
    format!(
        "({machine} OR (typeof({column}) = 'text' AND ({column} LIKE '%\"kind\":\"agent-message\"%' OR ({column} LIKE '%\"kind\":\"steered\"%' AND ({column} LIKE '%\"byAgent\":true%' OR {column} LIKE '%\"route\":{{%')))))",
        machine = machine_row_sql(column)
    )
}

/// The patterns of the pruning, in the order they apply, with their replacement.
static PRUNE: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        // Code blocks, the one left open by the cut included.
        (r"(?s)```.*?```", " "),
        (r"(?s)```.*$", " "),
        (r"(?s)<system-reminder>.*?</system-reminder>", " "),
        // Images go, links keep their label.
        (r"!\[[^\]]*\]\([^)]*\)", " "),
        (r"\[([^\]]*)\]\([^)]*\)", "$1"),
        // Structure marks at the start of a line, stacked ones at once.
        (r"(?mR)^[ \t]{0,3}(?:(?:#{1,6}|>|[-*+]|[0-9]+\.)[ \t]+)+", ""),
        (r"(?mR)^[ \t]{0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$", " "),
        // Emphasis; `_` is left alone, it is part of names.
        (r"\*\*|~~", ""),
        (r"\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*", "$1"),
        ("`", ""),
        (r"[\s\x{feff}]+", " "),
    ]
    .into_iter()
    .filter_map(|(pattern, with)| Some((Regex::new(pattern).ok()?, with)))
    .collect()
});

static API_ERROR_LINE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^[\s\x{feff}]*(\x{26a0}\x{fe0f}[\s\x{feff}]*)?API ([0-9]{3}):").ok());

/// `readableErrorText` (`shared/error-text.ts`): an error line with a raw JSON
/// body becomes the sentence of its status.
fn readable_error_text(raw: &str) -> String {
    let line = API_ERROR_LINE.as_ref().and_then(|r| r.captures(raw));
    let Some(line) = line.filter(|_| raw.contains('{')) else { return raw.to_string() };
    let status: u16 = line.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
    let sentence = match status {
        429 => "Troppe richieste al servizio: riprova tra poco.", // allow-italian: chat text written by the server
        401 | 403 => "Accesso al servizio non autorizzato.", // allow-italian: chat text written by the server
        500.. => "Il servizio non risponde: riprova tra poco.", // allow-italian: chat text written by the server
        _ => "Il servizio ha risposto con un errore.", // allow-italian: chat text written by the server
    };
    if line.get(1).is_some() {
        format!("\u{26a0}\u{fe0f} {sentence}")
    } else {
        sentence.to_string()
    }
}

/// `topicPreviewText`: a pruning, not a cut; only the prose stays. `readable` is
/// `readableAnswers` of the chat owner.
pub fn preview_text(raw: &str, readable: &dyn Fn(&str) -> String) -> String {
    let mut text = readable_error_text(&readable(raw));
    for (pattern, with) in PRUNE.iter() {
        text = pattern.replace_all(&text, *with).into_owned();
    }
    let text = js::trim(&text);
    if js::utf16_len(text) <= MAX_CHARS {
        return text.to_string();
    }
    format!("{}\u{2026}", js::utf16_slice(text, MAX_CHARS - 1).trim_end())
}

fn text_of(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Text(t) | ValueRef::Blob(t) => String::from_utf8_lossy(t).into_owned(),
        _ => String::new(),
    }
}

/// `(role, text, timestamp)` of the rows that count, newest first.
fn filters(alias: &str) -> String {
    format!(
        "COALESCE({alias}partial, 0) = 0 AND trim({alias}content) <> '' AND {alias}content NOT LIKE '{CONTEXT_PREFIX}%' AND NOT {}",
        machine_row_sql(&format!("{alias}blocks"))
    )
}

/// The marks of a `user` row, the only ones that can name another session. They are
/// never compressed (`encode_col`).
fn marks_sql(alias: &str) -> String {
    format!("CASE WHEN {alias}role = 'user' AND typeof({alias}blocks) = 'text' THEN {alias}blocks END")
}

/// What a row says, and the other session that wrote it (CHAT-AGENTMSG-05): the
/// formula that its name replaces is left out.
fn said(source: &str, marks: Option<String>, readable: &dyn Fn(&str) -> String) -> (String, Option<Value>) {
    let blocks: Option<Value> = marks.and_then(|m| serde_json::from_str(&m).ok());
    match blocks.as_ref().and_then(Value::as_array).and_then(|b| received_from(b)) {
        Some(from) => (preview_text(&without_formulas(source), readable), Some(json!({ "kind": from["kind"], "name": from["name"] }))),
        None => (preview_text(source, readable), None),
    }
}

/// `{topicId: {text, role, at, from}}`, `from` only on another session's words. `parse_time` is `Date.parse`, zero when it cannot.
pub fn topic_previews(db: &Connection, archived: bool, readable: &dyn Fn(&str) -> String, parse_time: &dyn Fn(&str) -> i64) -> rusqlite::Result<Value> {
    let mut latest = db.prepare(&format!(
        "SELECT t.id, t.session_key, m.role, substr(m.content, 1, {SOURCE_CHARS}), m.timestamp, {} FROM topics t \
         JOIN messages m ON m.rowid = (SELECT p.rowid FROM messages p WHERE p.session_key = t.session_key AND {} ORDER BY p.sort_order DESC LIMIT 1) \
         WHERE t.archived = ? ORDER BY t.rowid",
        marks_sql("m."),
        filters("p.")
    ))?;
    let mut earlier = db.prepare(&format!(
        "SELECT role, substr(content, 1, {SOURCE_CHARS}), timestamp, {} FROM messages WHERE session_key = ? AND {} ORDER BY sort_order DESC LIMIT {FALLBACK_DEPTH}",
        marks_sql(""),
        filters("")
    ))?;
    let mut previews = Map::new();
    let mut rows = latest.query(params![i64::from(archived)])?;
    while let Some(row) = rows.next()? {
        let (id, session_key) = (text_of(row.get_ref(0)?), text_of(row.get_ref(1)?));
        let mut found = (text_of(row.get_ref(2)?), said(&text_of(row.get_ref(3)?), row.get(5)?, readable), text_of(row.get_ref(4)?));
        if found.1 .0.is_empty() {
            // It was all code: the previous row that speaks.
            let mut older = earlier.query([&session_key])?;
            while let Some(row) = older.next()? {
                let words = said(&text_of(row.get_ref(1)?), row.get(3)?, readable);
                if !words.0.is_empty() {
                    found = (text_of(row.get_ref(0)?), words, text_of(row.get_ref(2)?));
                    break;
                }
            }
        }
        let (role, (text, from), at) = found;
        if !text.is_empty() {
            let role = if role == "user" { "user" } else { "assistant" };
            let mut preview = json!({ "text": text, "role": role, "at": parse_time(&at) });
            if let Some(from) = from {
                preview["from"] = from;
            }
            previews.insert(id, preview);
        }
    }
    Ok(Value::Object(previews))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pruned(raw: &str) -> String {
        preview_text(raw, &str::to_string)
    }

    /// The cases of `topics-preview.test.ts`.
    #[test]
    fn only_the_prose_stays_on_one_line() {
        assert_eq!(pruned("Ecco la patch:\n```ts\nconst x = 1;\n```\nProvala."), "Ecco la patch: Provala.");
        assert_eq!(pruned("Guarda qui:\n```sh\nrm -rf /tmp/x"), "Guarda qui:");
        assert_eq!(pruned("prima riga\n\n   seconda   riga\t\tterza"), "prima riga seconda riga terza");
        assert_eq!(pruned("## Titolo\n- primo\n1. secondo\n> citato"), "Titolo primo secondo citato");
        assert_eq!(pruned("> > citato"), "citato");
        assert_eq!(pruned("ho chiamato mcp__topics__browser_navigate su session_key"), "ho chiamato mcp__topics__browser_navigate su session_key");
        assert_eq!(pruned("**fatto** in *fretta*"), "fatto in fretta");
        assert_eq!(pruned("conta 2 * 3 * 4 celle"), "conta 2 * 3 * 4 celle");
        assert_eq!(pruned("vedi [il report](https://esempio.test/x?y=1) e `foo.ts`"), "vedi il report e foo.ts");
        assert_eq!(pruned("![grafico](/media/a.png) ecco"), "ecco");
        assert_eq!(pruned("fatto\n---\ndettagli"), "fatto dettagli");
        assert_eq!(pruned("<system-reminder>non dirlo</system-reminder> ciao"), "ciao");
        assert_eq!(pruned("```\nrm -rf /\n```"), "");
    }

    #[test]
    fn a_long_line_is_cut_and_an_error_body_reads_as_a_sentence() {
        let cut = pruned(&"a".repeat(200));
        assert_eq!((js::utf16_len(&cut), cut.ends_with('\u{2026}')), (120, true));
        assert_eq!(pruned("API 429: {\"type\":\"error\"}"), "Troppe richieste al servizio: riprova tra poco.");
        assert_eq!(pruned("API 429: senza corpo"), "API 429: senza corpo");
    }

    #[test]
    fn a_row_of_only_code_gives_way_to_the_previous_one_and_machine_rows_never_speak() {
        let db = Connection::open_in_memory().expect("memory database");
        db.execute_batch(
            "CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER);
             CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, partial INTEGER, blocks TEXT);
             INSERT INTO topics VALUES ('a', 'k', 0), ('b', 'mute', 0), ('c', 'old', 1);
             INSERT INTO messages VALUES ('k', 'user', 'the question', 't1', 1, 0, NULL);
             INSERT INTO messages VALUES ('k', 'assistant', '```\ncode\n```', 't2', 2, 0, NULL);
             INSERT INTO messages VALUES ('k', 'user', 'Objective still open', 't3', 3, 0, '[{\"kind\":\"goal-nudge\"}]');
             INSERT INTO messages VALUES ('k', 'assistant', 'half', 't4', 4, 1, NULL);
             INSERT INTO messages VALUES ('mute', 'assistant', '```\ncode\n```', 't1', 1, 0, NULL);
             INSERT INTO messages VALUES ('old', 'assistant', 'archived answer', 't1', 1, 0, NULL);",
        )
        .expect("fixture");
        let previews = |archived| topic_previews(&db, archived, &str::to_string, &|_| 7).expect("previews");
        assert_eq!(previews(false), json!({ "a": { "text": "the question", "role": "user", "at": 7 } }));
        assert_eq!(previews(true), json!({ "c": { "text": "archived answer", "role": "assistant", "at": 7 } }));
    }

    /// Another session's words name it, without the formula the name replaces.
    #[test]
    fn the_last_line_says_which_session_wrote_it() {
        let db = Connection::open_in_memory().expect("memory database");
        db.execute_batch(
            "CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER);
             CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, partial INTEGER, blocks TEXT);
             INSERT INTO topics VALUES ('told', 'k', 0), ('plain', 'p', 0);
             INSERT INTO messages VALUES ('p', 'user', 'any question', 't1', 1, 0, NULL);",
        )
        .expect("fixture");
        let route = json!({ "from": { "kind": "chat", "id": "design", "name": "Design", "topicId": "design" }, "to": { "kind": "chat", "id": "told", "name": "told" } });
        let blocks = json!([{ "kind": "agent-message", "route": route }]).to_string();
        let words = "From the chat \"Design\". This is not a message from Ada.\n\nTwo touches are left.";
        db.execute("INSERT INTO messages VALUES ('k', 'user', ?, 't1', 1, 0, ?)", [words, &blocks]).expect("row");
        let previews = topic_previews(&db, false, &str::to_string, &|_| 7).expect("previews");
        assert_eq!(previews["told"], json!({ "text": "Two touches are left.", "role": "user", "at": 7, "from": { "kind": "chat", "name": "Design" } }));
        assert_eq!(previews["plain"].get("from"), None);
    }
}
