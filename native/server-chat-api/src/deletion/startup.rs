//! `server/lib/startup-items.ts`: the text of what the person's machine starts on
//! its own (macOS LaunchAgents, the scheduled jobs of the channel engine). A file
//! named there is used outside Topics, and "delete forever" leaves it. A machine
//! without them has none.

use std::io::ErrorKind;
use std::path::Path;
use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::Value;

#[allow(clippy::unwrap_used)] // A constant pattern, compiled by the tests.
static ENTITY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&(amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);").unwrap());

fn unescape_xml(text: &str) -> String {
    let decoded = ENTITY.replace_all(text, |found: &Captures| {
        let code = match &found[1] {
            "amp" => return "&".to_string(),
            "lt" => return "<".to_string(),
            "gt" => return ">".to_string(),
            "quot" => return "\"".to_string(),
            "apos" => return "'".to_string(),
            number => number.strip_prefix("#x").map_or_else(|| number[1..].parse().ok(), |hex| u32::from_str_radix(hex, 16).ok()),
        };
        code.and_then(char::from_u32).map_or_else(|| found[0].to_string(), String::from)
    });
    decoded.into_owned()
}

/// UTF-16 big endian from `offset`: how a binary plist stores a string with an accented letter.
fn utf16be(bytes: &[u8], offset: usize) -> String {
    let units = bytes.get(offset..).unwrap_or_default().chunks_exact(2).map(|pair| u16::from_be_bytes([pair[0], pair[1]]));
    char::decode_utf16(units).map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)).collect()
}

/// Every reading of every property list in `dir`. An unreadable one is an error: in doubt nothing goes.
pub(super) fn startup_texts(dir: &Path) -> Result<Vec<String>, String> {
    let told = |e: std::io::Error| format!("{}: {e}", dir.display());
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(told(error)),
    };
    let mut out = Vec::new();
    for entry in entries {
        let path = entry.map_err(told)?.path();
        if !path.to_string_lossy().ends_with(".plist") {
            continue;
        }
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            // A link to nowhere starts nothing.
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("{}: {error}", path.display())),
        };
        out.push(unescape_xml(&String::from_utf8_lossy(&bytes)));
        if bytes.starts_with(b"bplist") {
            out.extend([utf16be(&bytes, 0), utf16be(&bytes, 1)]);
        }
    }
    Ok(out)
}

/// The scheduled jobs of the channel engine whose home is `home`, paused ones too.
/// The engine runs its last good copy when it refuses `jobs.json`, so both count.
/// A file that is there and cannot be read as a list is an error: in doubt nothing goes.
pub(super) fn channel_job_texts(home: &Path) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for name in ["jobs.json", "jobs.last-good.json"] {
        let path = home.join(name);
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("{}: {error}", path.display())),
        };
        let jobs: Vec<Value> = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
        // Written again: no character is left behind a `\u` escape.
        out.push(Value::Array(jobs).to_string());
    }
    Ok(out)
}
