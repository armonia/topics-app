//! The argv the Claude CLI is launched with, as pure functions
//! (`providers/claude/args.ts`). The caller resolves every value.

use serde::Deserialize;
use serde_json::{json, Map, Value};
use topics_server_chat::checks::topics_hook_script::TOPICS_SECRET_CLI_RULE;
use topics_server_core::js::stringify;

use crate::ports::provider::ClaudeHooks;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkFrom {
    pub session_id: String,
    pub at_uuid: String,
}

/// What builds the argv of a persistent chat session
/// (`ClaudeSpawnArgsOptions`). Empty strings and zeroes read as absent.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpawnArgs {
    pub permission_mode: String,
    pub model: String,
    pub effort: Option<String>,
    pub mcp_config_path: String,
    pub mcp_strict: bool,
    pub permission_prompt_tool: String,
    pub append_system_prompt: String,
    pub claude_session_id: String,
    pub is_new_session: bool,
    /// The first start of a forked chat.
    pub fork_from: Option<ForkFrom>,
    pub tool_search: Option<String>,
    pub auto_compact_window: Option<u64>,
    pub block_image_reads: bool,
    pub guard_live_checkout: bool,
    pub no_attribution: bool,
    pub hooks_script_path: Option<String>,
    pub delegation_hook_path: Option<String>,
    pub worktree_hooks_script_path: Option<String>,
    pub slim_skill_listing: bool,
    pub tool_trim: Option<ToolTrim>,
    pub mcp_output_tokens: Option<u64>,
}

const IMAGE_READ_GUARD_CMD: &str = concat!(
    "bun -e 'const d=JSON.parse(await Bun.stdin.text());",
    "const p=String(d?.tool_input?.file_path??\"\");",
    "if(/\\.(png|jpe?g|gif|webp|bmp|tiff?|heic|mp4|webm|mov|avi)$/i.test(p)){",
    "console.error(\"Rifiutato: non tirare immagini o video dentro il contesto. ",
    "Pesano ~mezzo mega ognuna e restano nel prefisso, che OGNI turno successivo ",
    "rilegge (misurato: il 25% del contesto dei task dispacciati). ",
    "Per la prova di review basta il PATH, non serve averla aperta: ",
    "update_task(preview_image=<path>) oppure comment_task(media=[<path>]). ",
    "Se devi sapere COSA mostra, usa uno strumento che risponde in testo.\");",
    "process.exit(2)}'",
);

const DELEGATION_HOOK_MATCHER: &str = "Bash|Read|Grep|Glob|Agent|Task|mcp__topics__run_command|mcp__topics__read_process_output|mcp__topics__wait_for_process|mcp__topics__browser_eval|mcp__topics__spawn_agent";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolTrim {
    Chat,
    Dispatched,
}

pub const TRIMMED_TOOLS_CHAT: [&str; 3] = ["Artifact", "ReportFindings", "ListAgents"];
pub const TRIMMED_TOOLS_DISPATCHED: [&str; 4] = ["Workflow", "Artifact", "ReportFindings", "ListAgents"];
/// Built-in tools a headless session must never see.
pub const HEADLESS_DISALLOWED_TOOLS: [&str; 1] = ["AskUserQuestion"];
/// Native delegation, which Topics cannot see: it goes through `spawn_agent`.
pub const NATIVE_DELEGATION_TOOLS: [&str; 2] = ["Agent", "Workflow"];

/// `tool_trim_env` is `TOPICS_TOOL_TRIM`.
pub fn resolve_tool_trim(dispatched: bool, tool_trim_env: Option<&str>) -> Option<ToolTrim> {
    (tool_trim_env != Some("off")).then_some(if dispatched { ToolTrim::Dispatched } else { ToolTrim::Chat })
}

const AUTONOMOUS_COMPACT_WINDOW: u64 = 200_000;

/// `autonomous_compact_env` is `TOPICS_AUTONOMOUS_COMPACT`.
pub fn autonomous_compact_window(autonomous: bool, autonomous_compact_env: Option<&str>) -> Option<u64> {
    (autonomous && autonomous_compact_env != Some("off")).then_some(AUTONOMOUS_COMPACT_WINDOW)
}

fn owned<'a, const N: usize>(items: [&'a str; N]) -> impl Iterator<Item = String> + use<'a, N> {
    items.into_iter().map(str::to_owned)
}

/// `mergeHooks`: the matchers of each event concatenated, `a` first.
fn merge_hooks(a: Value, b: Value) -> Value {
    let mut out = Map::new();
    for block in [a, b] {
        let Value::Object(events) = block else { continue };
        for (event, matchers) in events {
            let Value::Array(matchers) = matchers else { continue };
            if let Value::Array(all) = out.entry(event).or_insert_with(|| Value::Array(Vec::new())) {
                all.extend(matchers);
            }
        }
    }
    Value::Object(out)
}

