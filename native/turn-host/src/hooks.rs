//! Lifecycle hooks of the native runtime: user commands declared in
//! `hooks.json` under the Topics home, run on `pre-tool`, `post-tool` and
//! `session-start`. Port of `services/lifecycle-hooks.ts` for the events the
//! host runs (`turn-end` is run by the server after `end`; the others belong
//! to the server).
//!
//! The verdict is the exit code of a `pre-tool` command and nothing else:
//! non-zero blocks, with stderr as the reason. Whatever is not a verdict (a
//! file that does not parse, a command that cannot start, one that runs out of
//! time) lets the action proceed. The file is read again at every event.

use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const MAX_TIMEOUT_MS: u64 = 60_000;
const GRACE_AFTER_KILL_MS: u64 = 1_000;
const MAX_CAPTURE: usize = 16_000;
/// Tools whose `pre-tool` hooks run in the server route, not in the loop.
const ROUTE_HOOKED: &[&str] = &["run_command", "run_script"];

#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    PreTool,
    PostTool,
    SessionStart,
}

impl Event {
    fn name(&self) -> &'static str {
        match self {
            Event::PreTool => "pre-tool",
            Event::PostTool => "post-tool",
            Event::SessionStart => "session-start",
        }
    }
}

struct Entry {
    event: Event,
    cmd: String,
    timeout_ms: u64,
    tool: Option<String>,
}

#[derive(Default, Debug)]
pub struct Outcome {
    /// A refusal: the reason the model reads.
    pub veto: Option<String>,
    pub updated_input: Option<Value>,
    pub additional_context: Option<String>,
}

pub fn is_route_hooked(tool: &str) -> bool {
    ROUTE_HOOKED.contains(&tool)
}

fn topics_home() -> PathBuf {
    match std::env::var_os("TOPICS_HOME").filter(|v| !v.is_empty()) {
        Some(h) => PathBuf::from(h),
        None => crate::auth::home().join(".topics"),
    }
}

fn log(msg: &str) {
    eprintln!("[lifecycle-hooks] {msg}");
}

/// One line per problem, not one per event; a file that reads clean again re-arms them all.
fn warn_once(problems: Vec<String>) {
    static WARNED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    let mut warned = crate::lock(&WARNED);
    if problems.is_empty() {
        warned.clear();
    }
    for p in problems {
        if !warned.contains(&p) {
            log(&p);
            warned.push(p);
        }
    }
}

/// Every event of `HOOK_EVENTS`: the ones this host does not run belong to the server.
const KNOWN_EVENTS: &[&str] = &["pre-tool", "post-tool", "session-start", "turn-end", "task-deliver", "worktree-create", "node-run"];

/// `parseHooksConfig`: whatever is not the expected shape costs the entry, not the file, and is named in a warning.
fn parse(raw: &str) -> (Vec<Entry>, Vec<String>) {
    if raw.trim().is_empty() {
        return (Vec::new(), Vec::new());
    }
    let parsed = match crate::json_text::parse(raw) {
        Ok(v) => v,
        Err(e) => return (Vec::new(), vec![format!("hooks.json is not valid JSON: {e}")]),
    };
    let Some(list) = parsed.as_array().or_else(|| parsed["hooks"].as_array()) else {
        return (Vec::new(), vec!["hooks.json must be an object with a \"hooks\" array".into()]);
    };
    let mut warnings = Vec::new();
    let hooks = list.iter().enumerate().filter_map(|(i, e)| entry(i, e, &mut warnings)).collect();
    (hooks, warnings)
}

fn entry(i: usize, e: &Value, warnings: &mut Vec<String>) -> Option<Entry> {
    if !e.is_object() {
        warnings.push(format!("hooks[{i}] is not an object and was dropped"));
        return None;
    }
    let Some(name) = e["event"].as_str().filter(|n| KNOWN_EVENTS.contains(n)) else {
        let said = e.get("event").map_or("undefined".to_string(), Value::to_string);
        warnings.push(format!("hooks[{i}] names an unknown event {said} and was dropped (known: {})", KNOWN_EVENTS.join(", ")));
        return None;
    };
    let Some(cmd) = e["cmd"].as_str().filter(|c| !c.trim().is_empty()) else {
        warnings.push(format!("hooks[{i}] ({name}) has no \"cmd\" and was dropped"));
        return None;
    };
    let asked_ms = e["timeoutMs"].as_f64().filter(|n| n.is_finite() && *n > 0.0);
    if e.get("timeoutMs").is_some() && asked_ms.is_none() {
        warnings.push(format!("hooks[{i}] ({name}) has a \"timeoutMs\" that is not a positive number; the default applies"));
    }
    let filters = matches!(name, "pre-tool" | "post-tool");
    if e.get("tool").is_some_and(|t| !filters || !t.is_string()) {
        warnings.push(format!("hooks[{i}] ({name}) declares \"tool\", which only a pre-tool or post-tool hook may use as a string; ignored"));
    }
    let event = match name {
        "pre-tool" => Event::PreTool,
        "post-tool" => Event::PostTool,
        "session-start" => Event::SessionStart,
        _ => return None,
    };
    Some(Entry {
        event,
        cmd: cmd.to_string(),
        timeout_ms: asked_ms.map_or(DEFAULT_TIMEOUT_MS, |n| (n.round() as u64).min(MAX_TIMEOUT_MS)),
        tool: e["tool"].as_str().filter(|t| filters && !t.is_empty()).map(str::to_string),
    })
}

