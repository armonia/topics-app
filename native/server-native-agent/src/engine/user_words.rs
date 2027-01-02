//! `compaction-user-words.ts`: what a cut leaves of the person's words.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_shared::shared::prompt_number::{is_person_prompt, MACHINE_TEXT_PREFIXES};

use super::text::{head_units, len16, trim};
use crate::api::{AgentMessage, ChatRole, Content};

#[path = "../../../turn-host/src/channel_words.rs"]
mod channel_words;
use channel_words::{is_channel_message, said_in};

/// Something the person wrote in this chat, with when. Who wrote a row is
/// recorded on the row (`person_words_of_rows`): the history sent to the model
/// carries only role and text, where a sub-agent's report and the person's
/// message look alike.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PersonWord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    pub text: String,
    /// The files named in the replies this message answers.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
}

/// Characters the quoted list may take, its numbers and dates included; the oldest give way first.
pub const PERSON_WORDS_BUDGET: usize = 24_000;
/// One message alone takes no more than this.
const PERSON_WORD_MAX: usize = 4_000;
/// A shortened message keeps at least this much; past that, the oldest are left out.
const PERSON_WORD_MIN: usize = 80;

/// The line the loop writes to continue a reply cut by the output cap: a `user` message nobody typed.
pub const MAX_TOKENS_RESUME_PROMPT: &str = "Output token limit hit. Resume directly, no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break the remaining work into smaller pieces.";

/// Files one message keeps next to its words.
const FILES_PER_WORD: usize = 3;
/// A path of something one looks at or listens to: in backticks or a link (spaces allowed), or bare.
static FILE_MENTION: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?i)`([^`\n]{1,300}\.(?:png|jpe?g|gif|webp|heic|svg|mp4|m4v|mov|webm|mp3|m4a|wav|pdf|html))`|\]\(<?([^)\n>]{1,300}\.(?:png|jpe?g|gif|webp|heic|svg|mp4|m4v|mov|webm|mp3|m4a|wav|pdf|html))>?\)|([^\s`"'()<>\[\]*|]{1,300}\.(?:png|jpe?g|gif|webp|heic|svg|mp4|m4v|mov|webm|mp3|m4a|wav|pdf|html))(?-u:\b)"#).ok()
});

/// How the notice of a cut opens, and the count it gives.
static NOTICE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"\n*\[([0-9]+) earlier messages of this conversation were removed").ok());

/// Where the notice starts in `text`, and its count.
fn notice_in(text: &str) -> Option<(usize, usize)> {
    let found = NOTICE.as_ref()?.captures(text)?;
    Some((found.get(0)?.start(), found[1].parse().ok()?))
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
    let size = len16(text);
    if size > PERSON_WORD_MIN + CUT.len() { PERSON_WORD_MIN + CUT.len() } else { size }
}

