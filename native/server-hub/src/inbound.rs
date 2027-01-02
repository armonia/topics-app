//! What a window may send on `/ws`: `parseChatWsInbound` and the dispatch of the
//! app branch of `server/routes/ws-message.ts`.
//!
//! The dispatch only says where a frame goes. Whatever needs Bun's state (focus
//! feeds the attention store, subscribe owes a catch-up) is handed to Bun as it
//! came, and so is `ping`: the pong stays behind what Bun sends before it.

use serde_json::{json, Map, Value};

use crate::presence::{Tab, Window};

#[derive(Debug, PartialEq)]
pub enum Action {
    /// Not a frame of the protocol, or one a guest may not send.
    Drop,
    /// For Bun's own handler, byte for byte.
    ToBun,
    /// To the windows focused on a topic, the sender excepted.
    PublishFocused { topic: String, frame: Value },
    /// To every window but the sender.
    PublishOthers(Value),
    PublishAll(Value),
    /// `hello` or `presence:announce` naming this socket's window.
    Presence(Box<Window>),
}

/// JavaScript strings may hold half a surrogate pair (a title cut inside an
/// emoji), which `JSON.stringify` writes as `\udxxx`; serde refuses it.
fn repair_surrogates(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\u") {
        return text.into();
    }
    let unit = |at: usize| text.get(at..at + 6).and_then(|s| s.strip_prefix("\\u")).and_then(|hex| u16::from_str_radix(hex, 16).ok());
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut copied, mut at) = (0, 0);
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        match unit(at) {
            Some(0xd800..=0xdbff) if matches!(unit(at + 6), Some(0xdc00..=0xdfff)) => at += 12,
            Some(0xd800..=0xdfff) => {
                out.push_str(&text[copied..at]);
                out.push_str("\\ufffd");
                at += 6;
                copied = at;
            }
            Some(_) => at += 6,
            // Any other escape: skip both bytes, so `\\ud800` stays literal text.
            None => at += 2,
        }
    }
    out.push_str(&text[copied..]);
    out.into()
}

type Object = Map<String, Value>;

/// `None` fails the frame; `Some(None)` is an optional field left out.
fn optional<T>(object: &Object, key: &str, read: impl Fn(&Value) -> Option<T>) -> Option<Option<T>> {
    match object.get(key) {
        None => Some(None),
        Some(value) => read(value).map(Some),
    }
}

fn string(value: &Value) -> Option<String> {
    value.as_str().map(str::to_string)
}

fn strings(value: &Value) -> Option<Vec<String>> {
    value.as_array()?.iter().map(string).collect()
}

/// zod's `max()` counts UTF-16 units.
fn short(value: &Value, max: usize) -> Option<String> {
    value.as_str().filter(|s| s.encode_utf16().count() <= max).map(str::to_string)
}

fn tabs(value: &Value) -> Option<Vec<Tab>> {
    let list = value.as_array().filter(|list| list.len() <= 200)?;
    list.iter()
        .map(|one| {
            let one = one.as_object()?;
            Some(Tab {
                id: short(one.get("id")?, 400)?,
                kind: short(one.get("type")?, 40)?,
                title: optional(one, "title", |v| short(v, 200))?,
            })
        })
        .collect()
}

fn window(object: &Object, window_id: String, topic_ids: Vec<String>) -> Option<Window> {
    Some(Window {
        window_id,
        label: optional(object, "windowLabel", string)?,
        detached: optional(object, "detached", Value::as_bool)?,
        space_id: optional(object, "spaceId", string)?,
        topic_ids,
        shown_topic_ids: optional(object, "shownTopicIds", strings)?,
        focused_topic_id: optional(object, "focusedTopicId", string)?,
        tabs: optional(object, "tabs", tabs)?,
    })
}

/// A safe integer, as zod's `int()` reads one.
fn integer(value: &Value) -> Option<()> {
    let n = value.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).then_some(())
}

