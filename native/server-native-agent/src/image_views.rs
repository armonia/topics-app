//! `image-views.ts`: how many times a chat has looked at an image, counted in
//! the history, and what is left when it goes. The strings match to the byte.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::api::{AgentMessage, Block, Content};

/// Above this many looks the read is refused (healthy chats reach 8).
pub const MAX_IMAGE_VIEWS: usize = 8;
const VIEWED: &str = "[image already viewed, no longer in context";
const NOT_SHOWN: &str = "[image not shown: the request could not carry it";

static ID_IN_CAPTION: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^[^\n\r\x{2028}\x{2029}]+ \([0-9]+x[0-9]+, image attached\)\n\[image id ([0-9a-f]+-[0-9a-f]+)\]").ok()
});
static ID_ANYWHERE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\[image id ([0-9a-f]+-[0-9a-f]+)\]").ok());

/// CRC32 (the zlib one) and length of the file's bytes.
pub fn content_id(bytes: &[u8]) -> String {
    let crc = !bytes.iter().fold(!0u32, |c, &b| {
        (0..8).fold(c ^ u32::from(b), |c, _| (c >> 1) ^ (0xEDB8_8320 & 0u32.wrapping_sub(c & 1)))
    });
    format!("{crc:08x}-{:x}", bytes.len())
}

/// The lines `read_file` writes under the caption. `views`: looks before this one.
pub fn view_note(id: &str, views: usize) -> String {
    let count = if views > 0 {
        format!(" Opened {} of {MAX_IMAGE_VIEWS} times in this chat.", views + 1)
    } else {
        String::new()
    };
    format!("[image id {id}] Write down what you see now: older images leave the context.{count}")
}

pub fn refusal(path: &str) -> String {
    format!("refused: you have already opened this image {MAX_IMAGE_VIEWS} times in this chat ({path}). It will not be shown again: conclude with what you have.")
}

/// What stands where an image was. `seen` false: it was dropped before any
/// request carried it, so it is not a look and carries no id.
pub fn placeholder_text(path: Option<&str>, caption: Option<&str>, seen: bool) -> String {
    let at = path.map(|p| format!(": {p}")).unwrap_or_default();
    if !seen {
        return format!("{NOT_SHOWN}{at}. Read it again, a few images at a time]");
    }
    let id = caption
        .and_then(|text| capture(&ID_IN_CAPTION, text))
        .map(|id| format!(" [image id {id}]"))
        .unwrap_or_default();
    format!("{VIEWED}{at}{id}. What you concluded about it above still holds]")
}

pub fn is_placeholder(text: &str) -> bool {
    text.starts_with(VIEWED) || text.starts_with(NOT_SHOWN)
}

fn capture<'a>(re: &LazyLock<Option<Regex>>, text: &'a str) -> Option<&'a str> {
    re.as_ref()?.captures(text)?.get(1).map(|m| m.as_str())
}

/// The id of the image a `tool_result` showed, if it showed one.
fn viewed_id(block: &Block) -> Option<&str> {
    let content = block.content.as_ref().filter(|_| block.kind == "tool_result")?;
    let text = match content {
        Value::Array(blocks) => blocks.iter().find(|b| b["type"] == "text")?["text"].as_str()?,
        other => other.as_str()?,
    };
    capture(if text.starts_with(VIEWED) { &ID_ANYWHERE } else { &ID_IN_CAPTION }, text)
}

/// One entry for each look, in the history and in the round under way.
pub fn viewed_ids(history: &[AgentMessage], round: &[Block]) -> Vec<String> {
    let past = history.iter().filter_map(|m| match &m.content {
        Content::Blocks(blocks) => Some(blocks),
        Content::Text(_) => None,
    });
    past.flatten().chain(round).filter_map(viewed_id).map(str::to_owned).collect()
}

/// A reply after message `index` means a request carried it.
pub fn was_sent(messages: &[AgentMessage], index: usize) -> bool {
    messages.iter().skip(index + 1).any(|m| m.role == crate::api::ChatRole::Assistant)
}
