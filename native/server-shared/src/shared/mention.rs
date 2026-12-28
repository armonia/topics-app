//! The note the engine reads under a message that cites something with `@`:
//! the Rust half of `shared/mention.ts`, over the same `mention-cases.json`.

const KINDS_TAB: [&str; 3] = ["chat", "terminal", "task"];
const KINDS_MENTION: [&str; 5] = ["project", "file", "folder", "agent", "channel"];

struct Mention<'a> {
    kind: &'a str,
    id: String,
    name: &'a str,
}

/// `decodeURIComponent` of one segment; a broken escape leaves it as written.
fn decode_segment(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let Some(byte) = bytes.get(at + 1..at + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok()) else {
                return segment.to_string();
            };
            out.push(byte);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| segment.to_string())
}

fn parse_href<'a>(href: &'a str, name: &'a str) -> Option<Mention<'a>> {
    let path = href.split('?').next().unwrap_or_default();
    let (rest, tab_door) = match path.strip_prefix("/tab/") {
        Some(rest) => (rest, true),
        None => (path.strip_prefix("/mention/")?, false),
    };
    let (kind, rest) = rest.split_once('/')?;
    let known = if tab_door { KINDS_TAB.contains(&kind) } else { KINDS_MENTION.contains(&kind) };
    if !known || rest.is_empty() {
        return None;
    }
    let id = if matches!(kind, "project" | "file" | "folder") {
        format!("/{}", rest.split('/').map(decode_segment).collect::<Vec<_>>().join("/"))
    } else {
        decode_segment(rest)
    };
    Some(Mention { kind, id, name })
}

/// The `[@name](href)` that starts at the head of `text`, and its length.
fn link_at(text: &str) -> Option<(Mention<'_>, usize)> {
    let label = text.strip_prefix("[@")?;
    let close = label.find(['[', ']', '\n'])?;
    let name = &label[..close];
    let target = label[close..].strip_prefix("](")?;
    let end = target.find(|c: char| c == '(' || c == ')' || c.is_whitespace())?;
    if name.is_empty() || !target[end..].starts_with(')') {
        return None;
    }
    let mention = parse_href(&target[..end], name)?;
    Some((mention, 2 + name.len() + 2 + end + 1))
}

/// Every mention of a text with where it sits.
fn links(text: &str) -> Vec<(usize, usize, Mention<'_>)> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(found) = text[from..].find("[@") {
        let at = from + found;
        match link_at(&text[at..]) {
            Some((mention, length)) => {
                out.push((at, length, mention));
                from = at + length;
            }
            None => from = at + 1,
        }
    }
    out
}

/// The text a person reads where links are not drawn: `@name`.
pub fn plain_mentions(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    for (at, length, mention) in links(text) {
        out.push_str(&text[copied..at]);
        out.push('@');
        out.push_str(mention.name);
        copied = at + length;
    }
    out.push_str(&text[copied..]);
    out
}

fn note_line(mention: &Mention<'_>) -> String {
    let name = serde_json::Value::from(mention.name).to_string();
    let id = &mention.id;
    match mention.kind {
        "chat" => format!("- chat {name} (topic_id: {id}): read it with read_chat_messages; write to it with send_chat_message, only if asked to."),
        "terminal" => format!("- terminal session {name} (session_id: {id}): resolve_tab with \"/tab/terminal/{id}\" says how to read it."),
        "task" => format!("- card {name} (task_id: {id}): read it with get_task; a card of another project shows in list_tasks with scope \"all\"."),
        "file" => format!("- file {name} (path: {id}): read it with your file tools."),
        "folder" => format!("- folder {name} (path: {id}): look inside it with your file tools."),
        "agent" => format!("- agent {name} (agent_id: {id})"),
        "channel" => format!("- channel {name} (chat: {id})"),
        _ => format!("- project {name} (path: {id})"),
    }
}

/// `None` for a message that cites nothing, and for a command: the CLI takes
/// what follows a command as its arguments.
pub fn mention_note(text: &str) -> Option<String> {
    if text.trim_start().starts_with('/') {
        return None;
    }
    let mut seen: Vec<(String, String)> = Vec::new();
    let mut lines = Vec::new();
    for (_, _, mention) in links(text) {
        let key = (mention.kind.to_string(), mention.id.clone());
        if !seen.contains(&key) {
            seen.push(key);
            lines.push(note_line(&mention));
        }
    }
    if lines.is_empty() {
        return None;
    }
    Some(format!(
        "<mentions>\nWhat the message above cites with @. Citing a thing sends it nothing. Use the tools named below only if you have them.\n{}\n</mentions>",
        lines.join("\n")
    ))
}

pub fn with_mention_note(text: &str) -> String {
    match mention_note(text) {
        Some(note) => format!("{text}\n\n{note}"),
        None => text.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cases_of_the_typescript_half() {
        let cases: serde_json::Value = serde_json::from_str(include_str!("../../../../shared/mention-cases.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let text = case["text"].as_str().unwrap();
            assert_eq!(plain_mentions(text), case["plain"].as_str().unwrap(), "{}", case["name"]);
            assert_eq!(mention_note(text).as_deref(), case["note"].as_str(), "{}", case["name"]);
        }
    }
}
