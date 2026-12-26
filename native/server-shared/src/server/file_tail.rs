//! `server/lib/file-tail.ts`: following a log that somebody else writes.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};

/// More than this in one read is not shown.
pub const TAIL_MAX_BYTES: u64 = 1024 * 1024;

/// `TextDecoder` in streaming mode: a character split across two reads is kept
/// for the next, and a byte order mark at the start of the stream is dropped.
#[derive(Debug, Default)]
pub struct Decoder {
    pending: Vec<u8>,
    started: bool,
}

impl Decoder {
    pub fn decode(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        let mut used = 0;
        for chunk in self.pending.utf8_chunks() {
            out.push_str(chunk.valid());
            used += chunk.valid().len();
            let bad = chunk.invalid();
            if bad.is_empty() {
                continue;
            }
            // An unfinished character at the very end waits for its bytes.
            let at_end = used + bad.len() == self.pending.len();
            if at_end && std::str::from_utf8(bad).err().is_some_and(|e| e.error_len().is_none()) {
                break;
            }
            out.push('\u{fffd}');
            used += bad.len();
        }
        self.pending.drain(..used);
        if !self.started && !out.is_empty() {
            self.started = true;
            if out.starts_with('\u{feff}') {
                out.remove(0);
            }
        }
        out
    }
}

#[derive(Debug)]
pub struct FileTail {
    pub path: String,
    /// The next byte to read.
    pub offset: u64,
    pub decoder: Decoder,
}

#[derive(Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Tail {
    pub text: String,
    pub skipped: u64,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct FileEnd {
    pub text: String,
    pub size: u64,
}

pub fn open_tail(path: &str, offset: u64) -> FileTail {
    FileTail { path: path.to_string(), offset, decoder: Decoder::default() }
}

/// Up to `length` bytes from `from`.
fn read_at(file: &mut File, from: u64, length: u64) -> io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(from))?;
    let mut bytes = Vec::new();
    file.take(length).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// What the file gained since the last read. A file that is not there reads as
/// nothing.
pub fn read_tail(tail: &mut FileTail, max_bytes: u64) -> io::Result<Tail> {
    let Ok(mut file) = File::open(&tail.path) else { return Ok(Tail::default()) };
    let size = file.metadata()?.len();
    // Truncated by its writer: start over.
    if size < tail.offset {
        tail.offset = 0;
        tail.decoder = Decoder::default();
    }
    let mut skipped = 0;
    if size - tail.offset > max_bytes {
        skipped = size - max_bytes - tail.offset;
        tail.offset = size - max_bytes;
    }
    if size == tail.offset {
        return Ok(Tail { text: String::new(), skipped });
    }
    let bytes = read_at(&mut file, tail.offset, size - tail.offset)?;
    tail.offset += bytes.len() as u64;
    Ok(Tail { text: tail.decoder.decode(&bytes), skipped })
}

/// The last `max_bytes` of a file from the first whole line, and its size.
/// `None` when there is no file.
pub fn read_file_end(path: &str, max_bytes: u64) -> io::Result<Option<FileEnd>> {
    let Ok(mut file) = File::open(path) else { return Ok(None) };
    let size = file.metadata()?.len();
    let start = size.saturating_sub(max_bytes);
    let bytes = read_at(&mut file, start, size - start)?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if start > 0 {
        if let Some(line_end) = text.find('\n') {
            text.drain(..=line_end);
        }
    }
    Ok(Some(FileEnd { text, size: start + bytes.len() as u64 }))
}

/// Cut a log that a live process writes down to its last `keep_bytes`, from the
/// first whole line, in place, and move the tail with the cut.
pub fn shrink_log(tail: &mut FileTail, keep_bytes: u64) -> io::Result<()> {
    let Ok(mut file) = OpenOptions::new().read(true).write(true).open(&tail.path) else { return Ok(()) };
    let size = file.metadata()?.len();
    if size <= keep_bytes {
        return Ok(());
    }
    let window = read_at(&mut file, size - keep_bytes, keep_bytes)?;
    let kept = match window.iter().position(|&b| b == b'\n') {
        Some(line_end) => &window[line_end + 1..],
        None => &window[..],
    };
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(kept)?;
    tail.offset = tail.offset.saturating_sub(size - kept.len() as u64);
    Ok(())
}