fn load() -> Vec<Entry> {
    let file = topics_home().join("hooks.json");
    let raw = match std::fs::read_to_string(&file) {
        Ok(raw) => raw,
        Err(e) => {
            // No file is the normal state of a machine that never declared a hook.
            if e.kind() != std::io::ErrorKind::NotFound {
                warn_once(vec![format!("cannot read {}: {e}", file.display())]);
            }
            return Vec::new();
        }
    };
    let (hooks, warnings) = parse(&raw);
    warn_once(warnings.into_iter().map(|w| format!("{}: {w}", file.display())).collect());
    hooks
}

/// Does this machine declare at least one hook for `event`?
pub fn declares(event: &Event) -> bool {
    load().iter().any(|h| h.event == *event)
}

/// The one JSON object a command printed, or none: anything else on stdout is noise.
fn stdout_object(stdout: &str) -> Option<Value> {
    let t = stdout.trim();
    if !t.starts_with('{') || !t.ends_with('}') {
        return None;
    }
    crate::json_text::parse(t).ok().filter(Value::is_object)
}

fn updated_input(stdout: &str) -> Option<Value> {
    stdout_object(stdout)?["hookSpecificOutput"]["updatedInput"].as_object().map(|o| Value::Object(o.clone()))
}

fn additional_context(stdout: &str) -> Option<String> {
    let v = stdout_object(stdout)?;
    let t = v["hookSpecificOutput"]["additionalContext"].as_str()?.trim().to_string();
    (!t.is_empty()).then_some(t)
}

fn capped(bytes: Vec<u8>) -> String {
    let s = String::from_utf8_lossy(&bytes).into_owned();
    s.chars().take(MAX_CAPTURE).collect()
}

async fn read_all<R: AsyncReadExt + Unpin>(pipe: Option<R>) -> Vec<u8> {
    let mut buf = Vec::new();
    if let Some(mut p) = pipe {
        let _ = p.read_to_end(&mut buf).await;
    }
    buf
}

/// Runs ONE command under its ceiling.
async fn run_one(entry: &Entry, payload: &Value) -> Outcome {
    let label = format!("{} hook `{}`", entry.event.name(), entry.cmd);
    let mut cmd = tokio::process::Command::new(crate::platform::sh_program());
    cmd.arg("-lc").arg(&entry.cmd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    crate::platform::isolate(&mut cmd);
    if let Some(cwd) = payload["cwd"].as_str().filter(|c| !c.is_empty()) {
        cmd.current_dir(cwd);
    }
    if entry.event == Event::PreTool {
        cmd.env("TOPICS_HOOK_REWRITE", "1");
    }
    let proceed = |why: String| {
        log(&format!("{label} did not answer ({why}); the action proceeds"));
        Outcome::default()
    };
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return proceed(format!("could not start: {e}")),
    };
    let tree = crate::platform::Tree::of(&child);
    let mut stdin = child.stdin.take();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let body = payload.to_string();
    let work = async {
        // The payload goes in and the pipe closes; a command that never reads it is a harmless EPIPE.
        if let Some(mut s) = stdin.take() {
            let _ = s.write_all(body.as_bytes()).await;
            let _ = s.shutdown().await;
        }
        let (out, err) = tokio::join!(read_all(stdout.take()), read_all(stderr.take()));
        let status = child.wait().await.ok();
        (capped(out), capped(err), status)
    };
    let timeout = Duration::from_millis(entry.timeout_ms);
    let (out, err, status) = match tokio::time::timeout(timeout, work).await {
        Ok(r) => r,
        Err(_) => {
            // The ceiling answers by itself: kill the whole tree, then let the action go.
            log(&format!("{label} exceeded {}ms and was killed; the action proceeds", entry.timeout_ms));
            tree.stop();
            tokio::time::sleep(Duration::from_millis(GRACE_AFTER_KILL_MS.min(entry.timeout_ms).min(100))).await;
            return Outcome::default();
        }
    };
    let code = status.and_then(|s| s.code());
    if code == Some(0) {
        return match entry.event {
            Event::PreTool => Outcome { updated_input: updated_input(&out), ..Outcome::default() },
            Event::PostTool | Event::SessionStart => Outcome { additional_context: additional_context(&out), ..Outcome::default() },
        };
    }
    // These two only inform: a failing one is a warning, never a veto.
    let said = [err.trim(), out.trim()].into_iter().find(|s| !s.is_empty());
    let exited = code.map_or("by signal".to_string(), |c| c.to_string());
    if entry.event != Event::PreTool {
        return proceed(format!("exited {exited}: {}", said.unwrap_or("").chars().take(200).collect::<String>()));
    }
    let reason = said.map_or_else(|| format!("{label} exited {exited} with no message"), str::to_string);
    Outcome { veto: Some(reason), ..Outcome::default() }
}

