//! A branch made to be read (CHAT-FORK-07): which rows of the parent it carries
//! when it is asked with a period, only the text, or both.
//!
//! What does not fit the model is cut here, not when the turn starts: the branch
//! holds exactly what the model reads, and whoever asked is told from which
//! instant (`forkedFrom.historyFrom`).

use std::sync::OnceLock;

use serde_json::Value;
use topics_server_core::js;
use topics_server_shared::shared::lean_tool_call::tool_call_result_text;

use super::util::{js_trim, parse_iso_ms, truthy};

/// A command kept as text is cut here, in the middle: the message sits at either end of it.
const SENT_CHARS: usize = 4_000;
const SENT_MARK: &str = "[sent with a command]";

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ForkReading {
    pub from: Option<i64>,
    pub until: Option<i64>,
    pub text_only: bool,
    /// The commands the assistant of this chat speaks with: with `text_only`, a
    /// call that runs one stays as text. Every other call goes.
    pub sent_with: Vec<String>,
}

/// Why a request is refused: the sentence and its code.
pub type Refusal = (&'static str, &'static str);

/// An instant with its zone: without one it would mean the zone of whoever reads it.
fn instant(raw: &Value) -> Result<Option<i64>, ()> {
    static SHAPE: OnceLock<Option<regex::Regex>> = OnceLock::new();
    if raw.is_null() {
        return Ok(None);
    }
    let shape = SHAPE.get_or_init(|| regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$").ok()).as_ref().ok_or(())?;
    raw.as_str().filter(|text| shape.is_match(text)).and_then(parse_iso_ms).map(Some).ok_or(())
}

/// The fields of a request: `None` when none is there, a refusal when one is wrong.
pub fn requested_reading(body: &Value, limited: bool) -> Result<Option<ForkReading>, Refusal> {
    let [from, until, text_only, sent_with] = ["from", "until", "textOnly", "sentWith"].map(|k| &body[k]);
    if [from, until, text_only, sent_with].iter().all(|v| v.is_null()) {
        return Ok(None);
    }
    if !limited {
        return Err(("from, until, textOnly and sentWith need a list of tools", "tools_required"));
    }
    if !text_only.is_null() && !text_only.is_boolean() {
        return Err(("textOnly must be true or false", "invalid_text_only"));
    }
    let text_only = text_only == true;
    let sent_with: Vec<String> = match sent_with {
        Value::Null => Vec::new(),
        Value::Array(items) if text_only && items.iter().all(|i| i.as_str().is_some_and(|s| !js_trim(s).is_empty())) => {
            items.iter().filter_map(|i| i.as_str().map(|s| js_trim(s).to_string())).collect()
        }
        _ => return Err(("sentWith must be an array of commands, and needs textOnly", "invalid_sent_with")),
    };
    let (Ok(from), Ok(until)) = (instant(from), instant(until)) else {
        return Err(("from and until must be ISO instants with a zone", "invalid_period"));
    };
    if from.zip(until).is_some_and(|(from, until)| from > until) {
        return Err(("from must not be after until", "invalid_period"));
    }
    Ok(Some(ForkReading { from, until, text_only, sent_with }))
}

/// Is `wanted` run by this command line: at a word boundary, not inside a longer name or path piece.
fn runs(command: &str, wanted: &str) -> bool {
    let edge = |c: Option<char>| c.is_none_or(|c| c.is_whitespace() || ";&|()`\"'/$".contains(c));
    command.match_indices(wanted).any(|(at, _)| edge(command[..at].chars().next_back()) && edge(command[at + wanted.len()..].chars().next()))
}

/// The text of a call that spoke to somebody, or `None` for any other call.
fn sent(call: &Value, with: &[String]) -> Option<String> {
    let command = call["args"]["command"].as_str()?;
    if !with.iter().any(|w| runs(command, w)) {
        return None;
    }
    let chars: Vec<char> = command.chars().collect();
    if chars.len() <= SENT_CHARS {
        return Some(format!("{SENT_MARK}\n{command}"));
    }
    let half = SENT_CHARS / 2;
    let (head, tail): (String, String) = (chars[..half].iter().collect(), chars[chars.len() - half..].iter().collect());
    Some(format!("{SENT_MARK}\n{head}\n[... {} characters cut ...]\n{tail}", chars.len() - 2 * half))
}

fn list<'a>(row: &'a Value, key: &str) -> &'a [Value] {
    row[key].as_array().map_or(&[], Vec::as_slice)
}