/// The texts, shortened oldest first until they weigh `room` together, the cut marks counted.
fn fitted(texts: &[String], room: usize) -> Vec<String> {
    let weigh = |text: &str, size: usize| size + if len16(text) > size { CUT.len() } else { 0 };
    let mut sizes: Vec<usize> = texts.iter().map(|t| len16(t).min(PERSON_WORD_MAX)).collect();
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
        .map(|(text, size)| if len16(text) > size { format!("{}{CUT}", head_units(text, size)) } else { text.clone() })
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
        if spent + len16(suffix) > budget / 4 {
            suffix.clear();
        } else {
            spent += len16(suffix);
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
    let frames: Vec<usize> = labels.iter().zip(&files).map(|(label, files)| len16(label) + len16(files) + 1).collect();
    let mut floors: Vec<usize> = frames.iter().zip(&texts).map(|(frame, text)| frame + floor_size(text)).collect();
    let over = floors.iter().sum::<usize>() > budget;
    // Only when even shortened they do not all fit, half the budget is the newest messages', whole.
    let mut used = 0;
    for ((floor, frame), text) in floors.iter_mut().zip(&frames).zip(&texts).rev().filter(|_| over) {
        let whole = frame + len16(text).min(PERSON_WORD_MAX) + if len16(text) > PERSON_WORD_MAX { CUT.len() } else { 0 };
        used += whole;
        if used > budget / 2 {
            break;
        }
        *floor = whole;
    }
    let (mut first, mut room) = (0, budget);
    if over {
        room = room.saturating_sub(len16(&omitted_line(words.len())) + 1);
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

/// The notice left on the initial request when turns have been cut away.
pub fn dropped_notice(n: usize, words: &[PersonWord], budget: usize) -> String {
    let base = format!(
        "\n\n[{n} earlier messages of this conversation were removed to fit the context window. \
         What came before is gone: ask again for anything you need from it.]"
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

/// The texts of one `user` message: the whole string, or each text block.
fn user_texts(m: &AgentMessage) -> Vec<&str> {
    if m.role != ChatRole::User {
        return Vec::new();
    }
    let texts: Vec<&str> = match &m.content {
        Content::Text(text) => vec![text],
        Content::Blocks(blocks) => blocks.iter().filter(|b| b.kind == "text").filter_map(|b| b.text.as_deref()).collect(),
    };
    texts.into_iter().map(trim).filter(|t| !t.is_empty()).collect()
}

/// What the person said inside `removed`, when no record of the rows exists:
/// every text of a `user` message that does not open like the machine's.
pub fn words_in_history(removed: &[AgentMessage]) -> Vec<PersonWord> {
    removed
        .iter()
        .flat_map(user_texts)
        .filter(|t| *t != MAX_TOKENS_RESUME_PROMPT && !MACHINE_TEXT_PREFIXES.iter().any(|p| t.starts_with(p)))
        .map(|text| PersonWord { at: None, text: text.to_string(), files: Vec::new() })
        .collect()
}

/// The words no kept message holds verbatim: one kept copy answers for one word, newest first.
pub fn words_not_in(words: &[PersonWord], kept: &[&AgentMessage]) -> Vec<PersonWord> {
    let mut present: HashMap<&str, usize> = HashMap::new();
    for text in kept.iter().flat_map(|m| user_texts(m)) {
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

/// The initial request without the notice of an earlier cut, and the count that notice gave.
pub fn without_notice(head: &AgentMessage) -> (AgentMessage, usize) {
    let mut dropped = 0;
    let content = match &head.content {
        Content::Text(text) => match notice_in(text) {
            Some((at, count)) => {
                dropped = count;
                Content::Text(text.get(..at).unwrap_or_default().to_string())
            }
            None => head.content.clone(),
        },
        Content::Blocks(blocks) => Content::Blocks(
            blocks
                .iter()
                .filter(|b| match b.text.as_deref().filter(|_| b.kind == "text").and_then(notice_in) {
                    Some((0, count)) => {
                        dropped += count;
                        false
                    }
                    _ => true,
                })
                .cloned()
                .collect(),
        ),
    };
    (AgentMessage { role: head.role, content }, dropped)
}

/// The characters the notices of earlier cuts already take on the initial request.
pub fn notice_chars(head: &AgentMessage) -> usize {
    let size = |m: &AgentMessage| len16(&user_texts(m).concat());
    size(head).saturating_sub(size(&without_notice(head).0))
}

/// The rows the person wrote, by the sender recorded on each (`isPersonPrompt`):
/// a sub-agent's report, a command's end, another chat's message, a job and a
/// hook's words are rows of the machine and take no place here. A row is
/// `{ role, content, blocks, timestamp }`.
pub fn person_words_of_rows<'a>(rows: impl IntoIterator<Item = (&'a str, &'a str, Option<&'a Value>, Option<&'a str>)>) -> Vec<PersonWord> {
    let mut out = Vec::new();
    // Named by the assistant since the person last wrote, latest mention last.
    let mut named: Vec<String> = Vec::new();
    for (role, content, blocks, at) in rows {
        let text = trim(content);
        if role == "assistant" {
            for found in FILE_MENTION.iter().flat_map(|r| r.captures_iter(text)) {
                let Some(path) = found.get(1).or_else(|| found.get(2)).or_else(|| found.get(3)) else { continue };
                named.retain(|n| n != path.as_str());
                named.push(path.as_str().to_string());
            }
            continue;
        }
        let marked = |test: &dyn Fn(&Value) -> bool| blocks.and_then(Value::as_array).is_some_and(|all| all.iter().any(test));
        // A channel relays a person's message as a dispatch, and a guest's steered one
        // carries its route: `byPerson` on the envelope says somebody typed it.
        // A row from before that mark is told by the channel's own envelope.
        let relayed =
            role == "user" && marked(&|b| b["kind"] == "dispatched-envelope" && (b["byPerson"] == true || is_channel_message(text)));
        let row = json!({ "role": role, "content": text, "blocks": blocks });
        if text.is_empty() || (!relayed && !is_person_prompt(&row, None).unwrap_or(false)) {
            continue;
        }
        // The one resume after our tool budget continues a turn: not typed either.
        if marked(&|b| b["kind"] == "tool-budget-resume" && b["byPerson"] != true) {
            continue;
        }
        let files = named.split_off(named.len().saturating_sub(FILES_PER_WORD));
        named.clear();
        out.push(PersonWord { at: at.filter(|a| !a.is_empty()).map(str::to_owned), text: text.to_string(), files });
    }
    out
}
