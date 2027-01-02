//! What a cut leaves of the person's words (port of `compaction-user-words.ts`).

use serde_json::{json, Value};

use crate::compaction::{head_units, units};

#[path = "channel_words.rs"]
mod channel_words;
use channel_words::said_in;

fn trim(text: &str) -> &str {
    text.trim()
}

/// Characters the quoted list may take, its numbers and dates included; the oldest give way first.
pub const PERSON_WORDS_BUDGET: usize = 24_000;
/// One message alone takes no more than this.
const PERSON_WORD_MAX: usize = 4_000;
/// A shortened message keeps at least this much; past that, the oldest are left out.
const PERSON_WORD_MIN: usize = 80;
/// The line the loop writes to continue a reply cut by the output cap: a `user` message nobody typed.
pub const MAX_TOKENS_RESUME_PROMPT: &str = "Output token limit hit. Resume directly, no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break the remaining work into smaller pieces.";
/// What a turn whose connection dropped halfway through an answer tells the model.
pub const DROPPED_RESUME_PROMPT: &str = "The connection dropped while you were writing. Everything you wrote before this message has already reached the reader: continue from its very next character, even in the middle of a word, without repeating any of it, with no apology and no recap. A tool call you were writing did not run: make it again if it is still needed.";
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

/// The words as they are quoted. Quoting them again changes nothing: a caller
/// that weighs many cuts does this once.
pub fn said_words(words: &[PersonWord]) -> Vec<PersonWord> {
    words.iter().map(|w| PersonWord { text: said_in(&w.text), ..w.clone() }).collect()
}

/// `2026-12-25T18:03:09.000Z` -> `2026-12-25 18:03`.
fn stamp(at: &str) -> String {
    head_units(at, 16).replacen('T', " ", 1)
}

/// What marks a shortened message.
const CUT: &str = "...";
/// A continuation line is set in, so that none of them reads as a numbered entry of its own.
const INDENT: &str = "\n   ";

fn omitted_line(n: usize) -> String {
    format!("[{n} older messages omitted]")
}

/// The least a text can weigh: shortened to the minimum, unless that saves nothing.
fn floor_size(text: &str) -> usize {
    let size = units(text);
    if size > PERSON_WORD_MIN + CUT.len() { PERSON_WORD_MIN + CUT.len() } else { size }
}

/// The texts, shortened oldest first until they weigh `room` together, the cut marks counted.
fn fitted(texts: &[String], room: usize) -> Vec<String> {
    let weigh = |text: &str, size: usize| size + if units(text) > size { CUT.len() } else { 0 };
    let mut sizes: Vec<usize> = texts.iter().map(|t| units(t).min(PERSON_WORD_MAX)).collect();
    let mut total: usize = texts.iter().zip(&sizes).map(|(t, s)| weigh(t, *s)).sum();
    for (text, size) in texts.iter().zip(sizes.iter_mut()) {
        if total <= room {
            break;
        }
        let before = weigh(text, *size);
        if before <= floor_size(text) {
            continue;
        }
        *size = (*size).min(before.saturating_sub(total - room + CUT.len())).max(PERSON_WORD_MIN);
        total -= before - weigh(text, *size);
    }
    texts
        .iter()
        .zip(sizes)
        .map(|(text, size)| if units(text) > size { format!("{}{CUT}", head_units(text, size)) } else { text.clone() })
        .collect()
}

/// The numbered list of the words, within `budget`: the newest stay, a line counts the ones left out.
fn quoted_list(words: &[PersonWord], budget: usize) -> String {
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
    let labels: Vec<String> = words
        .iter()
        .enumerate()
        .map(|(i, w)| match w.at.as_deref().filter(|a| !a.is_empty()) {
            Some(at) => format!("{}. [{}] ", i + 1, stamp(at)),
            None => format!("{}. ", i + 1),
        })
        .collect();
    let texts: Vec<String> = said_words(words).iter().map(|w| w.text.replace('\n', INDENT)).collect();
    // Each entry costs its label, its files and a newline, whatever is left of its text.
    let frames: Vec<usize> = labels.iter().zip(&files).map(|(label, files)| units(label) + units(files) + 1).collect();
    let mut floors: Vec<usize> = frames.iter().zip(&texts).map(|(frame, text)| frame + floor_size(text)).collect();
    let over = floors.iter().sum::<usize>() > budget;
    // Only when even shortened they do not all fit, half the budget is the newest messages', whole.
    let mut used = 0;
    for ((floor, frame), text) in floors.iter_mut().zip(&frames).zip(&texts).rev().filter(|_| over) {
        let whole = frame + units(text).min(PERSON_WORD_MAX) + if units(text) > PERSON_WORD_MAX { CUT.len() } else { 0 };
        used += whole;
        if used > budget / 2 {
            break;
        }
        *floor = whole;
    }
    let (mut first, mut room) = (0, budget);
    if over {
        room = room.saturating_sub(units(&omitted_line(words.len())) + 1);
        first = words.len();
        let mut used = 0;
        for floor in floors.iter().rev() {
            if used + floor > room {
                break;
            }
            used += floor;
            first -= 1;
        }
    }
    // Oldest first: the floors fit `room`, so the cutting stops before it reaches the newest half.
    let kept = fitted(texts.get(first..).unwrap_or_default(), room.saturating_sub(frames.iter().skip(first).sum()));
    let mut lines: Vec<String> = kept
        .iter()
        .zip(labels.iter().zip(&files).skip(first))
        .map(|(text, (label, files))| format!("{label}{text}{files}"))
        .collect();
    if first > 0 {
        lines.insert(0, omitted_line(first));
    }
    lines.join("\n")
}

/// `droppedNotice`.
pub fn dropped_notice(n: usize, words: &[PersonWord], budget: usize) -> String {
    let base = format!(
        "\n\n[{n}{NOTICE_TAIL} to fit the context window. What came before is gone: ask again for anything you need from it.]"
    );
    if words.is_empty() {
        return base;
    }
    format!(
        "{base}\n[What the person wrote that is no longer above ({} messages, oldest first, dates in UTC). Older ones may be shortened or omitted. Re-read them before you ask for any clarification: the answer is probably there.\n{}]",
        words.len(),
        quoted_list(words, budget)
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
        .filter(|t| ![MAX_TOKENS_RESUME_PROMPT, DROPPED_RESUME_PROMPT].contains(t) && !MACHINE_TEXT_PREFIXES.iter().any(|p| t.starts_with(p)))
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
