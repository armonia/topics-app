//! `shared/chat-name.ts`: when the AI owes a chat a name. `ownWords` is
//! `topics_server_db::own_words` over `mention::plain_mentions`.

use serde_json::Value;

/// The person's messages after which a name given at the start is looked at once more.
pub const SECOND_LOOK_AT: usize = 6;

/// The `\s` of a JavaScript pattern, and what its `trim` cuts.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// Where a chat stands after the AI was asked: 0 never, -1 one try without a
/// name, 1 named and owed a second look, 2 over.
pub fn next_name_rounds(rounds: i64, named: bool, long_talk: bool) -> i64 {
    if rounds > 0 {
        2
    } else if named {
        if long_talk {
            2
        } else {
            1
        }
    } else if rounds == 0 {
        -1
    } else {
        2
    }
}

/// The person's messages of a thread.
pub fn said_by_the_person(messages: &[Value]) -> usize {
    messages.iter().filter(|m| m["role"] == "user").count()
}

/// Whether the AI owes this chat a name: after the first answer, and once more
/// when the talk has gone on. Never for a name the person wrote.
pub fn chat_name_due(topic: &Value, messages: &[Value]) -> bool {
    if topic["nameSource"] != "auto" {
        return false;
    }
    let answered = |m: &Value| m["role"] == "assistant" && !m["content"].as_str().unwrap_or_default().trim_matches(is_js_space).is_empty();
    if !messages.iter().any(answered) {
        return false;
    }
    let rounds = topic["nameRounds"].as_i64().unwrap_or(0);
    rounds <= 0 || (rounds == 1 && said_by_the_person(messages) >= SECOND_LOOK_AT)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_name_is_owed_once_after_the_first_answer_and_once_more_on_a_long_talk() {
        let talk = |turns: usize| -> Vec<Value> { (0..turns).flat_map(|_| [json!({ "role": "user", "content": "q" }), json!({ "role": "assistant", "content": "a" })]).collect() };
        let chat = |rounds: i64| json!({ "nameSource": "auto", "nameRounds": rounds });
        assert!(chat_name_due(&chat(0), &talk(1)));
        assert!(chat_name_due(&chat(-1), &talk(1)));
        assert!(!chat_name_due(&chat(1), &talk(5)));
        assert!(chat_name_due(&chat(1), &talk(6)));
        assert!(!chat_name_due(&chat(2), &talk(9)));
        assert!(!chat_name_due(&json!({ "name": "Mine" }), &talk(1)));
        assert!(!chat_name_due(&chat(0), &[json!({ "role": "user", "content": "q" }), json!({ "role": "assistant", "content": " " })]));
        assert_eq!([next_name_rounds(0, true, false), next_name_rounds(0, true, true), next_name_rounds(0, false, false), next_name_rounds(-1, false, false), next_name_rounds(-1, true, false), next_name_rounds(1, false, true)], [1, 2, -1, 2, 1, 2]);
    }
}
