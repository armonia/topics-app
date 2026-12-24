//! Launching the CLI outside the chat pool (`providers/claude/cli-launch.ts`):
//! which binary, which environment, and the one-shot `--print` completion.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::args::{build_claude_oneshot_args, OneshotArgs};
use super::claude_api::{ChatMessage, CompletionOptions, CompletionResult, CompletionUsage};
use super::js;
use crate::api::Error;
use crate::ports::provider::{AgentEnv, McpFiles};

/// Longest a one-shot may run, and the chat turn watchdog's window.
pub const MESSAGE_TIMEOUT_MS: u64 = 30 * 60 * 1000;

/// Version folders as `localeCompare(..., {numeric: true})` orders them:
/// punctuation, then numbers, then letters.
fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    fn key(s: &str) -> Vec<(u8, usize, String)> {
        let mut out = Vec::new();
        let mut chars = s.chars().peekable();
        while let Some(c) = chars.next() {
            if c.is_ascii_digit() {
                let mut run = String::from(c);
                while let Some(d) = chars.next_if(char::is_ascii_digit) {
                    run.push(d);
                }
                let number = run.trim_start_matches('0').to_owned();
                out.push((1, number.len(), number));
            } else {
                out.push((if c.is_alphabetic() { 2 } else { 0 }, 0, c.to_lowercase().collect()));
            }
        }
        out
    }
    key(a).cmp(&key(b))
}

/// `override_path` is `TOPICS_CLAUDE_CLI_PATH`; `home` is `HOME`.
pub fn resolve_cli_path_from(override_path: Option<&str>, home: &str) -> String {
    if let Some(path) = override_path.filter(|p| !p.is_empty()) {
        return path.to_owned();
    }
    let versions_dir = Path::new(home).join(".local/share/claude/versions");
    match std::fs::read_dir(&versions_dir) {
        Ok(entries) => {
            let newest = entries
                .filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter(|name| name.starts_with(|c: char| c.is_ascii_digit()))
                .max_by(|a, b| compare_versions(a, b));
            if let Some(version) = newest {
                return format!("{}/{version}", versions_dir.display());
            }
        }
        Err(error) if versions_dir.exists() => {
            eprintln!("[ClaudeCode] Could not read CLI versions dir {}, falling back: {error}", versions_dir.display());
        }
        Err(_) => {}
    }
    let launcher = Path::new(home).join(".local/bin/claude");
    if launcher.exists() {
        return launcher.display().to_string();
    }
    "claude".into()
}

pub fn resolve_cli_path() -> String {
    let var = |name| std::env::var(name).ok();
    resolve_cli_path_from(var("TOPICS_CLAUDE_CLI_PATH").as_deref(), &var("HOME").unwrap_or_default())
}

/// Set for throwaway runs, so the ai-memory hooks skip them.
const AI_MEMORY_SKIP_ENV: &str = "AI_MEMORY_SKIP";

/// `os.tmpdir()`.
fn tmpdir() -> String {
    let found = ["TMPDIR", "TMP", "TEMP"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()));
    let dir = found.unwrap_or_else(|| "/tmp".into());
    match dir.strip_suffix('/') {
        Some(rest) if !rest.is_empty() => rest.to_owned(),
        _ => dir,
    }
}

/// A scratch directory, never a project or a worktree.
fn is_ephemeral_cwd(cwd: &str, tmp: &str) -> bool {
    !cwd.is_empty()
        && ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmp].iter().any(|root| {
            cwd == *root || cwd.strip_prefix(root).is_some_and(|rest| root.ends_with('/') || rest.starts_with('/'))
        })
}

/// The one place that opts a spawn out of ai-memory capture.
pub fn apply_ai_memory_opt_out(env: &mut BTreeMap<String, String>, cwd: Option<&str>) {
    if cwd.is_some_and(|cwd| is_ephemeral_cwd(cwd, &tmpdir())) {
        env.insert(AI_MEMORY_SKIP_ENV.into(), "1".into());
    }
}

pub fn build_safe_env(ports: &dyn AgentEnv) -> BTreeMap<String, String> {
    let mut env = ports.agent_base_env();
    env.insert("JARVIS_SPAWN".into(), "1".into());
    // The CLI's patience with an MCP call: a question has no lifetime.
    env.insert("MCP_TOOL_TIMEOUT".into(), ports.ask_transport_ceiling_ms().to_string());
    env
}

/// The stdout of `claude --print --output-format json`: one result object, or
/// the event array. Raw JSON is never returned as the completion.
fn parse_completion_stdout(stdout: &str) -> CompletionResult {
    let Ok(parsed) = serde_json::from_str::<Value>(stdout) else {
        return CompletionResult { content: js::trim(stdout).to_owned(), usage: None, error: None };
    };
    let result = match &parsed {
        Value::Array(events) => events.iter().find(|e| e["type"] == "result").unwrap_or(&Value::Null),
        other => other,
    };
    let content = result["result"].as_str().unwrap_or("").to_owned();
    if content.is_empty() {
        let shown: String = stdout.chars().take(80).collect();
        eprintln!("[claude-code] complete(): no result text in CLI json output ({shown}…)");
    }
    let usage = &result["usage"];
    let n = |v: &Value| v.as_f64().filter(|n| *n > 0.0).unwrap_or(0.0);
    let models: Vec<String> = match &result["modelUsage"] {
        Value::Object(map) => map.keys().cloned().collect(),
        // `Object.keys` of an array gives its indexes.
        Value::Array(items) => (0..items.len()).map(|i| i.to_string()).collect(),
        _ => Vec::new(),
    };
    let usage = js::truthy(usage).then(|| CompletionUsage {
        prompt_tokens: n(&usage["input_tokens"]) + n(&usage["cache_creation_input_tokens"]) + n(&usage["cache_read_input_tokens"]),
        completion_tokens: n(&usage["output_tokens"]),
        cache_read_tokens: n(&usage["cache_read_input_tokens"]),
        cache_creation_tokens: n(&usage["cache_creation_input_tokens"]),
        cache_creation1h_tokens: n(&usage["cache_creation"]["ephemeral_1h_input_tokens"]),
        model: if models.len() == 1 { models.into_iter().next().map(Value::from) } else { None },
        cost_usd: result["total_cost_usd"].as_f64(),
    });
    CompletionResult { content, usage, error: None }
}

