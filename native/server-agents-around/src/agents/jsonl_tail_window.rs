//! Complete lines of a growing transcript, one window at a time
//! (`server/lib/jsonl-tail-window.ts`).

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};

pub const TAIL_WINDOW_BYTES: u64 = 16 * 1024 * 1024;
pub const TAIL_LINE_HARD_CAP_BYTES: u64 = 256 * 1024 * 1024;
const BIG_TAIL_LOG_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Default, PartialEq)]
pub struct TailWindow {
    /// Complete, non-empty lines of this window.
    pub lines: Vec<String>,
    /// Bytes consumed from `from`: just past a line feed, or past a skipped over-long line.
    pub consumed_bytes: u64,
    /// Bytes the window held in memory at its widest.
    pub held_bytes: u64,
    /// Set when an over-long line was skipped (the `onSkip` of the source).
    pub skipped_bytes: Option<u64>,
}

pub fn read_tail_window(
    file: &mut File,
    from: u64,
    size: u64,
    window_bytes: Option<u64>,
    hard_cap_bytes: Option<u64>,
) -> io::Result<TailWindow> {
    let hard_cap = hard_cap_bytes.unwrap_or(TAIL_LINE_HARD_CAP_BYTES);
    let rest = size.saturating_sub(from);
    let mut want = rest.min(window_bytes.unwrap_or(TAIL_WINDOW_BYTES));
    loop {
        if want == 0 {
            return Ok(TailWindow::default());
        }
        file.seek(SeekFrom::Start(from))?;
        let mut chunk = Vec::new();
        (&mut *file).take(want).read_to_end(&mut chunk)?;
        let read = chunk.len() as u64;
        let held = TailWindow { held_bytes: read, ..Default::default() };
        if let Some(last) = chunk.iter().rposition(|b| *b == b'\n') {
            let lines = String::from_utf8_lossy(&chunk[..last])
                .split('\n')
                .filter(|l| !l.is_empty())
                .map(str::to_string)
                .collect();
            return Ok(TailWindow { lines, consumed_bytes: last as u64 + 1, ..held });
        }
        // A short read is the end of the file: widening cannot find more bytes.
        if read < want || (from + read >= size && want >= rest) {
            return Ok(held);
        }
        if want >= hard_cap {
            return Ok(TailWindow { consumed_bytes: read, skipped_bytes: Some(read), ..held });
        }
        want = rest.min(want.saturating_mul(2)).min(hard_cap);
    }
}

/// The log line of a pass that held too much, if it did.
pub fn big_tail_read_note(path: &str, held_bytes: u64) -> Option<String> {
    (held_bytes >= BIG_TAIL_LOG_BYTES)
        .then(|| format!("[tail-window] a pass held {} MB of {path}", (held_bytes + 524_288) / 1_048_576))
}
