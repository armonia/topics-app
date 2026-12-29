//! What a cut leaves of the person's words (port of `compaction-user-words.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use crate::compaction::{head_units, units};

/// Characters all the quoted words may take together; the oldest give way first.
pub const PERSON_WORDS_BUDGET: usize = 24_000;
/// One message alone takes no more than this.
const PERSON_WORD_MAX: usize = 4_000;
/// A shortened message keeps at least this much: it is never left out.
const PERSON_WORD_MIN: usize = 80;
/// The line the loop writes to continue a reply cut by the output cap: a `user` message nobody typed.
pub const MAX_TOKENS_RESUME_PROMPT: &str = "Output token limit hit. Resume directly, no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break the remaining work into smaller pieces.";
/// `MACHINE_TEXT_PREFIXES` of `shared/prompt-number.ts`.
const MACHINE_TEXT_PREFIXES: [&str; 6] = [
    "[Chat messages since your last reply",
    "[Topics] The server restarted in the middle of your previous turn.",
    "[Topics] Your previous turn was cut by an error before it finished.",
    "Interrupted again (resume #",
    "LAST TURN on `",
    "<system-reminder>",
];
/// How the notice of a cut goes on after its count.
const NOTICE_TAIL: &str = " earlier messages of this conversation were removed";

/// Something the person wrote in this chat, with when: the server reads it off
/// the sender recorded on each row and sends it in the spec (`personWords`).
#[derive(Clone, Debug, PartialEq)]
pub struct PersonWord {
    pub at: Option<String>,
    pub text: String,
    /// The files named in the replies this message answers.
    pub files: Vec<String>,
}

/// The spec's `personWords`; `None` when the server sent none.
pub fn person_words(v: &Value) -> Option<Vec<PersonWord>> {
    let files = |w: &Value| w["files"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
    let word = |w: &Value| Some(PersonWord { at: w["at"].as_str().map(str::to_owned), text: w["text"].as_str()?.to_owned(), files: files(w) });
    Some(v.as_array()?.iter().filter_map(word).collect())
}

/// A turn of the channels service (`turn_context` and `turn_message` of `services/channels`): where it came from, who wrote, the tag's other attributes.
static CHANNEL_TURN: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?:^|\n)\(turno [0-9]+ · ([^\n]*)\)\n\n<messaggio da="([^"\n]*)"([^>\n]*)>\n"#).ok() // allow-italian: the envelope the channels write
});
const CHANNEL_END: &str = "\n</messaggio>"; // allow-italian: the envelope the channels write
const CHANNEL_OWNER: &str = "proprietario=\"sì\""; // allow-italian: the envelope the channels write
/// How the errands open that the service writes under a person's name.
const CHANNEL_ERRANDS: [&str; 2] = ["Richiesta del gruppo «", "(lavoro finito: "]; // allow-italian: the envelope the channels write
const CHANNEL_JOB: &str = "lavoro programmato"; // allow-italian: the envelope the channels write
const CHANNEL_QUOTE: &str = "[In risposta a questo messaggio: «"; // allow-italian: the envelope the channels write
const ATTACHED_OPEN: &str = "<allegati>\n"; // allow-italian: the envelope the channels write
const ATTACHED_CLOSE: &str = "\n</allegati>"; // allow-italian: the envelope the channels write
const TRANSCRIPT: &str = "  trascrizione: "; // allow-italian: the envelope the channels write
/// What is kept of the message a channel reply quotes.
const QUOTED_MAX: usize = 200;

/// The parts of a message somebody wrote in a channel.
struct ChannelMessage<'a> {
    before: &'a str,
    sender: &'a str,
    owner: bool,
    body: &'a str,
}

/// `None` for a job, an errand of the service, or any other text.
fn channel_message(text: &str) -> Option<ChannelMessage<'_>> {
    let found = CHANNEL_TURN.as_ref()?.captures(text)?;
    let (envelope, place, sender, rest) = (found.get(0)?, found.get(1)?.as_str(), found.get(2)?.as_str(), found.get(3)?.as_str());
    let end = text.strip_suffix(CHANNEL_END)?.len();
    let body = str::trim(text.get(envelope.end()..end).unwrap_or_default());
    if place.starts_with(CHANNEL_JOB) || sender == "-" || CHANNEL_ERRANDS.iter().any(|p| body.starts_with(p)) {
        return None;
    }
    Some(ChannelMessage { before: text.get(..envelope.start())?, sender, owner: rest.contains(CHANNEL_OWNER), body })
}

