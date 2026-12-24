//! `server/lib/transcript-keeper.ts`: a second name for Claude CLI transcripts,
//! out of reach of the CLI's own cleanup.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use topics_server_core::{paths, rusqlite, rusqlite::Connection};

use super::claude_transcript_path::{claude_transcript_candidates, claude_transcript_path, find_claude_transcript};

/// Nothing but a CLI session id ever becomes a file name here.
fn is_session_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
}

/// The links live next to the database. `None` for an in-memory one.
pub fn keeper_dir_for(db: &Connection) -> Option<PathBuf> {
    let file = db.path().filter(|f| !f.is_empty() && *f != ":memory:")?;
    Some(Path::new(file).parent()?.join("claude-transcripts"))
}

fn kept_path(dir: &Path, session_id: &str) -> Option<PathBuf> {
    is_session_id(session_id).then(|| dir.join(format!("{session_id}.jsonl")))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeepResult {
    Linked,
    Copied,
    Unchanged,
    Missing,
    Invalid,
}

fn private_dirs(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

/// A link (or copy) put in place in one rename.
fn place_at(source: &Path, target: &Path) -> io::Result<KeepResult> {
    if let Some(dir) = target.parent() {
        private_dirs(dir)?;
    }
    let mut tmp = target.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", std::process::id()));
    let tmp = PathBuf::from(tmp);
    let _ = fs::remove_file(&tmp);
    let mut how = KeepResult::Linked;
    if fs::hard_link(source, &tmp).is_err() {
        fs::copy(source, &tmp)?;
        how = KeepResult::Copied;
    }
    fs::rename(&tmp, target)?;
    Ok(how)
}

/// The same file, or a copy as large and not older than the source.
#[cfg(unix)]
fn already_kept(current: &fs::Metadata, source: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (current.ino() == source.ino() && current.dev() == source.dev())
        || (current.nlink() == 1 && current.len() == source.len() && current.modified().ok() >= source.modified().ok())
}

#[cfg(not(unix))]
fn already_kept(current: &fs::Metadata, source: &fs::Metadata) -> bool {
    current.len() == source.len() && current.modified().ok() >= source.modified().ok()
}

/// Keeps `transcript` under `dir`. Idempotent.
pub fn keep_transcript(dir: &Path, session_id: &str, transcript: &Path) -> io::Result<KeepResult> {
    let Some(kept) = kept_path(dir, session_id) else { return Ok(KeepResult::Invalid) };
    let Ok(source) = fs::metadata(transcript) else { return Ok(KeepResult::Missing) };
    if fs::metadata(&kept).is_ok_and(|current| already_kept(&current, &source)) {
        return Ok(KeepResult::Unchanged);
    }
    place_at(transcript, &kept)
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Restored {
    pub path: String,
    pub restored: bool,
}

/// Puts the transcript back where `--resume` looks, when the CLI deleted it.
pub fn restore_transcript(home: &Path, dir: &Path, cwd: &str, session_id: &str) -> io::Result<Option<Restored>> {
    if let Some(present) = find_claude_transcript(home, cwd, session_id) {
        return Ok(Some(Restored { path: paths::text(&present), restored: false }));
    }
    let Some(kept) = kept_path(dir, session_id).filter(|k| k.exists()) else { return Ok(None) };
    // The CLI files a session under its resolved cwd: the first candidate.
    let Some(target) = claude_transcript_candidates(home, cwd, session_id).into_iter().next() else { return Ok(None) };
    place_at(&kept, &target)?;
    // A fresh mtime, or the next cleanup deletes it again before the resume.
    let now = SystemTime::now();
    fs::File::options().write(true).open(&target)?.set_times(fs::FileTimes::new().set_accessed(now).set_modified(now))?;
    Ok(Some(Restored { path: paths::text(&target), restored: true }))
}

fn head(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

/// The door the resume points use: never fails, logs when it puts something back.
pub fn restore_swept_transcript(home: &Path, db: Option<&Connection>, cwd: Option<&str>, session_id: Option<&str>, who: &str) -> bool {
    let (Some(db), Some(cwd), Some(id)) = (db, cwd.filter(|s| !s.is_empty()), session_id.filter(|s| !s.is_empty())) else { return false };
    let Some(dir) = keeper_dir_for(db) else { return false };
    match restore_transcript(home, &dir, cwd, id) {
        Ok(Some(r)) if r.restored => {
            eprintln!("[transcript-keeper] {who}: transcript {} deleted by the CLI cleanup, put back at {}", head(id), r.path);
            true
        }
        Ok(_) => false,
        Err(error) => {
            eprintln!("[transcript-keeper] {who}: could not put back transcript {}: {error}", head(id));
            false
        }
    }
}

struct LiveSession {
    id: String,
    known: Vec<PathBuf>,
}

/// The sessions Topics can still resume. An error means nothing may be pruned.
fn live_sessions(home: &Path, db: &Connection) -> rusqlite::Result<Vec<LiveSession>> {
    let mut order: Vec<LiveSession> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut add = |id: String, path: Option<PathBuf>| {
        if !is_session_id(&id) {
            return;
        }
        let i = *at.entry(id.clone()).or_insert_with(|| {
            order.push(LiveSession { id, known: Vec::new() });
            order.len() - 1
        });
        if let (Some(session), Some(path)) = (order.get_mut(i), path) {
            session.known.push(path);
        }
    };
    let pairs = |sql: &str| -> rusqlite::Result<Vec<(String, Option<String>)>> {
        let mut query = db.prepare(sql)?;
        let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
        rows
    };
    for (id, path) in pairs("SELECT claude_session_id AS id, jsonl_path AS path FROM claude_code_sessions WHERE claude_session_id IS NOT NULL")? {
        add(id, path.filter(|p| !p.is_empty()).map(PathBuf::from));
    }
    for (id, cwd) in pairs("SELECT claude_session_id AS id, cwd FROM terminal_sessions WHERE claude_session_id IS NOT NULL")? {
        let path = cwd.filter(|c| !c.is_empty() && !id.is_empty()).map(|c| claude_transcript_path(home, &c, &id));
        add(id, path);
    }
    Ok(order)
}

/// Where each of `ids` sits, from one read of every project folder.
fn locate_transcripts(home: &Path, ids: &HashSet<&str>) -> HashMap<String, PathBuf> {
    let mut found = HashMap::new();
    if ids.is_empty() {
        return found;
    }
    let Ok(dirs) = fs::read_dir(home.join(".claude").join("projects")) else { return found };
    let mut dirs: Vec<PathBuf> = dirs.filter_map(|e| Some(e.ok()?.path())).collect();
    dirs.sort();
    for dir in dirs {
        let Ok(names) = fs::read_dir(&dir) else { continue };
        for entry in names.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".jsonl") else { continue };
            if ids.contains(id) {
                found.entry(id.to_string()).or_insert_with(|| entry.path());
            }
        }
    }
    found
}

#[derive(Debug, Default, PartialEq, serde::Serialize)]
pub struct KeepPass {
    pub kept: usize,
    pub pruned: usize,
}

/// One pass: keeps every resumable transcript and drops the other links.
pub fn keep_live_transcripts(home: &Path, db: &Connection) -> KeepPass {
    let mut pass = KeepPass::default();
    let Some(dir) = keeper_dir_for(db) else { return pass };
    let live = match live_sessions(home, db) {
        Ok(live) => live,
        Err(_) => {
            eprintln!("[transcript-keeper] session tables unreadable: nothing kept, nothing dropped");
            return pass;
        }
    };
    let known: HashMap<&str, &PathBuf> = live.iter().filter_map(|s| Some((s.id.as_str(), s.known.iter().find(|p| p.exists())?))).collect();
    let missing: HashSet<&str> = live.iter().map(|s| s.id.as_str()).filter(|id| !known.contains_key(id)).collect();
    let located = locate_transcripts(home, &missing);
    for session in &live {
        let Some(transcript) = known.get(session.id.as_str()).copied().or_else(|| located.get(&session.id)) else { continue };
        match keep_transcript(&dir, &session.id, transcript) {
            Ok(KeepResult::Linked | KeepResult::Copied) => pass.kept += 1,
            Ok(_) => {}
            Err(error) => eprintln!("[transcript-keeper] could not keep {}: {error}", head(&session.id)),
        }
    }
    let ids: HashSet<&str> = live.iter().map(|s| s.id.as_str()).collect();
    for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.strip_suffix(".jsonl").is_some_and(|id| !ids.contains(id)) && fs::remove_file(entry.path()).is_ok() {
            pass.pruned += 1;
        }
    }
    pass
}
