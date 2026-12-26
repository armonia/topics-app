//! `server/lib/transcript-fork.ts`: which file continues a session after a
//! resume forked its transcript.

use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use serde::de::{Deserializer, IgnoredAny, MapAccess, Visitor};
use serde::Deserialize;
use serde_json::Value;
use topics_server_core::paths;

use super::util::{mtime_ms, utf16_len};

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkContinuation {
    pub path: String,
    /// The stem of the file.
    pub session_id: String,
    /// Byte offset right after the last known line.
    pub offset: usize,
    /// How many consumed lines the file copies.
    pub matched: usize,
    pub mtime_ms: f64,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rejected {
    pub path: String,
    pub mtime_ms: f64,
}

#[derive(Debug, Default, serde::Serialize)]
pub struct FindForkResult {
    pub found: Option<ForkContinuation>,
    pub rejected: Vec<Rejected>,
}

pub struct FindForkOptions<'a> {
    pub current_path: &'a Path,
    pub consumed_bytes: u64,
    /// "This path already belongs to another tracked session."
    pub is_path_taken: Option<&'a dyn Fn(&str) -> bool>,
    /// The caller's cache of rejections.
    pub skip: Option<&'a dyn Fn(&str, f64) -> bool>,
    pub max_candidates: Option<usize>,
    pub max_scan_bytes: Option<u64>,
    pub divergence_run: Option<usize>,
}

/// The top level `uuid` of a line. Everything else is skipped, not built: these
/// files reach tens of MB, and one tree per line was the biggest user of memory
/// of an idle server.
struct LineUuid(Option<String>);

/// Is this key `uuid`? Answered without keeping the key.
struct IsUuid(bool);

impl<'de> Deserialize<'de> for IsUuid {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Key;
        impl Visitor<'_> for Key {
            type Value = IsUuid;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a key")
            }
            fn visit_str<E: serde::de::Error>(self, key: &str) -> Result<IsUuid, E> {
                Ok(IsUuid(key == "uuid"))
            }
        }
        deserializer.deserialize_str(Key)
    }
}

impl<'de> Deserialize<'de> for LineUuid {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Line;
        impl<'de> Visitor<'de> for Line {
            type Value = LineUuid;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<LineUuid, A::Error> {
                let mut uuid = None;
                while let Some(IsUuid(wanted)) = map.next_key()? {
                    if wanted {
                        // The last one wins, as in `JSON.parse`.
                        uuid = map.next_value::<Value>()?.as_str().map(str::to_string);
                    } else {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(LineUuid(uuid))
            }
        }
        deserializer.deserialize_map(Line)
    }
}

fn line_uuid(line: &str) -> Option<String> {
    if !line.contains("\"uuid\"") {
        return None;
    }
    serde_json::from_str::<LineUuid>(line).ok()?.0.filter(|u| !u.is_empty())
}

/// Calls `each` with every line, its newline included, holding one at a time.
/// `each` answers `false` to stop.
fn for_each_line(source: impl Read, mut each: impl FnMut(&[u8]) -> bool) -> std::io::Result<()> {
    let mut reader = BufReader::with_capacity(64 * 1024, source);
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 || !each(&line) {
            return Ok(());
        }
    }
}

/// The uuids of the lines in `[0, consumed_bytes)`.
pub fn collect_consumed_uuids(path: &Path, consumed_bytes: u64) -> std::io::Result<HashSet<String>> {
    let mut known = HashSet::new();
    if consumed_bytes == 0 {
        return Ok(known);
    }
    for_each_line(std::fs::File::open(path)?.take(consumed_bytes), |line| {
        known.extend(line_uuid(&String::from_utf8_lossy(line)));
        true
    })?;
    Ok(known)
}

/// The offset after the last line whose uuid is known, and how many were.
/// The offset counts the decoded text, so invalid UTF-8 shifts it (as in Bun).
pub fn scan_copied_prefix(path: &Path, known: &HashSet<String>, divergence_run: usize) -> std::io::Result<(usize, usize)> {
    let (mut offset, mut last_end, mut matched, mut unknown_run) = (0, 0, 0, 0);
    for_each_line(std::fs::File::open(path)?, |bytes| {
        let piece = String::from_utf8_lossy(bytes);
        // A partial line at the end is not counted.
        let Some(line) = piece.strip_suffix('\n') else { return false };
        offset += piece.len();
        let Some(uuid) = line_uuid(line) else { return true };
        if known.contains(&uuid) {
            last_end = offset;
            matched += 1;
            unknown_run = 0;
            return true;
        }
        unknown_run += 1;
        unknown_run < divergence_run
    })?;
    Ok((last_end, matched))
}

