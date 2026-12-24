//! `server/browser-login-state.ts`: saved logins in Playwright's `storageState`
//! JSON, one file per handle.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::Deps;

fn is_word(unit: u16, dot: bool) -> bool {
    u8::try_from(unit).is_ok_and(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || (dot && b == b'.'))
}

/// JS replaces per UTF-16 unit: an emoji becomes two underscores.
fn replaced(text: &str, dot: bool, keep: usize) -> String {
    text.encode_utf16().map(|u| if is_word(u, dot) { u as u8 as char } else { '_' }).take(keep).collect()
}

/// A handle as one safe path segment.
pub fn safe_handle(handle: &str) -> Result<String, String> {
    let trimmed = handle.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let safe = replaced(trimmed, true, usize::MAX);
    if safe.is_empty() || safe == "." || safe == ".." {
        return Err("invalid state handle".into());
    }
    Ok(safe.chars().take(128).collect())
}

fn own_path(deps: &Deps, handle: &str) -> PathBuf {
    deps.data_dir.join("browser-state").join("_handles").join(format!("{handle}.json"))
}

/// The companion's file name, which drops the dots.
fn external_path(deps: &Deps, handle: &str) -> Option<PathBuf> {
    let name = replaced(if handle.is_empty() { "default" } else { handle }, false, 64);
    Some(deps.external_states_dir.as_ref()?.join(format!("{name}.json")))
}

/// Atomic and private: the file holds cookies in the clear.
fn write_state(path: &Path, state: &Value) -> std::io::Result<()> {
    let Some(dir) = path.parent() else { return Ok(()) };
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let tmp = PathBuf::from(format!("{}.tmp-{}", path.display(), std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&tmp)?.write_all(state.to_string().as_bytes())?;
    std::fs::rename(&tmp, path)
}

fn read_state(path: &Path) -> Option<Value> {
    let mut state: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    state.get("cookies")?.as_array()?;
    if !state["origins"].is_array() {
        state["origins"] = Value::Array(Vec::new());
    }
    Some(state)
}

/// Saves to the Topics store and to the companion's; says whether localStorage came along.
pub fn save(deps: &Deps, handle: &str, state: &Value) -> Result<bool, String> {
    write_state(&own_path(deps, handle), state).map_err(|e| e.to_string())?;
    if let Some(external) = external_path(deps, handle) {
        // An unwritable companion folder: the Topics copy is saved all the same.
        let _ = write_state(&external, state);
    }
    Ok(state["origins"].as_array().is_some_and(|all| all.iter().any(|o| o["localStorage"].as_array().is_some_and(|items| !items.is_empty()))))
}

pub fn load(deps: &Deps, handle: &str, from_external: bool) -> Option<(Value, &'static str)> {
    let external = external_path(deps, handle);
    if from_external {
        return Some((read_state(&external?)?, "external"));
    }
    if let Some(state) = read_state(&own_path(deps, handle)) {
        return Some((state, "topics"));
    }
    Some((read_state(&external?)?, "external"))
}
