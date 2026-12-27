//! `shared/browser-ws-chunks.ts`: byte-sized chunks for DOM mirror frames.

use std::collections::HashMap;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};

use crate::shared::relay_crypto::atob;
use crate::shared::relay_http::{decode_utf8, integer, utf16_len};

pub const BROWSER_WS_CHUNK_BYTES: usize = 192 * 1024;
pub const BROWSER_WS_MAX_REASSEMBLED_BYTES: usize = 12 * 1024 * 1024;
const MAX_CHUNKS: usize = BROWSER_WS_MAX_REASSEMBLED_BYTES.div_ceil(BROWSER_WS_CHUNK_BYTES);
const MAX_DATA: usize = (BROWSER_WS_CHUNK_BYTES * 4).div_ceil(3) + 4;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct BrowserWsChunk {
    pub id: String,
    pub index: usize,
    pub total: usize,
    pub data: String,
}

/// `chunkText`.
pub fn chunk_text(text: &str, id: &str) -> Vec<BrowserWsChunk> {
    let parts = text.as_bytes().chunks(BROWSER_WS_CHUNK_BYTES);
    let total = parts.len();
    parts
        .enumerate()
        .map(|(index, part)| BrowserWsChunk { id: id.to_string(), index, total, data: STANDARD.encode(part) })
        .collect()
}

/// `hostEventFrames`: the batch whole, or the event list in pieces.
pub fn host_event_frames(events: &Value, id: &str) -> Vec<String> {
    let stringify = topics_server_core::js::stringify;
    let text = stringify(events);
    if text.len() <= BROWSER_WS_CHUNK_BYTES {
        return vec![stringify(&json!({ "type": "host_dom_events", "events": events }))];
    }
    chunk_text(&text, id)
        .into_iter()
        .map(|c| {
            stringify(&json!({ "type": "host_dom_events_chunk", "id": c.id, "index": c.index, "total": c.total, "data": c.data }))
        })
        .collect()
}

struct Entry {
    total: usize,
    parts: Vec<Option<Vec<u8>>>,
    bytes: usize,
}

/// `BrowserWsChunkAssembler`.
#[derive(Default)]
pub struct BrowserWsChunkAssembler {
    pending: HashMap<String, Entry>,
}

impl BrowserWsChunkAssembler {
    /// The whole text once every piece is in. A value that is not a chunk is
    /// ignored (Bun throws on `null`).
    pub fn add(&mut self, chunk: &Value) -> Option<String> {
        let id = chunk["id"].as_str().filter(|id| utf16_len(id) <= 100)?;
        let data = chunk["data"].as_str().filter(|d| utf16_len(d) <= MAX_DATA)?;
        let index = integer(chunk.get("index"))?;
        let total = integer(chunk.get("total"))?;
        if !(total >= 1.0 && total <= MAX_CHUNKS as f64 && index >= 0.0 && index < total) {
            return None;
        }
        let (index, total) = (index as usize, total as usize);
        let Some(part) = atob(data).filter(|p| p.len() <= BROWSER_WS_CHUNK_BYTES) else {
            self.pending.remove(id);
            return None;
        };
        if !self.pending.contains_key(id) {
            // One message at a time: a new id drops the unfinished one.
            self.pending.clear();
            self.pending.insert(id.to_string(), Entry { total, parts: vec![None; total], bytes: 0 });
        }
        let entry = self.pending.get_mut(id)?;
        let taken = entry.parts.get(index).is_some_and(Option::is_some);
        if entry.total != total || taken || entry.bytes + part.len() > BROWSER_WS_MAX_REASSEMBLED_BYTES {
            self.pending.remove(id);
            return None;
        }
        entry.bytes += part.len();
        *entry.parts.get_mut(index)? = Some(part);
        if entry.parts.iter().any(Option::is_none) {
            return None;
        }
        let entry = self.pending.remove(id)?;
        let bytes: Vec<u8> = entry.parts.into_iter().flatten().flatten().collect();
        Some(decode_utf8(&bytes))
    }
}
