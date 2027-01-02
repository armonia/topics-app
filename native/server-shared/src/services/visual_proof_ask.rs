//! A card that asks for a proof by pictures (`server/services/visual-proof-ask.ts`):
//! every reader of that question (overflow, Mac bridge, cloud launch, landing)
//! asks it here.

use std::sync::LazyLock;

use regex::Regex;

/// JavaScript's `\s`.
const SPACE: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

/// Words that make a nearby before/after a pair of pictures.
const IMAGE_WORD: &str = r"\b(?:screen ?shots?|screens?|photos?|pictures?|images?|visual(?:ly)?|visiv[aeio]|videos?|captures?|cattur[ae]|side[- ]by[- ]side|affianc(?:a|are|at[aeio])|foto|immagin[ei]|schermat[ae]|(?:375|390|1440)(?:px)?)\b"; // allow-italian: the words a card is written with
const BEFORE_AFTER: &str = r"\b(?:prima\s*(?:/|e)\s*(?:il\s+)?dopo|before\s*(?:/|and)\s*after)\b"; // allow-italian: the words a card is written with
/// Pictures to be compared.
const COMPARISON: &str = r"\b(?:screen ?shots?|screens?|photos?|pictures?|images?|foto|immagin[ei]|schermat[ae])\s+(?:di\s+|per\s+il\s+)?confronto\b|\bconfronto\s+visivo\b|\b(?:comparison|side[- ]by[- ]side)\s+(?:screen ?shots?|photos?|pictures?|images?)\b"; // allow-italian: the words a card is written with
/// How far on the same line an image word may sit from the before/after it explains.
const NEAR: &str = r"[^\n]{0,40}?";
const PHOTO_BEFORE: &str = r"\b(?:foto|immagini|screens?)\s+(?:prima|before)\b"; // allow-italian: the words a card is written with

/// A pattern written for JavaScript: ASCII letters fold and bound words, `\s`
/// and the negated classes read whole characters.
fn pattern(parts: &[String]) -> Regex {
    let source = parts.join("|").replace(r"\s", &format!("(?u:[{SPACE}])")).replace(r"[^\n]", r"(?u:[^\n])");
    #[allow(clippy::expect_used)]
    Regex::new(&format!("(?i-u){source}")).expect("a fixed pattern")
}

static VISUAL_PROOF_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&[
        r"\bscreen ?shots?\b|visual[- ]proof|prova visiva".into(), // allow-italian: the words a card is written with
        COMPARISON.into(),
        format!("{IMAGE_WORD}{NEAR}{BEFORE_AFTER}"),
        format!("{BEFORE_AFTER}{NEAR}{IMAGE_WORD}"),
        r"\b(?:a|at)\s+1440\b(?u:[^\n\r\x{2028}\x{2029}]){0,20}\b375\b".into(),
        PHOTO_BEFORE.into(),
    ])
});

/// What one screenshot of a public page cannot give: two states, two widths, a
/// page that exists only on a branch or a local server, a video.
static BEYOND_ONE_SHOT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&[
        COMPARISON.into(),
        r"\bconfront\w*|\bcompar\w*".into(), // allow-italian: the words a card is written with
        BEFORE_AFTER.into(),
        PHOTO_BEFORE.into(),
        r"\b(?:375|390|768)(?:px)?\b[^\n]{0,30}\b1440(?:px)?\b|\b1440(?:px)?\b[^\n]{0,30}\b(?:375|390|768)(?:px)?\b".into(),
        r"\b(?:ramo|branch|worktree|localhost|preview|anteprima)\b".into(), // allow-italian: the words a card is written with
        r"\bvideos?\b".into(),
    ])
});

static HTTPS_URL: LazyLock<Regex> = LazyLock::new(|| {
    #[allow(clippy::expect_used)]
    Regex::new(&format!(r#"(?-u:\b)https://[^{SPACE}`'"<>)\]]+"#)).expect("a fixed pattern")
});

/// A character past U+FFFF counts two, as in a JavaScript repetition.
fn widened(text: &str) -> String {
    text.chars().map(|c| if c > '\u{ffff}' { "\u{fffd}\u{fffd}".to_string() } else { c.to_string() }).collect()
}

/// The card's title, description and bar, as the rules read them.
pub fn card_words(text: Option<&str>, description: Option<&str>, bar: Option<&str>) -> String {
    format!("{}\n{}\n{}", text.unwrap_or_default(), description.unwrap_or_default(), bar.unwrap_or_default())
}

/// Whether these words ([`card_words`]) ask for a proof by pictures.
pub fn asks_visual_proof(words: &str) -> bool {
    VISUAL_PROOF_TEXT.is_match(&widened(words))
}

/// Whether the bridge's one action (a single shot of a public https URL) gives
/// the proof asked. No URL named: the page is probably only on the branch.
pub fn one_shot_covers(words: &str, is_private_host: &dyn Fn(&str) -> bool) -> bool {
    !BEYOND_ONE_SHOT.is_match(&widened(words))
        && HTTPS_URL.find_iter(words).any(|m| url::Url::parse(m.as_str()).ok().and_then(|u| u.host_str().map(|h| !is_private_host(h))).unwrap_or(false))
}
