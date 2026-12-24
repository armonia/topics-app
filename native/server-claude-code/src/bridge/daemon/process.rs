//! A child with plain pipes, reporting its output and end to the daemon's loop.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

use super::Event;
use crate::bridge::platform;
use crate::bridge::wire;

pub(super) struct Proc {
    pub(super) pid: Option<u32>,
    stdin: Option<UnboundedSender<Vec<u8>>>,
}

impl Proc {
    pub(super) fn write(&self, data: Vec<u8>) {
        if let Some(stdin) = &self.stdin {
            let _ = stdin.send(data);
        }
    }

    /// Closes the pipe once what was queued is written.
    pub(super) fn close_stdin(&mut self) {
        self.stdin = None;
    }

    pub(super) fn signal(&self, signal: i32) {
        if let Some(pid) = self.pid {
            platform::signal_pid(pid, signal);
        }
    }
}

pub(super) fn after(delay: Duration, events: UnboundedSender<Event>, event: Event) {
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        let _ = events.send(event);
    });
}

/// The child's environment: ours, the real home, what the caller sends, a UTF-8
/// locale and the usual tool folders on PATH.
fn build_env(env: Option<&Value>) -> BTreeMap<std::ffi::OsString, std::ffi::OsString> {
    let mut merged: BTreeMap<std::ffi::OsString, std::ffi::OsString> = std::env::vars_os().collect();
    merged.insert("HOME".into(), platform::real_home().into());
    if let Some(Value::Object(given)) = env {
        for (key, value) in given {
            if value.is_null() {
                merged.remove(std::ffi::OsStr::new(key));
            } else {
                merged.insert(key.into(), wire::js_string(Some(value)).into());
            }
        }
    }
    let get = |m: &BTreeMap<std::ffi::OsString, std::ffi::OsString>, k: &str| {
        m.get(std::ffi::OsStr::new(k)).map(|v| v.to_string_lossy().into_owned())
    };
    let utf8 = ["LC_ALL", "LC_CTYPE", "LANG"].iter().any(|k| {
        get(&merged, k).is_some_and(|v| {
            let v = v.to_ascii_lowercase();
            v.contains("utf8") || v.contains("utf-8")
        })
    });
    if !utf8 {
        merged.insert("LANG".into(), "en_US.UTF-8".into());
        merged.insert("LC_CTYPE".into(), "en_US.UTF-8".into());
    }
    let home = get(&merged, "HOME").filter(|h| !h.is_empty()).unwrap_or_else(platform::real_home);
    if cfg!(windows) {
        augment_windows(&mut merged, &home);
        return merged;
    }
    let mut path: Vec<String> = vec![format!("{home}/.local/bin"), format!("{home}/.bun/bin")];
    path.extend(
        ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(String::from),
    );
    path.extend(get(&merged, "PATH").filter(|p| !p.is_empty()));
    merged.insert("PATH".into(), path.join(":").into());
    merged
}

