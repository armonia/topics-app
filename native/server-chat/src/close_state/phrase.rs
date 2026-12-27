//! `shared/close-phrase.ts`: what a final message says about closing its chat.
//! The one reader of the words.

use std::sync::OnceLock;

use regex::{Captures, Regex};

use crate::external::util::{is_js_space, js_trim, utf16_len, utf16_prefix, JS_WS};

/// Used while the install has not written its own list (`finishedSessionPhrases`).
pub const DEFAULT_CLOSE_PHRASES: [&str; 2] = ["you can close this", "puoi chiuderla"]; // allow-italian: a phrase chats really end with

const KEEP_OPEN: [&str; 9] = [
    "non chiuderla", "non puoi chiuderla", "do not close", "don't close", "dont close", "can't close", "cannot close", "resta aperto:", "stays open:", // allow-italian: the opposite phrases chats write
];
const PENDING_CHOICE: [&str; 4] = ["da decidere", "ok / ok ma", "ok/ok ma", "to decide"]; // allow-italian: the choice block chats write
const CONDITIONS: [&str; 7] = ["se", "quando", "appena", "if", "when", "once", "unless"]; // allow-italian: words that make the phrase a promise
const QUOTES: [char; 8] = ['"', '\'', '«', '»', '“', '”', '‘', '’'];
/// The words that may stand around a reference without adding a second thing to wait for.
const CONNECTORS: &str = "a and card ci closed done for green in is it land landed lands main merge merged merges of on pr pull queue request task that the to until wait waiting waits \
aspetta aspetto atterra atterri attende attendo attesa che chiuda chiusa chiusura coda del della di e finché fino in l la merge on sia unione unita venga verde viene"; // allow-italian: the glue of a keep-open sentence

