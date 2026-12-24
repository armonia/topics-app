//! What a fresh checkout lacks: `server/services/worktree-ready.ts`,
//! `worktree-sidecars.ts` and `server/lib/worktree-install-deps.ts`.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_files::{exec, paths};

use crate::api::{run_git, LONG, QUERY};

const DEFAULT_COMMAND_TIMEOUT_MS: f64 = 120_000.0;
const MAX_COMMAND_TIMEOUT_MS: f64 = 300_000.0;
const MAX_OUTPUT_LINES: usize = 20;
/// Ceiling on ALL the installs of one worktree.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(4 * 60);

#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeCommand {
    pub command: String,
    pub args: Vec<String>,
    pub timeout_ms: Option<f64>,
}

/// `.topics/worktree.json` of a project.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WorktreeProjectConfig {
    pub setup: Option<WorktreeCommand>,
    pub run: Option<WorktreeCommand>,
    pub archive: Option<WorktreeCommand>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupStatus {
    NotConfigured,
    Succeeded,
    Failed,
    TimedOut,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeSetupResult {
    pub status: SetupStatus,
    pub exit_code: Option<i32>,
    pub output: Vec<String>,
}

fn parse_command(value: &Value) -> Option<WorktreeCommand> {
    let command = value["command"].as_str().filter(|c| !c.trim().is_empty())?.to_owned();
    let args = value["args"].as_array()?.iter().map(|a| a.as_str().map(str::to_owned)).collect::<Option<_>>()?;
    let limit: Option<f64> = match &value["timeoutMs"] {
        Value::String(text) => text.trim().parse().ok(),
        other => other.as_f64(),
    };
    let timeout_ms = limit.filter(|ms| ms.is_finite() && *ms > 0.0).map(|ms| ms.min(MAX_COMMAND_TIMEOUT_MS));
    Some(WorktreeCommand { command, args, timeout_ms })
}

pub fn read_worktree_project_config(project: &Path) -> WorktreeProjectConfig {
    let read = || serde_json::from_str::<Value>(&std::fs::read_to_string(project.join(".topics/worktree.json")).ok()?).ok();
    let Some(raw) = read() else { return WorktreeProjectConfig::default() };
    WorktreeProjectConfig { setup: parse_command(&raw["setup"]), run: parse_command(&raw["run"]), archive: parse_command(&raw["archive"]) }
}

/// Runs a project's own command inside a checkout, with its port in `TOPICS_PORT`.
pub fn run_worktree_command(cwd: &Path, command: Option<&WorktreeCommand>, port: u32) -> WorktreeSetupResult {
    let Some(command) = command else {
        return WorktreeSetupResult { status: SetupStatus::NotConfigured, exit_code: None, output: Vec::new() };
    };
    let limit = command.timeout_ms.unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS).min(MAX_COMMAND_TIMEOUT_MS);
    let argv: Vec<&str> = std::iter::once(command.command.as_str()).chain(command.args.iter().map(String::as_str)).collect();
    let run = exec::Run { cwd: Some(cwd.to_path_buf()), env: vec![("TOPICS_PORT".into(), port.to_string())], stdin: None };
    match exec::run(&argv, run, Duration::from_millis(limit as u64)) {
        Ok(out) => {
            let both = format!("{}\n{}", out.stdout, out.stderr);
            let mut lines: Vec<String> = both.lines().filter(|l| !l.is_empty()).map(str::to_owned).collect();
            lines.drain(..lines.len().saturating_sub(MAX_OUTPUT_LINES));
            let status = match (out.timed_out, out.code) {
                (true, _) => SetupStatus::TimedOut,
                (false, Some(0)) => SetupStatus::Succeeded,
                _ => SetupStatus::Failed,
            };
            WorktreeSetupResult { status, exit_code: out.code, output: lines }
        }
        Err(error) => WorktreeSetupResult { status: SetupStatus::Failed, exit_code: None, output: vec![error.to_string()] },
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct Includes {
    pub copied: Vec<String>,
    pub skipped: Vec<String>,
}

fn strictly_inside(path: &Path, dir: &Path) -> bool {
    paths::below(path, dir).is_some_and(|rest| !rest.as_os_str().is_empty())
}

/// Copies the untracked files `.worktreeinclude` names. Nothing outside the two
/// folders is read or written, links included.
pub fn copy_worktree_includes(project: &Path, worktree: &Path) -> Result<Includes, String> {
    let root = paths::real(project).map_err(|e| e.to_string())?;
    let target_root = paths::resolve(worktree);
    let include = root.join(".worktreeinclude");
    let mut out = Includes::default();
    if !include.exists() {
        return Ok(out);
    }
    let patterns = std::fs::read_to_string(&include).map_err(|e| e.to_string())?;
    let climbs = |p: &str| p.replace('\\', "/").split('/').any(|part| part == "..");
    let refused = patterns.lines().filter(|p| !p.trim().is_empty() && !p.trim_start().starts_with('#') && climbs(p));
    out.skipped = refused.map(|p| format!("pattern non sicuro: {p}")).collect();
    if !out.skipped.is_empty() {
        return Ok(out);
    }
    let from = format!("--exclude-from={}", include.display());
    let listed = run_git(&root, &["ls-files", "--others", "--ignored", "-z", &from, "--"], Vec::new(), QUERY);
    if !listed.ok() {
        return Err(format!("git ls-files worktreeinclude: {}", listed.stderr.trim()));
    }
    for relative in listed.stdout.split('\0').filter(|p| !p.is_empty()) {
        match copy_one(&root, &target_root, relative)? {
            None => out.copied.push(relative.to_owned()),
            Some("") => {}
            Some(why) => out.skipped.push(format!("{relative}: {why}")),
        }
    }
    Ok(out)
}

/// `None` when copied, else why not (`""`: the file went away meanwhile).
fn copy_one(root: &Path, target_root: &Path, relative: &str) -> Result<Option<&'static str>, String> {
    let source = root.join(relative);
    if !strictly_inside(&source, root) {
        return Ok(Some("fuori dalla radice"));
    }
    let (Ok(found), Ok(real)) = (source.symlink_metadata(), paths::real(&source)) else { return Ok(Some("")) };
    if !strictly_inside(&real, root) {
        return Ok(Some("symlink fuori dalla radice"));
    }
    if !found.is_file() {
        return Ok(Some("symlink o tipo non copiabile"));
    }
    let destination = target_root.join(relative);
    if !strictly_inside(&destination, target_root) {
        return Ok(Some("destinazione fuori dalla radice"));
    }
    let mut cursor = destination.parent();
    while let Some(dir) = cursor.filter(|dir| strictly_inside(dir, target_root)) {
        if dir.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
            return Ok(Some("destinazione attraversa un symlink"));
        }
        cursor = dir.parent();
    }
    let dir: PathBuf = destination.parent().map(Path::to_path_buf).unwrap_or_default();
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::copy(&source, &destination).map_err(|e| e.to_string())?;
    Ok(None)
}

