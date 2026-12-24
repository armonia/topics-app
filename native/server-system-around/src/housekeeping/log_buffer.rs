//! `lib/log-cursor.ts`: a process's ring of log lines and the absolute cursor
//! it is read with. Lengths are UTF-16 units, as in Bun.

use serde::{Deserialize, Serialize};

use super::util::{js_len, tail_units};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogBuffer {
    pub output: Vec<String>,
    pub output_bytes: usize,
    pub dropped_lines: usize,
    pub pending_line: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogSlice {
    pub output: String,
    pub offset: usize,
    pub pending: String,
    pub truncated_lines: usize,
}

/// `whole`: `text` is a complete block, its last line is not held back.
pub fn append(buf: &mut LogBuffer, text: &str, max_bytes: usize, whole: bool) {
    if text.is_empty() {
        return;
    }
    let chunk = format!("{}{text}", buf.pending_line);
    let mut parts: Vec<&str> = chunk.split('\n').collect();
    let tail = parts.pop().unwrap_or("");
    if whole && !tail.is_empty() {
        parts.push(tail);
    }
    buf.pending_line = if whole {
        String::new()
    } else if js_len(tail) > max_bytes && max_bytes > 0 {
        tail_units(tail, max_bytes)
    } else {
        // `slice(-0)` keeps the whole string in JavaScript.
        tail.to_owned()
    };
    for line in parts {
        buf.output_bytes += js_len(line);
        buf.output.push(line.to_owned());
    }
    if buf.output_bytes <= max_bytes {
        return;
    }
    let (mut drop, mut freed) = (0, 0);
    while drop + 1 < buf.output.len() && buf.output_bytes - freed > max_bytes {
        freed += js_len(&buf.output[drop]);
        drop += 1;
    }
    if drop > 0 {
        buf.output.drain(..drop);
        buf.output_bytes -= freed;
        buf.dropped_lines += drop;
    }
}

/// A process may die without its last newline.
pub fn flush(buf: &mut LogBuffer) {
    if buf.pending_line.is_empty() {
        return;
    }
    let line = std::mem::take(&mut buf.pending_line);
    buf.output_bytes += js_len(&line);
    buf.output.push(line);
}

pub fn slice_from_cursor(buf: &LogBuffer, offset: usize) -> LogSlice {
    let start = offset.saturating_sub(buf.dropped_lines).min(buf.output.len());
    LogSlice {
        output: buf.output[start..].join("\n"),
        offset: buf.dropped_lines + buf.output.len(),
        pending: buf.pending_line.clone(),
        truncated_lines: buf.dropped_lines.saturating_sub(offset),
    }
}
