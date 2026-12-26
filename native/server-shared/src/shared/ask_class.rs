//! `shared/ask-class.ts`: the class of a question for a person.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use crate::shared::relay_http::{js_trim, parse_json};

pub const PERSON_ASK_CLASSES: [&str; 6] = ["visual", "money", "public", "people", "irreversible", "decision"];
pub const ASK_CLASSES: [&str; 8] = ["visual", "money", "public", "people", "irreversible", "decision", "technical", "system"];
/// `AskClass` is one of [`ASK_CLASSES`].
pub type AskClass = &'static str;
/// The class a server-written question carries.
pub const SYSTEM_ASK_CLASS: AskClass = "system";

pub const RESTART_ASK_REFUSAL: &str = "restarting the server, the daemon or a Topics service is not a question for a person: it loses nothing. Call POST /__daemon/restart-when-idle (a restart without losses, turns resume) and carry on by yourself.";

/// `parsePersonAskClass`: `raw` as a class only a person answers, or `None`.
pub fn parse_person_ask_class(raw: &Value) -> Option<AskClass> {
    parse_ask_class(raw).filter(|class| PERSON_ASK_CLASSES.contains(class))
}

/// `USER_ASK_REFUSAL`: a question put to the person from a chat with no person class.
pub const USER_ASK_REFUSAL: &str = "question refused: declare its `class`, one of visual, money, public, people, irreversible, decision. A question with no class, or `technical`, is not for the person: decide it yourself, or ask the agent that owns the resource (coordinator, director).";

/// `parseAskClass`.
pub fn parse_ask_class(raw: &Value) -> Option<AskClass> {
    let v = js_trim(raw.as_str()?).to_lowercase();
    ASK_CLASSES.into_iter().find(|c| *c == v)
}

/// `askClassNeedsPerson`: `None` for `system`, where the words decide.
pub fn ask_class_needs_person(class: &str) -> Option<bool> {
    (class != "system").then_some(class != "technical")
}

/// `readList`: a JSON array, or words separated by commas.
pub fn read_list(raw: &str) -> Vec<Value> {
    let text = js_trim(raw);
    if text.starts_with('[') {
        return match parse_json(text) {
            Some(Value::Array(items)) => items,
            _ => Vec::new(),
        };
    }
    text.split(',').map(|w| json!(w)).collect()
}

/// `parseReservedAskClasses`.
pub fn parse_reserved_ask_classes(raw: &Value) -> Vec<AskClass> {
    let list = match raw {
        Value::String(text) => read_list(text),
        Value::Array(items) => items.clone(),
        _ => Vec::new(),
    };
    let mut out: Vec<AskClass> = Vec::new();
    for class in list.iter().filter_map(parse_ask_class) {
        if !out.contains(&class) {
            out.push(class);
        }
    }
    out
}

/// `askClassRefusal`: the refusal of the door, or `None` when the ask may pass.
pub fn ask_class_refusal(ask: &Value, raw_class: &Value, reserved: &[AskClass]) -> Option<String> {
    if reserved.is_empty() || ask.as_str().is_none_or(|a| js_trim(a).is_empty()) || parse_ask_class(raw_class).is_some() {
        return None;
    }
    Some(format!("human_ask needs a class (human_ask_class), one of: {}", ASK_CLASSES.join(", ")))
}

/// `HUMAN_ASK_CLASS_SCHEMA`.
pub fn human_ask_class_schema() -> Value {
    json!({ "type": "string", "enum": ASK_CLASSES, "description": "The class the question is asked under: visual, money, public, people, irreversible, decision (only a person answers), or technical (the system settles it). Required with `human_ask` when the install reserves ask classes." })
}

// `\b` of a JavaScript pattern without the `u` flag is ASCII.
static RESTART_WORD: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i-u:\b(riavvi[0-9a-z_]*|restart[0-9a-z_]*|reboot[0-9a-z_]*|relaunch[0-9a-z_]*|rilanci[0-9a-z_]*)\b)").ok()
});
static EXTERNAL_TARGET: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i-u:\b(router|modem|pc|computer|mac|macchina|machine|vps|host|switch|nas|firewall|stampante|printer|windows|hetzner|wifi|wi-fi|telefono|phone)\b)").ok()
});

/// `restartAskRefusal`.
pub fn restart_ask_refusal(text: &Value) -> Option<&'static str> {
    let text = text.as_str()?;
    // A pattern that failed to build refuses nothing it would not have refused.
    let restart = RESTART_WORD.as_ref()?.is_match(text);
    let external = EXTERNAL_TARGET.as_ref()?.is_match(text);
    (restart && !external).then_some(RESTART_ASK_REFUSAL)
}
