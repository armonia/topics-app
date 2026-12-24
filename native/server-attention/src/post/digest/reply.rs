//! `server/digest/reply.ts`: a short text reply against the numbers sent.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;

use super::items::option_label;
use super::state::DigestEntry;
use crate::post::js;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DigestAnswer {
    Option { n: String, option: String },
    No { n: String, reason: String },
    Note { n: String, text: String },
    Show { n: String },
}

impl DigestAnswer {
    pub fn n(&self) -> &str {
        match self {
            DigestAnswer::Option { n, .. } | DigestAnswer::No { n, .. } | DigestAnswer::Note { n, .. } | DigestAnswer::Show { n } => n,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ParsedReply {
    Ok { ok: bool, answers: Vec<DigestAnswer> },
    Refused { ok: bool, reason: String },
}

const YES: [&str; 10] = ["ok", "okay", "yes", "y", "sì", "si", "vai", "va bene", "tutto ok", "okay"]; // allow-italian: reply keywords
const BUT: [&str; 4] = ["but", "ma", "except", "tranne"]; // allow-italian: reply keywords

fn squash(s: &str) -> String {
    let lower = s.to_lowercase();
    js::trim(&js::collapse(lower.trim_end_matches(['!', '.']))).to_string()
}

/// `None`: not understood; `Some(true)`: "all the recommended ones".
fn opener(prefix: &str) -> Option<bool> {
    let words = squash(&prefix.replace([',', ';', ':'], " "));
    if words.is_empty() {
        return Some(false);
    }
    YES.iter()
        .any(|yes| words == *yes || words.strip_prefix(yes).and_then(|r| r.strip_prefix(' ')).is_some_and(|r| BUT.contains(&r)))
        .then_some(true)
}

/// The numbers `G.K` not glued to another digit or dot: (start, end, number).
fn numbers(body: &str) -> Vec<(usize, usize, String)> {
    let bytes = body.as_bytes();
    let glued = |i: usize| bytes.get(i).is_some_and(|b| b.is_ascii_digit() || *b == b'.');
    let digit = |i: usize| bytes.get(i).is_some_and(u8::is_ascii_digit);
    let mut found = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        if digit(at) && !(at > 0 && glued(at - 1)) {
            let dot = if digit(at + 1) { at + 2 } else { at + 1 };
            if bytes.get(dot) == Some(&b'.') && matches!(bytes.get(dot + 1), Some(b'1'..=b'9')) && !glued(dot + 2) {
                found.push((at, dot + 2, body[at..dot + 2].to_string()));
                at = dot + 2;
                continue;
            }
        }
        at += 1;
    }
    found
}

fn answer_for(entry: &DigestEntry, raw: &str) -> Result<DigestAnswer, String> {
    static NO: OnceLock<Option<Regex>> = OnceLock::new();
    let head = raw.trim_start_matches(|c| js::is_js_space(c) || ":=-".contains(c));
    let said = js::trim(head.trim_end_matches(|c| js::is_js_space(c) || ",;".contains(c)));
    let n = entry.n.clone();
    if said.is_empty() {
        return Ok(DigestAnswer::Show { n });
    }
    if YES.contains(&squash(said).as_str()) {
        return match entry.recommended.clone().filter(|r| !r.is_empty()) {
            Some(option) => Ok(DigestAnswer::Option { n, option }),
            None => Err(format!("{n} has no recommended answer: reply with an option number or \"no: reason\".")),
        };
    }
    let no = NO.get_or_init(|| Regex::new(r"(?i)^no(?-u:\b)[\s\x{feff}:,.\-]*((?s:.)*)$").ok());
    if let Some(found) = no.as_ref().and_then(|re| re.captures(said)) {
        let reason = js::trim(found.get(1).map_or("", |m| m.as_str())).to_string();
        return Ok(DigestAnswer::No { n, reason });
    }
    if said.bytes().all(|b| b.is_ascii_digit()) {
        let index: usize = said.parse().unwrap_or(usize::MAX);
        let option = index.checked_sub(1).and_then(|i| entry.options.get(i)).filter(|o| !o.is_empty());
        return match option {
            Some(option) => Ok(DigestAnswer::Option { n, option: option.clone() }),
            None => {
                // `String(Number(said))`.
                let shown = topics_server_core::js::number(said.parse::<f64>().unwrap_or(f64::INFINITY));
                let shown = if shown == "null" { "Infinity".into() } else { shown };
                let has = if entry.options.is_empty() { String::new() } else { format!(" (it has {})", entry.options.len()) };
                Err(format!("{n} has no option {shown}{has}."))
            }
        };
    }
    let word = said.to_lowercase();
    let hits: Vec<&String> = entry.options.iter().filter(|o| option_label(o).to_lowercase().contains(&word)).collect();
    match hits.as_slice() {
        [only] => Ok(DigestAnswer::Option { n, option: (*only).clone() }),
        [] => Ok(DigestAnswer::Note { n, text: said.to_string() }),
        many => Err(format!("\"{said}\" matches {} options of {n}: reply with the option number.", many.len())),
    }
}

pub fn parse_reply(text: &str, map: &[DigestEntry]) -> ParsedReply {
    let refused = |reason: String| ParsedReply::Refused { ok: false, reason };
    let body = js::trim(text);
    if body.is_empty() {
        return refused("The reply is empty.".into());
    }
    let by_n: HashMap<&str, &DigestEntry> = map.iter().map(|e| (e.n.as_str(), e)).collect();
    let matches = numbers(body);
    let prefix = matches.first().map_or(body, |m| &body[..m.0]);
    let Some(all) = opener(prefix) else {
        return refused(format!("Not understood: \"{}\". Reply \"ok\", or a number with ok, no, an option number or a word.", js::cut(body, 60)));
    };
    let mut answers = Vec::new();
    let mut errors = Vec::new();
    let mut seen = HashSet::new();
    for (i, (_, end_of_number, n)) in matches.iter().enumerate() {
        let Some(entry) = by_n.get(n.as_str()) else {
            errors.push(format!("There is no {n} in the last digest."));
            continue;
        };
        if !seen.insert(n.as_str()) {
            errors.push(format!("{n} is answered twice."));
            continue;
        }
        let end = matches.get(i + 1).map_or(body.len(), |m| m.0);
        match answer_for(entry, &body[*end_of_number..end]) {
            Ok(answer) => answers.push(answer),
            Err(error) => errors.push(error),
        }
    }
    if !errors.is_empty() {
        return refused(errors.join(" "));
    }
    if all {
        let mut every: Vec<DigestAnswer> = map
            .iter()
            .filter(|e| e.kind == "decision" && !seen.contains(e.n.as_str()))
            .filter_map(|e| e.recommended.clone().filter(|r| !r.is_empty()).map(|option| DigestAnswer::Option { n: e.n.clone(), option }))
            .collect();
        if every.is_empty() && answers.is_empty() {
            return refused("No decision in the last digest has a recommended answer.".into());
        }
        every.append(&mut answers);
        answers = every;
    }
    ParsedReply::Ok { ok: true, answers }
}