/// What to quote of a message: a channel's envelope (recent chat, date, tag, the
/// quoted reply) takes more than a shortened message keeps, so their own words
/// come first and what goes with them after. Any other text stays as it is.
fn said_in(text: &str) -> String {
    let Some(message) = channel_message(text) else { return text.to_string() };
    let mut said: Vec<&str> = Vec::new();
    let mut attached: Vec<&str> = Vec::new();
    let list = message.before.rsplit_once(ATTACHED_OPEN).and_then(|(_, list)| list.split_once(ATTACHED_CLOSE)).map(|(list, _)| list);
    let mut heard = false;
    for line in list.into_iter().flat_map(|l| l.split('\n')) {
        if let Some(file) = line.strip_prefix("- ") {
            attached.push(file);
            heard = false;
        } else if let Some(words) = line.strip_prefix(TRANSCRIPT) {
            // A voice note that was transcribed is its words, not a file.
            attached.pop();
            said.push(words);
            heard = true;
        } else if heard {
            said.push(line);
        }
    }
    let quote = message.body.strip_prefix(CHANNEL_QUOTE).and_then(|b| b.split_once("»]\n"));
    let (quoted, body) = match quote {
        Some((quoted, body)) => (format!(" [in reply to: {}]", head_units(quoted, QUOTED_MAX)), str::trim(body)),
        None => (String::new(), message.body),
    };
    if !body.is_empty() {
        said.push(body);
    }
    let name = message.sender.rsplit_once(" (").map_or(message.sender, |(name, _)| if name.is_empty() { message.sender } else { name });
    let who = if message.owner { String::new() } else { format!("{name}: ") };
    let files = if attached.is_empty() { String::new() } else { format!(" [attached: {}]", attached.join(", ")) };
    str::trim(&format!("{who}{}{quoted}{files}", said.join("\n"))).to_string()
}

/// The words as they are quoted. Quoting them again changes nothing: a caller
/// that weighs many cuts does this once.
pub fn said_words(words: &[PersonWord]) -> Vec<PersonWord> {
    words.iter().map(|w| PersonWord { text: said_in(&w.text), ..w.clone() }).collect()
}

/// `2026-12-25T18:03:09.000Z` -> `2026-12-25 18:03`.
fn stamp(at: &str) -> String {
    head_units(at, 16).replacen('T', " ", 1)
}

/// What was said in every word (`said_in`), shortened as needed to fit the budget: oldest first, none dropped.
fn fitted(words: &[PersonWord], budget: usize) -> Vec<String> {
    let said: Vec<String> = words.iter().map(|w| said_in(&w.text)).collect();
    let mut sizes: Vec<usize> = said.iter().map(|t| units(t).min(PERSON_WORD_MAX)).collect();
    let mut total: usize = sizes.iter().sum();
    for size in sizes.iter_mut() {
        if total <= budget {
            break;
        }
        let next = (*size).min(PERSON_WORD_MIN).max(size.saturating_sub(total - budget));
        total -= *size - next;
        *size = next;
    }
    said.into_iter()
        .zip(sizes)
        .map(|(text, size)| if units(&text) > size { format!("{}...", head_units(&text, size)) } else { text })
        .collect()
}

/// `droppedNotice`.
pub fn dropped_notice(n: usize, words: &[PersonWord], budget: usize) -> String {
    let base = format!(
        "\n\n[{n}{NOTICE_TAIL} to fit the context window. What came before is gone: ask again for anything you need from it.]"
    );
    if words.is_empty() {
        return base;
    }
    // The files take a quarter of the budget at most, the newest first.
    let mut files: Vec<String> = words
        .iter()
        .map(|w| if w.files.is_empty() { String::new() } else { format!(" [files in the reply before: {}]", w.files.join(", ")) })
        .collect();
    let mut spent = 0;
    for suffix in files.iter_mut().rev() {
        if spent + units(suffix) > budget / 4 {
            suffix.clear();
        } else {
            spent += units(suffix);
        }
    }
    let quoted: Vec<String> = words
        .iter()
        .zip(fitted(words, budget.saturating_sub(spent)))
        .zip(files)
        .enumerate()
        .map(|(i, ((w, text), files))| match w.at.as_deref().filter(|a| !a.is_empty()) {
            Some(at) => format!("{}. [{}] {text}{files}", i + 1, stamp(at)),
            None => format!("{}. {text}{files}", i + 1),
        })
        .collect();
    format!(
        "{base}\n[What the person wrote that is no longer above ({} messages, oldest first, dates in UTC). Older ones may be shortened, none is missing. Re-read them before you ask for any clarification: the answer is probably there.\n{}]",
        words.len(),
        quoted.join("\n")
    )
}

