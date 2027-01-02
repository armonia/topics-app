//! `server/lib/topics-agent-prompt.ts`: the system-prompt fragment of every
//! Topics session, the language line, and the effort tiers of the engines.

use super::util::truthy;
use crate::ports::PromptHost;

pub const DEFAULT_MCP_OUTPUT_TOKENS: i64 = 4000;

/// The line that tells the model which language to answer in.
pub fn language_directive(lang: &str) -> &'static str {
    match lang {
        "it" => "Rispondi sempre in italiano, qualunque sia la lingua della richiesta, e ragiona in italiano.", // allow-italian: the model's instruction
        "en" => "Always answer in English, whatever language the request is written in.",
        _ => "Answer in the language the person writes in. Topics' own notices in the user turn (objective reminders, finished-command and sub-agent reports) are written in English by the app, not by the person: they never change the language of your answer.",
    }
}

/// The same choice in one short line, for the end of the context.
pub fn language_reminder(lang: &str) -> String {
    let line = match lang {
        "it" => "Rispondi e ragiona in italiano.", // allow-italian: the model's instruction
        "en" => "Answer and think in English.",
        _ => "Answer in the language the person writes in, not in the language of tool output or of Topics' notices.",
    };
    format!("<system-reminder>{line}</system-reminder>")
}

fn chat_waits(cmd: bool) -> Vec<&'static str> {
    let mut lines = vec![
        "If the wait would be LONG (a full build, a test suite, a deploy) and you have nothing",
        "else to do meanwhile, and a `Monitor` tool is available to you, prefer it with an",
        "until-loop: it ends your turn and wakes you when the event lands, so the user keeps a",
        "live chat instead of a frozen one, and its answer arrives as a normal message in the",
        "conversation. Otherwise, or for short waits, or when you need the outcome to keep",
        "working right now, use `mcp__topics__wait_for_process`.",
        "Never sleep-and-poll in a shell loop: it burns a turn per check and tells the user nothing.",
        "To wait for a file (to exist, to contain a text, to change) or for a process or launchd job to finish,",
        "call `mcp__topics__wait_for_local` with a deadline and end your turn: the server wakes this chat once.",
        "A background shell can also end your turn and report back when it finishes: the CLI",
        "reopens the conversation with its output. But that is its behaviour, not a guarantee",
        "you control: a command that never terminates never reports, AND it dies with the CLI.",
        "A server restart kills the wait, its output file just says `[killed]`, and nobody is",
        "ever woken.",
    ];
    if cmd {
        lines.extend([
            "For a long ad hoc wait (a retry loop, a one-off script, anything that is not",
            "a declared script) use `mcp__topics__run_command` instead: it runs as a Topics process,",
            "shown in the Processes panel, it survives a restart of your CLI, and when it ends this",
            "chat receives its exit code and last lines, which wakes you, so you can end your turn.",
            "Pass `wake: false` for a dev server or anything not meant to end.",
            "Prefer it (or `Monitor`) when the point IS being woken.",
        ]);
    } else {
        lines.push("Prefer `Monitor`, when you have it, if the point IS being woken.");
    }
    lines.extend([
        "If you promise the user a",
        "wake-up, make sure the command can actually end, and say what you will do if it does",
        "not arrive. You can always come back and read it yourself with",
        "`mcp__topics__read_process_output`.",
    ]);
    lines
}

fn board_waits(cmd: bool) -> Vec<String> {
    let mut lines: Vec<String> = vec![
        "On a board card your turn is your work, and the board judges it the moment the turn ends:".into(),
        "wait for anything long INSIDE the turn.".into(),
    ];
    if cmd {
        lines.extend([
            "Start a long command that is not a declared script (a build, a test suite, an install)".to_string(),
            "with `mcp__topics__run_command`: it runs as a Topics process, shown in the Processes panel,".to_string(),
            "and it survives a restart of your CLI. Wait for it, or for a `mcp__topics__run_script`,".to_string(),
        ]);
    } else {
        lines.push("Start a long command with `mcp__topics__run_script` when the manifest declares it, and wait for it".into());
    }
    let started = if cmd { " (started with `mcp__topics__run_command`, pass `wake: false`)" } else { "" };
    lines.extend([
        "with `mcp__topics__wait_for_process` in the same turn, calling it again while it answers `timeout`,".to_string(),
        "and never end your turn while it runs.".to_string(),
        format!("A dev server you leave up for a tab of the card is not such a command: it keeps running after your turn{started}."),
        "Do not end your turn on a `Monitor` or a background shell either: wait for a background shell".to_string(),
        "with `mcp__topics__wait_for_process` too.".to_string(),
        "A wait for an external condition (a service coming back, a time window, a retry every few minutes)".to_string(),
        "is not a command to wait for: declare it with `mcp__topics__wait_for_condition` on your card,".to_string(),
        "which frees your slot and brings the card back when the time is up.".to_string(),
        "Never sleep-and-poll in a shell loop: it burns a turn per check and tells the user nothing.".to_string(),
    ]);
    lines
}

