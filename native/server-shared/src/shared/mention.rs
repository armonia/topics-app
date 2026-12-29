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

/// The href drops the leading slash of an absolute path; a Windows drive had none.
fn absolute(path: String) -> String {
    let drive = matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic());
    if drive { path } else { format!("/{path}") }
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
        absolute(rest.split('/').map(decode_segment).collect::<Vec<_>>().join("/"))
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

/// How many cited things one message tells the engine.
pub const MENTION_MAX: usize = 30;
/// Characters of another project's card description the note carries.
const CARD_TEXT_MAX: usize = 1500;

/// What the server knows about one cited thing for whoever wrote the message:
/// an object by `kind:id`, each `{"hidden":true}` or
/// `{"card":{"title","status","description"}}`. `Null`: nothing is known.
pub type MentionFacts = serde_json::Value;

/// The `(kind, id)` of every mention of a text, each once, with its name.
pub fn mentions_in(text: &str) -> Vec<(String, String, String)> {
    let mut out: Vec<(String, String, String)> = Vec::new();
    for (_, _, mention) in links(text) {
        if !out.iter().any(|(kind, id, _)| kind == mention.kind && *id == mention.id) {
            out.push((mention.kind.to_string(), mention.id, mention.name.to_string()));
        }
    }
    out
}

fn card_line(id: &str, card: &serde_json::Value) -> String {
    let title = serde_json::Value::from(card["title"].as_str().unwrap_or_default()).to_string();
    let status = card["status"].as_str().unwrap_or_default();
    let description = card["description"].as_str().unwrap_or_default().trim();
    let head = format!("- card {title} (task_id: {id}): it is on another project's board, so get_task cannot read it. Its status is {status}.");
    if description.is_empty() {
        return format!("{head} It has no description.");
    }
    let cut = if description.chars().count() > CARD_TEXT_MAX { format!(", cut at {CARD_TEXT_MAX} characters") } else { String::new() };
    let body: String = description.chars().take(CARD_TEXT_MAX).collect();
    format!("{head} Its description{cut}:\n    {}", body.replace('\n', "\n    "))
}

fn note_line(kind: &str, id: &str, name: &str, fact: &serde_json::Value) -> String {
    let name = serde_json::Value::from(name).to_string();
    match kind {
        "chat" => format!("- chat {name} (topic_id: {id}): read it with read_chat_messages; write to it with send_chat_message, only if asked to."),
        "terminal" => format!("- terminal session {name} (session_id: {id}): resolve_tab with \"/tab/terminal/{id}\" says how to read it."),
        "task" if fact["card"].is_object() => card_line(id, &fact["card"]),
        "task" => format!("- card {name} (task_id: {id}): read it with get_task; a card of another project shows in list_tasks with scope \"all\"."),
        "file" => format!("- file {name} (path: {id}): read it with your file tools."),
        "folder" => format!("- folder {name} (path: {id}): look inside it with your file tools."),
        "agent" => format!("- agent {name} (agent_id: {id}): a configured channel agent, not one of your sub-agents, so send_to_agent and read_agent do not take this id and no tool writes to it. GET /api/agent-config on this server lists it under this id, with its workspace folder, chats and jobs."),
        "channel" => format!("- channel {name} (chat: {id}): the id of a chat on a messaging platform, not a Topics topic_id, so read_chat_messages and send_chat_message do not take it and no tool posts there. Use the id to name that chat to the person or in the channel settings."),
        _ => format!("- project {name} (path: {id})"),
    }
}

/// `None` for a message that cites nothing its writer may see, and for a
/// command: the CLI takes what follows a command as its arguments.
pub fn mention_note_with(text: &str, facts: &MentionFacts) -> Option<String> {
    if text.trim_start().starts_with('/') {
        return None;
    }
    let none = serde_json::Value::Null;
    let fact = |kind: &str, id: &str| facts.get(format!("{kind}:{id}")).unwrap_or(&none);
    let told: Vec<_> = mentions_in(text).into_iter().filter(|(kind, id, _)| fact(kind, id)["hidden"] != true).collect();
    if told.is_empty() {
        return None;
    }
    let mut lines: Vec<String> = told.iter().take(MENTION_MAX).map(|(kind, id, name)| note_line(kind, id, name, fact(kind, id))).collect();
    if told.len() > MENTION_MAX {
        lines.push(format!("({} more cited, not listed: a message tells {MENTION_MAX} at most.)", told.len() - MENTION_MAX));
    }
    Some(format!(
        "<mentions>\nWhat the message above cites with @. Citing a thing sends it nothing. Use the tools named below only if you have them.\n{}\n</mentions>",
        lines.join("\n")
    ))
}

pub fn with_mention_note_of(text: &str, facts: &MentionFacts) -> String {
    match mention_note_with(text, facts) {
        Some(note) => format!("{text}\n\n{note}"),
        None => text.to_string(),
    }
}

/// The note when nothing is known about the things cited.
pub fn with_mention_note(text: &str) -> String {
    with_mention_note_of(text, &serde_json::Value::Null)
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
            assert_eq!(mention_note_with(text, &case["facts"]).as_deref(), case["note"].as_str(), "{}", case["name"]);
        }
    }
}
