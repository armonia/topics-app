//! Area: machine. Binaries, folders, browser stores and vision of the computer
//! the server runs on.

pub mod agent_bin_paths;
pub mod agent_env;
pub mod broad_cwd;
pub mod chrome_cookies;
pub mod cli_bin;
pub mod code_points;
pub mod conditional_json;
pub mod deletable_folders;
pub mod detect_agents;
pub mod expand_home;
pub mod file_tree;
pub mod log_on_change;
pub mod moondream_client;
pub mod muse_bin;
pub mod playwright_loader;
pub mod protected_app_data;
pub mod runtime_state;
pub mod upload_allowlist;

use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

/// The process environment as the functions of this area take it: a lookup, so
/// tests hand over their own.
pub type Env<'a> = dyn Fn(&str) -> Option<String> + 'a;

/// The environment of this process.
pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// What `\s` and `String.prototype.trim` call white space: not U+0085, but U+FEFF.
pub(crate) fn js_space(c: char) -> bool {
    c != '\u{85}' && (c.is_whitespace() || c == '\u{feff}')
}

pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// `path.join` of Node, POSIX rules (and the platform separator on Windows).
pub(crate) fn node_join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        return ".".into();
    }
    let absolute = joined.starts_with('/') || (cfg!(windows) && joined.starts_with('\\'));
    let trailing = joined.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in joined.split(|c| c == '/' || (cfg!(windows) && c == '\\')) {
        match part {
            "" | "." => {}
            ".." if out.last().is_some_and(|last| *last != "..") => {
                out.pop();
            }
            ".." if absolute => {}
            other => out.push(other),
        }
    }
    let sep = std::path::MAIN_SEPARATOR_STR;
    let mut path = out.join(sep);
    if absolute {
        path.insert_str(0, sep);
    } else if path.is_empty() {
        path = ".".into();
    }
    if trailing && !path.ends_with(sep) {
        path.push_str(sep);
    }
    path
}

/// Runs a command and kills it when `timeout` passes. Output is read only when
/// `capture` asks for it.
pub(crate) fn run_with_timeout(command: &mut Command, timeout: Duration, capture: bool) -> std::io::Result<(ExitStatus, Vec<u8>)> {
    command.stdin(Stdio::null()).stderr(Stdio::null());
    command.stdout(if capture { Stdio::piped() } else { Stdio::null() });
    let mut child = command.spawn()?;
    let reader = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = std::io::Read::read_to_end(&mut out, &mut bytes);
            bytes
        })
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            child.kill()?;
            break child.wait()?;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    Ok((status, reader.and_then(|r| r.join().ok()).unwrap_or_default()))
}