/// Looks in the project folder of the current transcript for the file that
/// continues the session.
pub fn find_fork_continuation(opts: &FindForkOptions) -> Result<FindForkResult, String> {
    let max_scan = opts.max_scan_bytes.unwrap_or(64 * 1024 * 1024);
    let divergence = opts.divergence_run.unwrap_or(200);
    let mut result = FindForkResult::default();
    // Without the current file there is no proof of kinship.
    let Ok(current) = std::fs::metadata(opts.current_path) else { return Ok(result) };
    let current_mtime = mtime_ms(&current);
    let Some(dir) = opts.current_path.parent() else { return Ok(result) };
    let own = opts.current_path.file_name();
    let Ok(entries) = std::fs::read_dir(dir) else { return Ok(result) };
    let mut names: Vec<PathBuf> = entries.filter_map(|e| Some(e.ok()?.path())).collect();
    names.sort();

    let mut candidates: Vec<(String, f64)> = Vec::new();
    for path in names {
        if !path.to_string_lossy().ends_with(".jsonl") || path.file_name() == own {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        let mtime = mtime_ms(&meta);
        // Only files newer than ours.
        if !meta.is_file() || meta.len() == 0 || mtime <= current_mtime {
            continue;
        }
        let shown = paths::text(&path);
        if opts.skip.is_some_and(|skip| skip(&shown, mtime)) || opts.is_path_taken.is_some_and(|taken| taken(&shown)) {
            continue;
        }
        if meta.len() > max_scan {
            eprintln!("[transcript-fork] candidate skipped, {} bytes > {max_scan}: {shown}", meta.len());
            result.rejected.push(Rejected { path: shown, mtime_ms: mtime });
            continue;
        }
        candidates.push((shown, mtime));
    }
    if candidates.is_empty() {
        return Ok(result);
    }
    candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
    candidates.truncate(opts.max_candidates.unwrap_or(6));

    if opts.consumed_bytes > max_scan {
        eprintln!("[transcript-fork] current transcript too large to look for a fork: {} bytes", opts.consumed_bytes);
        return Ok(result);
    }
    let known = collect_consumed_uuids(opts.current_path, opts.consumed_bytes).map_err(|e| e.to_string())?;
    if known.is_empty() {
        return Ok(result);
    }

    for (path, mtime) in candidates {
        let Ok((offset, matched)) = scan_copied_prefix(Path::new(&path), &known, divergence) else { continue };
        let rejected = Rejected { path: path.clone(), mtime_ms: mtime };
        // The most lines of ours wins; on a tie the newest, which came first.
        if matched == 0 || offset == 0 || result.found.as_ref().is_some_and(|best| matched <= best.matched) {
            result.rejected.push(rejected);
            continue;
        }
        if let Some(best) = result.found.take() {
            result.rejected.push(Rejected { path: best.path, mtime_ms: best.mtime_ms });
        }
        let session_id = Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let session_id = match session_id.strip_suffix(".jsonl") {
            Some(stem) if utf16_len(stem) > 0 => stem.to_string(),
            _ => session_id,
        };
        result.found = Some(ForkContinuation { path, session_id, offset, matched, mtime_ms: mtime });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_top_level_string_is_the_uuid_of_a_line() {
        for (line, want) in [
            (r#"{"a":[{"uuid":"inner"}],"uuid":"u1","z":1e2}"#, Some("u1")),
            (r#"{"uuid":"first","uuid":"last"}"#, Some("last")),
            (r#"{"\u0075uid":"escaped","uuid":""}"#, None),
            (r#"{"x":{"uuid":"inner"}}"#, None),
            (r#"{"uuid":7}"#, None),
            (r#"[{"uuid":"u"}]"#, None),
            (r#"{"uuid":"cut","b":"#, None),
            ("{}", None),
        ] {
            assert_eq!(line_uuid(line).as_deref(), want, "{line}");
        }
    }

    #[test]
    fn the_scan_stops_after_the_copy_and_ignores_a_partial_line() {
        let path = std::env::temp_dir().join(format!("transcript-fork-scan-{}", std::process::id()));
        let line = |id: &str| format!("{{\"uuid\":\"{id}\",\"t\":\"\u{e8}\"}}\n");
        // One byte that is not UTF-8 counts as the three of its replacement.
        let mut bytes = line("a").into_bytes();
        bytes.extend(b"\xff\n");
        bytes.extend(line("b").into_bytes());
        let copied = bytes.len() + 2;
        bytes.extend([line("x"), line("y"), line("a"), r#"{"uuid":"b"}"#.into()].concat().into_bytes());
        std::fs::write(&path, &bytes).unwrap();
        let known: HashSet<String> = ["a", "b"].map(String::from).into();
        assert_eq!(scan_copied_prefix(&path, &known, 2).unwrap(), (copied, 2));
        assert_eq!(scan_copied_prefix(&path, &known, 3).unwrap(), (bytes.len() + 2 - r#"{"uuid":"b"}"#.len(), 3));
        assert_eq!(collect_consumed_uuids(&path, line("a").len() as u64 + 4).unwrap(), ["a".to_string()].into());
        assert_eq!(collect_consumed_uuids(&path, u64::MAX).unwrap().len(), 4);
        let _ = std::fs::remove_file(path);
    }
}
