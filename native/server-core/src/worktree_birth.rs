//! `server/services/worktree-add.ts`: the birth of a worktree goes through
//! `turn-host --worktree-add` (`native/turn-host/src/worktree_add.rs`), so that
//! on a disk that clones the new checkout shares its blocks with the main one.
//! With no binary that knows the command every caller keeps its own plain
//! `git worktree add`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError, RwLock};
use std::time::{Duration, SystemTime};

use topics_server_files::exec;

/// A clone, or a full checkout, of a large repository.
const BIRTH: Duration = Duration::from_secs(600);
/// The exit code of a command stopped by its deadline.
const TIMEOUT_CODE: i32 = 124;

/// Where the server looks for the turn host. Unset (drivers, tests): plain git.
static TURN_HOST: RwLock<Option<PathBuf>> = RwLock::new(None);
/// `--features` answers, by binary and build time: asked once per build.
static KNOWN: LazyLock<Mutex<HashMap<(PathBuf, SystemTime), bool>>> = LazyLock::new(Default::default);

/// Said once at boot. The binary may not exist yet: it is looked at on every birth.
pub fn set_turn_host(bin: Option<PathBuf>) {
    *TURN_HOST.write().unwrap_or_else(PoisonError::into_inner) = bin;
}

/// The turn host, when it can make a worktree. An older one reads a closed stdin and exits 1.
fn birth_binary() -> Option<PathBuf> {
    let bin = TURN_HOST.read().unwrap_or_else(PoisonError::into_inner).clone()?;
    let built = std::fs::metadata(&bin).ok()?.modified().ok()?;
    let key = (bin, built);
    let known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner).get(&key).copied();
    let able = known.unwrap_or_else(|| {
        let argv = [key.0.to_str().unwrap_or_default(), "--features"];
        // A binary that did not start at all is asked again next time.
        let Ok(out) = exec::run(&argv, exec::Run::default(), exec::QUERY) else { return false };
        let able = out.ok() && out.stdout.lines().any(|line| line == "worktree-add");
        if !out.timed_out {
            KNOWN.lock().unwrap_or_else(PoisonError::into_inner).insert(key.clone(), able);
        }
        able
    });
    able.then_some(key.0)
}

/// What a birth answered. Git's own words are in `stderr`.
#[derive(Debug)]
pub struct Birth {
    pub code: i32,
    pub stderr: String,
}

/// `git worktree add <add>` in `repo`, making the folder `path`, done by the turn
/// host. `None`: there is no binary that can, and nothing was run. Blocks.
pub fn by_turn_host(repo: &Path, path: &Path, add: &[&str]) -> Option<Birth> {
    let bin = birth_binary()?;
    let (bin, repo_text, path) = (bin.to_string_lossy(), repo.to_string_lossy(), path.to_string_lossy());
    let mut argv = vec![&*bin, "--worktree-add", "--repo", &repo_text, "--path", &path, "--"];
    argv.extend_from_slice(add);
    let mut env = vec![("GIT_TERMINAL_PROMPT".to_string(), "0".to_string())];
    env.extend(exec::ceiling_env(&["git", "worktree"], Some(repo)));
    let run = exec::Run { cwd: Some(repo.to_path_buf()), env, stdin: None };
    Some(match exec::run(&argv, run, BIRTH) {
        Ok(out) => Birth {
            code: out.code.unwrap_or(TIMEOUT_CODE),
            stderr: if out.stderr.is_empty() && out.timed_out { "timeout".into() } else { out.stderr },
        },
        Err(error) => Birth { code: 1, stderr: error.to_string() },
    })
}
