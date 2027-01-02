//! `runtime/bridges/pty-bridge-platform.mjs`: the platform-dependent choices of the PTY
//! and AI bridge daemons, as pure functions of the platform. `platform` is
//! Node's `process.platform` (`darwin`, `linux`, `win32`).

use std::collections::HashSet;

use regex::Regex;
use serde_json::Value;

use super::js::trim;

pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// The launchd session of this process: `Aqua` inside the graphical one, `""`
/// when the session is dead, `None` outside macOS.
pub fn gui_session_name(platform: &str, run: impl FnOnce() -> Result<String, String>) -> Option<String> {
    (platform == "darwin").then(|| run().map(|s| trim(&s).to_owned()).unwrap_or_default())
}

/// `launchctl managername`, with the two second limit of the TypeScript.
pub fn launchctl_manager_name() -> Result<String, String> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("/bin/launchctl").arg("managername").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while child.try_wait().map_err(|e| e.to_string())?.is_none() {
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("timed out".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("launchctl failed".into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The bridge is remade when it is outside the graphical session and the server
/// is inside it. `server_session` is only asked in the suspicious case.
pub fn bridge_outside_gui_session(bridge_session: Option<&str>, server_session: impl FnOnce() -> Option<String>) -> bool {
    match bridge_session {
        None | Some("Aqua") => false,
        Some(_) => server_session().as_deref() == Some("Aqua"),
    }
}

#[derive(Debug, PartialEq)]
pub struct TrivialSpawn {
    pub shell: &'static str,
    pub args: [&'static str; 2],
    pub cwd: String,
}

pub fn trivial_spawn(platform: &str, tmp_dir: &str) -> TrivialSpawn {
    if platform == "win32" {
        TrivialSpawn { shell: "cmd.exe", args: ["/c", "exit"], cwd: tmp_dir.to_owned() }
    } else {
        TrivialSpawn { shell: "/bin/sh", args: ["-c", ":"], cwd: "/tmp".to_owned() }
    }
}

/// Pids of node-pty spawn-helpers orphaned before they could exec.
pub fn orphan_spawn_helper_pids(ps_output: &str) -> Vec<i64> {
    static ROW: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static HELPER: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let row = ROW.get_or_init(|| Regex::new("^\\s*([0-9]+)\\s+([0-9]+)\\s+([^\\r\\n\u{2028}\u{2029}]*)$").expect("fixed pattern"));
    let helper = HELPER.get_or_init(|| Regex::new(r"/node_modules/node-pty/(?:.*/)?spawn-helper(\s|$)").expect("fixed pattern"));
    ps_output
        .split('\n')
        .filter_map(|line| {
            let m = row.captures(line)?;
            (&m[2] == "1" && helper.is_match(&m[3])).then(|| m[1].parse().ok()).flatten()
        })
        .collect()
}

/// The last `\` segment of a named pipe, as the pid and log files spell it.
pub(crate) fn pipe_leaf(socket_path: &str) -> &str {
    socket_path.rsplit('\\').next().filter(|l| !l.is_empty()).unwrap_or("topics-pty-bridge")
}

/// `path.join` of a directory and a file name, with the separator of this host.
pub(crate) fn join(dir: &str, file: &str) -> String {
    std::path::Path::new(dir).join(file).to_string_lossy().into_owned()
}

pub fn pid_path_for(socket_path: &str, platform: &str, tmp_dir: &str) -> String {
    if platform == "win32" {
        return join(tmp_dir, &format!("{}.pid", pipe_leaf(socket_path)));
    }
    socket_path.strip_suffix(".sock").map_or_else(|| socket_path.to_owned(), |stem| format!("{stem}.pid"))
}

pub fn ai_bridge_socket_path(hash: &str, platform: &str) -> String {
    if platform == "win32" {
        format!("\\\\.\\pipe\\topics-ai-bridge-{hash}")
    } else {
        format!("/tmp/topics-ai-bridge-{hash}.sock")
    }
}

/// Can a file check answer "is a bridge listening?" Only on unix.
pub fn socket_is_file(platform: &str) -> bool {
    platform != "win32"
}

/// The separator of `PATH` and the directories prepended to a PTY child's.
pub fn path_augmentation(home: &str, platform: &str) -> (char, Vec<String>) {
    if platform == "win32" {
        let extra = [".local\\bin", ".bun\\bin", ".cargo\\bin", "AppData\\Roaming\\npm", "AppData\\Local\\Microsoft\\WinGet\\Links"];
        return (';', extra.iter().map(|d| format!("{home}\\{d}")).collect());
    }
    let mut extra = vec![format!("{home}/.local/bin"), format!("{home}/.bun/bin")];
    extra.extend(["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(str::to_owned));
    (':', extra)
}

#[derive(Debug, PartialEq)]
pub struct AugmentedPath {
    pub key: String,
    pub value: String,
    pub drop: Vec<String>,
}

/// `env` in the order of the process environment.
pub fn augmented_path(env: &[(String, String)], home: &str, platform: &str) -> AugmentedPath {
    let (separator, extra) = path_augmentation(home, platform);
    let spellings: Vec<&(String, String)> =
        env.iter().filter(|(k, _)| if platform == "win32" { k.to_lowercase() == "path" } else { k == "PATH" }).collect();
    let key = spellings.first().map_or_else(|| "PATH".to_owned(), |(k, _)| k.clone());
    let current = spellings.iter().map(|(_, v)| v.as_str()).find(|v| !v.is_empty()).unwrap_or("");
    let mut seen = HashSet::new();
    let mut parts = Vec::new();
    for entry in extra.iter().map(String::as_str).chain(current.split(separator)) {
        let trimmed = trim(entry);
        if trimmed.is_empty() {
            continue;
        }
        let fingerprint = if platform == "win32" { trimmed.to_lowercase() } else { trimmed.to_owned() };
        if seen.insert(fingerprint) {
            parts.push(trimmed);
        }
    }
    let drop = spellings.iter().map(|(k, _)| k.clone()).filter(|k| *k != key).collect();
    AugmentedPath { value: parts.join(&separator.to_string()), key, drop }
}

/// One JSON line read off the probe socket; only objects and arrays are frames.
pub fn parse_probe_frame(line: &str) -> Option<Value> {
    serde_json::from_str::<Value>(line).ok().filter(|v| v.is_object() || v.is_array())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_choices() {
        assert_eq!(gui_session_name("linux", || Ok("Aqua".into())), None);
        assert_eq!(gui_session_name("darwin", || Ok(" Aqua\n".into())), Some("Aqua".into()));
        assert_eq!(gui_session_name("darwin", || Err("x".into())), Some(String::new()));
        assert!(bridge_outside_gui_session(Some(""), || Some("Aqua".into())));
        assert!(!bridge_outside_gui_session(None, || panic!("not asked")));
        assert!(!bridge_outside_gui_session(Some("Aqua"), || panic!("not asked")));
        assert_eq!(trivial_spawn("win32", "T").shell, "cmd.exe");
        assert_eq!(pid_path_for("/tmp/a.sock", "linux", "/t"), "/tmp/a.pid");
        assert!(pid_path_for("\\\\.\\pipe\\topics-pty-bridge-ab", "win32", "T").ends_with("topics-pty-bridge-ab.pid"));
        assert_eq!(ai_bridge_socket_path("h", "darwin"), "/tmp/topics-ai-bridge-h.sock");
        assert!(!socket_is_file("win32"));
        assert_eq!(orphan_spawn_helper_pids(" 7 1 /r/node_modules/node-pty/prebuilds/x/spawn-helper a\n8 2 /r/node_modules/node-pty/spawn-helper\n9 1 zsh"), [7]);
        assert!(parse_probe_frame("3").is_none());
        assert!(parse_probe_frame("{\"type\":\"pong\"}").is_some());
    }

    #[test]
    fn windows_keeps_the_spelling_of_path() {
        let env = [("Path".to_owned(), "C:\\a;c:\\A; ".to_owned()), ("PATH".to_owned(), "x".to_owned())];
        let out = augmented_path(&env, "H", "win32");
        assert_eq!((out.key.as_str(), out.drop.as_slice()), ("Path", &["PATH".to_owned()][..]));
        assert!(out.value.ends_with("WinGet\\Links;C:\\a"));
    }
}
