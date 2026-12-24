//! Orphaned offload rounds (`lib/offload-orphans.ts`): a `<repo>_<hash>` folder
//! no live process names and nothing changed in for the declared idle time.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::api::processes::{spawn_timeout, SpawnOptions};
use crate::nodes::jsval::now_ms;
use crate::ports::nodes::Runner;

static ROUND_NAME: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)^[^\n\r]+_[0-9a-f]{6,}$").ok());

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OffloadRound {
    pub name: String,
    pub path: String,
    pub mtime_ms: f64,
}

fn norm(s: &str) -> String {
    s.replace('\\', "/").to_lowercase()
}

/// Which rounds are orphans.
pub fn pick_orphans(rounds: Vec<OffloadRound>, lines: &[String], now: f64, after_min: f64) -> Vec<OffloadRound> {
    let haystack: Vec<String> = lines.iter().map(|l| norm(l)).collect();
    rounds
        .into_iter()
        .filter(|r| {
            ROUND_NAME.as_ref().is_some_and(|re| re.is_match(&r.name))
                && now - r.mtime_ms >= after_min * 60_000.0
                && !haystack.iter().any(|l| l.contains(&norm(&r.path)))
        })
        .collect()
}

pub trait OffloadDeps: Send + Sync {
    fn list_rounds(&self, root: &str) -> impl Future<Output = Vec<OffloadRound>> + Send;
    /// Command lines of every live process; `Err` when the list cannot be trusted.
    fn command_lines(&self) -> impl Future<Output = Result<Vec<String>, String>> + Send;
    fn remove(&self, path: &str) -> impl Future<Output = Result<(), String>> + Send;
    fn now_ms(&self) -> f64;
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct OffloadSweep {
    pub removed: Vec<String>,
    pub failed: Vec<String>,
}

pub async fn sweep_offload_orphans(root: Option<&str>, after_min: Option<f64>, deps: &impl OffloadDeps) -> OffloadSweep {
    let mut out = OffloadSweep::default();
    let (Some(root), Some(after_min)) = (root.filter(|r| !r.is_empty()), after_min.filter(|a| *a != 0.0)) else { return out };
    // Without a trustworthy process list every round looks unused: skip the pass.
    let Ok(lines) = deps.command_lines().await else { return out };
    if lines.is_empty() {
        return out;
    }
    let rounds = deps.list_rounds(root).await;
    for orphan in pick_orphans(rounds, &lines, deps.now_ms(), after_min) {
        match deps.remove(&orphan.path).await {
            Ok(()) => out.removed.push(orphan.name),
            Err(_) => out.failed.push(orphan.name),
        }
    }
    out
}

fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

/// Newest change among the folder and its direct children.
fn newest_change(dir: &Path) -> std::io::Result<f64> {
    let mut newest = mtime_ms(&std::fs::metadata(dir)?);
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let m = std::fs::metadata(entry.path()).map(|m| mtime_ms(&m)).unwrap_or(0.0);
        newest = newest.max(m);
    }
    Ok(newest)
}

fn list(root: PathBuf) -> Vec<OffloadRound> {
    let mut rounds: Vec<OffloadRound> = std::fs::read_dir(&root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            std::fs::metadata(&path).ok().filter(|m| m.is_dir())?;
            Some(OffloadRound {
                name: entry.file_name().to_string_lossy().into_owned(),
                mtime_ms: newest_change(&path).ok()?,
                path: path.to_string_lossy().into_owned(),
            })
        })
        .collect();
    rounds.sort_by(|a, b| a.name.cmp(&b.name));
    rounds
}

/// The real machine.
pub struct SystemOffload<R>(pub R);

impl<R: Runner> OffloadDeps for SystemOffload<R> {
    async fn list_rounds(&self, root: &str) -> Vec<OffloadRound> {
        let root = PathBuf::from(root);
        tokio::task::spawn_blocking(move || list(root)).await.unwrap_or_default()
    }

    async fn command_lines(&self) -> Result<Vec<String>, String> {
        let argv: &[&str] = if cfg!(windows) {
            &["powershell.exe", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"]
        } else {
            &["ps", "-axww", "-o", "args="]
        };
        let options = SpawnOptions { timeout: spawn_timeout::QUERY, ..Default::default() };
        let result = self.0.run(argv.iter().map(|a| a.to_string()).collect(), options).await;
        // A deadline leaves partial output that must not be trusted.
        if result.spawn_failed || result.timed_out || result.exit_code != Some(0) {
            return Err(format!("process list unavailable: {}", argv[0]));
        }
        Ok(result.stdout.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).filter(|l| !l.is_empty()).map(String::from).collect())
    }

    async fn remove(&self, path: &str) -> Result<(), String> {
        let path = PathBuf::from(path);
        let removed = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(path)).await.map_err(|e| e.to_string())?;
        match removed {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }

    fn now_ms(&self) -> f64 {
        now_ms() as f64
    }
}
