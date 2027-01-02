//! `localCapabilities` of `server/services/machine-capabilities.ts`.

use std::path::Path;

use serde_json::json;

use crate::{json_answer, Answer, Env};

const KNOWN_TOOLS: [&str; 20] = [
    "git", "gh", "bun", "node", "npm", "cargo", "rustc", "python3", "docker", "chromium", "google-chrome",
    "playwright", "launchctl", "security", "osascript", "xcodebuild", "systemctl", "age", "litestream", "ffmpeg",
];

fn is_tool_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    name.len() <= 64
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._+-".contains(&b))
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    meta.is_file()
}

/// A PATH lookup, no process started.
fn on_path(env: &Env, name: &str) -> bool {
    let Some(path) = &env.search_path else { return false };
    let suffixes: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat", ".com", ""] } else { &[""] };
    std::env::split_paths(path)
        .filter(|dir| !dir.as_os_str().is_empty())
        .any(|dir| suffixes.iter().any(|s| is_executable(&dir.join(format!("{name}{s}")))))
}

/// The secret names the installation lists. Which of them are present is for the
/// machine's secret store to say.
pub(crate) fn secret_names(env: &Env) -> Vec<String> {
    let Ok(raw) = std::fs::read(env.secrets_dir.join("allowed-secret-names.json")) else { return Vec::new() };
    let Ok(names) = serde_json::from_slice::<Vec<String>>(&raw) else { return Vec::new() };
    names.into_iter().filter(|n| !n.chars().any(|c| c < ' ' || c == '\u{7f}')).collect()
}

/// `None` when a secret is listed: the caller that cannot read the store leaves it to another.
pub(crate) fn answer(env: &Env) -> Option<Answer> {
    secret_names(env).is_empty().then(|| answer_with(env, Vec::new()))
}

pub(crate) fn answer_with(env: &Env, secrets: Vec<String>) -> Answer {
    let os = if cfg!(target_os = "macos") {
        Some("macos")
    } else if cfg!(target_os = "linux") {
        Some("linux")
    } else if cfg!(windows) {
        Some("windows")
    } else {
        None
    };
    let mut declared: Vec<&str> = env
        .declared_tools
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|t| is_tool_name(t))
        .collect();
    if cfg!(target_os = "macos") && on_path(env, "ssh") {
        declared.push("ssh");
    }
    declared.sort_unstable();
    declared.dedup();
    let mut tools: Vec<&str> = KNOWN_TOOLS.iter().copied().filter(|t| on_path(env, t)).collect();
    for tool in declared {
        if !tools.contains(&tool) {
            tools.push(tool);
        }
    }
    if topics_server_core::playwright::has_playwright_browsers() {
        tools.push(topics_server_core::playwright::PLAYWRIGHT_BROWSERS_TOOL);
    }
    json_answer(200, json!({ "os": os, "tools": tools, "secrets": secrets }))
}
