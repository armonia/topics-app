//! `shared/close-phrase.ts`: what a final message says about closing its chat.

use std::collections::HashSet;

use regex::{Captures, Regex};
use topics_server_chat::external::finished_session_archive::normalize_message;

pub(crate) const DEFAULT_PHRASES: [&str; 2] = ["you can close this", "puoi chiuderla"]; // allow-italian: a phrase chats really end with
const KEEP_OPEN: [&str; 9] = ["non chiuderla", "non puoi chiuderla", "do not close", "don't close", "dont close", "can't close", "cannot close", "resta aperto:", "stays open:"]; // allow-italian: the opposite phrases chats write
const PENDING_CHOICE: [&str; 4] = ["da decidere", "ok / ok ma", "ok/ok ma", "to decide"]; // allow-italian: the choice block chats write
const CONDITIONS: [&str; 7] = ["se", "quando", "appena", "if", "when", "once", "unless"]; // allow-italian: words that make the phrase a promise
const QUOTES: [char; 8] = ['"', '\'', '«', '»', '“', '”', '‘', '’'];
const ENDERS: [char; 3] = ['.', '!', '\n'];
/// The words that may stand around a reference without adding a second thing to wait for.
const CONNECTORS: &str = "a and card ci closed done for green in is it land landed lands main merge merged merges of on pr pull queue request task that the to until wait waiting waits aspetta aspetto atterra atterri attende attendo attesa che chiuda chiusa chiusura coda del della di e finché fino in l la merge on sia unione unita venga verde viene"; // allow-italian: the glue of a keep-open sentence

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Said {
    Closable,
    KeepOpen,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Ref {
    Pr { repo: Option<String>, number: i64 },
    Card(String),
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Reading {
    pub verdict: Option<Said>,
    /// Ends by asking, or leaves a choice block open.
    pub asks: bool,
    /// Asks something anywhere, code and links aside.
    pub questions: bool,
    pub reason: String,
    pub refs: Vec<Ref>,
    /// The reason holds the references and nothing else.
    pub only_refs: bool,
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

fn markup(c: char) -> bool {
    c == '*' || c == '_'
}

fn without_code(text: &str) -> String {
    let fenced = re(r"```(?s:.*?)(?:```|\z)").replace_all(text, "\n");
    re(r"`[^`\n]*`").replace_all(&fenced, " ").into_owned()
}

/// Where each phrase is said, quoted occurrences left out. It may wrap across a line.
fn spoken(low: &str, phrases: &[&str]) -> Vec<(usize, usize)> {
    let flat = low.replace('\n', " ");
    let mut out = Vec::new();
    for phrase in phrases.iter().filter(|p| !p.is_empty()) {
        let mut from = 0;
        while let Some(found) = flat.get(from..).and_then(|rest| rest.find(phrase)) {
            let at = from + found;
            from = at + flat[at..].chars().next().map_or(1, char::len_utf8);
            if low[..at].trim_end_matches(markup).chars().next_back().is_some_and(|c| QUOTES.contains(&c)) {
                continue;
            }
            out.push((at, at + phrase.len()));
        }
    }
    out
}

fn states_closing(low: &str, phrases: &[&str]) -> bool {
    let words = re(r"[^\p{L}']+");
    spoken(low, phrases).into_iter().any(|(at, end)| {
        let opening = low[..at].rfind(['.', '!', '?', '\n']).map_or(0, |i| i + 1);
        // A condition in the same sentence: a promise, not an end.
        if words.split(&low[opening..at]).any(|w| CONDITIONS.contains(&w)) {
            return false;
        }
        low.get(end..).is_some_and(|rest| rest.trim_start_matches(markup).chars().next().is_none_or(|c| ENDERS.contains(&c)))
    })
}

/// The heading of a decision block that does not say there is nothing to decide.
fn decision_block(prose: &str) -> bool {
    let heading = re(r"(?im)^\s{0,3}(?:#{1,6}\s*|\*\*)?(?:da decidere|to decide)\b"); // allow-italian: the choice block chats write
    let nothing = re(r"(?i)^\W*(?:niente|nulla|nessun|nothing|none)\b"); // allow-italian: the words that turn a choice into none
    let found = heading.find_iter(prose).any(|m| !nothing.is_match(&prose[m.end()..]));
    found || re(r"(?i)\bok ?/ ?ok ma\b").is_match(prose) // allow-italian: the choice block chats write
}

fn ends_asking(text: &str) -> bool {
    let prose = without_code(text);
    if decision_block(&prose) {
        return true;
    }
    let linkless = re(r"\bhttps?://\S+").replace_all(&prose, " ");
    let last = re(r"\n\s*\n").split(&linkless).map(str::trim).filter(|p| !p.is_empty()).last().unwrap_or("").to_string();
    re(r#"«[^»]*»|“[^”]*”|"[^"\n]*""#).replace_all(&last, " ").contains('?')
}

fn keep_open(text: &str, out: &mut Reading) {
    let source = without_code(text);
    let low = source.to_lowercase();
    let Some((_, end)) = spoken(&low, &KEEP_OPEN).into_iter().max_by_key(|s| s.0) else { return };
    // Lowercasing can move offsets in a few alphabets: then the lowercase text is read.
    let after = if low.len() == source.len() { source.get(end..) } else { None }.or_else(|| low.get(end..)).unwrap_or("");
    let rest = re(r"(?i)^\s*(?:it|this|the (?:chat|session))\b").replace(after, "");
    let rest = re(r"^[*_\s]*[:,;.]?[*_\s]*").replace(&rest, "").into_owned();
    // One sentence: up to a period that ends it, or the end of the line.
    let sentence_end = re(r"\n|[.!](?:\s|$)").find(&rest).map_or(rest.len(), |m| m.start());
    let sentence = rest[..sentence_end].trim();
    let mut refs: Vec<Ref> = Vec::new();
    let pr_url = re(r"(?i)https?://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)[^\s)\]]*");
    let left = pr_url.replace_all(sentence, |c: &Captures| {
        refs.push(Ref::Pr { repo: Some(c[1].to_string()), number: c[2].parse().unwrap_or(0) });
        " "
    });
    let card = re(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b");
    let left = card.replace_all(&left, |c: &Captures| {
        refs.push(Ref::Card(c[0].to_lowercase()));
        " "
    });
    let short = re(r"(?i)\b(?:card|task)\s+#?([0-9a-f]{8})\b");
    let left = short.replace_all(&left, |c: &Captures| {
        refs.push(Ref::Card(c[1].to_lowercase()));
        " "
    });
    let number = re(r"(?i)\b(?:pr|pull request)\s*#?(\d+)\b|#(\d+)\b");
    let left = number.replace_all(&left, |c: &Captures| {
        let n: i64 = c.get(1).or_else(|| c.get(2)).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
        // A link and its label name one pull request, not two.
        if !refs.iter().any(|r| matches!(r, Ref::Pr { number, .. } if *number == n)) {
            refs.push(Ref::Pr { repo: None, number: n });
        }
        " "
    });
    let connectors: HashSet<&str> = CONNECTORS.split(' ').collect();
    out.only_refs = !refs.is_empty()
        && re(r"[^\p{L}\p{N}]+").split(&left.to_lowercase()).filter(|w| !w.is_empty()).all(|w| connectors.contains(w));
    let waiting = re(r"(?i)^[*_\s]*(?:aspett[ao]|attend[eo]|in attesa di|(?:it )?waits for|(?:it is |it's |still )?waiting (?:for|on))\s+"); // allow-italian: how a keep-open sentence starts
    let reason = waiting.replace(sentence, "");
    let reason = re(r"\[([^\]]*)\]\([^)]*\)").replace_all(&reason, "$1");
    let reason = re(r"[*_]+").replace_all(&reason, "");
    let reason = re(r"\s+").replace_all(&reason, " ").trim().to_string();
    out.reason = if reason.chars().count() > 160 { format!("{}…", reason.chars().take(159).collect::<String>()) } else { reason };
    out.refs = refs;
}

/// What the text says about closing the chat.
pub(crate) fn read(text: &str, phrases: &[String]) -> Reading {
    let mut out = Reading::default();
    if text.trim().is_empty() {
        return out;
    }
    let low = normalize_message(text);
    out.asks = ends_asking(text);
    out.questions = out.asks || low.contains('?');
    if !spoken(&low, &KEEP_OPEN).is_empty() {
        out.verdict = Some(Said::KeepOpen);
        keep_open(text, &mut out);
        return out;
    }
    let against = KEEP_OPEN.iter().chain(&PENDING_CHOICE).any(|v| low.contains(v)) || low.contains('?');
    let phrases: Vec<&str> = phrases.iter().map(String::as_str).collect();
    if !against && states_closing(&low, &phrases) {
        out.verdict = Some(Said::Closable);
    }
    out
}
