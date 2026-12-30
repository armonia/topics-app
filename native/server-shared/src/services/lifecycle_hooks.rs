//! `server/services/lifecycle-hooks.ts`: user-declared shell commands on named
//! events, from `hooks.json` under the Topics home, re-read at every event.
//!
//! The exit code is the verdict. A file that does not parse, a command that
//! cannot start or runs out of time let the action proceed with a warning.

use topics_server_core::server_jobs::{track_server_job, JobOwner};
use std::collections::HashSet;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use topics_server_core::js;

use crate::ports::ProcessTree;
use crate::server::data_dir::node_join;
use crate::services::app_settings::js_trim;

pub const HOOK_EVENTS: [&str; 7] = ["pre-tool", "post-tool", "session-start", "turn-end", "task-deliver", "worktree-create", "node-run"];

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEntry {
    pub event: String,
    pub cmd: String,
    #[serde(default)]
    pub timeout_ms: Option<f64>,
    /// `pre-tool` and `post-tool` only: tool names joined by `|`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// `turn-end` only: the turn this hook asks for is the install's end-of-work
    /// turn, the one the automatic archive waits for (CHAT-CLOSE-02).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub end_of_work: bool,
}

/// Which `turn-end` hook asked for one more turn, as its row records it.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookAsker {
    pub hook: String,
    pub end_of_work: bool,
}

/// What one `turn-end` hook asked to send.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookRequest {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asked_by: Option<HookAsker>,
}

/// The name of the script in a command: its last word with a path, or the first.
fn script_name(cmd: &str) -> String {
    let words = || js_trim(cmd).split_whitespace();
    let path = words().rfind(|w| w.contains('/')).or_else(|| words().next()).unwrap_or("");
    path.rsplit('/').next().unwrap_or("").replace(['"', '\''], "").chars().take(80).collect()
}

/// What the command reads on stdin: `hook_event_name`, `session_id`, `cwd`,
/// `tool_name`, `tool_input` and whatever else the event adds.
pub type LifecycleHookPayload = Map<String, Value>;

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The next turn a `turn-end` hook asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continue_with: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asked_by: Option<HookAsker>,
    /// Only when more than one hook asked.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub requests: Vec<HookRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_input: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additional_context: Option<String>,
}

fn proceed() -> HookOutcome {
    HookOutcome { ok: true, ..Default::default() }
}