/// `cloned`, `linked`, ... or why neither worked.
pub fn provision_tauri_sidecars(project: &Path, worktree: &Path) -> Result<&'static str, String> {
    let package = Path::new("desktop-tauri").join("src-tauri");
    if !worktree.join(&package).exists() {
        return Ok("no-crate");
    }
    let source = project.join(&package).join("binaries");
    if !source.exists() {
        return Ok("no-source");
    }
    let dest = worktree.join(&package).join("binaries");
    if dest.symlink_metadata().is_ok() {
        return Ok("present");
    }
    let (from, to) = (source.to_string_lossy(), dest.to_string_lossy());
    let clone: Option<Vec<&str>> = if cfg!(target_os = "macos") {
        Some(vec!["cp", "-Rc", &from, &to])
    } else if cfg!(target_os = "linux") {
        Some(vec!["cp", "-R", "--reflink=auto", &from, &to])
    } else {
        None
    };
    let mut why = "no clone command on this platform".to_owned();
    if let Some(argv) = clone {
        match exec::run(&argv, exec::Run::default(), LONG) {
            Ok(out) if out.code == Some(0) && dest.exists() => return Ok("cloned"),
            Ok(out) => why = out.stderr.trim().to_owned(),
            Err(error) => why = error.to_string(),
        }
    }
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&source, &dest);
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_dir(&source, &dest);
    linked.map(|()| "linked").map_err(|error| format!("{why}; {error}"))
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct InstallOutcome {
    pub ok: u32,
    pub attempted: u32,
    pub timed_out: bool,
}

/// `installWorktreeDeps`: the root and `client/`. `argv_of` is the install command of a
/// folder, or why there is none.
pub fn install_worktree_deps(path: &Path, limit: Duration, argv_of: impl Fn(&Path) -> Result<Vec<String>, String>) -> InstallOutcome {
    let started = Instant::now();
    let mut done = InstallOutcome::default();
    for dir in [path.to_path_buf(), path.join("client")] {
        if !dir.join("package.json").exists() {
            continue;
        }
        done.attempted += 1;
        let refused = |why: &str| eprintln!("[worktree-install-deps] deps NOT installed in {}: {why}", dir.display());
        let argv = match argv_of(&dir) {
            Ok(argv) => argv,
            Err(why) => {
                refused(&why);
                continue;
            }
        };
        let left = limit.saturating_sub(started.elapsed());
        if left.is_zero() {
            done.timed_out = true;
            refused("total budget spent");
            break;
        }
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        match exec::run(&argv, exec::Run { cwd: Some(dir.clone()), ..exec::Run::default() }, left) {
            Ok(out) if out.timed_out => {
                done.timed_out = true;
                refused("timed out");
                break;
            }
            Ok(out) if out.code == Some(0) => done.ok += 1,
            Ok(out) => refused(&format!("exit {:?}", out.code)),
            Err(error) => refused(&error.to_string()),
        }
    }
    done
}

/// `nameForAdopted`: a free display name made from a folder's name.
pub fn name_for_adopted(folder: &str, taken: impl Fn(&str) -> bool) -> String {
    let mut dashed = String::new();
    let mut in_gap = false;
    for c in folder.to_lowercase().chars() {
        let plain = c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
        if plain {
            dashed.push(c);
        } else if !in_gap {
            dashed.push('-');
        }
        in_gap = !plain;
    }
    let stem: String = dashed.trim_start_matches(|c: char| !c.is_ascii_lowercase()).chars().take(56).collect();
    let stem = if stem.is_empty() { "adopted".to_owned() } else { stem };
    let mut name = stem.clone();
    let mut next = 2;
    while taken(&name) {
        name = format!("{stem}-{next}");
        next += 1;
    }
    name
}
