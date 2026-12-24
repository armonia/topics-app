//! `server/services/worktree-ready.ts`: what a new checkout gets from its project:
//! the files of `.worktreeinclude`, a port, the commands of `.topics/worktree.json`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use topics_server_files::{exec, paths};

use crate::api::git;

const DEFAULT_COMMAND_TIMEOUT_MS: f64 = 120_000.0;
/// Dependencies and setup fit in the ten minutes an agent waits.
const MAX_COMMAND_TIMEOUT_MS: f64 = 300_000.0;
const MAX_OUTPUT_LINES: usize = 20;
const PORT_START: u32 = 20_000;
const PORT_SPAN: u32 = 20_000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCommand {
    pub command: String,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct WorktreeProjectConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<WorktreeCommand>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive: Option<WorktreeCommand>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SetupStatus {
    NotConfigured,
    Succeeded,
    Failed,
    TimedOut,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupResult {
    pub status: SetupStatus,
    pub exit_code: Option<i32>,
    pub output: Vec<String>,
}

fn parse_command(value: &Value) -> Option<WorktreeCommand> {
    let command = value["command"].as_str().filter(|c| !c.trim().is_empty())?.to_owned();
    let args = value["args"].as_array()?.iter().map(|arg| arg.as_str().map(str::to_owned)).collect::<Option<_>>()?;
    let timeout_ms = match &value["timeoutMs"] {
        Value::String(text) => text.trim().parse().ok(),
        other => other.as_f64(),
    };
    let timeout_ms = timeout_ms.filter(|ms: &f64| ms.is_finite() && *ms > 0.0).map(|ms| ms.min(MAX_COMMAND_TIMEOUT_MS));
    Some(WorktreeCommand { command, args, timeout_ms })
}

/// Anything that cannot be read is "not configured".
pub fn read_worktree_project_config(project: &Path) -> WorktreeProjectConfig {
    let text = fs::read(project.join(".topics").join("worktree.json")).unwrap_or_default();
    let raw: Value = serde_json::from_slice(&text).unwrap_or_default();
    WorktreeProjectConfig { setup: parse_command(&raw["setup"]), archive: parse_command(&raw["archive"]) }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Includes {
    pub copied: Vec<String>,
    pub skipped: Vec<String>,
}

fn strictly_inside(root: &Path, path: &Path) -> bool {
    paths::below(path, root).is_some_and(|rest| !rest.as_os_str().is_empty())
}

/// Why this file is not copied; `Ok(None)` when it is gone meanwhile.
fn include_target(root: &Path, target_root: &Path, rel: &str) -> Result<Option<(PathBuf, PathBuf)>, &'static str> {
    let source = paths::resolve(root.join(rel));
    if !strictly_inside(root, &source) {
        return Err("fuori dalla radice");
    }
    let (Ok(found), Ok(real)) = (fs::symlink_metadata(&source), paths::real(&source)) else { return Ok(None) };
    if !strictly_inside(root, &real) {
        return Err("symlink fuori dalla radice");
    }
    if !found.is_file() {
        return Err("symlink o tipo non copiabile");
    }
    let destination = paths::resolve(target_root.join(rel));
    if !strictly_inside(target_root, &destination) {
        return Err("destinazione fuori dalla radice");
    }
    // A link already in the worktree could send this write outside it.
    let through_link = destination
        .ancestors()
        .skip(1)
        .take_while(|dir| strictly_inside(target_root, dir))
        .any(|dir| fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_symlink()));
    if through_link {
        return Err("destinazione attraversa un symlink");
    }
    Ok(Some((source, destination)))
}

/// Copies the untracked files `.worktreeinclude` names.
pub fn copy_worktree_includes(project: &Path, worktree: &Path) -> Result<Includes, String> {
    let said = |error: std::io::Error| error.to_string();
    let root = paths::real(project).map_err(said)?;
    let target_root = paths::resolve(worktree);
    let include = root.join(".worktreeinclude");
    if !include.exists() {
        return Ok(Includes::default());
    }
    let patterns = fs::read(&include).map_err(said)?;
    let patterns = String::from_utf8_lossy(&patterns);
    let has_parent = |pattern: &str| pattern.split(['/', '\\']).any(|part| part == "..");
    let unsafe_patterns: Vec<String> = patterns
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#') && has_parent(line))
        .map(|line| format!("pattern non sicuro: {line}"))
        .collect();
    if !unsafe_patterns.is_empty() {
        return Ok(Includes { copied: Vec::new(), skipped: unsafe_patterns });
    }
    let listed = git(&root, &["ls-files", "--others", "--ignored", "-z", &format!("--exclude-from={}", include.display()), "--"]);
    if !listed.ok() {
        return Err(format!("git ls-files worktreeinclude: {}", listed.stderr.trim()));
    }
    let mut out = Includes::default();
    for rel in listed.stdout.split('\0').filter(|rel| !rel.is_empty()) {
        match include_target(&root, &target_root, rel) {
            Err(why) => out.skipped.push(format!("{rel}: {why}")),
            Ok(None) => {}
            Ok(Some((source, destination))) => {
                if let Some(parent) = destination.parent() {
                    fs::create_dir_all(parent).map_err(said)?;
                }
                fs::copy(source, destination).map_err(said)?;
                out.copied.push(rel.to_owned());
            }
        }
    }
    Ok(out)
}

/// A port per path, the oldest path first: a newcomer never moves one already given.
pub fn assign_worktree_ports(known: &[String]) -> HashMap<PathBuf, u32> {
    let mut used = HashSet::new();
    let mut out = HashMap::new();
    for path in known.iter().map(paths::resolve) {
        if out.contains_key(&path) {
            continue;
        }
        let digest = Sha256::digest(path.to_string_lossy().as_bytes());
        let hash = digest.iter().take(4).fold(0u32, |all, byte| (all << 8) | u32::from(*byte));
        let mut port = PORT_START + hash % PORT_SPAN;
        for _ in 0..PORT_SPAN {
            if !used.contains(&port) {
                break;
            }
            port = PORT_START + (port - PORT_START + 1) % PORT_SPAN;
        }
        used.insert(port);
        out.insert(path, port);
    }
    out
}

pub fn worktree_port(path: &str, known: &[String]) -> u32 {
    assign_worktree_ports(known).get(&paths::resolve(path)).copied().unwrap_or(PORT_START)
}

/// `Err` when the command could not even start.
pub fn run_worktree_command(cwd: &Path, script: Option<&WorktreeCommand>, port: u32) -> Result<SetupResult, String> {
    let Some(script) = script else { return Ok(SetupResult { status: SetupStatus::NotConfigured, exit_code: None, output: Vec::new() }) };
    let limit = script.timeout_ms.unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS).min(MAX_COMMAND_TIMEOUT_MS);
    let argv: Vec<&str> = std::iter::once(&script.command).chain(&script.args).map(String::as_str).collect();
    let run = exec::Run { cwd: Some(cwd.to_path_buf()), env: vec![("TOPICS_PORT".to_owned(), port.to_string())], stdin: None };
    let out = exec::run(&argv, run, Duration::from_secs_f64(limit / 1000.0)).map_err(|error| error.to_string())?;
    let text = format!("{}\n{}", out.stdout, out.stderr);
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).filter(|l| !l.is_empty()).collect();
    let status = match out.code {
        _ if out.timed_out => SetupStatus::TimedOut,
        Some(0) => SetupStatus::Succeeded,
        _ => SetupStatus::Failed,
    };
    let output = lines.iter().skip(lines.len().saturating_sub(MAX_OUTPUT_LINES)).map(|l| (*l).to_owned()).collect();
    Ok(SetupResult { status, exit_code: out.code, output })
}
