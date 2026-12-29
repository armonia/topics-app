//! `compaction-user-words.ts`: what a cut leaves of the person's words.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_shared::shared::prompt_number::{is_person_prompt, MACHINE_TEXT_PREFIXES};

use super::text::{head_units, len16, trim};
use crate::api::{AgentMessage, ChatRole, Content};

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

/// Characters all the quoted words may take together; the oldest give way first.
pub const PERSON_WORDS_BUDGET: usize = 24_000;
/// One message alone takes no more than this.
const PERSON_WORD_MAX: usize = 4_000;
/// A shortened message keeps at least this much: it is never left out.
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
    let body = trim(text.get(envelope.end()..end).unwrap_or_default());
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
        Some((quoted, body)) => (format!(" [in reply to: {}]", head_units(quoted, QUOTED_MAX)), trim(body)),
        None => (String::new(), message.body),
    };
    if !body.is_empty() {
        said.push(body);
    }
    let name = message.sender.rsplit_once(" (").map_or(message.sender, |(name, _)| if name.is_empty() { message.sender } else { name });
    let who = if message.owner { String::new() } else { format!("{name}: ") };
    let files = if attached.is_empty() { String::new() } else { format!(" [attached: {}]", attached.join(", ")) };
    trim(&format!("{who}{}{quoted}{files}", said.join("\n"))).to_string()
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
    let mut sizes: Vec<usize> = said.iter().map(|t| len16(t).min(PERSON_WORD_MAX)).collect();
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
        .map(|(text, size)| if len16(&text) > size { format!("{}...", head_units(&text, size)) } else { text })
        .collect()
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
    let quoted = words
        .iter()
        .zip(fitted(words, budget.saturating_sub(spent)))
        .zip(files)
        .enumerate()
        .map(|(i, ((w, text), files))| match w.at.as_deref().filter(|a| !a.is_empty()) {
            Some(at) => format!("{}. [{}] {text}{files}", i + 1, stamp(at)),
            None => format!("{}. {text}{files}", i + 1),
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "{base}\n[What the person wrote that is no longer above ({} messages, oldest first, dates in UTC). \
         Older ones may be shortened, none is missing. \
         Re-read them before you ask for any clarification: the answer is probably there.\n{quoted}]",
        words.len()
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
            role == "user" && marked(&|b| b["kind"] == "dispatched-envelope" && (b["byPerson"] == true || channel_message(text).is_some()));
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