fn settings(opts: &SpawnArgs, hooks: &dyn ClaudeHooks) -> Option<Value> {
    let set = |s: &Option<String>| s.as_deref().filter(|s| !s.is_empty()).map(str::to_owned);
    let (tool_search, scripts, delegation, worktree) =
        (set(&opts.tool_search), set(&opts.hooks_script_path), set(&opts.delegation_hook_path), set(&opts.worktree_hooks_script_path));
    let window = opts.auto_compact_window.filter(|n| *n != 0);
    let mcp_tokens = opts.mcp_output_tokens.filter(|n| *n != 0);
    let wants_hooks = opts.block_image_reads || opts.guard_live_checkout || scripts.is_some() || delegation.is_some() || worktree.is_some();
    let wants_env = tool_search.is_some() || mcp_tokens.is_some() || window.is_some();
    if !(wants_hooks || wants_env || opts.slim_skill_listing || opts.no_attribution) {
        return None;
    }
    let mut out = Map::new();
    if wants_hooks {
        let topics = merge_hooks(
            scripts.map_or(Value::Null, |p| hooks.topics_hooks(&p)),
            worktree.map_or(Value::Null, |p| hooks.worktree_hooks(&p)),
        );
        let image_guard = if opts.block_image_reads {
            json!({ "PreToolUse": [{ "matcher": "Read", "hooks": [{ "type": "command", "command": IMAGE_READ_GUARD_CMD }] }] })
        } else {
            Value::Null
        };
        let checkout_guard = if opts.guard_live_checkout { hooks.live_checkout_guard_hooks() } else { Value::Null };
        // Only the tools the delegation counter reads.
        let nudge = delegation.map_or(Value::Null, |script| {
            json!({ "PostToolUse": [{ "matcher": DELEGATION_HOOK_MATCHER, "hooks": [{ "type": "command", "command": format!("\"{script}\""), "timeout": 3 }] }] })
        });
        out.insert("hooks".into(), merge_hooks(topics, merge_hooks(merge_hooks(image_guard, checkout_guard), nudge)));
    }
    if wants_env {
        let mut env = Map::new();
        if let Some(value) = tool_search {
            env.insert("ENABLE_TOOL_SEARCH".into(), value.into());
        }
        if let Some(n) = mcp_tokens {
            env.insert("MAX_MCP_OUTPUT_TOKENS".into(), n.to_string().into());
        }
        if let Some(n) = window {
            env.insert("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), n.to_string().into());
        }
        out.insert("env".into(), Value::Object(env));
    }
    // 1, not 0: the CLI reads zero as "no limit".
    if opts.slim_skill_listing {
        out.insert("skillListingMaxDescChars".into(), 1.into());
    }
    if opts.no_attribution {
        out.insert("attribution".into(), json!({ "commit": "", "pr": "" }));
    }
    Some(Value::Object(out))
}

pub fn build_claude_args(opts: &SpawnArgs, hooks: &dyn ClaudeHooks) -> Vec<String> {
    let mut disallowed: Vec<&str> = match opts.tool_trim {
        Some(ToolTrim::Chat) => TRIMMED_TOOLS_CHAT.into(),
        Some(ToolTrim::Dispatched) => TRIMMED_TOOLS_DISPATCHED.into(),
        None => Vec::new(),
    };
    for name in HEADLESS_DISALLOWED_TOOLS.into_iter().chain(NATIVE_DELEGATION_TOOLS).chain([TOPICS_SECRET_CLI_RULE]) {
        if !disallowed.contains(&name) {
            disallowed.push(name);
        }
    }

    let mut args: Vec<String> = owned(["--print", "--permission-mode", &opts.permission_mode, "--verbose", "--model", &opts.model]).collect();
    if let Some(effort) = opts.effort.as_deref().filter(|e| !e.is_empty()) {
        args.extend(owned(["--effort", effort]));
    }
    args.extend(owned(["--setting-sources", "user,project,local", "--mcp-config", &opts.mcp_config_path]));
    if opts.mcp_strict {
        args.push("--strict-mcp-config".into());
    }
    args.extend(owned(["--permission-prompt-tool", &opts.permission_prompt_tool, "--disallowed-tools", &disallowed.join(",")]));
    // ONE `--settings`: the CLI takes the last.
    if let Some(value) = settings(opts, hooks) {
        args.extend(owned(["--settings", &stringify(&value)]));
    }
    args.extend(owned([
        "--append-system-prompt",
        &opts.append_system_prompt,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
    ]));
    let id = opts.claude_session_id.as_str();
    match &opts.fork_from {
        Some(fork) => args.extend(owned(["--resume", &fork.session_id, "--resume-session-at", &fork.at_uuid, "--fork-session", "--session-id", id])),
        None if opts.is_new_session => args.extend(owned(["--session-id", id])),
        None => args.extend(owned(["--resume", id])),
    }
    args
}

/// What builds the argv of a one-shot completion (`ClaudeOneshotArgsOptions`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OneshotArgs {
    pub permission_mode: String,
    pub model: String,
    pub effort: Option<String>,
    /// `None` when writing the empty config failed.
    pub empty_mcp_config_path: Option<String>,
    /// A reply the user reads keeps their CLAUDE.md, output style and hooks.
    pub user_facing: bool,
}

pub fn build_claude_oneshot_args(opts: &OneshotArgs) -> Vec<String> {
    let settings = if opts.user_facing {
        json!({ "env": { "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1" } })
    } else {
        json!({
            "env": { "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1", "CLAUDE_CODE_DISABLE_CLAUDE_MDS": "1" },
            "outputStyle": "default",
            "disableAllHooks": true,
        })
    };
    let mut args: Vec<String> = owned(["--print", "--permission-mode", &opts.permission_mode, "--model", &opts.model]).collect();
    if let Some(effort) = opts.effort.as_deref().filter(|e| !e.is_empty()) {
        args.extend(owned(["--effort", effort]));
    }
    args.extend(owned(["--setting-sources", "user,project,local", "--settings", &stringify(&settings)]));
    if let Some(path) = opts.empty_mcp_config_path.as_deref().filter(|p| !p.is_empty()) {
        args.extend(owned(["--mcp-config", path, "--strict-mcp-config"]));
    }
    args.extend(owned(["--tools", "", "--output-format", "json"]));
    args
}
