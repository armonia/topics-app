//! `server/lib/chat-transcripts.ts`: the engine's own copy of a chat, the
//! session transcripts each CLI writes outside `topics.db`.

use std::collections::BTreeSet;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use super::disk::{discard, exists};
use super::TrashDoor;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct EngineSession {
    pub engine: String,
    pub session_id: String,
}

#[derive(Debug, Clone)]
pub struct TranscriptHomes {
    /// Claude Code config folders (`~/.claude`, `CLAUDE_CONFIG_DIR`).
    pub claude: Vec<PathBuf>,
    pub codex: PathBuf,
    pub jcode: PathBuf,
    /// Topics' own hard links to Claude transcripts; `None` when there is no on-disk database.
    pub keeper: Option<PathBuf>,
}

/// A session id becomes a file name: nothing but these characters ever does.
fn is_session_id(id: &str) -> bool {
    (8..=128).contains(&id.len())
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `topics` is the native runtime: its only copy of a conversation is the database.
const KNOWN_ENGINES: [&str; 4] = ["claude-code", "codex", "jcode", "topics"];

/// The engines of these sessions whose own copy Topics does not know how to remove.
pub fn unreachable_engines(sessions: &[EngineSession]) -> Vec<String> {
    let unknown: BTreeSet<&str> = sessions.iter().map(|s| s.engine.as_str()).filter(|e| !KNOWN_ENGINES.contains(e)).collect();
    unknown.into_iter().map(str::to_string).collect()
}

/// Names inside `dir`; an absent folder is empty, any other failure is an error (it could be hiding a transcript).
fn list(dir: &Path) -> Result<Vec<String>, String> {
    let told = |e: std::io::Error| format!("{}: {e}", dir.display());
    match fs::read_dir(dir) {
        Ok(entries) => entries.map(|e| Ok(e.map_err(told)?.file_name().to_string_lossy().into_owned())).collect(),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(Vec::new()),
        Err(error) => Err(told(error)),
    }
}

fn claude_paths(home: &Path, id: &str, out: &mut BTreeSet<PathBuf>) -> Result<(), String> {
    let projects = home.join("projects");
    let mut maybe = vec![home.join("file-history").join(id), home.join("session-env").join(id), home.join("debug").join(format!("{id}.txt"))];
    for dir in list(&projects)? {
        maybe.extend([format!("{id}.jsonl"), format!("{id}.jsonl.gz"), id.to_string()].map(|name| projects.join(&dir).join(name)));
    }
    out.extend(maybe.into_iter().filter(|p| exists(p)));
    let todos = home.join("todos");
    out.extend(list(&todos)?.into_iter().filter(|name| name.starts_with(id)).map(|name| todos.join(name)));
    Ok(())
}

fn codex_paths(dir: &Path, id: &str, depth: usize, out: &mut BTreeSet<PathBuf>) -> Result<(), String> {
    for name in list(dir)? {
        let path = dir.join(&name);
        if depth < 3 {
            let Ok(meta) = fs::metadata(&path) else { continue };
            if meta.is_dir() {
                codex_paths(&path, id, depth + 1, out)?;
                continue;
            }
        }
        if name.starts_with("rollout-") && (name.ends_with(&format!("-{id}.jsonl")) || name.ends_with(&format!("-{id}.jsonl.gz"))) {
            out.insert(path);
        }
    }
    Ok(())
}

/// Every file or folder on disk that holds one of these sessions.
pub fn transcript_paths(homes: &TranscriptHomes, sessions: &[EngineSession]) -> Result<BTreeSet<PathBuf>, String> {
    let mut out = BTreeSet::new();
    for EngineSession { engine, session_id } in sessions.iter().filter(|s| is_session_id(&s.session_id)) {
        match engine.as_str() {
            "claude-code" => {
                for home in &homes.claude {
                    claude_paths(home, session_id, &mut out)?;
                }
                out.extend(homes.keeper.iter().map(|dir| dir.join(format!("{session_id}.jsonl"))).filter(|p| exists(p)));
            }
            "codex" => codex_paths(&homes.codex.join("sessions"), session_id, 0, &mut out)?,
            "jcode" => {
                let dir = homes.jcode.join("sessions");
                out.extend(list(&dir)?.into_iter().filter(|name| name.starts_with(&format!("{session_id}."))).map(|name| dir.join(name)));
            }
            _ => {}
        }
    }
    Ok(out)
}

/// Drops the lines of a shared prompt history that belong to these sessions.
/// Other sessions keep appending to it: what arrived while it was being
/// rewritten is read again and carried over, right before the swap.
fn scrub_history(file: &Path, ids: &[&str]) -> Result<(), String> {
    if !exists(file) {
        return Ok(());
    }
    let told = |e: std::io::Error| format!("{}: {e}", file.display());
    let quoted: Vec<String> = ids.iter().map(|id| format!("\"{id}\"")).collect();
    let scrubbed = |bytes: &[u8]| {
        let kept: Vec<&[u8]> = bytes
            .split(|b| *b == b'\n')
            .filter(|line| {
                let line = String::from_utf8_lossy(line);
                !quoted.iter().any(|id| line.contains(id.as_str()))
            })
            .collect();
        kept.join(&b'\n')
    };
    let mut read = fs::read(file).map_err(told)?;
    if scrubbed(&read) == read {
        return Ok(());
    }
    let mut beside = file.as_os_str().to_owned();
    beside.push(format!(".{}.tmp", std::process::id()));
    let beside = PathBuf::from(beside);
    fs::write(&beside, scrubbed(&read)).map_err(told)?;
    fs::set_permissions(&beside, fs::metadata(file).map_err(told)?.permissions()).map_err(told)?;
    loop {
        let now = fs::read(file).map_err(told)?;
        if now == read {
            break;
        }
        // Only an append can be carried over; any other rewrite is scrubbed from the start.
        match now.strip_prefix(read.as_slice()) {
            Some(added) => fs::OpenOptions::new().append(true).open(&beside).and_then(|mut to| to.write_all(&scrubbed(added))).map_err(told)?,
            None => fs::write(&beside, scrubbed(&now)).map_err(told)?,
        }
        read = now;
    }
    fs::rename(&beside, file).map_err(told)
}
/// Removes every transcript of these sessions, or names the first path that would not go.
/// Says whether there was one.
pub fn remove_transcripts(homes: &TranscriptHomes, sessions: &[EngineSession], trash: Option<&TrashDoor>) -> Result<bool, String> {
    let paths = transcript_paths(homes, sessions)?;
    for path in &paths {
        discard(trash, path)?;
    }
    let ids: Vec<&str> = sessions.iter().map(|s| s.session_id.as_str()).filter(|id| is_session_id(id)).collect();
    if !ids.is_empty() {
        for home in &homes.claude {
            scrub_history(&home.join("history.jsonl"), &ids)?;
        }
        scrub_history(&homes.codex.join("history.jsonl"), &ids)?;
    }
    match transcript_paths(homes, sessions)?.first() {
        Some(left) => Err(format!("still on disk: {}", left.display())),
        None => Ok(!paths.is_empty()),
    }
}
