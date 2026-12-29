//! `server/services/visual-proof-ask.ts`: a card that asks for a proof by
//! pictures. Who reads it (overflow, Mac bridge, cloud launch, landing gate)
//! reads it here.

use std::sync::LazyLock;

use regex::Regex;

/// Words that make a nearby before/after a pair of pictures: without one it may be two timings or two counts.
const IMAGE_WORD: &str = r"\b(?:screen ?shots?|screens?|photos?|pictures?|images?|visual(?:ly)?|visiv[aeio]|videos?|captures?|cattur[ae]|side[- ]by[- ]side|affianc(?:a|are|at[aeio])|foto|immagin[ei]|schermat[ae]|(?:375|390|1440)(?:px)?)\b"; // allow-italian: the words a card is written with
const BEFORE_AFTER: &str = r"\b(?:prima\s*(?:/|e)\s*(?:il\s+)?dopo|before\s*(?:/|and)\s*after)\b"; // allow-italian: the words a card is written with
/// Pictures to be compared: «immagini di confronto», "comparison screenshots".
const COMPARISON: &str = r"\b(?:screen ?shots?|screens?|photos?|pictures?|images?|foto|immagin[ei]|schermat[ae])\s+(?:di\s+|per\s+il\s+)?confronto\b|\bconfronto\s+visivo\b|\b(?:comparison|side[- ]by[- ]side)\s+(?:screen ?shots?|photos?|pictures?|images?)\b"; // allow-italian: the words a card is written with
const BEFORE_OR_PRIMA: &str = r"\b(?:foto|immagini|screens?)\s+(?:prima|before)\b"; // allow-italian: the words a card is written with
/// How far on the same line an image word may sit from the before/after it explains.
const NEAR: &str = r"[^\n]{0,40}?";
/// `\s` as JavaScript reads it.
const SPACE: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

/// A pattern written for JavaScript with the `i` flag and no `u`: ASCII letters
/// fold and bound words, `\s` and the negated classes read whole characters.
fn compile(parts: &[String]) -> Regex {
    let source = parts.join("|").replace(r"\s", &format!("(?u:[{SPACE}])")).replace(r"[^\n]", r"(?u:[^\n])");
    Regex::new(&format!("(?i-u){source}")).expect("a fixed pattern")
}

static VISUAL_PROOF_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    compile(&[
        r"\bscreen ?shots?\b|visual[- ]proof|prova visiva".to_string(), // allow-italian: the words a card is written with
        COMPARISON.to_string(),
        format!("{IMAGE_WORD}{NEAR}{BEFORE_AFTER}"),
        format!("{BEFORE_AFTER}{NEAR}{IMAGE_WORD}"),
        // `.` without the `s` flag: no line terminator.
        r"\b(?:a|at)\s+1440\b(?u:[^\n\r\x{2028}\x{2029}]){0,20}\b375\b".to_string(),
        BEFORE_OR_PRIMA.to_string(),
    ])
});

/// What one screenshot of a public page cannot give: two states, two widths, a
/// page that exists only on a branch or on a local server, a video.
static BEYOND_ONE_SHOT: LazyLock<Regex> = LazyLock::new(|| {
    compile(&[
        COMPARISON.to_string(),
        r"\bconfront\w*|\bcompar\w*".to_string(), // allow-italian: the words a card is written with
        BEFORE_AFTER.to_string(),
        BEFORE_OR_PRIMA.to_string(),
        r"\b(?:375|390|768)(?:px)?\b[^\n]{0,30}\b1440(?:px)?\b|\b1440(?:px)?\b[^\n]{0,30}\b(?:375|390|768)(?:px)?\b".to_string(),
        r"\b(?:ramo|branch|worktree|localhost|preview|anteprima)\b".to_string(), // allow-italian: the words a card is written with
        r"\bvideos?\b".to_string(),
    ])
});

// Not through `compile`: `\s` sits inside a class here.
static HTTPS_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r#"\bhttps://[^{SPACE}`'"<>)\]]+"#)).expect("a fixed pattern"));

/// A character past U+FFFF counts two, as in a JavaScript repetition `{0,40}`.
fn widened(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c > '\u{ffff}' {
            out.push_str("\u{fffd}\u{fffd}");
        } else {
            out.push(c);
        }
    }
    out
}

/// Title, description and bar as the two readers below take them.
pub fn all_text(text: Option<&str>, description: Option<&str>, bar: Option<&str>) -> String {
    format!("{}\n{}\n{}", text.unwrap_or_default(), description.unwrap_or_default(), bar.unwrap_or_default())
}

/// Whether the card's title, description or bar ask for a proof by pictures.
pub fn asks_visual_proof(all: &str) -> bool {
    VISUAL_PROOF_TEXT.is_match(&widened(all))
}

/// Whether the bridge's one action (a single shot of a public https URL) gives
/// the proof the card asks for. No URL named means the page is probably only on
/// the branch. `is_public` parses a URL and judges its host; unreadable = false.
pub fn one_shot_covers(all: &str, is_public: impl Fn(&str) -> bool) -> bool {
    if BEYOND_ONE_SHOT.is_match(&widened(all)) {
        return false;
    }
    HTTPS_URL.find_iter(all).any(|m| is_public(m.as_str()))
}

#[cfg(test)]
#[path = "visual_proof_ask_tests.rs"]
mod tests;
