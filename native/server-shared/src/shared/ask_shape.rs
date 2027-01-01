//! THE SHAPE OF A QUESTION TO A PERSON: how many things it asks, how many sentences it is, whether it says there is
//! nothing to decide. Read from the punctuation and two short lists of words, never from the sense. What is inside
//! quotes or backticks is somebody else's words: it asks nothing and ends nothing.

use serde_json::Value;

use crate::shared::ask_class::{parse_person_ask_class, USER_ASK_REFUSAL};
use crate::shared::ask_forms::form_refusals;
use crate::shared::i18n_ask_words::{any_word, ABBREVIATIONS, NOTHING_TO_DECIDE};
use crate::shared::relay_http::js_trim;

pub const MAX_ASK_SHORT_CHARS: usize = 90;

fn closing_of(open: char) -> Option<char> {
    match open {
        '«' => Some('»'),
        '“' => Some('”'),
        '"' | '`' => Some(open),
        _ => None,
    }
}

/// `text` with what is quoted blanked, byte for byte as long. A guillemet never closed quotes to the end; a straight
/// quote alone is a mark like another (inches, minutes).
fn unquoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        out.push(c);
        rest = &rest[c.len_utf8()..];
        let Some(close) = closing_of(c) else { continue };
        let Some(inside) = rest.find(close).or_else(|| (close != c).then_some(rest.len())) else { continue };
        out.push_str(&"x".repeat(inside));
        rest = &rest[inside..];
        // The closing mark goes with its opening one, or a straight quote would open again.
        if let Some(after) = rest.strip_prefix(close) {
            out.push(close);
            rest = after;
        }
    }
    out
}

fn closes(c: char) -> bool {
    "\"'’»”)]*_`".contains(c)
}

/// The text without the quotes that hold all of it.
fn bare(text: &str) -> &str {
    let text = js_trim(text);
    let inner = text.chars().next().and_then(closing_of).and_then(|close| {
        let inner = text[text.chars().next()?.len_utf8()..].strip_suffix(close)?;
        (!inner.contains(close)).then_some(inner)
    });
    inner.map_or(text, js_trim)
}

fn abbreviated(before: &str) -> bool {
    let word = before.rsplit(|c: char| !c.is_alphabetic()).next().unwrap_or_default().to_lowercase();
    word.chars().count() == 1 || any_word(ABBREVIATIONS, |w| w == word).is_some()
}

/// The sentences of `text`, each with whether it asks. A full stop ends one only before a space and a capital, so
/// «55.000», «3.0» and «n. 5» end none; a «?» asks only where a word could end, so the one of an address does not.
fn sentences(text: &str) -> Vec<(&str, bool)> {
    let masked = unquoted(text);
    let (mut out, mut from, mut asks) = (Vec::new(), 0, false);
    let mut marks = masked.char_indices().peekable();
    while let Some((at, c)) = marks.next() {
        if !matches!(c, '.' | '?' | '!' | '…' | '\n') {
            continue;
        }
        let (mut end, mut question) = (at + c.len_utf8(), c == '?');
        while let Some((i, next)) = marks.next_if(|(_, n)| matches!(n, '.' | '?' | '!' | '…') || closes(*n)) {
            end = i + next.len_utf8();
            question |= next == '?';
        }
        let after = &masked[end..];
        if !after.is_empty() && c != '\n' && !after.starts_with(char::is_whitespace) {
            continue;
        }
        let begins = after.trim_start_matches(|n: char| n.is_whitespace() || closing_of(n).is_some() || "(*_".contains(n));
        let capital = begins.chars().next().is_some_and(char::is_uppercase);
        asks |= question;
        if question || c == '\n' || after.is_empty() || (capital && !(c == '.' && abbreviated(&masked[from..at]))) {
            out.push((js_trim(&text[from..end]), asks));
            (from, asks) = (end, false);
        }
    }
    out.push((js_trim(&text[from..]), false));
    out.retain(|(said, _)| said.chars().any(char::is_alphanumeric));
    out
}

fn questions(text: &str) -> Vec<&str> {
    sentences(text).into_iter().filter(|(_, asks)| *asks).map(|(said, _)| said).collect()
}

/// Does the last paragraph of `text` ask something, whatever it says after?
pub fn last_paragraph_asks(text: &str) -> bool {
    unquoted(text).lines().rfind(|line| line.chars().any(char::is_alphanumeric)).is_some_and(|last| !questions(last).is_empty())
}

/// The first sentence of `text` that stands as a title by itself: the asking one, or the first when `text` only tells.
pub fn title_within(text: &str, asking: bool) -> Option<&str> {
    let fits = |said: &&str| said.encode_utf16().count() <= MAX_ASK_SHORT_CHARS && form_refusals(said).is_empty();
    sentences(text).into_iter().filter(|(_, asks)| *asks == asking).map(|(said, _)| said).find(fits)
}

/// A title in the asker's own words, or an example.
fn instead(text: &str, asking: bool) -> String {
    format!("\"{}\"", title_within(text, asking).unwrap_or("Unisco la modifica dei colori?")) // allow-italian: an example for the agent
}

/// The words with which `text` says there is nothing to decide.
pub fn nothing_to_decide(text: &str) -> Option<&'static str> {
    let said = unquoted(text).to_lowercase();
    any_word(NOTHING_TO_DECIDE, |w| said.contains(w))
}

