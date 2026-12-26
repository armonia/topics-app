//! `shortTitle` of `server/services/machine-agents.ts`: the tray-sized title of
//! a card or a chat.

use std::sync::LazyLock;

use regex::Regex;

/// In UTF-16 code units, as `String.length`.
const TITLE_MAX: usize = 64;

/// The white space of JavaScript (`\s`, `trim`): Unicode's without U+0085, with U+FEFF.
const JS_SPACE: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

fn js_space(c: char) -> bool {
    c != '\u{85}' && (c.is_whitespace() || c == '\u{feff}')
}

/// `None` only for a pattern that does not compile, which the tests rule out.
fn pattern(source: &str) -> Option<Regex> {
    Regex::new(source).ok()
}

static MARKUP: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r"[*_`~]+"));
static LEAD: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(&format!(r"^[#>{JS_SPACE}\p{{Extended_Pictographic}}\u{{FE0F}}\u{{200D}}]+")));
static SPACES: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(&format!("[{JS_SPACE}]+")));
static LOOKS_LIKE_ID: LazyLock<Option<Regex>> =
    LazyLock::new(|| pattern(r"^[0-9a-fA-F-]{8,}$|^[0-9A-Za-z_.-]+/[0-9A-Za-z_./-]+$|^topic:"));

fn replaced(re: &Option<Regex>, text: &str, with: &str) -> String {
    re.as_ref().map_or_else(|| text.to_string(), |re| re.replace_all(text, with).into_owned())
}

/// First line, no markup or leading emoji, cut on a word. Never an id or a
/// branch name. A surrogate pair split by the cut becomes U+FFFD (Bun writes
/// the lone half).
pub fn short_title(raw: &str, fallback: &str) -> String {
    let first = raw.split('\n').map(|l| l.trim_matches(js_space)).find(|l| !l.is_empty()).unwrap_or("");
    let t = replaced(&MARKUP, first, "");
    let t = replaced(&LEAD, &t, "");
    let mut t = replaced(&SPACES, &t, " ").trim_matches(js_space).to_string();
    let units: Vec<u16> = t.encode_utf16().collect();
    if units.len() > TITLE_MAX {
        let cut = &units[..TITLE_MAX];
        let end = match cut.iter().rposition(|u| *u == u16::from(b' ')) {
            Some(space) if space as f64 > TITLE_MAX as f64 * 0.6 => space,
            _ => TITLE_MAX,
        };
        let head = String::from_utf16_lossy(&cut[..end]);
        let head = head.trim_end_matches(|c| js_space(c) || matches!(c, ',' | ';' | ':' | '.' | '-' | '\u{2013}' | '\u{2014}'));
        t = format!("{head}…");
    }
    let t = t.trim_end_matches(|c| js_space(c) || matches!(c, ':' | ';' | ','));
    let id = LOOKS_LIKE_ID.as_ref().is_some_and(|re| re.is_match(t));
    if t.is_empty() || id { fallback.to_string() } else { t.to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_the_first_line_cut_on_a_word_and_never_an_id() {
        assert_eq!(short_title("#🟢 **Fatture**: emissione\r\nseconda riga", "x"), "Fatture: emissione");
        let long = "Aggiornare la libreria di parsing dei documenti alla versione nuova e rimuovere il vecchio adattatore";
        assert_eq!(short_title(long, "x"), "Aggiornare la libreria di parsing dei documenti alla versione…");
        assert_eq!(short_title("topics/placid-specter", "Card senza titolo"), "Card senza titolo");
        assert_eq!(short_title("6f1c2d3e-4a5b-6c7d", "Card senza titolo"), "Card senza titolo");
        assert_eq!(short_title("topic:abc", "x"), "x");
        assert_eq!(short_title("", "Chat senza titolo"), "Chat senza titolo");
    }
}
