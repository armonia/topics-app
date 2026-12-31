//! The rollout codex writes for its own session (`server/lib/codex-session.ts`)
//! and the tab title read from it (`server/lib/codex-transcript-title.ts`).

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

pub fn sessions_root(codex_home: Option<&str>, home: &Path) -> PathBuf {
    codex_home.filter(|h| !h.is_empty()).map_or_else(|| home.join(".codex"), PathBuf::from).join("sessions")
}

fn entries(dir: &Path, folders: bool) -> Vec<String> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| if folders { t.is_dir() } else { t.is_file() }))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect()
}

/// `year/month/day`, newest first.
fn day_folders(root: &Path) -> Vec<PathBuf> {
    let mut days: Vec<(String, PathBuf)> = Vec::new();
    for y in entries(root, true) {
        for m in entries(&root.join(&y), true) {
            for d in entries(&root.join(&y).join(&m), true) {
                days.push((format!("{y}/{m}/{d}"), root.join(&y).join(&m).join(&d)));
            }
        }
    }
    days.sort_by(|a, b| b.0.cmp(&a.0));
    days.into_iter().map(|d| d.1).collect()
}

fn rollouts(dir: &Path) -> impl Iterator<Item = String> {
    entries(dir, false).into_iter().filter(|f| f.starts_with("rollout-") && f.ends_with(".jsonl"))
}

fn first_line(file: &Path) -> Option<String> {
    let mut buffer = Vec::new();
    fs::File::open(file).ok()?.take(65_536).read_to_end(&mut buffer).ok()?;
    let short = buffer.len() < 65_536;
    let text = String::from_utf8_lossy(&buffer);
    match text.split_once('\n') {
        Some((line, _)) => Some(line.to_string()),
        None => short.then(|| text.to_string()),
    }
}

/// The newest rollout of the three latest days written by an interactive codex in `cwd`.
pub fn discover(root: &Path, cwd: &str, since_ms: i64) -> Option<String> {
    let mut best: Option<(i64, String)> = None;
    for dir in day_folders(root).into_iter().take(3) {
        for name in rollouts(&dir) {
            let file = dir.join(name);
            let Some(meta) = first_line(&file).and_then(|l| serde_json::from_str::<Value>(&l).ok()) else { continue };
            let p = &meta["payload"];
            let (Some(id), Some(at)) = (p["id"].as_str(), p["cwd"].as_str()) else { continue };
            let subagent = p["thread_source"] == "subagent" || !p["source"]["subagent"].is_null();
            let other_originator = p["originator"].as_str().is_some_and(|o| !o.is_empty() && o != "codex-tui");
            if meta["type"] != "session_meta" || subagent || other_originator || at != cwd {
                continue;
            }
            let Some(mtime) = fs::metadata(&file).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()) else { continue };
            let mtime = mtime.as_millis() as i64;
            if mtime >= since_ms - 5000 && best.as_ref().is_none_or(|b| mtime > b.0) {
                best = Some((mtime, id.to_string()));
            }
        }
    }
    best.map(|b| b.1)
}

pub fn rollout_path(root: &Path, id: &str) -> Option<PathBuf> {
    if id.is_empty() {
        return None;
    }
    let suffix = format!("-{id}.jsonl");
    day_folders(root).into_iter().find_map(|dir| rollouts(&dir).find(|f| f.ends_with(&suffix)).map(|f| dir.join(f)))
}

/// The latest thing the person typed, else the first. Bun scans incrementally;
/// here the file is read whole, with the same answer.
pub fn session_title(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    let mut last = None;
    for line in String::from_utf8_lossy(&bytes).lines() {
        let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
        if event["type"] != "event_msg" || event["payload"]["type"] != "user_message" {
            continue;
        }
        let message = event["payload"]["message"].as_str().unwrap_or("").trim();
        let markup = message.starts_with('<') || message.starts_with('#') || message.starts_with("The following is the Codex agent history");
        if !message.is_empty() && !markup {
            last = Some(message.split_whitespace().collect::<Vec<_>>().join(" "));
        }
    }
    last.map(|title| String::from_utf16_lossy(&title.encode_utf16().take(80).collect::<Vec<_>>()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers CODEXSESS-01, TITLE-02
    #[test]
    fn a_rollout_is_found_by_folder_and_titled_by_its_last_prompt() {
        let root = std::env::temp_dir().join(format!("s5-codex-{}", std::process::id()));
        let day = root.join("2026/01/02");
        fs::create_dir_all(&day).unwrap();
        let file = day.join("rollout-x-abc.jsonl");
        let say = |m: &str| format!("{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"{m}\"}}}}\n");
        let meta = "{\"type\":\"session_meta\",\"payload\":{\"id\":\"abc\",\"cwd\":\"/w\"}}\n";
        fs::write(&file, format!("{meta}{}{}{}", say("first"), say("  second   one "), say("<context>"))).unwrap();
        assert_eq!(discover(&root, "/w", 0).as_deref(), Some("abc"));
        assert_eq!(discover(&root, "/other", 0), None);
        assert_eq!(rollout_path(&root, "abc"), Some(file.clone()));
        assert_eq!(session_title(&file).as_deref(), Some("second one"));
        fs::remove_dir_all(root).unwrap();
    }
}
