//! Messages as the request body spells them. The key order of each block is the
//! one the TypeScript builds it with: the body's bytes are what the cache reads.

use serde_json::{Map, Value};

use crate::api::{AgentMessage, Block, ChatRole, Content};

fn put(map: &mut Map<String, Value>, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        map.insert(key.into(), value.into());
    }
}

pub fn block(b: &Block) -> Value {
    let mut m = Map::new();
    m.insert("type".into(), b.kind.clone().into());
    put(&mut m, "text", b.text.clone());
    put(&mut m, "id", b.id.clone());
    put(&mut m, "name", b.name.clone());
    put(&mut m, "input", b.input.clone().map(Value::Object));
    // `tool_result` is written `{type, tool_use_id, content, is_error}`.
    put(&mut m, "tool_use_id", b.tool_use_id.clone());
    put(&mut m, "content", b.content.clone());
    put(&mut m, "is_error", b.is_error);
    put(&mut m, "thinking", b.thinking.clone());
    put(&mut m, "signature", b.signature.clone());
    put(&mut m, "inputTruncated", b.input_truncated);
    put(&mut m, "data", b.data.clone());
    put(&mut m, "tool_name", b.tool_name.clone());
    Value::Object(m)
}

pub fn message(m: &AgentMessage) -> Value {
    let mut map = Map::new();
    let role = match m.role {
        ChatRole::User => "user",
        ChatRole::Assistant => "assistant",
    };
    map.insert("role".into(), role.into());
    let content = match &m.content {
        Content::Text(text) => Value::from(text.as_str()),
        Content::Blocks(blocks) => Value::Array(blocks.iter().map(block).collect()),
    };
    map.insert("content".into(), content);
    Value::Object(map)
}

pub fn messages(all: &[AgentMessage]) -> Value {
    Value::Array(all.iter().map(message).collect())
}

pub fn text_block(text: impl Into<String>) -> Block {
    Block { kind: "text".into(), text: Some(text.into()), ..Block::default() }
}
