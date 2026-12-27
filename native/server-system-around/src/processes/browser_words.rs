//! The browser words of a mandate (`readBrowserWords` of
//! `lib/subagent-remote-decision.ts`), read closely when this machine is full
//! (SUBAGENT-42): a forbidden word holds nothing, headless work may leave.

use std::sync::LazyLock;

use regex::{Captures, Regex};

/// Words of this machine's browser work: its panes (`open_browser_pane` included),
/// its sessions, its browsers.
pub(super) const BROWSER_WORK: &str = r"\bbrowser\b|\bplaywright\b|\bchrome\b|\bsafari\b|\bscreenshot\b|\b\w*browser_\w+|\brequest_login\b";

/// Work Playwright does with its own headless browsers: a node that has them can do it.
const HEADLESS_WORK: &str = r"\bplaywright[ -]browsers?\b|\bbrowsers? (?:di|of) playwright\b|\bheadless[ -](?:browser|chromium)\b|\b(?:browser|chromium)[ -]headless\b|\bplaywright\b"; // allow-italian: the words a mandate is written with

/// A signed-in session: a node's headless browser does not have it.
const LOGIN_WORK: &str = r"\blog(?:ged)?[ -]?in\b|\bloggat[oaie]\b"; // allow-italian: the words a mandate is written with

/// Imperative and infinitive forms only: "il bottone non apre il browser" describes a bug. allow-italian: the words a mandate is written with
const VERB: &str = "(?:usare|usate|aprire|aprite|lanciare|lanciate|eseguire|eseguite|avviare|avviate|toccare|toccate|use|using|open|opening|launch|launching|run|running|start|starting|take|taking|fare|fate|scattare|touch)"; // allow-italian: the words a mandate is written with
const DENY: &str = r"(?:nessun[oa']?|niente|senza|vietat[oaie]|mai|no|never|without|(?:non|don't|do not|must not|mustn't)\s+(?:si\s+)?VERB)"; // allow-italian: the words a mandate is written with
/// What may sit in a prohibition's list before the word: "mai vitest o playwright". allow-italian: the words a mandate is written with
const LISTED: &str = "(?:vitest|playwright|tsc|build|test|e2e|typecheck|lint|server|browser|chrome|safari|screenshot|headless|push|commit|gh|deploy|install)";
/// The text before a word ends in a prohibition that governs it.
const DENIED_BEFORE: &str = r#"(?:^|[^A-Za-z0-9_\-])DENY(?:\s+VERB)?(?:\s+(?:il|lo|la|i|le|gli|un|una|uno|the|a|an|any|alcun[oa]?))*(?:\s+LISTED(?:\s*[,/]|\s+(?:o|e|né|or|and|nor)))*\s+[`'"*]*$"#; // allow-italian: the words a mandate is written with
/// "Nessun browser tranne …" permits something: not read as a prohibition. allow-italian: the words a mandate is written with
const EXCEPTION: &str = r"(?-u:\b)(?:tranne|salvo|eccetto|a parte|se non|ma|però|except|unless|but|other than)(?-u:\b)"; // allow-italian: the words a mandate is written with

/// Words are ASCII to the engine these patterns come from.
fn words(pattern: &str) -> Regex {
    Regex::new(&format!("(?i-u){pattern}")).expect("static pattern")
}

fn is_clause_end(rest: &str) -> bool {
    let mut chars = rest.chars();
    match chars.next() {
        Some('\n') => true,
        Some('.' | ';' | ':' | '!' | '?' | '(' | ')') => chars.next().is_none_or(char::is_whitespace),
        _ => false,
    }
}