/// Who the prompt is for. `cmd` comes from the platform through the host.
#[derive(Debug, Clone, Copy)]
pub struct PromptFor<'a> {
    pub lang: &'a str,
    /// `process.platform` of the session's machine.
    pub platform: &'a str,
    pub board_agent: bool,
    pub headless: bool,
    /// False for a child at the depth cap.
    pub delegate: bool,
}

fn process_prompt(cmd: bool, who: &PromptFor, host: &dyn PromptHost) -> String {
    let mut lines: Vec<String> = [
        "You are running inside Topics, a workspace that tracks long-running processes.",
        "To start a long-running dev server, watcher, or build process, ALWAYS prefer the",
        "Topics MCP tool `mcp__topics__run_script` (it runs a script declared in the",
        "project's package.json) instead of backgrounding the command in the shell.",
    ]
    .map(String::from)
    .to_vec();
    lines.push(host.bind_loopback_note());
    lines.push(host.run_script_bind_note(if cmd { "with `mcp__topics__run_command`" } else { "as a shell command" }));
    if cmd {
        lines.push("Any other long-running or long-waiting command goes through `mcp__topics__run_command`.".into());
    }
    lines.extend(
        [
            "Processes started this way appear in the Topics Processes panel with live logs,",
            "status, port links, and a stop button, and are managed across restarts.",
            "Use `mcp__topics__list_processes` to see what is running, `mcp__topics__read_process_output`",
            "to read a process\u{2019}s logs, and `mcp__topics__stop_process` to stop one.",
            "When you need the OUTCOME of something long, do not poll: `mcp__topics__wait_for_process`",
            "blocks until it exits (or until a line matches `until`) and returns only the new output,",
            "so one turn replaces a dozen reads. It also accepts the id of a background shell.",
        ]
        .map(String::from),
    );
    // A terminal has no evidence folder: it is told where not to leave things.
    if !who.headless {
        lines.push("Screenshots, frames, renders and temporary files go in the system's temporary folder, never in a folder under ~/.topics/media: nobody takes them away from there. Copy there only the file you show or attach.".into());
    }
    if who.board_agent {
        lines.extend(board_waits(cmd));
    } else {
        lines.extend(chat_waits(cmd).into_iter().map(String::from));
    }
    if who.headless && who.delegate {
        lines.push("To hand work to a sub-agent use `mcp__topics__spawn_agent`: its child runs in a pane the user can see, and Topics tracks it.".into());
        lines.push(host.delegation_policy());
    }
    lines.push(
        if cmd {
            "Only fall back to a bare shell command when neither a package.json script nor `mcp__topics__run_command` fits, or the command is a short one-off."
        } else {
            "Only fall back to a bare shell command when no package.json script fits, or the command is a short one-off."
        }
        .into(),
    );
    lines.join(" ")
}

/// The full system prompt of a session Topics launches.
pub fn topics_agent_system_prompt(who: &PromptFor, host: &dyn PromptHost) -> String {
    let cmd = host.has_command_shell(who.platform);
    format!("{} {}", process_prompt(cmd, who, host), language_directive(who.lang))
}

fn tier(raw: Option<&str>) -> String {
    raw.unwrap_or("").trim().to_lowercase()
}

/// `topics.effort`, best effort.
pub fn topic_effort_for(db: &topics_server_core::rusqlite::Connection, topic_id: Option<&str>) -> Option<String> {
    let id = topic_id.filter(|t| !t.is_empty())?;
    let found = super::util::row(db, "SELECT effort FROM topics WHERE id = ?", [id]).ok()??;
    found.get("effort").and_then(|v| v.as_str()).map(str::to_string)
}

