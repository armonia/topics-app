//! `server/lib/transcript-fork.ts`: which file continues a session after a
//! resume forked its transcript.

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};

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

fn line_uuid(line: &str) -> Option<String> {
    if !line.contains("\"uuid\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    v.get("uuid").and_then(Value::as_str).filter(|u| !u.is_empty()).map(str::to_string)
}

/// The uuids of the lines in `[0, consumed_bytes)`.
pub fn collect_consumed_uuids(path: &Path, consumed_bytes: u64) -> std::io::Result<HashSet<String>> {
    if consumed_bytes == 0 {
        return Ok(HashSet::new());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)?.take(consumed_bytes).read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).split('\n').filter_map(line_uuid).collect())
}

/// The offset after the last line whose uuid is known, and how many were.
/// The offset counts the decoded text, so invalid UTF-8 shifts it (as in Bun).
pub fn scan_copied_prefix(path: &Path, known: &HashSet<String>, divergence_run: usize) -> std::io::Result<(usize, usize)> {
    let bytes = std::fs::read(path)?;
    let text = String::from_utf8_lossy(&bytes);
    let (mut offset, mut last_end, mut matched, mut unknown_run) = (0, 0, 0, 0);
    for piece in text.split_inclusive('\n') {
        // A partial line at the end is not counted.
        let Some(line) = piece.strip_suffix('\n') else { break };
        offset += piece.len();
        let Some(uuid) = line_uuid(line) else { continue };
        if known.contains(&uuid) {
            last_end = offset;
            matched += 1;
            unknown_run = 0;
        } else {
            unknown_run += 1;
            if unknown_run >= divergence_run {
                break;
            }
        }
    }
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
