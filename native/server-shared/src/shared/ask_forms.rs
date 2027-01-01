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

type Found = (&'static str, String, &'static str);

/// The forms `text` holds, one of each: what it is, the words found, the same said for a person.
fn found(text: &str) -> Vec<Found> {
    let first = |re: &Option<Regex>| re.as_ref().and_then(|r| r.find(text)).map(|m| m.as_str().to_string());
    let each = |re: &Option<Regex>, keep: &dyn Fn(&str) -> bool| re.as_ref().and_then(|r| r.find_iter(text).map(|m| m.as_str()).find(|w| keep(w))).map(str::to_string);
    let an_id = |w: &str| w.chars().any(|c| c.is_ascii_digit()) && w.chars().any(|c| c.is_ascii_alphabetic());
    [
        ("a command in backticks", first(&BACKTICKS), "«Rilancio le prove?» rather than «Lancio `bun test`?»"),
        ("a card or pull request number", first(&CARD_NUMBER), "«Unisco la modifica dei colori?» rather than «Unisco la #437?»"),
        ("a hash or an id", each(&HEX_RUN, &an_id), "«Torno alla versione di ieri?» rather than «Torno a 9f86d08?»"),
        ("a file path", PATH.as_ref().and_then(|r| r.captures(text)).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()), "«Cancello le copie vecchie sul server?» rather than «Cancello /srv/copie?»"),
        ("a code file name", each(&CODE_FILE, &|w| !NOT_A_FILE.contains(&w.to_lowercase().as_str())), "«Cambio le regole dei permessi?» rather than «Cambio permissions.ts?»"),
    ]
    .into_iter()
    .filter_map(|(what, found, instead)| Some((what, found?, instead)))
    .collect()
}

/// The refusals of the forms `text` holds, all of them: an asker told of one at a time asks again for each.
pub fn form_refusals(text: &str) -> Vec<String> {
    found(text).into_iter().map(|(what, found, instead)| format!("holds {what} («{found}»). The person reads this on its own: say what the thing is, {instead}.")).collect()
}

/// [`form_refusals`] in one line; none when it holds none.
pub fn form_refusal(text: &str) -> Option<String> {
    let all = form_refusals(text);
    (!all.is_empty()).then(|| all.join(" "))
}