/// A pull request or a card a keep-open sentence names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TextRef {
    /// `repo` is `None` when only the number is written.
    Pr { repo: Option<String>, number: i64 },
    Card(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Said {
    /// A plain closing statement and nothing against it.
    Closable,
    /// It says not to close.
    KeepOpen,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reading {
    pub verdict: Option<Said>,
    /// The message ends by asking something, or leaves a choice block open.
    pub asks: bool,
    /// It asks something anywhere, code and links aside.
    pub questions: bool,
    /// With `KeepOpen`: the words after it, one line.
    pub reason: String,
    pub refs: Vec<TextRef>,
    /// The reason holds the references and nothing else.
    pub only_refs: bool,
}

/// One phrase per line or comma separated, lowercase.
pub fn parse_phrases(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("").split(['\n', ',']).map(|p| js_trim(p).to_lowercase()).filter(|p| !p.is_empty()).collect()
}

struct Patterns {
    fence: Regex,
    code: Regex,
    url: Regex,
    blanks: Regex,
    line_end: Regex,
    words: Regex,
    decision: Regex,
    nothing: Regex,
    choice: Regex,
    paragraph: Regex,
    quoted: Regex,
    subject: Regex,
    lead: Regex,
    pr_url: Regex,
    card_id: Regex,
    card_short: Regex,
    pr_number: Regex,
    tokens: Regex,
    waiting: Regex,
    link: Regex,
    markup: Regex,
}

/// `None` never happens: the patterns are constants, and the tests read them all.
fn patterns() -> Option<&'static Patterns> {
    static PATTERNS: OnceLock<Option<Patterns>> = OnceLock::new();
    let build = || -> Result<Patterns, regex::Error> {
        let not_space = JS_WS.replacen('[', "[^", 1);
        // `\b` and `\W` of JavaScript know ASCII only.
        let re = |pattern: &str| Regex::new(&pattern.replace("<ws>", JS_WS).replace("<nws>", &not_space).replace(r"\b", r"(?-u:\b)"));
        Ok(Patterns {
            fence: re(r"```(?s:.*?)(?:```|\z)")?,
            code: re(r"`[^`\n]*`")?,
            url: re(r"\bhttps?://<nws>+")?,
            blanks: re(r"[ \t]+")?,
            line_end: re(r" ?\n<ws>*")?,
            words: re(r"[^\p{L}']+")?,
            decision: re(r"(?im)^<ws>{0,3}(?:#{1,6}<ws>*|\*\*)?(?:da decidere|to decide)\b")?, // allow-italian: the choice block chats write
            nothing: re(r"(?i)^[^0-9A-Za-z_]*(?:niente|nulla|nessun|nothing|none)\b")?, // allow-italian: a choice block with nothing in it
            choice: re(r"(?i)\bok ?/ ?ok ma\b")?, // allow-italian: the choice block chats write
            paragraph: re(r"\n<ws>*\n")?,
            quoted: re(r#"«[^»]*»|“[^”]*”|"[^"\n]*""#)?,
            subject: re(r"(?i)^<ws>*(?:it|this|the (?:chat|session))\b")?,
            lead: re(r"^(?:[*_]|<ws>)*[:,;.]?(?:[*_]|<ws>)*")?,
            pr_url: re(r"(?i)https?://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([0-9]+)[^)\]\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]*")?,
            card_id: re(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")?,
            card_short: re(r"(?i)\b(?:card|task)<ws>+#?([0-9a-f]{8})\b")?,
            pr_number: re(r"(?i)\b(?:pr|pull request)<ws>*#?([0-9]+)\b|#([0-9]+)\b")?,
            tokens: re(r"[^\p{L}\p{N}]+")?,
            waiting: re(r"(?i)^(?:[*_]|<ws>)*(?:aspett[ao]|attend[eo]|in attesa di|(?:it )?waits for|(?:it is |it's |still )?waiting (?:for|on))<ws>+")?, // allow-italian: how a keep-open sentence starts
            link: re(r"\[([^\]]*)\]\([^)]*\)")?,
            markup: re(r"[*_]+")?,
        })
    };
    PATTERNS.get_or_init(|| build().map_err(|error| eprintln!("[close-state] patterns: {error}")).ok()).as_ref()
}

fn without_code(p: &Patterns, text: &str) -> String {
    p.code.replace_all(&p.fence.replace_all(text, "\n"), " ").into_owned()
}

/// Lowercase, no code, no URL, one space between words, one "\n" between lines.
fn normalize(p: &Patterns, text: &str) -> String {
    let text = without_code(p, &text.to_lowercase());
    let text = p.url.replace_all(&text, " ");
    let text = p.blanks.replace_all(&text, " ");
    js_trim(&p.line_end.replace_all(&text, "\n")).to_string()
}

/// [`normalize`], for the parity with Bun.
pub fn normalize_message(text: &str) -> String {
    patterns().map_or_else(String::new, |p| normalize(p, text))
}

fn is_markup(c: char) -> bool {
    matches!(c, '*' | '_')
}

/// Where a phrase starts and ends in `low`, quoted occurrences left out.
/// A phrase may wrap across a line.
fn spoken<'a>(low: &str, phrases: impl IntoIterator<Item = &'a str>) -> Vec<(usize, usize)> {
    let flat = low.replace('\n', " ");
    let mut found = Vec::new();
    for phrase in phrases.into_iter().filter(|p| !p.is_empty()) {
        let mut from = 0;
        while let Some(at) = flat.get(from..).and_then(|rest| rest.find(phrase)).map(|i| from + i) {
            from = at + flat[at..].chars().next().map_or(1, char::len_utf8);
            if !low[..at].trim_end_matches(is_markup).ends_with(QUOTES) {
                found.push((at, at + phrase.len()));
            }
        }
    }
    found
}

fn states_closing(p: &Patterns, low: &str, phrases: &[String]) -> bool {
    spoken(low, phrases.iter().map(String::as_str)).into_iter().any(|(at, end)| {
        let opening = low[..at].rfind(['.', '!', '?', '\n']).map_or(0, |i| i + 1);
        // A promise, not an end.
        if p.words.split(&low[opening..at]).any(|w| CONDITIONS.contains(&w)) {
            return false;
        }
        let after = low[end..].trim_start_matches(is_markup);
        after.is_empty() || after.starts_with(['.', '!', '\n'])
    })
}

/// The last paragraph asks something, quotes aside, or a decision block is open.
fn ends_asking(p: &Patterns, text: &str) -> bool {
    let prose = without_code(p, text);
    let decides = p.decision.find_iter(&prose).any(|m| !p.nothing.is_match(&prose[m.end()..]));
    if decides || p.choice.is_match(&prose) {
        return true;
    }
    let plain = p.url.replace_all(&prose, " ");
    let last = p.paragraph.split(&plain).map(js_trim).filter(|part| !part.is_empty()).last().unwrap_or("");
    p.quoted.replace_all(last, " ").contains('?')
}

/// `source.slice(units)`, in UTF-16 units.
fn after_units(source: &str, units: usize) -> &str {
    let mut seen = 0;
    source.char_indices().find(|(_, c)| {
        let here = seen >= units;
        seen += c.len_utf16();
        here
    }).map_or("", |(at, _)| &source[at..])
}

/// Up to the end of the line, or to a period that ends the sentence (not the one inside a URL).
fn first_sentence(text: &str) -> &str {
    let mut chars = text.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        let ends = c == '\n' || (matches!(c, '.' | '!') && chars.peek().is_none_or(|(_, next)| is_js_space(*next)));
        if ends {
            return &text[..at];
        }
    }
    text
}

fn read_keep_open(p: &Patterns, text: &str) -> (String, Vec<TextRef>, bool) {
    let source = without_code(p, text);
    let low = source.to_lowercase();
    let Some((_, end)) = spoken(&low, KEEP_OPEN).into_iter().max_by_key(|(at, _)| *at) else { return Default::default() };
    let rest = p.subject.replace(after_units(&source, utf16_len(&low[..end])), "").into_owned();
    let rest = p.lead.replace(&rest, "").into_owned();
    let sentence = js_trim(first_sentence(&rest));

    let number = |digits: &str| digits.parse::<i64>().unwrap_or(i64::MAX);
    let mut refs: Vec<TextRef> = Vec::new();
    let left = p.pr_url.replace_all(sentence, |c: &Captures| {
        refs.push(TextRef::Pr { repo: Some(c[1].to_string()), number: number(&c[2]) });
        " "
    });
    let left = p.card_id.replace_all(&left, |c: &Captures| {
        refs.push(TextRef::Card(c[0].to_lowercase()));
        " "
    });
    let left = p.card_short.replace_all(&left, |c: &Captures| {
        refs.push(TextRef::Card(c[1].to_lowercase()));
        " "
    });
    let left = p.pr_number.replace_all(&left, |c: &Captures| {
        let n = number(c.get(1).or_else(|| c.get(2)).map_or("", |m| m.as_str()));
        // `[PR #12](https://github.com/o/r/pull/12)` names one pull request, not two.
        if !refs.iter().any(|r| matches!(r, TextRef::Pr { number, .. } if *number == n)) {
            refs.push(TextRef::Pr { repo: None, number: n });
        }
        " "
    });
    let left = left.to_lowercase();
    let only = !refs.is_empty() && p.tokens.split(&left).filter(|w| !w.is_empty()).all(|w| CONNECTORS.split(' ').any(|c| c == w));
    // The row that shows it already says "waiting for".
    let reason = p.waiting.replace(sentence, "");
    let reason = p.link.replace_all(&reason, "$1");
    let reason = p.markup.replace_all(&reason, "");
    let reason = reason.split(is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let reason = if utf16_len(&reason) > 160 { format!("{}…", utf16_prefix(&reason, 159)) } else { reason };
    (reason, refs, only)
}

/// What the text says about closing the chat.
pub fn read_close_phrase(text: &str, phrases: &[String]) -> Reading {
    let (false, Some(p)) = (js_trim(text).is_empty(), patterns()) else { return Reading::default() };
    let low = normalize(p, text);
    let asks = ends_asking(p, text);
    let questions = asks || low.contains('?');
    if !spoken(&low, KEEP_OPEN).is_empty() {
        let (reason, refs, only_refs) = read_keep_open(p, text);
        return Reading { verdict: Some(Said::KeepOpen), asks, questions, reason, refs, only_refs };
    }
    let against = KEEP_OPEN.iter().chain(&PENDING_CHOICE).any(|v| low.contains(v)) || low.contains('?');
    let verdict = (!against && states_closing(p, &low, phrases)).then_some(Said::Closable);
    Reading { verdict, asks, questions, ..Reading::default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(text: &str) -> Reading {
        read_close_phrase(text, &DEFAULT_CLOSE_PHRASES.map(String::from))
    }

    #[test]
    fn a_closing_statement_counts_only_when_it_ends_its_sentence() {
        for yes in ["All delivered: you can close this.", "Done. **You can close this**", "you can\nclose this!"] {
            assert_eq!(read(yes).verdict, Some(Said::Closable), "{yes}");
        }
        for no in ["If the goal is v2, you can close this.", "He said \"you can close this\".", "You can close this once merged", "You can close this. Or not?", "`you can close this`", ""] {
            assert_eq!(read(no).verdict, None, "{no}");
        }
    }

    #[test]
    fn a_keep_open_sentence_names_what_it_waits_for() {
        let said = read("Don't close it: waiting for [PR #12](https://github.com/acme/w/pull/12) to merge.");
        assert_eq!((said.verdict, said.only_refs), (Some(Said::KeepOpen), true));
        assert_eq!(said.refs, [TextRef::Pr { repo: Some("acme/w".into()), number: 12 }]);
        assert_eq!(said.reason, "PR #12 to merge");
        let two = read("Do not close: #7 and the client's answer.");
        assert_eq!((two.refs, two.only_refs), (vec![TextRef::Pr { repo: None, number: 7 }], false));
    }

    #[test]
    fn a_message_asks_when_it_ends_by_asking_or_leaves_a_choice() {
        assert!(read("Two ways.\n\nWhich one?").asks);
        assert!(read("## To decide\nA or B").asks);
        assert!(!read("## To decide: nothing\nAll set.").asks);
        let earlier = read("Why? Because.\n\nDone.");
        assert_eq!((earlier.asks, earlier.questions), (false, true));
        assert!(!read("See https://a.test/?q=1").questions);
    }
}
