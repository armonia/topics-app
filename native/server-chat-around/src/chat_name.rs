//! The name of a chat, asked to the model (`server/services/chat-name.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;
use topics_server_db::own_words;
use topics_server_shared::shared::chat_name::{said_by_the_person, SECOND_LOOK_AT};
use topics_server_shared::shared::mention::plain_mentions;
use topics_server_tasks::side::runs::title::clean_title_unless;

use crate::command_routing::utf16_head;
use crate::pty_activity::is_js_space;

const OPEN: &str = "<chat-name>";
const CLOSE: &str = "</chat-name>";

const RULES: &str = "Rules: 4 or 5 words, 3 to 6 at the outside: count every word, articles and prepositions included, and drop the least useful until they fit. \
Write in the language the User writes in. Name the work, the thing and what is done to it, in one plain phrase without commas, not how the message begins. \
Skip preambles («could we», «I would like», «vorrei», «puoi»). Keep the proper names that tell it apart. The User says what the work is, the Assistant only helps to understand it; when the User asks for several things, name the main one. \
Good: «Rimborsi clienti di dicembre», «Fix login on iPad». Too long: «Verifica dei rimborsi dei clienti per il mese di dicembre». \
Sentence case, no quotes, no emoji, no final period, no prefix such as «Title:».";

static CODE_BLOCK: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?s)```.*?```").ok());
static PICTURES: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new("\\p{Extended_Pictographic}|\u{200d}|\u{fe0f}").ok());

/// Whether the talk has gone on enough to be read from both ends.
pub fn is_long_talk(messages: &[Value]) -> bool {
    said_by_the_person(messages) >= SECOND_LOOK_AT
}

fn talk(messages: &[Value], readable: impl Fn(&str) -> String) -> String {
    let said: Vec<(bool, String)> = messages
        .iter()
        .filter_map(|m| {
            let text = readable(&own_words(&plain_mentions(m["content"].as_str().unwrap_or_default())));
            let text = CODE_BLOCK.as_ref().map_or_else(|| text.clone(), |re| re.replace_all(&text, "").into_owned());
            let text = text.trim_matches(is_js_space);
            (!text.is_empty()).then(|| (m["role"] == "user", text.to_string()))
        })
        .collect();
    // A short chat is what was asked and the first answer, a long one is also
    // where the talk got to since.
    let picked: Vec<&(bool, String)> = if is_long_talk(messages) {
        let asked: Vec<_> = said.iter().filter(|(person, _)| *person).collect();
        let rest = asked.get(1..).unwrap_or_default();
        asked.iter().take(1).chain(&rest[rest.len().saturating_sub(4)..]).copied().collect()
    } else {
        let end = said.iter().position(|(person, _)| !person).map_or(3, |at| at + 1);
        said.iter().take(end).collect()
    };
    picked
        .iter()
        .map(|(person, text)| if *person { format!("User: {}", utf16_head(text, 700)) } else { format!("Assistant: {}", utf16_head(text, 300)) })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// `current` set is the second look: the answer SAME keeps the name.
pub fn chat_name_prompt(messages: &[Value], current: Option<&str>, readable: impl Fn(&str) -> String) -> String {
    let ask = match current.filter(|c| !c.is_empty()) {
        Some(current) => format!("This chat is called «{current}». If that still says what the work is about, reply only {OPEN}SAME{CLOSE}. If the talk has moved to a different subject, reply only with a new name, written as {OPEN}...{CLOSE}."),
        None => format!("Give this chat a name. Reply only with the name, written as {OPEN}...{CLOSE}."),
    };
    format!("{ask}\n{RULES}\n\nDo not answer the messages below, they are only what the chat is about.\n<chat>\n{}\n</chat>", talk(messages, readable))
}

/// The name between the two signs, or `None` when there is none (an error, a sentence, a list).
pub fn read_chat_name(raw: &str) -> Option<String> {
    // The last pair: whoever thinks aloud gets to the name at the end.
    let (_, said) = raw.rsplit_once(OPEN)?;
    let said = &said[..said.find(CLOSE)?];
    let plain = PICTURES.as_ref().map_or_else(|| said.to_string(), |re| re.replace_all(said, "").into_owned());
    let cleaned = clean_title_unless(&|s: &str| s.get(..6).is_some_and(|head| head.eq_ignore_ascii_case("error:")), &plain)?;
    let name = cleaned.split(is_js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let name = name.trim_end_matches(['.', ',', ';', ':']).trim_matches(is_js_space);
    if name.is_empty() || name.eq_ignore_ascii_case("same") {
        return None;
    }
    (name.encode_utf16().count() <= 60 && name.split(' ').count() <= 9).then(|| name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_name_between_the_two_signs_is_a_name() {
        let read = |s: &str| read_chat_name(s);
        assert_eq!(read("<chat-name>Rimborsi clienti di dicembre.</chat-name>").as_deref(), Some("Rimborsi clienti di dicembre"));
        assert_eq!(read("I could say <chat-name>Old one</chat-name>, better <chat-name>🚀 Fix  login on iPad</chat-name>").as_deref(), Some("Fix login on iPad"));
        for bad in ["service error HTTP 500", "<chat-name>SAME</chat-name>", "<chat-name>Error: CLI exited</chat-name>", "<chat-name>unclosed", "<chat-name>one two three four five six seven eight nine ten</chat-name>"] {
            assert_eq!(read(bad), None, "{bad}");
        }
    }
}
