//! `shared/message-blob.ts`: the codec of the heavy columns of `messages`
//! (`blocks`, `tool_calls`): zstd level 3 above 512 UTF-16 units, plain below.

use topics_server_core::rusqlite::types::{Value as SqlValue, ValueRef};

const COMPRESS_THRESHOLD: usize = 512;
/// Larger than any row ever stored; a blob claiming more is refused.
const MAX_DECODED: u64 = 512 * 1024 * 1024;

/// `MACHINE_ROW_KINDS` of `shared/prompt-number.ts`: the marks the SQL readers
/// find with `LIKE`, so a row carrying one stays plain text.
const MACHINE_ROW_KINDS: [&str; 11] = [
    "goal-nudge",
    "hook-nudge",
    "goal-stop",
    "dispatched-envelope",
    "machine-stop",
    "background-notice",
    "process-exit",
    "subagent-result",
    "scheduled-job",
    "card-born",
    "request-audit",
];

/// The two marks a message between sessions carries: its sender and receiver push
/// the row past the threshold, and a steered row packed into a blob slips past the
/// readers that look for it.
const SESSION_ROW_KINDS: [&str; 2] = ["steered", "agent-message"];

pub const MOVED_OUTPUT_MARK: &str = "\"movedOutput\":";

/// Whether [`encode_col`] compresses `text`.
pub fn encodes_as_blob(text: &str) -> bool {
    if text.encode_utf16().count() < COMPRESS_THRESHOLD && !text.contains(MOVED_OUTPUT_MARK) {
        return false;
    }
    !MACHINE_ROW_KINDS.iter().chain(&SESSION_ROW_KINDS).any(|kind| text.contains(&format!("\"kind\":\"{kind}\"")))
}

/// The value to bind for a column: `NULL`, plain text or a zstd blob. A text
/// that cannot be compressed is stored plain, which every reader accepts.
pub fn encode_col(text: Option<&str>) -> SqlValue {
    match text {
        None => SqlValue::Null,
        Some(text) if encodes_as_blob(text) => match zstd::stream::encode_all(text.as_bytes(), 3) {
            Ok(blob) => SqlValue::Blob(blob),
            Err(_) => SqlValue::Text(text.to_string()),
        },
        Some(text) => SqlValue::Text(text.to_string()),
    }
}

/// The text of a column, whatever its storage. A corrupt blob is an error, as
/// Bun's `zstdDecompressSync` throws.
pub fn decode_col(value: ValueRef<'_>) -> Result<Option<String>, String> {
    Ok(match value {
        ValueRef::Null => None,
        ValueRef::Text(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(blob) => Some(decompress(blob)?),
        ValueRef::Integer(n) => Some(n.to_string()),
        ValueRef::Real(n) => Some(topics_server_core::js::number(n)),
    })
}

pub fn decompress(blob: &[u8]) -> Result<String, String> {
    use std::io::Read;
    let decoder = zstd::stream::read::Decoder::new(blob).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    decoder.take(MAX_DECODED).read_to_end(&mut out).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out).into_owned())
}
