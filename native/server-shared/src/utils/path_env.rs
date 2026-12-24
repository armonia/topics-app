//! `server/utils/path-env.ts`: the PATH of a spawned child, the pseudo-tty
//! wrapper and the cleaning of what a pty printed.

use std::collections::HashSet;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;

use crate::api::{env_value, process_env, Env};
use crate::server::low_priority::platform;
use crate::services::app_settings::js_trim;

#[cfg(unix)]
fn account_home() -> Option<String> {
    // SAFETY: `passwd` is plain data; `getpwuid_r` fills it from the buffer,
    // which outlives the read of `pw_dir`.
    unsafe {
        let mut entry: libc::passwd = std::mem::zeroed();
        let mut buffer = vec![0 as libc::c_char; 16 * 1024];
        let mut found = std::ptr::null_mut();
        let rc = libc::getpwuid_r(libc::getuid(), &mut entry, buffer.as_mut_ptr(), buffer.len(), &mut found);
        if rc != 0 || found.is_null() || entry.pw_dir.is_null() {
            return None;
        }
        Some(std::ffi::CStr::from_ptr(entry.pw_dir).to_string_lossy().into_owned())
    }
}

#[cfg(not(unix))]
fn account_home() -> Option<String> {
    std::env::var("USERPROFILE").ok()
}

/// The home of the OS account, not `$HOME`, which a sandbox may have replaced.
pub fn real_home() -> &'static str {
    static HOME: OnceLock<String> = OnceLock::new();
    HOME.get_or_init(|| account_home().filter(|h| !h.is_empty()).or_else(|| std::env::var("HOME").ok()).unwrap_or_default())
}

fn separator(platform: &str) -> char {
    if platform == "win32" {
        ';'
    } else {
        ':'
    }
}

/// The common dev tool folders, earlier entries winning.
pub fn extra_paths(platform: &str, home: &str) -> Vec<String> {
    if platform == "win32" {
        return [r"\.local\bin", r"\.bun\bin", r"\.cargo\bin", r"\AppData\Roaming\npm", r"\AppData\Local\Microsoft\WinGet\Links"]
            .iter()
            .map(|tail| format!("{home}{tail}"))
            .collect();
    }
    let own = ["/.local/bin", "/.bun/bin", "/.cargo/bin", "/.deno/bin", "/.volta/bin", "/.npm-global/bin"];
    let system = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    own.iter().map(|tail| format!("{home}{tail}")).chain(system.iter().map(|s| s.to_string())).collect()
}

/// The PATH the login shell of `env` answers; empty on any failure.
pub fn ask_login_shell(env: &Env) -> String {
    let shell = env_value(env, "SHELL").unwrap_or("/bin/zsh");
    let child = Command::new(shell)
        .args(["-lic", "printf \"__TP__%s__TP__\" \"$PATH\""])
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return String::new() };
    let Some(mut stdout) = child.stdout.take() else { return String::new() };
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        out
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) if reader.is_finished() => break Some(status),
            Ok(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => break None,
        }
    };
    let Some(status) = status else {
        let _ = child.kill();
        let _ = child.wait();
        return String::new();
    };
    let out = String::from_utf8_lossy(&reader.join().unwrap_or_default()).into_owned();
    if !status.success() {
        return String::new();
    }
    out.split_once("__TP__").and_then(|(_, rest)| rest.split_once("__TP__")).map_or_else(String::new, |(path, _)| js_trim(path).to_string())
}

/// [`ask_login_shell`], once per process; empty on Windows.
pub fn login_shell_path() -> &'static str {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| if cfg!(windows) { String::new() } else { ask_login_shell(&process_env()) })
}

/// The given folders, then the login shell's, then `current`; no duplicates.
pub fn join_paths(platform: &str, extra: &[String], login: &str, current: &str) -> String {
    let sep = separator(platform);
    let mut seen = HashSet::new();
    let parts: Vec<&str> =
        extra.iter().map(String::as_str).chain(login.split(sep)).chain(current.split(sep)).filter(|p| !p.is_empty() && seen.insert(*p)).collect();
    parts.join(&sep.to_string())
}

pub fn augment_path(current: &str) -> String {
    join_paths(platform(), &extra_paths(platform(), real_home()), login_shell_path(), current)
}

/// The full environment of a child, with PATH augmented.
pub fn augment_env(base: &Env, extra: &Env) -> Env {
    let mut merged = base.clone();
    merged.extend(extra.clone());
    // `augmentPath(undefined)` reads the PATH of the server itself.
    let current = merged.get("PATH").cloned().unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
    merged.insert("PATH".into(), augment_path(&current));
    merged
}

/// Wrap an argv with `script(1)` so the child sees a terminal.
pub fn wrap_pty(argv: &[String], platform: &str) -> Vec<String> {
    if argv.is_empty() {
        return Vec::new();
    }
    let script = |head: &[&str]| head.iter().map(|a| a.to_string()).collect::<Vec<_>>();
    match platform {
        "darwin" => [script(&["script", "-F", "-q", "/dev/null"]), argv.to_vec()].concat(),
        "linux" => {
            let quoted = argv.iter().map(|a| format!("'{}'", a.replace('\'', r"'\''"))).collect::<Vec<_>>().join(" ");
            script(&["script", "-qfc", &quoted, "/dev/null"])
        }
        _ => argv.to_vec(),
    }
}

/// The ANSI sequences a pty prints; digits are ASCII, as in JavaScript.
static ANSI: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"[\x1B\x{9B}][\[\]()#;?]*(?:(?:(?:[a-zA-Z0-9]*(?:;[a-zA-Z0-9]*)*)?\x07)|(?:(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PRZcf-ntqry=><~]))")
        .ok()
});

/// `\^[A-Z](?=[\x08]+)`: the caret pair `script(1)` prints before backspaces.
fn strip_preamble(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(at) = rest.find('^') {
        out.push_str(&rest[..at]);
        let b = &rest.as_bytes()[at..];
        if b.len() > 2 && b[1].is_ascii_uppercase() && b[2] == 8 {
            rest = &rest[at + 2..];
        } else {
            out.push('^');
            rest = &rest[at + 1..];
        }
    }
    out.push_str(rest);
    out
}

/// Strip escape sequences and control bytes, and turn `\r\n` into `\n`.
pub fn strip_ansi(input: &str) -> String {
    let text = strip_preamble(input);
    let text = match ANSI.as_ref() {
        Some(ansi) => ansi.replace_all(&text, ""),
        None => text.as_str().into(),
    };
    let text: String = text.chars().filter(|&c| !matches!(c, '\0'..='\x08' | '\x0b' | '\x0c' | '\x0e'..='\x1a' | '\x1c'..='\x1f' | '\x7f')).collect();
    text.replace("\r\n", "\n").replace('\r', "")
}