/// Stdout as exactly one JSON object.
fn stdout_object(stdout: &str) -> Option<Map<String, Value>> {
    let text = js_trim(stdout);
    if !text.starts_with('{') || !text.ends_with('}') {
        return None;
    }
    match serde_json::from_str(text) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

pub fn updated_input_from_stdout(stdout: &str) -> Option<Map<String, Value>> {
    stdout_object(stdout)?.get("hookSpecificOutput")?.get("updatedInput")?.as_object().cloned()
}

pub fn additional_context_from_stdout(stdout: &str) -> Option<String> {
    let found = stdout_object(stdout)?;
    let text = js_trim(found.get("hookSpecificOutput")?.get("additionalContext")?.as_str()?);
    (!text.is_empty()).then(|| text.to_string())
}

/// The continuation asked for on stdout: `decision: "block"` and a reason.
pub fn continuation_from_stdout(stdout: &str) -> Option<String> {
    let found = stdout_object(stdout)?;
    if found.get("decision")?.as_str()? != "block" {
        return None;
    }
    let reason = js_trim(found.get("reason")?.as_str()?);
    (!reason.is_empty()).then(|| reason.to_string())
}

fn tool_matches(filter: Option<&str>, tool_name: Option<&str>) -> bool {
    filter.is_none_or(|f| f.is_empty() || f.split('|').any(|name| name == tool_name.unwrap_or("")))
}

pub const DEFAULT_HOOK_TIMEOUT_MS: f64 = 10_000.0;
pub const MAX_HOOK_TIMEOUT_MS: f64 = 60_000.0;
/// `node-run` wakes a sleeping machine: a higher ceiling.
pub const MAX_NODE_RUN_HOOK_TIMEOUT_MS: f64 = 300_000.0;
const GRACE_AFTER_KILL_MS: f64 = 1_000.0;
/// In UTF-16 units.
const MAX_CAPTURE_CHARS: usize = 16_000;

pub fn is_hook_event(name: &str) -> bool {
    HOOK_EVENTS.contains(&name)
}

pub fn max_timeout_for(event: &str) -> f64 {
    if event == "node-run" {
        MAX_NODE_RUN_HOOK_TIMEOUT_MS
    } else {
        MAX_HOOK_TIMEOUT_MS
    }
}

fn clamp_timeout(ms: Option<f64>, event: &str) -> f64 {
    match ms {
        // `Math.round`: halves go up.
        Some(ms) if ms.is_finite() && ms > 0.0 => topics_server_js::round(ms).min(max_timeout_for(event)),
        _ => DEFAULT_HOOK_TIMEOUT_MS,
    }
}

/// Anything not of the expected shape costs a warning and nothing else.
pub fn parse_hooks_config(raw: Option<&str>) -> (Vec<HookEntry>, Vec<String>) {
    let mut warnings = Vec::new();
    let mut hooks = Vec::new();
    let Some(raw) = raw.filter(|r| !js_trim(r).is_empty()) else { return (hooks, warnings) };
    let parsed: Value = match serde_json::from_str(raw) {
        Ok(parsed) => parsed,
        // The words after the colon are this parser's, not the engine's.
        Err(error) => return (hooks, vec![format!("hooks.json is not valid JSON: {error}")]),
    };
    let list = parsed.as_array().or_else(|| parsed.get("hooks").and_then(Value::as_array));
    let Some(list) = list else {
        return (hooks, vec!["hooks.json must be an object with a \"hooks\" array".into()]);
    };
    for (i, item) in list.iter().enumerate() {
        if !item.is_object() && !item.is_array() {
            warnings.push(format!("hooks[{i}] is not an object and was dropped"));
            continue;
        }
        let Some(event) = item.get("event").and_then(Value::as_str).filter(|e| is_hook_event(e)) else {
            let named = item.get("event").map_or_else(|| "undefined".into(), js::stringify);
            warnings.push(format!("hooks[{i}] names an unknown event {named} and was dropped (known: {})", HOOK_EVENTS.join(", ")));
            continue;
        };
        let Some(cmd) = item.get("cmd").and_then(Value::as_str).filter(|c| !js_trim(c).is_empty()) else {
            warnings.push(format!("hooks[{i}] ({event}) has no \"cmd\" and was dropped"));
            continue;
        };
        let timeout = item.get("timeoutMs");
        if timeout.is_some_and(|t| !t.as_f64().is_some_and(|n| n > 0.0)) {
            warnings.push(format!("hooks[{i}] ({event}) has a \"timeoutMs\" that is not a positive number; the default applies"));
        }
        let tooled = event == "pre-tool" || event == "post-tool";
        let tool = item.get("tool");
        if tool.is_some_and(|t| !tooled || !t.is_string()) {
            warnings.push(format!("hooks[{i}] ({event}) declares \"tool\", which only a pre-tool or post-tool hook may use as a string; ignored"));
        }
        let closing = item.get("endOfWork");
        if closing.is_some_and(|e| event != "turn-end" || !e.is_boolean()) {
            warnings.push(format!("hooks[{i}] ({event}) declares \"endOfWork\", which only a turn-end hook may use as true or false; ignored"));
        }
        hooks.push(HookEntry {
            end_of_work: event == "turn-end" && closing == Some(&Value::Bool(true)),
            event: event.to_string(),
            cmd: cmd.to_string(),
            timeout_ms: Some(clamp_timeout(timeout.and_then(Value::as_f64), event)),
            tool: tool.and_then(Value::as_str).filter(|t| tooled && !t.is_empty()).map(str::to_string),
        });
    }
    (hooks, warnings)
}

async fn capture(pipe: Option<impl AsyncRead + Unpin>) -> String {
    let mut text = String::new();
    let mut units = 0;
    let Some(mut pipe) = pipe else { return text };
    let mut chunk = [0u8; 8 * 1024];
    while let Ok(n @ 1..) = pipe.read(&mut chunk).await {
        if units < MAX_CAPTURE_CHARS {
            let read = String::from_utf8_lossy(&chunk[..n]);
            units += read.encode_utf16().count();
            text.push_str(&read);
        }
    }
    text
}

pub type Log = Arc<dyn Fn(String) + Send + Sync>;

/// Runs one command under its ceiling and turns what happened into an outcome.
pub async fn run_hook_command(entry: &HookEntry, payload: &LifecycleHookPayload, tree: Arc<dyn ProcessTree>, log: &Log) -> HookOutcome {
    let timeout_ms = clamp_timeout(entry.timeout_ms, &entry.event);
    let label = format!("{} hook `{}`", entry.event, entry.cmd);
    let mut command = Command::new("/bin/sh");
    command.args(["-lc", &entry.cmd]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = payload.get("cwd").and_then(Value::as_str).filter(|c| !c.is_empty()) {
        command.current_dir(cwd);
    }
    if entry.event == "pre-tool" {
        command.env("TOPICS_HOOK_REWRITE", "1");
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            log(format!("[lifecycle-hooks] {label} did not answer (could not start: {error}); the action proceeds"));
            return proceed();
        }
    };
    let pid = child.id();
    let job = pid.map(|pid| track_server_job(i64::from(pid), JobOwner::Automation { name: format!("hook {}", entry.event) }));
    let input = js::stringify(&Value::Object(payload.clone()));
    if let Some(mut stdin) = child.stdin.take() {
        // A command that never reads its input is not an error.
        tokio::spawn(async move {
            let _ = stdin.write_all(input.as_bytes()).await;
        });
    }
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    // Settled when the process is gone and both pipes are drained. The task
    // outlives the ceiling, so the pipes stay open for whoever holds them.
    let mut closed = tokio::spawn(async move {
        let (out, err) = tokio::join!(capture(stdout), capture(stderr));
        let code = child.wait().await.ok().and_then(|s| s.code());
        drop(job);
        (code, out, err)
    });
    let Ok(done) = tokio::time::timeout(Duration::from_millis(timeout_ms as u64), &mut closed).await else {
        log(format!("[lifecycle-hooks] {label} exceeded {}ms and was killed; the action proceeds", js::number(timeout_ms)));
        if let Some(pid) = pid {
            std::thread::spawn(move || tree.kill_process_tree(pid));
        }
        // The timer answers, not the exit.
        let _ = tokio::time::timeout(Duration::from_millis(timeout_ms.min(GRACE_AFTER_KILL_MS) as u64), &mut closed).await;
        return proceed();
    };
    let Ok((code, out, err)) = done else { return proceed() };
    if code == Some(0) {
        let mut outcome = proceed();
        match entry.event.as_str() {
            "turn-end" => outcome.continue_with = continuation_from_stdout(&out),
            "pre-tool" => outcome.updated_input = updated_input_from_stdout(&out),
            "post-tool" | "session-start" => outcome.additional_context = additional_context_from_stdout(&out),
            _ => {}
        }
        return outcome;
    }
    let exited = code.map_or_else(|| "by signal".to_string(), |c| c.to_string());
    let said = [js_trim(&err), js_trim(&out)].into_iter().find(|t| !t.is_empty()).map(str::to_string);
    // These two only inform: never a veto.
    if entry.event == "post-tool" || entry.event == "session-start" {
        let units: Vec<u16> = said.unwrap_or_default().encode_utf16().take(200).collect();
        let head = String::from_utf16_lossy(&units);
        log(format!("[lifecycle-hooks] {label} did not answer (exited {exited}: {head}); the action proceeds"));
        return proceed();
    }
    let reason = said.unwrap_or_else(|| format!("{label} exited {exited} with no message"));
    HookOutcome { ok: false, reason: Some(reason), ..Default::default() }
}

/// The runner the runtime, the worktree manager and the task route call.
pub struct LifecycleHooks {
    file: Box<dyn Fn() -> String + Send + Sync>,
    tree: Arc<dyn ProcessTree>,
    log: Log,
    trace: Log,
    /// One warning, not one per event; emptied when the file reads clean again.
    warned: Mutex<HashSet<String>>,
}

pub fn create_lifecycle_hooks(
    file: impl Fn() -> String + Send + Sync + 'static,
    tree: Arc<dyn ProcessTree>,
    log: Log,
    trace: Log,
) -> LifecycleHooks {
    LifecycleHooks { file: Box::new(file), tree, log, trace, warned: Mutex::default() }
}

impl LifecycleHooks {
    fn warn_once(&self, message: String) {
        if self.warned.lock().unwrap_or_else(|e| e.into_inner()).insert(message.clone()) {
            (self.log)(format!("[lifecycle-hooks] {message}"));
        }
    }

    fn load(&self) -> Vec<HookEntry> {
        let file = (self.file)();
        let raw = match std::fs::read(&file) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(error) => {
                // No file is the normal state.
                if error.kind() != std::io::ErrorKind::NotFound {
                    self.warn_once(format!("cannot read {file}: {error}"));
                }
                return Vec::new();
            }
        };
        let (hooks, warnings) = parse_hooks_config(Some(&raw));
        if warnings.is_empty() {
            self.warned.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
        for warning in warnings {
            self.warn_once(format!("{file}: {warning}"));
        }
        hooks
    }

    pub async fn run(&self, event: &str, payload: &LifecycleHookPayload) -> HookOutcome {
        let tool_name = payload.get("tool_name").and_then(Value::as_str);
        let hooks = self.load();
        let mut current = payload.clone();
        let mut updated_input = None;
        let mut contexts: Vec<String> = Vec::new();
        let mut requests: Vec<HookRequest> = Vec::new();
        for hook in hooks.iter().filter(|h| h.event == event && tool_matches(h.tool.as_deref(), tool_name)) {
            let started = Instant::now();
            let outcome = run_hook_command(hook, &current, self.tree.clone(), &self.log).await;
            let tool = tool_name.filter(|t| !t.is_empty()).map_or_else(String::new, |t| format!(" tool={t}"));
            let context = if outcome.additional_context.is_some() { "yes" } else { "no" };
            (self.trace)(format!(
                "[lifecycle-hooks] ran {} `{}`{tool} ok={} context={context} {}ms",
                hook.event,
                hook.cmd,
                outcome.ok,
                started.elapsed().as_millis()
            ));
            // A refusal stops the chain. After a `turn-end` request it is only
            // logged: stopping there would lose what was already asked.
            if !outcome.ok {
                if requests.is_empty() {
                    return outcome;
                }
                let head: String = outcome.reason.unwrap_or_default().chars().take(200).collect();
                (self.log)(format!("[lifecycle-hooks] {} hook `{}` refused after another hook asked to continue: {head}", hook.event, hook.cmd));
                continue;
            }
            if let Some(text) = outcome.continue_with {
                requests.push(HookRequest { text, asked_by: Some(HookAsker { hook: script_name(&hook.cmd), end_of_work: hook.end_of_work }) });
            }
            if let Some(input) = outcome.updated_input {
                current.insert("tool_input".into(), Value::Object(input.clone()));
                updated_input = Some(input);
            }
            contexts.extend(outcome.additional_context);
        }
        let mut answer = proceed();
        if !requests.is_empty() {
            answer.continue_with = Some(requests.iter().map(|r| r.text.as_str()).collect::<Vec<_>>().join("\n\n"));
            let marked = requests.iter().find(|r| r.asked_by.as_ref().is_some_and(|a| a.end_of_work)).or_else(|| requests.first());
            answer.asked_by = marked.and_then(|r| r.asked_by.clone());
            if requests.len() > 1 {
                answer.requests = requests;
            }
            return answer;
        }
        if updated_input.is_some() {
            answer.updated_input = updated_input;
        } else if !contexts.is_empty() {
            answer.additional_context = Some(contexts.join("\n"));
        }
        answer
    }

    /// Is there at least one hook for `event`?
    pub fn declares(&self, event: &str) -> bool {
        self.load().iter().any(|h| h.event == event)
    }

    /// Is a `turn-end` hook declared as the one that closes a chat's work?
    pub fn declares_end_of_work(&self) -> bool {
        self.load().iter().any(|h| h.end_of_work)
    }
}

/// The tools whose `pre-tool` hooks run in the server route that starts the
/// process, not in the caller's loop.
pub const ROUTE_HOOKED_TOOLS: [&str; 2] = ["run_command", "run_script"];

/// The runner on `<topics home>/hooks.json`; the home is asked at every event.
pub fn default_lifecycle_hooks(topics_home: impl Fn() -> String + Send + Sync + 'static, tree: Arc<dyn ProcessTree>) -> LifecycleHooks {
    create_lifecycle_hooks(
        move || node_join(&[&topics_home(), "hooks.json"]),
        tree,
        Arc::new(|m| eprintln!("{m}")),
        Arc::new(|m| eprintln!("{m}")),
    )
}