/// The hooks declared for `event` (and `tool`), in file order, chained: a veto stops the chain and a rewrite feeds the next.
pub async fn run(event: Event, session: &str, cwd: &str, tool: Option<(&str, &Value)>) -> Outcome {
    let hooks: Vec<Entry> = load()
        .into_iter()
        .filter(|h| h.event == event && h.tool.as_ref().is_none_or(|f| f.split('|').any(|n| Some(n) == tool.map(|t| t.0))))
        .collect();
    let mut payload = json!({"hook_event_name": event.name(), "session_id": session, "cwd": cwd});
    if let Some((name, input)) = tool {
        payload["tool_name"] = json!(name);
        payload["tool_input"] = input.clone();
    }
    let mut rewritten: Option<Value> = None;
    let mut contexts: Vec<String> = Vec::new();
    for h in &hooks {
        let started = std::time::Instant::now();
        let o = run_one(h, &payload).await;
        // One line per hook run: without it nothing proves a hook fired.
        log(&format!(
            "ran {} `{}`{} ok={} context={} {}ms",
            h.event.name(),
            h.cmd,
            tool.map_or(String::new(), |(name, _)| format!(" tool={name}")),
            o.veto.is_none(),
            if o.additional_context.is_some() { "yes" } else { "no" },
            started.elapsed().as_millis()
        ));
        if o.veto.is_some() {
            return o;
        }
        if let Some(u) = o.updated_input {
            payload["tool_input"] = u.clone();
            rewritten = Some(u);
        }
        if let Some(c) = o.additional_context {
            contexts.push(c);
        }
    }
    Outcome {
        veto: None,
        updated_input: rewritten,
        additional_context: (!contexts.is_empty()).then(|| contexts.join("\n")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_whole_json_object_counts() {
        assert_eq!(additional_context(r#"{"hookSpecificOutput":{"additionalContext":" hi "}}"#).as_deref(), Some("hi"));
        assert!(additional_context("noise {\"hookSpecificOutput\":{\"additionalContext\":\"x\"}}").is_none());
        assert!(additional_context(r#"{"hookSpecificOutput":{"additionalContext":"  "}}"#).is_none());
        assert_eq!(updated_input(r#"{"hookSpecificOutput":{"updatedInput":{"a":1}}}"#), Some(json!({"a":1})));
        assert!(updated_input(r#"{"hookSpecificOutput":{"updatedInput":[1]}}"#).is_none());
    }

    /// @covers HOOKS-01
    #[test]
    fn a_broken_entry_is_named_and_the_good_ones_stay() {
        let (hooks, warnings) = parse(r#"{"hooks":[1,{"cmd":"x"},{"event":"pre-tool","cmd":""},{"event":"node-run","cmd":"x"},{"event":"post-tool","cmd":"ok","tool":7,"timeoutMs":"5"}]}"#);
        assert_eq!(hooks.iter().map(|h| (h.cmd.as_str(), h.timeout_ms, h.tool.is_none())).collect::<Vec<_>>(), [("ok", DEFAULT_TIMEOUT_MS, true)]);
        assert_eq!(warnings.len(), 5, "{warnings:?}");
        assert!(warnings[1].starts_with("hooks[1] names an unknown event undefined"), "{}", warnings[1]);
        assert_eq!(parse("{}").1, ["hooks.json must be an object with a \"hooks\" array"]);
        assert!(parse(" ").1.is_empty());
        assert!(parse("[]").1.is_empty());
    }

    #[test]
    fn the_run_command_family_belongs_to_the_route() {
        assert!(is_route_hooked("run_command"));
        assert!(!is_route_hooked("bash"));
    }
}