/// `augmentedPath` on Windows: one key whatever its spelling, no duplicates.
fn augment_windows(env: &mut BTreeMap<std::ffi::OsString, std::ffi::OsString>, home: &str) {
    let spellings: Vec<std::ffi::OsString> =
        env.keys().filter(|k| k.to_string_lossy().eq_ignore_ascii_case("path")).cloned().collect();
    let current = spellings
        .iter()
        .filter_map(|k| env.get(k))
        .find(|v| !v.is_empty())
        .map(|v| v.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extra = [
        ".local\\bin",
        ".bun\\bin",
        ".cargo\\bin",
        "AppData\\Roaming\\npm",
        "AppData\\Local\\Microsoft\\WinGet\\Links",
    ]
    .map(|d| format!("{home}\\{d}"));
    let mut seen = std::collections::HashSet::new();
    let parts: Vec<&str> = extra
        .iter()
        .map(String::as_str)
        .chain(current.split(';'))
        .map(str::trim)
        .filter(|p| !p.is_empty() && seen.insert(p.to_lowercase()))
        .collect();
    let value = parts.join(";");
    let key = spellings.first().cloned().unwrap_or_else(|| "PATH".into());
    for k in &spellings {
        env.remove(k);
    }
    env.insert(key, value.into());
}

/// The argument errors `child_process.spawn` throws before starting anything.
fn check_arguments(msg: &Value) -> Result<(String, Vec<String>), String> {
    let program = match msg.get("cliPath") {
        Some(Value::String(s)) if s.is_empty() => return Err("The argument 'file' cannot be empty. Received ''".into()),
        Some(Value::String(s)) => s.clone(),
        other => return Err(format!("The \"file\" argument must be of type string. Received {}", received(other))),
    };
    let args = match msg.get("args") {
        v if !wire::truthy(v) => Vec::new(),
        Some(Value::Array(a)) => a.iter().map(|v| wire::js_string(Some(v))).collect(),
        other => return Err(format!("The \"args\" argument must be of type object. Received {}", received(other))),
    };
    Ok((program, args))
}

fn received(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => format!("type string ('{s}')"),
        Some(Value::Bool(b)) => format!("type boolean ({b})"),
        Some(Value::Number(_)) => format!("type number ({})", wire::js_string(value)),
        Some(Value::Array(_)) => "an instance of Array".into(),
        Some(Value::Object(_)) => "an instance of Object".into(),
    }
}

/// Starts the program of a `spawn` frame. A program or folder that is not there
/// is not an error here, as in Bun: the process has no pid and ends at once.
pub(super) fn start(
    msg: &Value,
    more_args: &[&str],
    events: UnboundedSender<Event>,
    id: u64,
    host: bool,
) -> Result<Proc, String> {
    let (program, mut args) = check_arguments(msg)?;
    args.extend(more_args.iter().map(|s| (*s).to_owned()));
    let cwd = match msg.get("cwd") {
        v if wire::truthy(v) => wire::js_string(v),
        _ => platform::real_home(),
    };
    let mut command = Command::new(&program);
    command
        .args(&args)
        .current_dir(&cwd)
        .env_clear()
        .envs(build_env(msg.get("env")))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::PermissionDenied | ErrorKind::NotADirectory) => {
            let what = if host { "pooled host error undefined".to_owned() } else { format!("child error {}", wire::js_string(msg.get("id"))) };
            eprintln!("[AI Bridge] {what}: {e}");
            let _ = events.send(if host { Event::HostClosed(id, None) } else { Event::Closed(id, None) });
            return Ok(Proc { pid: None, stdin: None });
        }
        Err(e) => return Err(e.to_string()),
    };
    let pid = child.id();
    let stdin = child.stdin.take().map(|mut pipe| {
        let (tx, mut rx) = unbounded_channel::<Vec<u8>>();
        tokio::spawn(async move {
            while let Some(data) = rx.recv().await {
                if pipe.write_all(&data).await.is_err() {
                    break;
                }
            }
        });
        tx
    });
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    tokio::spawn(async move {
        // Ended means exited AND both pipes drained, as Node's `close`.
        let out = pump(stdout, &events, move |b| if host { Event::HostOut(id, b) } else { Event::Out(id, b) });
        let err = pump(stderr, &events, move |b| if host { Event::HostErr(id, b) } else { Event::Err(id, b) });
        tokio::join!(out, err);
        let code = child.wait().await.ok().and_then(|s| s.code());
        let _ = events.send(if host { Event::HostClosed(id, code) } else { Event::Closed(id, code) });
    });
    Ok(Proc { pid, stdin })
}

async fn pump<R: tokio::io::AsyncRead + Unpin>(
    pipe: Option<R>,
    events: &UnboundedSender<Event>,
    event: impl Fn(Vec<u8>) -> Event,
) {
    let Some(mut pipe) = pipe else { return };
    let mut buffer = vec![0; 64 * 1024];
    loop {
        match pipe.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let _ = events.send(event(buffer.get(..n).unwrap_or_default().to_vec()));
            }
        }
    }
}