/// Where the first notice starts in `text` (its leading newlines included), and its count.
fn notice_in(text: &str) -> Option<(usize, usize)> {
    for (tail, _) in text.match_indices(NOTICE_TAIL) {
        let before = &text[..tail];
        let head = before.trim_end_matches(|c: char| c.is_ascii_digit());
        if let (Ok(count), Some(open)) = (before[head.len()..].parse(), head.strip_suffix('[')) {
            return Some((open.trim_end_matches('\n').len(), count));
        }
    }
    None
}

/// The texts of one `user` message: the whole string, or each text block.
pub fn user_texts(m: &Value) -> Vec<&str> {
    if m["role"] != "user" {
        return Vec::new();
    }
    let texts: Vec<&str> = match &m["content"] {
        Value::String(s) => vec![s],
        Value::Array(blocks) => blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect(),
        _ => Vec::new(),
    };
    texts.into_iter().map(str::trim).filter(|t| !t.is_empty()).collect()
}

/// `wordsInHistory`: what the person said in a removed stretch when the server sent no record.
pub fn words_in_history(removed: &[Value]) -> Vec<PersonWord> {
    removed
        .iter()
        .flat_map(user_texts)
        .filter(|t| *t != MAX_TOKENS_RESUME_PROMPT && !MACHINE_TEXT_PREFIXES.iter().any(|p| t.starts_with(p)))
        .map(|text| PersonWord { at: None, text: text.to_string(), files: Vec::new() })
        .collect()
}

/// `wordsNotIn`: the words no kept message holds verbatim, one kept copy answering for one word.
pub fn words_not_in<'a>(words: &[PersonWord], kept: impl Iterator<Item = &'a Value>) -> Vec<PersonWord> {
    let mut present: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for text in kept.flat_map(user_texts) {
        *present.entry(text).or_default() += 1;
    }
    let mut out: Vec<PersonWord> = words
        .iter()
        .rev()
        .filter(|w| match present.get_mut(w.text.as_str()) {
            Some(left) if *left > 0 => {
                *left -= 1;
                false
            }
            _ => true,
        })
        .cloned()
        .collect();
    out.reverse();
    out
}

/// `withoutNotice`: the initial request without the notice of an earlier cut, and its count.
pub fn without_notice(head: &Value) -> (Value, usize) {
    let mut out = head.clone();
    let mut dropped = 0;
    match &head["content"] {
        Value::String(s) => {
            if let Some((at, count)) = notice_in(s) {
                out["content"] = json!(&s[..at]);
                dropped = count;
            }
        }
        Value::Array(blocks) => {
            let kept: Vec<Value> = blocks
                .iter()
                .filter(|b| match b["text"].as_str().filter(|_| b["type"] == "text").and_then(notice_in) {
                    Some((0, count)) => {
                        dropped += count;
                        false
                    }
                    _ => true,
                })
                .cloned()
                .collect();
            out["content"] = Value::Array(kept);
        }
        _ => {}
    }
    (out, dropped)
}

pub fn with_notice(head: &Value, dropped: usize, words: &[PersonWord], budget: usize) -> Value {
    let notice = dropped_notice(dropped, words, budget);
    let mut out = head.clone();
    match &head["content"] {
        Value::String(s) => out["content"] = json!(format!("{s}{notice}")),
        Value::Array(blocks) => {
            let mut b = blocks.clone();
            b.push(json!({"type":"text","text":notice}));
            out["content"] = Value::Array(b);
        }
        _ => {}
    }
    out
}
