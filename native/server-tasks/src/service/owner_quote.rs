//! The text side of KANBAN-OWNER-ARCHIVE-01: what counts as a sentence of the
//! owner, and when a note quotes it. Pure functions, twin of the text helpers
//! in `server/services/owner-request.ts`.

use unicode_normalization::UnicodeNormalization;

pub(crate) const MIN_QUOTED_WORDS: usize = 4;
const EXAMPLE_WORDS: usize = 12;
const CHANNEL_TAG: &str = "<messaggio da=";

/// Lower case, punctuation as a space, single spaces: two spellings of the same words compare equal.
pub(crate) fn normalize(s: &str) -> String {
    let nfc: String = s.nfc().collect();
    nfc.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn word_count(normalized: &str) -> usize {
    if normalized.is_empty() { 0 } else { normalized.split(' ').count() }
}

/// Is one of the owner's names in `window` (lower case), on word boundaries, with at most 80 characters after it?
pub(crate) fn name_introduces(window: &str, names: &[String]) -> bool {
    names.iter().any(|name| {
        window.match_indices(name.as_str()).any(|(at, _)| {
            let end = at + name.len();
            let before_ok = window[..at].chars().last().is_none_or(|c| !c.is_alphanumeric());
            let after = &window[end..];
            let after_ok = after.chars().next().is_none_or(|c| !c.is_alphanumeric());
            before_ok && after_ok && after.chars().count() <= 80
        })
    })
}

/// A channel turn wraps each message with its sender: only the owner's own are their words.
pub(crate) fn owner_speech_in(content: &str) -> Vec<String> {
    if !content.contains(CHANNEL_TAG) {
        return vec![content.to_string()];
    }
    let mut out = Vec::new();
    let mut rest = content;
    while let Some(at) = rest.find(CHANNEL_TAG) {
        let after_tag = &rest[at + CHANNEL_TAG.len()..];
        let attrs_region = after_tag.strip_prefix('"').and_then(|s| s.find('"').map(|close| &s[close + 1..]));
        let Some(attrs_region) = attrs_region else {
            rest = after_tag;
            continue;
        };
        let Some(gt) = attrs_region.find('>') else {
            rest = after_tag;
            continue;
        };
        let attrs = &attrs_region[..gt];
        let body_region = &attrs_region[gt + 1..];
        let end = [body_region.find("</messaggio>"), body_region.find(CHANNEL_TAG)]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or(body_region.len());
        if attrs.contains("proprietario=\"sì\"") || attrs.contains("proprietario=\"si\"") {
            out.push(body_region[..end].to_string());
        }
        rest = &body_region[end..];
    }
    out
}

/// Every quoted passage of a note: «...», “...” and "...", in the order written.
pub(crate) fn quotes_in(note: &str) -> Vec<String> {
    let pairs: [(char, char); 3] = [('«', '»'), ('“', '”'), ('"', '"')];
    let mut out = Vec::new();
    let mut at = 0;
    while at < note.len() {
        let next = pairs
            .iter()
            .filter_map(|&(open, close)| note[at..].find(open).map(|pos| (at + pos, open, close)))
            .min_by_key(|(pos, _, _)| *pos);
        let Some((pos, open, close)) = next else { break };
        let body_start = pos + open.len_utf8();
        match note[body_start..].find(close) {
            Some(end) if end > 0 => {
                out.push(note[body_start..body_start + end].to_string());
                at = body_start + end + close.len_utf8();
            }
            _ => at = body_start,
        }
    }
    out
}

/// Does the note carry, between quotes, at least four words in a row of one of these sentences?
pub(crate) fn quotes_one_of(note: &str, words: &[String]) -> bool {
    let said: Vec<String> = words.iter().map(|w| format!(" {} ", normalize(w))).collect();
    quotes_in(note).into_iter().any(|quote| {
        let mut parts = vec![quote.clone()];
        parts.extend(quote.replace("...", "\u{1}").replace('…', "\u{1}").split('\u{1}').map(String::from));
        parts.iter().map(|p| normalize(p)).any(|q| {
            let padded = format!(" {q} ");
            word_count(&q) >= MIN_QUOTED_WORDS && said.iter().any(|s| s.contains(&padded))
        })
    })
}

/// The opening words of the first sentence long enough to be quoted, or `None`.
pub(crate) fn example_from(words: &[String]) -> Option<String> {
    words.iter().find(|w| word_count(&normalize(w)) >= MIN_QUOTED_WORDS).map(|long| {
        long.chars()
            .map(|c| if matches!(c, '«' | '»' | '“' | '”' | '"') { ' ' } else { c })
            .collect::<String>()
            .split_whitespace()
            .take(EXAMPLE_WORDS)
            .collect::<Vec<_>>()
            .join(" ")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(sentences: &[&str]) -> Vec<String> {
        sentences.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_note_quoting_four_words_in_a_row_passes() {
        let said = words(&["Attiva il banner di benvenuto sulla pagina home"]);
        assert!(quotes_one_of("archivio perché «il banner di benvenuto» è già sul sito", &said));
    }

    #[test]
    fn a_note_about_something_else_is_refused() {
        let said = words(&["Attiva il banner di benvenuto sulla pagina home"]);
        assert!(!quotes_one_of("tab Area superata", &said));
    }

    #[test]
    fn three_quoted_words_are_not_enough() {
        let said = words(&["Attiva il banner di benvenuto sulla pagina home"]);
        assert!(!quotes_one_of("«banner di benvenuto» e basta", &said));
    }

    #[test]
    fn punctuation_and_case_do_not_count() {
        let said = words(&["Attiva, il BANNER di benvenuto!"]);
        assert!(quotes_one_of("«il banner di benvenuto»", &said));
    }

    #[test]
    fn the_example_is_the_first_sentence_long_enough_to_quote() {
        let said = words(&["ok", "Attiva il banner di benvenuto sulla pagina home per tutti"]);
        assert_eq!(example_from(&said).as_deref(), Some("Attiva il banner di benvenuto sulla pagina home per tutti"));
    }

    #[test]
    fn a_channel_turn_keeps_only_the_owner_marked_messages() {
        let content = r#"<messaggio da="Ann" proprietario="sì">Fai il banner</messaggio><messaggio da="bot">ok</messaggio>"#;
        assert_eq!(owner_speech_in(content), vec!["Fai il banner".to_string()]);
    }
}