fn read(object: &Object, socket_id: &str, guest: bool) -> Option<Action> {
    let kind = object.get("type")?.as_str()?;
    let text = |key: &str| string(object.get(key)?);
    let action = match kind {
        "ping" => Action::ToBun,
        "focus" => {
            let nullable = |v: &Value| (v.is_null() || v.is_string()).then_some(());
            nullable(object.get("topicId")?)?;
            optional(object, "subject", nullable)?;
            optional(object, "awake", Value::as_bool)?;
            optional(object, "chosen", Value::as_bool)?;
            Action::ToBun
        }
        "subscribe" => {
            strings(object.get("topicIds")?)?;
            Action::ToBun
        }
        "typing" => {
            let topic = text("topicId")?;
            let typed = optional(object, "text", string)?.unwrap_or_default();
            let frame = json!({ "type": "typing", "topicId": topic, "clientId": socket_id, "text": typed });
            Action::PublishFocused { topic, frame }
        }
        "drag:start" | "drag:end" => {
            let frame = json!({ "type": kind, "topicId": text("topicId")?, "sourceWindowId": text("windowId")? });
            Action::PublishOthers(frame)
        }
        "drag:drop" => {
            let mut frame = json!({ "type": "drag:accepted", "topicId": text("topicId")?, "targetWindowId": text("windowId")? });
            if let Some(source) = optional(object, "sourceWindowId", string)? {
                frame["sourceWindowId"] = source.into();
            }
            Action::PublishAll(frame)
        }
        "hello" => {
            object.get("clientVersion")?.as_str()?;
            integer(object.get("protocolVersion")?)?;
            strings(object.get("capabilities")?)?;
            let id = optional(object, "windowId", string)?;
            let topics = optional(object, "topicIds", strings)?.unwrap_or_default();
            let window = window(object, id.clone().unwrap_or_default(), topics)?;
            // The handshake passes for a guest, its presence does not.
            match id {
                Some(id) if !id.is_empty() && !guest => Action::Presence(Box::new(window)),
                _ => Action::Drop,
            }
        }
        "presence:announce" => {
            let window = window(object, text("windowId")?, strings(object.get("topicIds")?)?)?;
            Action::Presence(Box::new(window))
        }
        _ => return None,
    };
    Some(action)
}

/// The frame as a JSON object, as `JSON.parse` reads it.
pub(crate) fn parse(data: &[u8]) -> Option<Map<String, Value>> {
    let text = String::from_utf8_lossy(data);
    match serde_json::from_str::<Value>(&repair_surrogates(&text)) {
        Ok(Value::Object(object)) => Some(object),
        _ => None,
    }
}

pub fn dispatch(data: &[u8], socket_id: &str, guest: bool) -> Action {
    let Some(object) = parse(data) else { return Action::Drop };
    let Some(action) = read(&object, socket_id, guest) else { return Action::Drop };
    let kind = object.get("type").and_then(Value::as_str).unwrap_or_default();
    // The rule of `isGuestInboundFrameAllowed`.
    if guest && !matches!(kind, "ping" | "hello" | "focus" | "subscribe") {
        eprintln!("[hub] guest socket {socket_id} sent '{kind}': dropped");
        return Action::Drop;
    }
    action
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(frame: &str) -> Action {
        dispatch(frame.as_bytes(), "s1", false)
    }

    #[test]
    fn typing_is_rebuilt_with_the_keys_in_buns_order() {
        let Action::PublishFocused { topic, frame } = run(r#"{"text":"hel","extra":1,"topicId":"t","type":"typing"}"#) else { panic!() };
        assert_eq!(topic, "t");
        assert_eq!(frame.to_string(), r#"{"type":"typing","topicId":"t","clientId":"s1","text":"hel"}"#);
    }

    #[test]
    fn a_frame_off_the_schema_is_dropped() {
        for frame in [
            "{not json",
            "[]",
            r#"{"type":"no-such-type"}"#,
            r#"{"type":"focus"}"#,
            r#"{"type":"focus","topicId":3}"#,
            r#"{"type":"typing","topicId":"t","text":null}"#,
            r#"{"type":"subscribe","topicIds":["a",1]}"#,
            r#"{"type":"hello","clientVersion":"1","protocolVersion":1.5,"capabilities":[]}"#,
            r#"{"type":"presence:announce","windowId":"w"}"#,
        ] {
            assert_eq!(run(frame), Action::Drop, "{frame}");
        }
    }

    #[test]
    fn a_guest_may_only_keep_the_socket_and_route_its_own_frames() {
        let guest = |frame: &str| dispatch(frame.as_bytes(), "s1", true);
        assert_eq!(guest(r#"{"type":"ping"}"#), Action::ToBun);
        assert_eq!(guest(r#"{"type":"subscribe","topicIds":[]}"#), Action::ToBun);
        assert_eq!(guest(r#"{"type":"typing","topicId":"t"}"#), Action::Drop);
        assert_eq!(guest(r#"{"type":"presence:announce","windowId":"w","topicIds":[]}"#), Action::Drop);
        assert_eq!(guest(r#"{"type":"hello","clientVersion":"1","protocolVersion":1,"capabilities":[],"windowId":"w"}"#), Action::Drop);
    }

    #[test]
    fn half_an_emoji_does_not_lose_the_frame() {
        let Action::Presence(window) = run(r#"{"type":"presence:announce","windowId":"w","topicIds":[],"tabs":[{"id":"a","type":"chat","title":"x\ud83d"}]}"#) else { panic!() };
        assert_eq!(window.tabs.unwrap()[0].title.as_deref(), Some("x\u{fffd}"));
        assert_eq!(repair_surrogates(r#""\ud83d\ude00 \\ud800""#), r#""\ud83d\ude00 \\ud800""#);
    }
}
