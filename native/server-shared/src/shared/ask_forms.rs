//! WHAT A QUESTION FOR A PERSON MAY NOT HOLD (`shared/ask-forms.ts`): forms only an agent reads. Refused in the
//! one-sentence fields of a card's question and in a question asked in a chat, whatever its length.

use std::sync::LazyLock;

use regex::Regex;

fn pattern(source: &str) -> Option<Regex> {
    Regex::new(source).ok()
}
static BACKTICKS: LazyLock<Option<Regex>> = LazyLock::new(|| pattern("`[^`]*`?"));
static CARD_NUMBER: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r"(?i)#[0-9]+|(?-u:\b)(?:PR|pull request|card|issue)\s*#?[0-9]+(?-u:\b)"));
static HEX_RUN: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r"(?i)(?-u:\b)(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{7,40})(?-u:\b)"));
static PATH: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r#"(?:^|[\s("'«“\[])((?:~/|/)[0-9A-Za-z_.~-]+)"#));
static CODE_FILE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    pattern(r"(?i)(?-u:\b)[0-9A-Za-z_-]+(?:\.[0-9A-Za-z_-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|rb|go|java|kt|swift|sh|zsh|sql|json|jsonl|toml|yaml|yml|md|css|scss|html|cpp|plist|lock|env)(?-u:\b)")
});
/// Names of products that look like a file.
const NOT_A_FILE: [&str; 7] = ["node.js", "next.js", "vue.js", "three.js", "nuxt.js", "express.js", "chart.js"];

/// The first form `text` holds: what it is, the words found, the same said for a person.
fn found(text: &str) -> Option<(&'static str, String, &'static str)> {
    let first = |re: &Option<Regex>| re.as_ref().and_then(|r| r.find(text)).map(|m| m.as_str().to_string());
    let each = |re: &Option<Regex>, keep: &dyn Fn(&str) -> bool| re.as_ref().and_then(|r| r.find_iter(text).map(|m| m.as_str()).find(|w| keep(w))).map(str::to_string);
    if let Some(found) = first(&BACKTICKS) {
        return Some(("a command in backticks", found, "«Rilancio le prove?» rather than «Lancio `bun test`?»"));
    }
    if let Some(found) = first(&CARD_NUMBER) {
        return Some(("a card or pull request number", found, "«Unisco la modifica dei colori?» rather than «Unisco la #437?»"));
    }
    if let Some(found) = each(&HEX_RUN, &|w| w.chars().any(|c| c.is_ascii_digit()) && w.chars().any(|c| c.is_ascii_alphabetic())) {
        return Some(("a hash or an id", found, "«Torno alla versione di ieri?» rather than «Torno a 9f86d08?»"));
    }
    if let Some(found) = PATH.as_ref().and_then(|r| r.captures(text)).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()) {
        return Some(("a file path", found, "«Cancello le copie vecchie sul server?» rather than «Cancello /srv/copie?»"));
    }
    each(&CODE_FILE, &|w| !NOT_A_FILE.contains(&w.to_lowercase().as_str())).map(|found| ("a code file name", found, "«Cambio le regole dei permessi?» rather than «Cambio permissions.ts?»"))
}

/// The refusal of the first form `text` holds; none when it holds none.
pub fn form_refusal(text: &str) -> Option<String> {
    found(text).map(|(what, found, instead)| format!("holds {what} («{found}»). The person reads this on its own: say what the thing is, {instead}."))
}