/// What was said in the row, the messages sent with a command included, in the
/// order it happened when the blocks tell it.
fn said(row: &Value, with: &[String]) -> String {
    let content = row["content"].as_str().unwrap_or_default();
    let blocks = list(row, "blocks");
    let in_blocks: Vec<&Value> = blocks.iter().map(|b| &b["toolCall"]).filter(|c| c.is_object()).collect();
    let calls = if in_blocks.is_empty() { list(row, "toolCalls").iter().collect() } else { in_blocks };
    if !calls.iter().any(|c| sent(c, with).is_some()) {
        return content.to_string();
    }
    let bare = |s: &str| s.split_whitespace().collect::<String>();
    let texts: String = blocks.iter().filter(|b| b["kind"] == "text").filter_map(|b| b["text"].as_str()).collect();
    let pieces: Vec<String> = if !blocks.is_empty() && bare(&texts) == bare(content) {
        blocks.iter().filter_map(|b| if b["kind"] == "text" { b["text"].as_str().map(str::to_string) } else { sent(&b["toolCall"], with) }).collect()
    } else {
        std::iter::once(content.to_string()).chain(calls.iter().filter_map(|c| sent(c, with))).collect()
    };
    pieces.iter().map(|p| js_trim(p)).filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n")
}

fn only_text(row: &Value, with: &[String]) -> Value {
    let mut row = row.clone();
    let text = said(&row, with);
    if let Some(fields) = row.as_object_mut() {
        for gone in ["toolCalls", "blocks", "thinking", "media"] {
            fields.remove(gone);
        }
        fields.insert("content".into(), text.into());
    }
    row
}

/// What a row weighs in the history of a turn, calls and results included.
fn weight(row: &Value) -> usize {
    let length = |s: &str| s.encode_utf16().count();
    let calls: usize = list(row, "toolCalls")
        .iter()
        .map(|c| {
            let args = if c["args"].is_null() { 2 } else { length(&js::stringify(&c["args"])) };
            args + tool_call_result_text(c).map_or(0, length)
        })
        .sum();
    length(row["content"].as_str().unwrap_or_default()) + 2 + calls
}

/// The rows of the branch. Empty: no message of a person in there.
#[derive(Debug, PartialEq)]
pub struct Read {
    pub rows: Vec<Value>,
    /// The instant they start from, when some did not fit.
    pub cut_at: Option<String>,
}

/// A history opens with a person: an answer without its question says nothing, and the API refuses it.
fn opening(rows: &[Value]) -> &[Value] {
    rows.iter().position(|row| row["role"] == "user").map_or(&[], |at| &rows[at..])
}

