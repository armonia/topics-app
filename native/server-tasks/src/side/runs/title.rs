//! A better title for a card born from dictated text (`server/services/task-title.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::text;
use crate::ports::{Completion, RunPorts};

/// Under this length the first line is the title, and stays.
pub const TITLE_ALREADY_GOOD: usize = 60;

const PROMPT: &str = "Da questa richiesta ricava un TITOLO breve per una card di lavoro: 3-7 parole, \
nella lingua della richiesta, che dica DI CHE COSA si tratta, non come comincia. \
Salta i preamboli («potremmo fare», «vorrei che», «sarebbe bello»): nomina la cosa. \
Niente virgolette, niente punto finale, niente prefissi tipo «Titolo:». \
Rispondi SOLO col titolo.\n\nRichiesta:\n";

/// `provider` is the runtime the caller resolved. `None`: leave the title as it is.
pub fn better_title(ports: &dyn RunPorts, provider: &str, title: &str, description: Option<&str>) -> Option<String> {
    let title = text::trim(title);
    let description = text::trim(description.unwrap_or(""));
    if title.is_empty() {
        return None;
    }
    if !title.ends_with('…') && text::len(title) <= TITLE_ALREADY_GOOD {
        return None;
    }
    if description.is_empty() || text::len(description) < text::len(title) {
        return None;
    }
    let answer = ports
        .complete(&Completion {
            provider: provider.into(),
            model: String::new(),
            prompt: format!("{PROMPT}{}", text::head(description, 1500)),
            reasoning_effort: None,
            purpose: "card-title",
            timeout_ms: None,
            isolated: false,
        })
        .ok()?;
    clean_title(ports, &answer)
}

static PREFIX: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new("(?i)^(?:titolo|title)[\\s\u{feff}]*[:\u{2014}-][\\s\u{feff}]*").ok());
static HEADING: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s*#{1,6}\s+").ok());
static BOLD: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\*\*([^\n\r\u{2028}\u{2029}]+?)\*\*").ok());
static CODE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"`([^`]+)`").ok());
static SENTENCE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[.!?]\s+\S").ok());

fn replace(re: &LazyLock<Option<Regex>>, s: &str, with: &str, all: bool) -> String {
    match re.as_ref() {
        Some(re) if all => re.replace_all(s, with).into_owned(),
        Some(re) => re.replace(s, with).into_owned(),
        None => s.into(),
    }
}

/// `/(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])/g`, by hand: no lookaround in `regex`.
fn strip_italics(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let joins = |c: Option<&char>| c.is_some_and(|c| *c == '*' || c.is_ascii_alphanumeric() || *c == '_');
    let line_end = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let opens = chars[i] == '*' && !joins(i.checked_sub(1).and_then(|p| chars.get(p))) && chars.get(i + 1).is_some_and(|c| !text::is_space(*c));
        if opens {
            let mut close = i + 2;
            let mut found = None;
            while close < chars.len() && !line_end(chars[close - 1]) {
                if chars[close] == '*' && !text::is_space(chars[close - 1]) && !joins(chars.get(close + 1)) {
                    found = Some(close);
                    break;
                }
                close += 1;
            }
            if let Some(close) = found {
                out.extend(&chars[i + 1..close]);
                i = close + 1;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// The model's answer reduced to a title, or `None` when it is not one.
pub fn clean_title(ports: &dyn RunPorts, raw: &str) -> Option<String> {
    clean_title_unless(&|s| ports.is_provider_error(s), raw)
}

/// `clean_title` for a caller with no run: it says what a provider's error looks like.
pub fn clean_title_unless(is_provider_error: &dyn Fn(&str) -> bool, raw: &str) -> Option<String> {
    let s = text::trim(raw);
    let first = s.split('\n').map(text::trim).find(|line| !line.is_empty())?;
    let mut s = replace(&PREFIX, first, "", false);
    let quote = |c: char| matches!(c, '"' | '\'' | '«' | '»' | '`');
    s = text::trim(s.trim_start_matches(quote).trim_end_matches(|c| quote(c) || c == '.')).to_string();
    if s.starts_with('{') {
        let object: Value = serde_json::from_str(&s).ok()?;
        let title = match &object["title"] {
            Value::Null => &object["titolo"],
            title => title,
        };
        s = title.as_str().map(text::trim).unwrap_or("").to_string();
        if s.is_empty() {
            return None;
        }
    }
    s = replace(&HEADING, &s, "", false);
    s = replace(&BOLD, &s, "$1", true);
    s = strip_italics(&s);
    s = replace(&CODE, &s, "$1", true);
    s = text::trim(&s.replace('`', "")).to_string();
    if s.is_empty() || is_provider_error(&s) {
        return None;
    }
    let length = text::len(&s);
    if !(8..=90).contains(&length) || SENTENCE.as_ref().is_some_and(|re| re.is_match(&s)) {
        return None;
    }
    Some(s)
}
