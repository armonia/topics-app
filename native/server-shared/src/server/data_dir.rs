//! `scripts/lib/state/data-dir.ts`: where the server keeps its mutable state.
//!
//! `main` is Bun's `Bun.main`, the entry point, which tells a test run apart.
//! The Rust server passes an empty string.

use std::path::Path;

use topics_server_files::paths;

use crate::api::{env_value, Env};

/// The live database file name.
pub const LIVE_DB_NAME: &str = "topics.db";
/// What a server that handed the primary over opens instead.
pub const RETIRED_DB_NAME: &str = "topics.retired.db";

fn text(path: &Path) -> String {
    paths::text(path)
}

/// `join` of `node:path`: the parts joined by `/`, then normalized by their
/// text (`.`, `..` and doubled separators go, a relative path stays relative,
/// a trailing separator stays).
pub(crate) fn node_join(parts: &[&str]) -> String {
    let windows = cfg!(windows);
    let sep = if windows { '\\' } else { '/' };
    let is_sep = |c: char| c == '/' || (windows && c == '\\');
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join(&sep.to_string());
    if joined.is_empty() {
        return ".".into();
    }
    // A drive letter is kept in front of the normalized rest.
    let drive = if windows && joined.as_bytes().get(1) == Some(&b':') { 2 } else { 0 };
    let (prefix, rest) = joined.split_at(drive);
    let absolute = rest.starts_with(is_sep);
    let mut out: Vec<&str> = Vec::new();
    for part in rest.split(is_sep) {
        match part {
            "" | "." => {}
            ".." if out.last().is_some_and(|l| *l != "..") => {
                out.pop();
            }
            ".." if absolute => {}
            other => out.push(other),
        }
    }
    let mut path = out.join(&sep.to_string());
    if absolute {
        path.insert(0, sep);
    } else if path.is_empty() {
        path.push('.');
    }
    if rest.ends_with(is_sep) && !path.ends_with(sep) {
        path.push(sep);
    }
    format!("{prefix}{path}")
}

fn join(base: &str, name: &str) -> String {
    node_join(&[base, name])
}

/// `topicsHome` of `services/daemon-state.ts`.
pub fn topics_home(env: &Env, home: &str) -> String {
    env_value(env, "TOPICS_HOME").map(str::to_string).unwrap_or_else(|| join(home, ".topics"))
}

/// `/\.(test|spec)\.[cm]?[jt]sx?$/`.
fn is_test_file(main: &str) -> bool {
    let Some((rest, ext)) = main.rsplit_once('.') else { return false };
    let ext = ext.strip_prefix(['c', 'm']).unwrap_or(ext);
    matches!(ext, "js" | "ts" | "jsx" | "tsx") && (rest.ends_with(".test") || rest.ends_with(".spec"))
}

pub fn is_test_process(env: &Env, main: &str) -> bool {
    env.get("NODE_ENV").is_some_and(|v| v == "test") || is_test_file(main)
}

/// The folder `resolve_state_dir` tries first: no mkdir, no probe.
pub fn state_dir_target(fallback: &str, env: &Env, main: &str) -> String {
    env_value(env, "TOPICS_DATA_DIR")
        .or_else(|| env_value(env, "DATA_DIR"))
        .or_else(|| if is_test_process(env, main) { None } else { env_value(env, "TOPICS_STATE_ROOT") })
        .unwrap_or(fallback)
        .to_string()
}

/// A test process never opens the live state. `Err` is the message Bun throws.
pub fn assert_not_live_state_under_test(state_dir: &str, repo_root: &str, env: &Env, main: &str) -> Result<(), String> {
    if !is_test_process(env, main) {
        return Ok(());
    }
    let dir = text(&paths::resolve(state_dir));
    let repo = text(&paths::resolve(repo_root));
    if dir != repo && !dir.starts_with(&format!("{repo}/")) {
        return Ok(());
    }
    Err(format!(
        "test process opened the live state dir ({state_dir}): set DATA_DIR to a testTmpDir() before creating the context"
    ))
}

fn writable(dir: &str) -> bool {
    #[cfg(unix)]
    {
        let Ok(path) = std::ffi::CString::new(dir) else { return false };
        // SAFETY: `path` is a NUL-terminated string that outlives the call.
        unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        std::fs::metadata(dir).is_ok_and(|m| !m.permissions().readonly())
    }
}

/// The writable state root. `repo_root` is the checkout the server runs from
/// (`LIVE_REPO_ROOT`), `home` the home folder of the user.
pub fn resolve_state_dir(fallback: &str, repo_root: &str, home: &str, env: &Env, main: &str) -> Result<String, String> {
    let target = state_dir_target(fallback, env, main);
    assert_not_live_state_under_test(&target, repo_root, env, main)?;
    if std::fs::create_dir_all(&target).is_ok() && writable(&target) {
        return Ok(target);
    }
    let own = node_join(&[home, ".topics", "app-data"]);
    // Last resort: the path is answered anyway, the caller's write says why.
    let _ = std::fs::create_dir_all(&own);
    Ok(own)
}

/// SQLite, `browser-state/`, `usage/`.
pub fn resolve_data_dir(state_dir: &str, env: &Env) -> String {
    env_value(env, "DATA_DIR").map(str::to_string).unwrap_or_else(|| join(state_dir, "data"))
}

/// The folder of the server's private keys.
pub fn resolve_secrets_dir(state_dir: &str, env: &Env, main: &str) -> String {
    let own_state = env_value(env, "TOPICS_DATA_DIR").is_some() || env_value(env, "DATA_DIR").is_some() || is_test_process(env, main);
    match env_value(env, "TOPICS_SECRETS_DIR") {
        Some(pinned) if !own_state => pinned.to_string(),
        _ => join(state_dir, ".topics-secrets"),
    }
}

/// The data folder as the environment declares it: the identity of a data instance.
pub fn env_data_dir(env: &Env) -> Option<&str> {
    env_value(env, "DATA_DIR").or_else(|| env_value(env, "TOPICS_DATA_DIR"))
}

/// The app data root: `media/`, `workspace/`, the agents' homes.
pub fn resolve_app_data_dir(env: &Env, home: &str) -> String {
    env_value(env, "APP_DATA_DIR").map(str::to_string).unwrap_or_else(|| topics_home(env, home))
}

/// The roots a saved path may belong to.
pub fn app_data_roots(env: &Env, home: &str) -> Vec<String> {
    let mut roots = vec![resolve_app_data_dir(env, home)];
    let own = topics_home(env, home);
    if !roots.contains(&own) {
        roots.push(own);
    }
    roots
}