/// What is wrong with the shape of the one sentence a question is shown by. `asks`: its kind is one that asks. `long`:
/// the whole question, for the rewriting.
pub fn title_refusals(title: &str, asks: bool, long: &str) -> Vec<String> {
    let title = bare(title);
    let (all, asked) = (sentences(title), questions(title));
    let mut out = Vec::new();
    if asks && asked.is_empty() {
        let news = title_within(title, false).or_else(|| title_within(long, false)).map(|told| format!(", human_ask_short=\"{told}\"")).unwrap_or_default();
        let example = match (title_within(long, true), questions(long).first()) {
            (Some(asked), _) => format!("the long text asks «{asked}»: make that the sentence"),
            (None, Some(asked)) => format!("the long text asks «{asked}»: say that in at most {MAX_ASK_SHORT_CHARS} characters"),
            (None, None) => "end on what you ask, e.g. \"Unisco la modifica dei colori?\"".into(), // allow-italian: an example for the agent
        };
        out.push(format!("asks nothing: it does not end with «?». If there is nothing to answer it is news: human_ask_kind=\"news\"{news}, with no answers and no human_ask_yes. If there is, {example}."));
    }
    if let [first, second, ..] = asked[..] {
        out.push(format!("asks {} things at once. One question, one thing: keep \"{first}\" and ask «{second}» on its own; two ways of doing one thing are the answers of one question.", asked.len()));
    } else if all.len() > 1 {
        out.push(format!("is {} sentences, and it is shown as a title. Keep one, {}, and leave the rest in the long text.", all.len(), instead(title, !asked.is_empty())));
    }
    out
}

/// More than one question in the long text: as many requests.
pub fn several_questions(text: &str) -> Option<String> {
    let asked = questions(text);
    let [first, second, ..] = asked[..] else { return None };
    Some(format!("asks {} things, and the person answers once. Keep «{first}» and ask «{second}» on its own; what you only tell them ends with a full stop.", asked.len()))
}

/// Why a question of a chat cannot be taken: shown whole, so it may be long, but it asks one thing.
pub fn chat_question_refusals(question: &str) -> Vec<String> {
    let question = bare(question);
    let mut out = form_refusals(question);
    if let Some(words) = nothing_to_decide(question) {
        out.push(format!("says «{words}»: then there is nothing to answer. Tell it in your reply, without a question."));
    } else if questions(question).is_empty() {
        out.push("asks nothing: no sentence of it ends with «?». News goes in your reply; if there is a choice, end on it, e.g. \"Unisco la modifica dei colori?\".".into()); // allow-italian: an example for the agent
    }
    out.extend(several_questions(question));
    out
}

/// Why the questions of one `ask_user_question` cannot be asked, each with all its reasons.
pub fn panel_refusal(questions: &[Value]) -> Option<String> {
    let mut out: Vec<String> = Vec::new();
    if questions.iter().any(|q| parse_person_ask_class(&q["class"]).is_none()) {
        out.push(USER_ASK_REFUSAL.into());
    }
    for (at, question) in questions.iter().enumerate() {
        let mut reasons = question["question"].as_str().map(chat_question_refusals).unwrap_or_default();
        if question["options"].as_array().is_none_or(|all| all.len() < 2) {
            reasons.push("comes without its answers: send `options`, at least two, one button each. Free words are always there beside them.".into());
        }
        if !reasons.is_empty() {
            let which = if questions.len() > 1 { format!("question {}", at + 1) } else { "question".into() };
            out.push(format!("ask_user_question: {which} {}", reasons.join(" ")));
        }
    }
    (!out.is_empty()).then(|| out.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counts(text: &str) -> (usize, usize) {
        (sentences(text).len(), questions(text).len())
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_stop_inside_a_number_or_a_quote_ends_nothing_and_a_mark_inside_them_asks_nothing() {
        for (text, expected) in [
            ("Alzo il tetto a 55.000 euro?", (1, 1)),
            ("Passo alla 3.0 Beta?", (1, 1)),
            ("Aggiorno a macOS 27.3.1?", (1, 1)),
            ("Scrivo al dott. Bianchi e a J. Smith?", (1, 1)),
            ("Tengo il n. 5?", (1, 1)),
            ("Tolgo «Pronti? Via!» dalla pagina?", (1, 1)),
            ("Tolgo \"Chi siamo?\" dal menu?", (1, 1)),
            ("Apro example.com/cerca?q=uno per tutti?", (1, 1)),
            ("Lo spengo?!", (1, 1)),
            ("Unisco (consigliato: sì)?", (1, 1)),
            ("Porta da 27\" o da 32\"?", (1, 1)),
            ("Arrivano domande come «unisco? (sì) Decidi tu». Lo attivo?", (2, 1)),
            ("Arrivano domande come «unisco?", (1, 0)),
            ("Unisco? Consiglio sì: è pronto.", (2, 1)),
            ("Unisco? O aspetto?", (2, 2)),
            ("Il file è nel PDF. Lo mando?", (2, 1)),
        ] {
            assert_eq!(counts(text), expected, "{text}");
        }
        assert!(title_refusals("«Unisco?»", true, "").is_empty(), "quotes around all of it quote nothing");
    }

    /// @covers KANBAN-REVIEW-OPTIONS-01
    #[test]
    fn a_question_of_a_chat_may_be_long_but_asks_one_thing() {
        assert!(chat_question_refusals("Il disco è al 97%. Cancello i giochi vecchi (111 GB)? Si riscaricano. Consiglio sì.").is_empty());
        for (text, says) in [
            ("Il disco è al 97%.", "asks nothing"),
            ("Tutto verde, niente da decidere.", "niente da decidere"),
            ("Cancello i giochi? Svuoto il cestino?", "asks 2 things"),
        ] {
            let said = chat_question_refusals(text);
            assert!(said.len() == 1 && said[0].contains(says), "{text}: {said:?}");
        }
    }
}
