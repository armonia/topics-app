//! The chats that wait for the person of this install BY NAME, as rows of the list the badge counts. Apart from the
//! cards: this reads the end-of-work verdicts only. `ask_of_owner` is `shared/ask-of-owner.ts`, held to it by
//! `shared/ask-of-owner.cases.json`.

use std::collections::HashSet;

use serde_json::{json, Value};

use super::needs_you::merge_needs_you;

/// What `waits` asks of the person called `owner`, in the asker's words; None when no wait names them.
pub fn ask_of_owner(waits: &[Value], owner: &str) -> Option<String> {
    let first = owner.split_whitespace().next()?.to_lowercase();
    waits.iter().filter(|w| w["kind"] == "person").find_map(|w| {
        let label = w["label"].as_str().unwrap_or("");
        let (who, what) = label.split_once(':').unwrap_or((label, ""));
        let who = who.to_lowercase();
        (who.split(|c: char| !c.is_alphanumeric()).next() == Some(first.as_str())).then(|| what.trim().to_string())
    })
}

/// What the list needs of a chat that is still here: its name, and since when it stands.
pub struct NamedChat {
    pub name: String,
    pub since: Option<i64>,
}

/// `rows` with one row more for each chat of `states` (topic id to verdict) that waits for `owner` by name. A chat
/// already there is not said twice: by its own row, or in `taken` (it has a question open, or a card that waits).
/// `chat` answers None for an archived chat or one that is gone.
pub fn with_named_chats(rows: Vec<Value>, states: &Value, owner: &str, taken: &HashSet<String>, chat: &dyn Fn(&str) -> Option<NamedChat>) -> Vec<Value> {
    let said: HashSet<String> = rows.iter().filter_map(|r| r["key"].as_str().map(str::to_string)).collect();
    let more: Vec<Value> = states
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(id, _)| !taken.contains(*id) && !said.contains(&format!("topic:{id}")))
        .filter(|(_, state)| state["waits"].as_array().is_some_and(|waits| ask_of_owner(waits, owner).is_some()))
        .filter_map(|(id, _)| {
            let here = chat(id)?;
            Some(json!({ "key": format!("topic:{id}"), "source": "chat", "title": here.name, "reason": "chat",
                "class": null, "due": null, "since": here.since, "link": null, "taskId": null }))
        })
        .collect();
    if more.is_empty() {
        return rows;
    }
    let all: Vec<Value> = rows.into_iter().chain(more).collect();
    merge_needs_you(&all)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers HOLD-31, HUBBR-06
    #[test]
    fn a_name_is_read_as_the_page_reads_it() {
        let table: Value = serde_json::from_str(include_str!("../../../../shared/ask-of-owner.cases.json")).unwrap();
        for case in table["cases"].as_array().unwrap() {
            let got = case["owner"].as_str().and_then(|owner| ask_of_owner(case["waits"].as_array().unwrap(), owner));
            assert_eq!(got, case["ask"].as_str().map(str::to_string), "{}", case["name"]);
        }
    }
}