/// Topic override, global setting, `TOPICS_CLAUDE_EFFORT`, the deprecated
/// `CLAUDE_EFFORT`, else `xhigh`. `None` = pass no flag.
pub fn resolve_claude_effort(topic_override: Option<&str>, host: &dyn PromptHost) -> Option<String> {
    let valid = host.effort_tiers();
    let per_topic = tier(topic_override);
    if valid.contains(&per_topic) {
        return Some(per_topic);
    }
    let setting = tier(host.setting_claude_effort().as_deref());
    if valid.contains(&setting) {
        return Some(setting);
    }
    let over = tier(host.env("TOPICS_CLAUDE_EFFORT").as_deref());
    if ["off", "none", "default"].contains(&over.as_str()) {
        return None;
    }
    let mut legacy = String::new();
    if over.is_empty() {
        legacy = tier(host.env("CLAUDE_EFFORT").as_deref());
        if !legacy.is_empty() {
            host.warn_deprecated_env("CLAUDE_EFFORT", "TOPICS_CLAUDE_EFFORT");
        }
    }
    let candidate = [over, legacy, "xhigh".into()].into_iter().find(|s| !s.is_empty())?;
    valid.contains(&candidate).then_some(candidate)
}

/// The cap of one MCP tool result, or `None` to leave the CLI's.
pub fn resolve_mcp_output_tokens(host: &dyn PromptHost) -> Option<i64> {
    let raw = tier(host.env("TOPICS_MCP_OUTPUT_TOKENS").as_deref());
    if ["off", "none", "default"].contains(&raw.as_str()) {
        return None;
    }
    // `parseInt`: an optional sign and the leading digits.
    let unsigned = raw.strip_prefix('+').unwrap_or(&raw);
    let digits: String = unsigned.chars().take_while(char::is_ascii_digit).collect();
    match digits.parse::<i64>() {
        Ok(n) if n > 0 => Some(n),
        _ => Some(DEFAULT_MCP_OUTPUT_TOKENS),
    }
}

pub fn resolve_codex_reasoning_effort(config_path: Option<&std::path::Path>, topic_override: Option<&str>, host: &dyn PromptHost) -> Option<String> {
    let valid = host.codex_efforts();
    let per_topic = tier(topic_override);
    if !per_topic.is_empty() && (valid.contains(&per_topic) || host.effort_tiers().contains(&per_topic)) {
        return Some(per_topic);
    }
    let setting = tier(host.setting_codex_effort().as_deref());
    if valid.contains(&setting) {
        return Some(setting);
    }
    let over = tier(host.env("TOPICS_CODEX_REASONING_EFFORT").as_deref());
    if over == "off" || over == "default" {
        return None;
    }
    let mut legacy = String::new();
    if over.is_empty() {
        legacy = tier(host.env("CODEX_REASONING_EFFORT").as_deref());
        if !legacy.is_empty() {
            host.warn_deprecated_env("CODEX_REASONING_EFFORT", "TOPICS_CODEX_REASONING_EFFORT");
        }
    }
    let candidate = [Some(over), Some(legacy), read_codex_config_effort(config_path, host), Some("xhigh".into())]
        .into_iter()
        .flatten()
        .find(|s| !s.is_empty())?;
    valid.contains(&candidate).then_some(candidate)
}

pub fn resolve_muse_reasoning_effort(topic_override: Option<&str>, host: &dyn PromptHost) -> Option<String> {
    let valid = host.muse_efforts();
    let per_topic = tier(topic_override);
    if !per_topic.is_empty() && (valid.contains(&per_topic) || host.effort_tiers().contains(&per_topic)) {
        return Some(per_topic);
    }
    let over = tier(host.env("TOPICS_MUSE_REASONING_EFFORT").as_deref());
    if over == "off" || over == "default" {
        return None;
    }
    let candidate = if over.is_empty() { "high".to_string() } else { over };
    valid.contains(&candidate).then_some(candidate)
}

/// The root-level `model_reasoning_effort` of the Codex config.
fn read_codex_config_effort(config_path: Option<&std::path::Path>, host: &dyn PromptHost) -> Option<String> {
    let path = match config_path {
        Some(p) => p.to_path_buf(),
        None => host.home_dir().join(".codex").join("config.toml"),
    };
    let text = String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned();
    for raw in text.split('\n') {
        let line = raw.trim();
        if line.starts_with('[') {
            break;
        }
        let Some(rest) = line.strip_prefix("model_reasoning_effort") else { continue };
        let Some(value) = rest.trim_start().strip_prefix('=') else { continue };
        let value = value.trim_start();
        let value = value.strip_prefix('"').unwrap_or(value);
        let word: String = value.chars().take_while(char::is_ascii_alphabetic).collect();
        if truthy(&word.as_str().into()) {
            return Some(word.to_lowercase());
        }
    }
    None
}
