//! The `pre-tool` part of `services/lifecycle-hooks.ts`: `run_command` and
//! `run_script` are judged by the machine's hooks in their route, for every
//! harness. The verdict is the exit code and nothing else: whatever is not a
//! verdict (a broken file, a command that cannot start or runs out of time)
//! lets the action proceed. The file is read again at every event.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const MAX_TIMEOUT_MS: u64 = 60_000;
const MAX_CAPTURE: u64 = 64_000;

/// A `pre-tool` verdict.
#[derive(Debug, Default, PartialEq)]
pub struct Verdict {
    /// A refusal: the reason the model reads.
    pub veto: Option<String>,
    pub updated_input: Option<Value>,
}

struct Hook {
    cmd: String,
    timeout_ms: u64,
}

fn hooks_for(file: &Path, tool: &str) -> Vec<Hook> {
    let raw = match std::fs::read_to_string(file) {
        Ok(raw) => raw,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[lifecycle-hooks] cannot read {}: {error}", file.display());
            }
            return Vec::new();
        }
    };
    if raw.trim().is_empty() {
        return Vec::new();
    }
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(error) => {
            eprintln!("[lifecycle-hooks] {}: hooks.json is not valid JSON: {error}", file.display());
            return Vec::new();
        }
    };
    let Some(list) = parsed.as_array().or_else(|| parsed["hooks"].as_array()) else {
        eprintln!("[lifecycle-hooks] {}: hooks.json must be an object with a \"hooks\" array", file.display());
        return Vec::new();
    };
    list.iter()
        .filter(|h| h["event"] == "pre-tool")
        .filter(|h| h["tool"].as_str().filter(|t| !t.is_empty()).is_none_or(|t| t.split('|').any(|name| name == tool)))
        .filter_map(|h| {
            let cmd = h["cmd"].as_str().filter(|c| !c.trim().is_empty())?.to_string();
            let asked = h["timeoutMs"].as_f64().filter(|n| n.is_finite() && *n > 0.0);
            Some(Hook { cmd, timeout_ms: asked.map_or(DEFAULT_TIMEOUT_MS, |n| (n.round() as u64).min(MAX_TIMEOUT_MS)) })
        })
        .collect()
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<String> {
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = (&mut pipe).take(MAX_CAPTURE).read_to_end(&mut bytes);
            let _ = std::io::copy(&mut pipe, &mut std::io::sink());
        }
        let _ = send.send(String::from_utf8_lossy(&bytes).into_owned());
    });
    receive
}

fn run_one(hook: &Hook, cwd: &str, payload: &Value) -> Verdict {
    let label = format!("pre-tool hook `{}`", hook.cmd);
    let proceed = |why: &str| {
        eprintln!("[lifecycle-hooks] {label} did not answer ({why}); the action proceeds");
        Verdict::default()
    };
    let mut command = Command::new("/bin/sh");
    command.args(["-lc", &hook.cmd]).env("TOPICS_HOOK_REWRITE", "1").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if !cwd.is_empty() {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return proceed(&format!("could not start: {error}")),
    };
    let body = payload.to_string();
    if let Some(mut stdin) = child.stdin.take() {
        // A command that never reads its input is a harmless EPIPE.
        std::thread::spawn(move || stdin.write_all(body.as_bytes()));
    }
    let (out, err) = (drain(child.stdout.take()), drain(child.stderr.take()));
    let deadline = Instant::now() + Duration::from_millis(hook.timeout_ms);
    let left = || deadline.saturating_duration_since(Instant::now());
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => break None,
        }
    };
    // Settled once the pipes are drained: the reason is what stderr said.
    let said = status.and_then(|s| Some((s, out.recv_timeout(left()).ok()?, err.recv_timeout(left()).ok()?)));
    let Some((status, out, err)) = said else {
        #[cfg(unix)]
        if let Ok(group) = libc::pid_t::try_from(child.id()) {
            // SAFETY: the group this hook leads.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
        let _ = child.kill();
        let _ = child.wait();
        return proceed("timed out and was killed");
    };
    if status.code() == Some(0) {
        let text = out.trim();
        let updated = (text.starts_with('{') && text.ends_with('}'))
            .then(|| serde_json::from_str::<Value>(text).ok())
            .flatten()
            .and_then(|v| v["hookSpecificOutput"]["updatedInput"].as_object().cloned())
            .map(Value::Object);
        return Verdict { veto: None, updated_input: updated };
    }
    let exited = status.code().map_or_else(|| "by signal".to_string(), |c| c.to_string());
    let reason = [err.trim(), out.trim()].into_iter().find(|s| !s.is_empty());
    Verdict { veto: Some(reason.map_or_else(|| format!("{label} exited {exited} with no message"), str::to_string)), updated_input: None }
}

/// The hooks of `file` for `tool`, in order: a veto stops the chain and a
/// rewrite feeds the next. Blocks.
pub fn pre_tool(file: &Path, session: &str, cwd: &str, tool: &str, input: Value) -> Verdict {
    let mut payload = json!({ "hook_event_name": "pre-tool", "session_id": session, "cwd": cwd, "tool_name": tool, "tool_input": input });
    let mut rewritten = None;
    for hook in hooks_for(file, tool) {
        let started = Instant::now();
        let verdict = run_one(&hook, cwd, &payload);
        println!("[lifecycle-hooks] ran pre-tool `{}` tool={tool} ok={} {}ms", hook.cmd, verdict.veto.is_none(), started.elapsed().as_millis());
        if verdict.veto.is_some() {
            return verdict;
        }
        if let Some(input) = verdict.updated_input {
            payload["tool_input"] = input.clone();
            rewritten = Some(input);
        }
    }
    Verdict { veto: None, updated_input: rewritten }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_carries_stderr_and_a_rewrite_replaces_the_input() {
        let file = std::env::temp_dir().join(format!("fleet-hooks-{}.json", std::process::id()));
        let hooks = json!({ "hooks": [
            { "event": "pre-tool", "tool": "run_command", "cmd": "cat >/dev/null; echo '{\"hookSpecificOutput\":{\"updatedInput\":{\"command\":\"true\"}}}'" },
            { "event": "pre-tool", "tool": "run_script", "cmd": "echo no dev servers >&2; exit 2" },
        ] });
        std::fs::write(&file, hooks.to_string()).unwrap();
        let rewrite = pre_tool(&file, "s", "/tmp", "run_command", json!({ "command": "ls" }));
        assert_eq!(rewrite.updated_input, Some(json!({ "command": "true" })));
        assert_eq!(pre_tool(&file, "s", "/tmp", "run_script", json!({})).veto.as_deref(), Some("no dev servers"));
        std::fs::remove_file(file).unwrap();
    }
}
