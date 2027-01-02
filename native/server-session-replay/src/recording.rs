//! The shape of a session, and how it is taken from a real one.

use serde_json::{json, Value};

/// One tool call: the characters of its arguments and of its result.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub args: usize,
    pub result: usize,
}

/// One answer of the model: the characters it wrote and the tools it asked for.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Round {
    pub text: usize,
    pub calls: Vec<Call>,
}

/// One message of the person and the rounds it took to answer it.
#[derive(Clone, Debug, PartialEq)]
pub struct Turn {
    pub person: usize,
    pub rounds: Vec<Round>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Recording {
    /// Characters of the instructions the channel gives its chat; 0 for the others.
    pub system: usize,
    pub turns: Vec<Turn>,
}

impl Recording {
    pub fn parse(text: &str) -> Result<Self, String> {
        let v: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let number = |v: &Value, key: &str| v[key].as_u64().map(|n| n as usize).ok_or_else(|| format!("{key}: not a number"));
        let list = |v: &Value, key: &str| v[key].as_array().cloned().ok_or_else(|| format!("{key}: not a list"));
        let mut turns = Vec::new();
        for turn in list(&v, "turns")? {
            let mut rounds = Vec::new();
            for round in list(&turn, "rounds")? {
                let calls = list(&round, "calls")?.iter().map(|c| Ok(Call { args: number(c, "args")?, result: number(c, "result")? })).collect::<Result<_, String>>()?;
                rounds.push(Round { text: number(&round, "text")?, calls });
            }
            turns.push(Turn { person: number(&turn, "person")?, rounds });
        }
        if turns.is_empty() || turns.iter().any(|t| t.rounds.last().is_none_or(|r| !r.calls.is_empty())) {
            return Err("every turn ends with a round that calls no tool".into());
        }
        Ok(Self { system: number(&v, "system")?, turns })
    }

    pub fn to_json(&self) -> Value {
        let call = |c: &Call| json!({ "args": c.args, "result": c.result });
        let round = |r: &Round| json!({ "text": r.text, "calls": r.calls.iter().map(call).collect::<Vec<_>>() });
        let turn = |t: &Turn| json!({ "person": t.person, "rounds": t.rounds.iter().map(round).collect::<Vec<_>>() });
        json!({ "system": self.system, "turns": self.turns.iter().map(turn).collect::<Vec<_>>() })
    }

    /// From the answer of `/api/history/<session>`: lengths only.
    ///
    /// The history keeps the blocks of a turn in order and not the rounds. A round
    /// ends when something is written after its calls, or when a call starts after
    /// the one before it had ended.
    pub fn from_history(history: &Value, system: usize) -> Result<Self, String> {
        let messages = history["messages"].as_array().ok_or("no messages in the history")?;
        let chars = |v: &Value| v.as_str().map_or(0, |s| s.chars().count());
        let mut turns: Vec<Turn> = Vec::new();
        let mut person = 0;
        for message in messages {
            if message["role"] == "user" {
                person += chars(&message["content"]);
                continue;
            }
            let mut rounds = vec![Round::default()];
            let mut ended = 0;
            for block in message["blocks"].as_array().into_iter().flatten() {
                let tool = &block["toolCall"];
                if tool.is_object() {
                    let started = tool["startedAt"].as_u64().unwrap_or(0);
                    if rounds.last().is_some_and(|r| !r.calls.is_empty()) && started >= ended {
                        rounds.push(Round::default());
                    }
                    ended = tool["endedAt"].as_u64().unwrap_or(started).max(ended);
                    let args = tool["argsBytes"].as_u64().unwrap_or(0) as usize;
                    let result = (tool["detailBytes"].as_u64().unwrap_or(0) as usize).saturating_sub(args);
                    rounds.last_mut().unwrap().calls.push(Call { args, result });
                } else if matches!(block["kind"].as_str(), Some("text" | "thinking")) {
                    if rounds.last().is_some_and(|r| !r.calls.is_empty()) {
                        rounds.push(Round::default());
                    }
                    if block["kind"] == "text" {
                        rounds.last_mut().unwrap().text += chars(&block["text"]);
                    }
                }
            }
            if rounds.last().is_some_and(|r| !r.calls.is_empty()) {
                rounds.push(Round::default());
            }
            turns.push(Turn { person: person.max(1), rounds });
            person = 0;
        }
        if turns.is_empty() {
            return Err("no answer in the history".into());
        }
        Ok(Self { system, turns })
    }
}

/// Plain text of a given length, the same every time.
pub fn filler(chars: usize) -> String {
    let mut text = String::with_capacity(chars + 64);
    let mut line = 0;
    while text.len() < chars {
        line += 1;
        text.push_str(&format!("{line:05} the server reads one row of the page and goes on\n"));
    }
    text.truncate(chars);
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_history_gives_its_shape_and_none_of_its_words() {
        let tool = |from: u64, to: u64, args: u64, all: u64| json!({ "kind": "tool", "toolCall": { "startedAt": from, "endedAt": to, "argsBytes": args, "detailBytes": all, "args": { "command": "secret" } } });
        let history = json!({ "messages": [
            { "role": "user", "content": "secret" },
            { "role": "assistant", "content": "x", "blocks": [
                { "kind": "thinking", "text": "secret" },
                tool(10, 20, 5, 105), tool(11, 21, 5, 55), // together
                tool(30, 40, 7, 7),                        // after them
                { "kind": "text", "text": "done" },
            ] },
        ] });
        let recording = Recording::from_history(&history, 0).unwrap();
        let sizes: Vec<Vec<(usize, usize)>> = recording.turns[0].rounds.iter().map(|r| r.calls.iter().map(|c| (c.args, c.result)).collect()).collect();
        assert_eq!(sizes, [vec![(5, 100), (5, 50)], vec![(7, 0)], vec![]]);
        assert_eq!((recording.turns[0].person, recording.turns[0].rounds[2].text), (6, 4));
        let written = recording.to_json().to_string();
        assert!(!written.contains("secret") && !written.contains("done"));
        assert_eq!(Recording::parse(&written).unwrap(), recording);
    }

    #[test]
    fn a_turn_left_on_a_tool_call_is_refused() {
        assert!(Recording::parse(r#"{"system":0,"turns":[{"person":1,"rounds":[{"text":0,"calls":[{"args":1,"result":1}]}]}]}"#).is_err());
        assert!(Recording::parse(r#"{"system":0,"turns":[]}"#).is_err());
    }

    #[test]
    fn filler_has_the_length_asked() {
        assert_eq!([0, 1, 57, 9_000].map(|n| filler(n).len()), [0, 1, 57, 9_000]);
    }
}