/// `text` with every match of `words` that a prohibition governs blanked out.
fn without_denied(text: &str, words: &Regex) -> String {
    static DENIED: LazyLock<Regex> = LazyLock::new(|| {
        let pattern = DENIED_BEFORE.replace("DENY", DENY).replace("VERB", VERB).replace("LISTED", LISTED);
        Regex::new(&format!("(?i){pattern}")).expect("static pattern")
    });
    static PERMITTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("(?i){EXCEPTION}")).expect("static pattern"));
    let governed = |found: &Captures<'_>| {
        let word = found.get(0)?;
        let (before, after) = (&text[..word.start()], &text[word.end()..]);
        let clause = before.char_indices().rev().find(|(at, _)| is_clause_end(&before[*at..])).map_or(0, |(at, c)| at + c.len_utf8());
        let rest = after.char_indices().find(|(at, _)| is_clause_end(&after[*at..])).map_or(after.len(), |(at, _)| at);
        (DENIED.is_match(&before[clause..]) && !PERMITTED.is_match(&after[..rest])).then_some(())
    };
    words.replace_all(text, |found: &Captures<'_>| if governed(found).is_some() { " ".to_string() } else { found[0].to_string() }).into_owned()
}

/// What the browser words of a mandate ask for. In doubt the word holds.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BrowserWords {
    /// The word that keeps the child here.
    pub holds: Option<String>,
    /// The headless work that lets it leave only for a node with Playwright's browsers.
    pub playwright: Option<String>,
}

pub fn read_browser_words(text: &str) -> BrowserWords {
    // Longer phrases first, so a prohibition takes "headless browser" whole.
    static ALL: LazyLock<Regex> = LazyLock::new(|| words(&format!("(?:{HEADLESS_WORK}|{BROWSER_WORK})")));
    static HEADLESS: LazyLock<Regex> = LazyLock::new(|| words(&format!("(?:{HEADLESS_WORK})")));
    static BROWSER: LazyLock<Regex> = LazyLock::new(|| words(&format!("(?:{BROWSER_WORK})")));
    static LOGIN: LazyLock<Regex> = LazyLock::new(|| words(&format!("(?:{LOGIN_WORK})")));
    let first = |rule: &Regex, text: &str| rule.find(text).map(|m| m.as_str().to_string());
    let allowed = without_denied(text, &ALL);
    let playwright = first(&HEADLESS, &allowed);
    let holds = first(&BROWSER, &HEADLESS.replace_all(&allowed, " ")).or_else(|| playwright.as_ref().and_then(|_| first(&LOGIN, &without_denied(text, &LOGIN))));
    BrowserWords { holds, playwright }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_forbidden_word_counts_for_nothing() {
        for mandate in [
            "Nessun browser.", "Niente build né browser", "Mai vitest o playwright sul Mac.", "Senza aprire il browser", "Non usare il browser pane", // allow-italian: mandates as sessions write them
            "Don't launch Chrome", "no headless browser", "never take a screenshot",
        ] {
            assert_eq!(read_browser_words(mandate), BrowserWords::default(), "{mandate}");
        }
    }

    #[test]
    fn in_doubt_the_word_holds() {
        for mandate in [
            "il bottone non apre il browser", "Nessun test, apri il browser", "senza vitest, usa il browser", "Nessun browser tranne per il check finale", // allow-italian: mandates as sessions write them
            "Mai playwright sul Mac: guarda il browser pane", "headless Chrome", "screenshot con Playwright", "open_browser_pane on the page", "call request_login", // allow-italian: mandates as sessions write them
        ] {
            assert!(read_browser_words(mandate).holds.is_some(), "{mandate}");
        }
    }

    #[test]
    fn headless_work_is_told_apart_and_a_signed_in_session_holds_it() {
        for mandate in ["run playwright", "a headless browser", "usa i browser di Playwright", "Playwright headless, nessun login"] { // allow-italian: mandates as sessions write them
            let read = read_browser_words(mandate);
            assert!(read.holds.is_none() && read.playwright.is_some(), "{mandate}: {read:?}");
        }
        assert_eq!(read_browser_words("Playwright sulla sessione loggata").holds.as_deref(), Some("loggata")); // allow-italian: a mandate as a session writes it
    }
}