/// `room` is how many characters the model holds, told whether the history carries tool calls.
pub fn rows_to_read(thread: &[Value], ask: &ForkReading, room: impl FnOnce(bool) -> usize) -> Read {
    let inside = thread.iter().filter(|row| {
        let at = row["timestamp"].as_str().and_then(parse_iso_ms);
        let within = |limit: Option<i64>, ok: fn(i64, i64) -> bool| limit.is_none_or(|l| at.is_some_and(|at| ok(at, l)));
        !truthy(row.get("partial")) && within(ask.from, |at, l| at >= l) && within(ask.until, |at, l| at <= l)
    });
    let wanted: Vec<Value> = if ask.text_only {
        inside.map(|row| only_text(row, &ask.sent_with)).filter(|row| !js_trim(row["content"].as_str().unwrap_or_default()).is_empty()).collect()
    } else {
        inside.cloned().collect()
    };
    let all = opening(&wanted);
    let mut room = room(all.iter().any(|row| !list(row, "toolCalls").is_empty()));
    let mut first = all.len();
    while first > 0 {
        let Some(left) = room.checked_sub(weight(&all[first - 1])) else { break };
        room = left;
        first -= 1;
    }
    if first == 0 {
        return Read { rows: all.to_vec(), cut_at: None };
    }
    let rows = opening(&all[first..]).to_vec();
    let cut_at = rows.first().and_then(|r| r["timestamp"].as_str()).map(str::to_string);
    Read { rows, cut_at }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(role: &str, hour: u32, content: &str) -> Value {
        json!({ "id": format!("m{hour}"), "role": role, "content": content, "timestamp": format!("2026-12-20T{hour:02}:00:00.000Z") })
    }
    fn read(body: Value, thread: &[Value], room: usize) -> Read {
        rows_to_read(thread, &requested_reading(&body, true).unwrap().unwrap(), |_| room)
    }
    fn texts(read: &Read) -> Vec<&str> {
        read.rows.iter().map(|r| r["content"].as_str().unwrap()).collect()
    }

    // @covers CHAT-FORK-07
    #[test]
    fn a_wrong_request_is_refused_with_its_code() {
        assert_eq!(requested_reading(&json!({ "name": "x" }), false), Ok(None));
        let code = |body: Value, limited| requested_reading(&body, limited).unwrap_err().1;
        assert_eq!(code(json!({ "textOnly": true }), false), "tools_required");
        assert_eq!(code(json!({ "textOnly": "yes" }), true), "invalid_text_only");
        for from in [json!("2026-12-20"), json!("2026-12-20T10:00:00"), json!(5), json!("yesterday")] {
            assert_eq!(code(json!({ "from": from }), true), "invalid_period");
        }
        assert_eq!(code(json!({ "from": "2026-12-20T11:00:00+01:00", "until": "2026-12-20T09:00:00Z" }), true), "invalid_period");
        for sent in [json!("jc s"), json!([1]), json!([" "])] {
            assert_eq!(code(json!({ "textOnly": true, "sentWith": sent }), true), "invalid_sent_with");
        }
        assert_eq!(code(json!({ "sentWith": ["jc s"] }), true), "invalid_sent_with");
    }

    // @covers CHAT-FORK-07
    #[test]
    fn the_period_keeps_its_rows_and_opens_with_a_person() {
        let mut thread = vec![row("user", 8, "before"), row("assistant", 9, "late answer"), row("user", 10, "asked"), row("assistant", 11, "done"), row("user", 12, "after")];
        thread[3]["partial"] = json!(false);
        let got = read(json!({ "from": "2026-12-20T10:00:00+01:00", "until": "2026-12-20T11:00:00Z" }), &thread, 1_000);
        assert_eq!((texts(&got), got.cut_at.as_deref()), (vec!["asked", "done"], None));
        assert!(read(json!({ "from": "2026-12-20T11:00:00Z", "until": "2026-12-20T11:30:00Z" }), &thread, 1_000).rows.is_empty());
    }

    // @covers CHAT-FORK-07
    #[test]
    fn only_text_keeps_what_was_sent_with_a_command_and_drops_every_result() {
        let call = |command: &str| json!({ "name": "bash", "args": { "command": command }, "result": "RESULT" });
        let mut answer = row("assistant", 9, "Looking. Answered.");
        answer["thinking"] = json!("THOUGHT");
        answer["blocks"] = json!([
            { "kind": "text", "text": "Looking." }, { "kind": "tool", "toolCall": call("ls /secret") },
            { "kind": "tool", "toolCall": call("jc s -t 7 \"Costa 12 euro\" >/dev/null") }, { "kind": "text", "text": " Answered." },
        ]);
        // the answer is only a send, and the stored content is empty
        let mut silent = row("assistant", 10, "");
        silent["toolCalls"] = json!([call("cd /tmp; jc send-to discord 1 'Sì'"), call("jc status"), call("echo jcs s")]);
        let thread = [row("user", 8, "Quanto costa?"), answer, silent];
        let got = read(json!({ "textOnly": true, "sentWith": ["jc s", "jc send-to"] }), &thread, 10_000);
        assert_eq!(texts(&got), [
            "Quanto costa?",
            "Looking.\n\n[sent with a command]\njc s -t 7 \"Costa 12 euro\" >/dev/null\n\nAnswered.",
            "[sent with a command]\ncd /tmp; jc send-to discord 1 'Sì'",
        ]);
        for gone in ["toolCalls", "blocks", "thinking"] {
            assert!(got.rows.iter().all(|r| r.get(gone).is_none()), "{gone}");
        }
        // without the list only the words of the answer stay
        assert_eq!(texts(&read(json!({ "textOnly": true }), &thread, 10_000)), ["Quanto costa?", "Looking. Answered."]);
    }

    // @covers CHAT-FORK-07
    #[test]
    fn a_long_command_says_what_was_cut() {
        let long = format!("cat > /tmp/x <<E\n{}\nE\njc s \"$(cat /tmp/x)\" END", "è".repeat(9_000));
        let text = sent(&json!({ "args": { "command": long } }), &["jc s".into()]).unwrap();
        assert!(text.contains("characters cut") && text.ends_with("END") && text.chars().count() < SENT_CHARS + 100, "{}", text.len());
    }

    // @covers CHAT-FORK-07
    #[test]
    fn what_does_not_fit_goes_from_the_beginning_and_is_told() {
        let thread = [row("user", 8, &"a".repeat(50)), row("assistant", 9, &"b".repeat(50)), row("user", 10, "c"), row("assistant", 11, "d")];
        let got = read(json!({ "textOnly": true }), &thread, 60);
        assert_eq!((texts(&got), got.cut_at.as_deref()), (vec!["c", "d"], Some("2026-12-20T10:00:00.000Z")));
    }
}