/// What the provider resolved before a one-shot.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub model: String,
    pub permission_mode: String,
    pub workspace: String,
}

fn one_prompt(messages: &[ChatMessage]) -> String {
    let parts: Vec<String> = messages
        .iter()
        .map(|m| match m.role.as_str() {
            "system" => format!("[System]\n{}", m.content),
            "assistant" => format!("[Assistant]\n{}", m.content),
            _ => m.content.clone(),
        })
        .collect();
    parts.join("\n\n")
}

/// Writes the empty strict MCP config, so the one-shot starts no server.
fn write_empty_mcp_config(files: &dyn McpFiles, key: &str) -> Option<String> {
    std::fs::create_dir_all(files.config_dir()).ok()?;
    let path = files.path_for_session(key);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&path).ok()?, b"{\n  \"mcpServers\": {}\n}").ok()?;
    Some(path.display().to_string())
}

/// Runs one `--print` completion with the binary `resolve_cli_path` names.
pub async fn run_oneshot_completion(
    messages: &[ChatMessage],
    options: &CompletionOptions,
    resolved: &Resolved,
    env_port: &dyn AgentEnv,
    files: &dyn McpFiles,
) -> Result<CompletionResult, Error> {
    let prompt = one_prompt(messages);
    let key = format!("oneshot-{}", uuid::Uuid::new_v4());
    let empty_mcp_config_path = write_empty_mcp_config(files, &key);
    let args = build_claude_oneshot_args(&OneshotArgs {
        permission_mode: resolved.permission_mode.clone(),
        model: resolved.model.clone(),
        effort: options.reasoning_effort.clone(),
        empty_mcp_config_path,
        user_facing: options.user_facing,
    });
    let mut env = build_safe_env(env_port);
    apply_ai_memory_opt_out(&mut env, Some(&resolved.workspace));
    let timeout = options.timeout_ms.unwrap_or(MESSAGE_TIMEOUT_MS as f64).clamp(1.0, MESSAGE_TIMEOUT_MS as f64);
    let answer = run(&resolve_cli_path(), &args, &resolved.workspace, env, &prompt, Duration::from_millis(timeout as u64)).await;
    files.cleanup_for_session(&key);
    answer
}

/// Kills the whole process group when the caller goes away or time runs out.
struct Group(Option<u32>);

impl Group {
    fn kill(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.0.and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 1) {
            // SAFETY: a signal to the group this function's child leads.
            unsafe { libc::kill(-pid, libc::SIGKILL) };
        }
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.kill();
    }
}

async fn run(
    cli: &str,
    args: &[String],
    cwd: &str,
    env: BTreeMap<String, String>,
    prompt: &str,
    timeout: Duration,
) -> Result<CompletionResult, Error> {
    let mut command = tokio::process::Command::new(cli);
    command.args(args).current_dir(cwd).env_clear().envs(env).kill_on_drop(true);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| Error(spawn_error(cli, &error)))?;
    let mut group = Group(child.id());

    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    // A CLI that exits before reading closes the pipe: the exit reports it.
    let feed = async {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(prompt.as_bytes()).await;
            let _ = stdin.shutdown().await;
        }
    };
    async fn drain(pipe: Option<impl tokio::io::AsyncRead + Unpin>) -> String {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes).await;
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }
    let finished = async { tokio::join!(feed, drain(stdout), drain(stderr), child.wait()) };
    tokio::pin!(finished);
    let (timed_out, (_, stdout, stderr, status)) = tokio::select! {
        done = &mut finished => (false, done),
        () = tokio::time::sleep(timeout) => {
            group.kill();
            (true, finished.await)
        }
    };
    // Reaped: its pid may be someone else's now.
    group.0 = None;
    if timed_out {
        return Err(Error("Completion timed out".into()));
    }
    let code = status.map_err(|e| Error(e.to_string()))?.code();
    if code != Some(0) {
        let code = code.map_or_else(|| "null".into(), |c| c.to_string());
        let shown: String = stderr.chars().take(200).collect();
        eprintln!("[claude-code] complete() exited with code {code}: {shown}");
        // An answer for the caller, a failed one for the ledger.
        return Ok(CompletionResult { content: format!("Error: CLI exited with code {code}"), usage: None, error: Some(format!("exit {code}")) });
    }
    Ok(parse_completion_stdout(&stdout))
}

/// The message Bun's `spawn` reports.
fn spawn_error(cli: &str, error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound if !cli.contains('/') => format!("Executable not found in $PATH: \"{cli}\""),
        std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, posix_spawn '{cli}'"),
        std::io::ErrorKind::PermissionDenied => format!("EACCES: permission denied, posix_spawn '{cli}'"),
        _ => error.to_string(),
    }
}
