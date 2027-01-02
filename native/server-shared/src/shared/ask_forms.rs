//! WHAT A QUESTION FOR A PERSON MAY NOT HOLD (`shared/ask-forms.ts`): forms only an agent reads. Refused in the
//! one-sentence fields of a card's question and in a question asked in a chat, whatever its length.

use std::sync::LazyLock;

use regex::{Captures, Regex};

fn pattern(source: &str) -> Option<Regex> {
    Regex::new(source).ok()
}
static BACKTICKS: LazyLock<Option<Regex>> = LazyLock::new(|| pattern("`[^`]*`?"));
static CARD_NUMBER: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r"(?i)#[0-9]+|(?-u:\b)(?:PR|pull request|card|issue)\s*#?[0-9]+(?-u:\b)"));
static HEX_RUN: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r"(?i)(?-u:\b)(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{7,40})(?-u:\b)"));
static PATH: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r#"(?:^|[\s("'«“\[])((?:~/|/)[0-9A-Za-z_.~-]+)"#));
const CODE_EXTENSION: &str = "(?:ts|tsx|js|jsx|mjs|cjs|rs|py|rb|go|java|kt|swift|sh|zsh|sql|json|jsonl|toml|yaml|yml|md|css|scss|html|cpp|plist|lock|env)";
static CODE_FILE: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(&format!(r"(?i)(?-u:\b)[0-9A-Za-z_-]+(?:\.[0-9A-Za-z_-]+)*\.{CODE_EXTENSION}(?-u:\b)")));
/// An address of the web: with its scheme, or a domain with a port or a page after it. Groups: the domain, what follows.
static ADDRESS: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r#"(?i)(?-u:\b)(?:https?://[^\s«»"<>]+|((?:[0-9a-z-]+\.)+[a-z]{2,})((?::[0-9]+)?(?:/[^\s«»"<>]*)?))"#));
static FILE_ENDING: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(&format!(r"(?i)\.{CODE_EXTENSION}$")));
/// Names of products that look like a file.
const NOT_A_FILE: [&str; 7] = ["node.js", "next.js", "vue.js", "three.js", "nuxt.js", "express.js", "chart.js"];

/// `text` with every web address said as one plain word: a page is not a file, whatever its domain ends in.
/// «permissions.ts:42» and «a.ts/b.ts» are files: a domain that ends like one is an address only before a page.
fn without_addresses(text: &str) -> String {
    let is_file = |said: &str| CODE_FILE.as_ref().is_some_and(|r| r.is_match(said));
    let plain = |c: &Captures| match (c.get(1).map(|m| m.as_str()), c.get(2).map_or("", |m| m.as_str())) {
        (Some(domain), after) if FILE_ENDING.as_ref().is_some_and(|r| r.is_match(domain)) && (!after.contains('/') || is_file(after)) => c[0].to_string(),
        _ => "link".to_string(),
    };
    ADDRESS.as_ref().map_or_else(|| text.to_string(), |r| r.replace_all(text, plain).into_owned())
}

type Found = (&'static str, String, &'static str);

/// The forms `text` holds, one of each: what it is, the words found, the same said for a person. `in_chat`: an address
/// is the person's to open there, whatever it is made of; in a title only what it ends in is not held against it.
fn found(text: &str, in_chat: bool) -> Vec<Found> {
    let plain = without_addresses(text);
    let text = if in_chat { plain.as_str() } else { text };
    let first = |re: &Option<Regex>| re.as_ref().and_then(|r| r.find(text)).map(|m| m.as_str().to_string());
    let each = |re: &Option<Regex>, text: &str, keep: &dyn Fn(&str) -> bool| re.as_ref().and_then(|r| r.find_iter(text).map(|m| m.as_str()).find(|w| keep(w))).map(str::to_string);
    let an_id = |w: &str| w.chars().any(|c| c.is_ascii_digit()) && w.chars().any(|c| c.is_ascii_alphabetic());
    [
        ("a command in backticks", first(&BACKTICKS), "«Rilancio le prove?» rather than «Lancio `bun test`?»"),
        ("a card or pull request number", first(&CARD_NUMBER), "«Unisco la modifica dei colori?» rather than «Unisco la #437?»"),
        ("a hash or an id", each(&HEX_RUN, text, &an_id), "«Torno alla versione di ieri?» rather than «Torno a 9f86d08?»"),
        ("a file path", PATH.as_ref().and_then(|r| r.captures(&plain)).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()), "«Cancello le copie vecchie sul server?» rather than «Cancello /srv/copie?»"),
        ("a code file name", each(&CODE_FILE, &plain, &|w| !NOT_A_FILE.contains(&w.to_lowercase().as_str())), "«Cambio le regole dei permessi?» rather than «Cambio permissions.ts?»"),
    ]
    .into_iter()
    .filter_map(|(what, found, instead)| Some((what, found?, instead)))
    .collect()
}

/// The refusals of the forms a title holds, all of them: an asker told of one at a time asks again for each.
pub fn form_refusals(text: &str) -> Vec<String> {
    said_of(found(text, false))
}

/// [`form_refusals`] of a question of a chat, where a web address is for the person to open.
pub fn chat_form_refusals(text: &str) -> Vec<String> {
    said_of(found(text, true))
}

fn said_of(found: Vec<Found>) -> Vec<String> {
    found.into_iter().map(|(what, found, instead)| format!("holds {what} («{found}»). The person reads this on its own: say what the thing is, {instead}.")).collect()
}

/// [`form_refusals`] in one line; none when it holds none.
pub fn form_refusal(text: &str) -> Option<String> {
    let all = form_refusals(text);
    (!all.is_empty()).then(|| all.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_web_address_is_no_file_and_no_path_and_a_file_is_still_one() {
        for address in ["https://laptop.tail0a1b2c.ts.net:4739/it", "laptop.tail0a1b2c.ts.net:4739/it", "laptop.tail0a1b2c.ts.net", "http://docs.rs/regex", "docs.rs/regex", "example.com/a.html"] {
            assert!(chat_form_refusals(&format!("Ti piace la pagina {address}?")).is_empty(), "{address}");
            assert!(!form_refusals(&format!("Ti piace la pagina {address}?")).iter().any(|said| said.contains("file")), "{address}");
        }
        for file in ["permissions.ts", "permissions.ts:42", "src/permissions.ts", "permissions.ts/guards.ts", "rules.test.ts", "CLAUDE.md"] {
            let said = chat_form_refusals(&format!("Cambio {file}?"));
            assert!(said.len() == 1 && said[0].contains("a code file name"), "{file}: {said:?}");
        }
        // A number of a pull request stays one in a title, and in a chat its page can be opened.
        let page = "Unisco https://example.com/x/pull/1#437?";
        assert_eq!((form_refusals(page).len(), chat_form_refusals(page).len()), (1, 0));
    }
}
