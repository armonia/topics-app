//! `server/services/worktree-gc-mode.ts` and `WORKTREE_GC_MODES` of
//! `shared/worktree-settings.ts`: what the timed cleanup may do (list its plan,
//! remove what is saved in full, or act on the whole plan), and why a round may
//! only list although nobody chose that.

use std::path::Path;

use serde_json::{json, Value};
use topics_server_core::js;

use super::disk::{parse_date, Env, HOUR_MS};
use super::idle_sweep::idle_sweep_off_reason;

/// From the least to the most it may remove: the order is what "looser" means.
pub const WORKTREE_GC_MODES: [&str; 3] = ["list", "saved", "remove"];
/// A folder goes by itself only when it is saved in full (`saved.rs`).
pub const DEFAULT_WORKTREE_GC_MODE: &str = "saved";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum GcMode {
    List,
    Saved,
    Remove,
}

impl GcMode {
    pub fn as_str(self) -> &'static str {
        match self {
            GcMode::List => "list",
            GcMode::Saved => "saved",
            GcMode::Remove => "remove",
        }
    }

    /// A value nobody knows never removes.
    fn read(raw: &str) -> GcMode {
        match raw {
            "saved" => GcMode::Saved,
            "remove" => GcMode::Remove,
            _ => GcMode::List,
        }
    }
}

fn clean(raw: &str) -> String {
    raw.trim().to_lowercase()
}

/// `list` wherever it is written; else the setting, then
/// `TOPICS_WORKTREE_GC_MODE`, then the default. A setting that could not be read
/// is `Some("list")`.
pub fn resolve_worktree_gc_mode(setting: Option<&str>, env: Env) -> GcMode {
    let from_env = clean(&env("TOPICS_WORKTREE_GC_MODE").unwrap_or_default());
    if from_env == "list" {
        return GcMode::List;
    }
    let raw = setting.map_or(from_env, clean);
    GcMode::read(if raw.is_empty() { DEFAULT_WORKTREE_GC_MODE } else { &raw })
}

/// The change lets the cleanup remove more than it does now. The modes in force
/// are compared, with and without the environment: a `remove` stored under an
/// environment that says `list` would wake up the day that variable goes.
pub fn worktree_gc_mode_loosens(before: Option<&str>, after: Option<&str>, env: Env) -> bool {
    let without = |_: &str| None;
    [env, &without].iter().any(|e| resolve_worktree_gc_mode(after, *e) > resolve_worktree_gc_mode(before, *e))
}

/// Said once, after the notice is in the app. Until then nothing is removed in `saved`.
const ANNOUNCED_FILE: &str = "announced.json";
/// The mode the server's own environment asks for: the nightly command runs in
/// another one and cannot see it.
const SERVER_ENV_FILE: &str = "server-env.json";
/// From the notice to the first folder that goes, counted from the time on disk.
const NOTICE_WAIT_MS: i64 = 24 * HOUR_MS;

pub(super) fn write_state(dir: &Path, name: &str, value: &Value) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!("{name}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, format!("{}\n", js::stringify(value)))?;
    std::fs::rename(&tmp, dir.join(name))
}

pub fn mark_announced(dir: &Path, folders: usize, bytes: u64, now_ms: i64) -> std::io::Result<()> {
    write_state(dir, ANNOUNCED_FILE, &json!({ "at": js::iso_time(now_ms), "folders": folders, "bytes": bytes }))
}

/// Written at every boot of the server that runs the cleanup.
pub fn record_server_env_mode(dir: &Path, env: Env) -> std::io::Result<()> {
    let mode = Some(clean(&env("TOPICS_WORKTREE_GC_MODE").unwrap_or_default())).filter(|m| !m.is_empty());
    write_state(dir, SERVER_ENV_FILE, &json!({ "mode": mode }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Announcement {
    /// The person has not been told.
    Never,
    /// Told less than a day ago, or in the future of a clock set back.
    Lately,
    Done,
}

pub fn announcement(dir: &Path, now_ms: i64) -> Announcement {
    let at = std::fs::read_to_string(dir.join(ANNOUNCED_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value["at"].as_str().and_then(parse_date));
    match at {
        None => Announcement::Never,
        Some(at) if now_ms - at < NOTICE_WAIT_MS => Announcement::Lately,
        Some(_) => Announcement::Done,
    }
}

fn server_env_says_list(dir: &Path) -> bool {
    let file = dir.join(SERVER_ENV_FILE);
    if !file.exists() {
        return false;
    }
    // There and unreadable: it may be hiding a `list`.
    std::fs::read_to_string(file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).is_none_or(|value| value["mode"] == "list")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupMode {
    /// What this round may do now.
    pub mode: GcMode,
    /// What was chosen, or the default: the rule a preview judges by.
    pub chosen: GcMode,
    /// Why `mode` is narrower than `chosen`.
    pub held: Option<String>,
    /// Nobody has been told yet: this round lists, and the server tells.
    pub first_round: bool,
}

/// The mode in force for a timed round, asked again before every folder. `dir`:
/// the cleanup's folder (`sweep_report_dir`).
pub fn cleanup_mode(dir: &Path, chosen: GcMode, env: Env, now_ms: i64) -> CleanupMode {
    let list = |held: Option<String>, first_round| CleanupMode { mode: GcMode::List, chosen, held, first_round };
    if chosen == GcMode::List {
        return list(None, false);
    }
    if let Some(off) = idle_sweep_off_reason(env, dir) {
        return list(Some(off), false);
    }
    if server_env_says_list(dir) {
        return list(Some("TOPICS_WORKTREE_GC_MODE=list nell'ambiente del server".into()), false);
    }
    if chosen == GcMode::Saved {
        let told = announcement(dir, now_ms);
        if told != Announcement::Done {
            return list(Some("primo giro: avvisa, e per 24 ore elenca soltanto".into()), told == Announcement::Never);
        }
    }
    CleanupMode { mode: chosen, chosen, held: None, first_round: false }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_is_the_default_and_a_list_wins_wherever_it_is_written() {
        let env = |v: Option<&'static str>| move |_: &str| v.map(str::to_owned);
        assert_eq!(resolve_worktree_gc_mode(None, &env(None)), GcMode::Saved);
        assert_eq!(resolve_worktree_gc_mode(Some(" "), &env(None)), GcMode::Saved);
        assert_eq!(resolve_worktree_gc_mode(None, &env(Some(" Remove "))), GcMode::Remove);
        assert_eq!(resolve_worktree_gc_mode(Some("remove"), &env(Some("list"))), GcMode::List);
        assert_eq!(resolve_worktree_gc_mode(Some("list"), &env(Some("remove"))), GcMode::List);
        assert_eq!(resolve_worktree_gc_mode(Some("wipe"), &env(Some("remove"))), GcMode::List);
        // Clearing a person's `list` falls back to the default, which removes.
        assert!(worktree_gc_mode_loosens(Some("list"), None, &env(None)));
        assert!(!worktree_gc_mode_loosens(None, Some("list"), &env(None)));
        assert!(worktree_gc_mode_loosens(None, Some("remove"), &env(Some("list"))));
    }
}
