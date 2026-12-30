//! The machine and the settings behind a pane: CLI binaries, system prompt, MCP
//! config, the PTY bridge command and environment.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde_json::{Map, Value};
use topics_server_agents_around::agents::{delegation_policy, subagent_launch};
use topics_server_agents_around::machine::cli_bin::{which, BinResolver, CliBinSpec};
use topics_server_agents_around::ports::AgentBinSettings;
use topics_server_chat::checks::{topics_agent_prompt as prompt, topics_hook_script as hooks};
use topics_server_chat::ports::{HookScriptHost, PromptHost};
use topics_server_chat_around::ports::PaneHost;
use topics_server_claude_code::ports::turn::{InheritedMcp, McpExclusion, McpHost};
use topics_server_core::{dirs, Db};
use topics_server_shared::services::app_settings::{self, AppSettings};
use topics_server_shared::shared::{background_work, effort};

/// A variable that is set and not empty.
pub fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

pub fn home_text() -> String {
    dirs::home().to_string_lossy().into_owned()
}

fn settings(db: &Db) -> AppSettings {
    db.read_blocking(|c| Ok(app_settings::get_app_settings(c))).unwrap_or_default()
}

struct BinPaths(Option<String>);

impl AgentBinSettings for BinPaths {
    fn agent_bin_paths(&self) -> Option<String> {
        self.0.clone()
    }
    fn set_agent_bin_paths(&self, _: Option<String>) {
        // A terminal only reads the choice; Settings writes it.
    }
}

/// The CLIs a pane can run, as `lib/{claude,codex,kimi,muse}-bin.ts` look for them.
pub struct Bins {
    claude: BinResolver,
    codex: BinResolver,
    kimi: BinResolver,
    muse: BinResolver,
}

fn spec(agent_id: &'static str, binary: &'static str, env_var: &'static str, windows: &[&str], posix: &[&str]) -> CliBinSpec {
    let home = home_text();
    let at = |p: &&str| match p.strip_prefix("~/") {
        Some(rest) => format!("{home}/{rest}"),
        None => (*p).to_string(),
    };
    let npm = var("APPDATA").unwrap_or_else(|| format!("{home}/AppData/Roaming"));
    let mut windows_dirs: Vec<String> = windows.iter().map(at).collect();
    windows_dirs.push(format!("{npm}/npm"));
    CliBinSpec { agent_id, binary, env_var, windows_dirs, posix_paths: posix.iter().map(at).collect() }
}

impl Default for Bins {
    fn default() -> Self {
        const LINKS: &str = "~/AppData/Local/Microsoft/WinGet/Links";
        Self {
            claude: BinResolver::new(spec("claude-code", "claude", "CLAUDE_BIN", &["~/.local/bin", "~/.bun/bin", LINKS],
                &["~/.local/bin/claude", "~/.claude/local/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude", "~/.bun/bin/claude", "~/.npm-global/bin/claude", "~/.local/share/claude/bin/claude"])),
            codex: BinResolver::new(spec("codex", "codex", "CODEX_BIN", &["~/.local/bin", "~/.bun/bin", LINKS, "~/AppData/Local/Programs/codex"],
                &["/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/Applications/Codex.app/Contents/Resources/codex", "~/Applications/Codex.app/Contents/Resources/codex", "~/.bun/bin/codex", "~/.local/bin/codex", "~/.npm-global/bin/codex"])),
            kimi: BinResolver::new(spec("kimi-code", "kimi", "KIMI_BIN", &["~/.kimi-code/bin", "~/.local/bin", "~/.bun/bin"],
                &["~/.kimi-code/bin/kimi", "/opt/homebrew/bin/kimi", "/usr/local/bin/kimi", "~/.local/bin/kimi", "~/.bun/bin/kimi"])),
            muse: BinResolver::new(spec("muse", "muse", "MUSE_BIN", &["~/.local/bin", "~/.bun/bin", LINKS, "~/AppData/Local/Programs/muse"],
                &["~/.local/bin/muse", "~/.bun/bin/muse", "/opt/homebrew/bin/muse", "/usr/local/bin/muse", "~/.npm-global/bin/muse"])),
        }
    }
}

impl Bins {
    fn resolve(resolver: &BinResolver, db: &Db) -> Option<String> {
        resolver.resolve(&BinPaths(settings(db).agent_bin_paths), &var)
    }
    pub fn claude(&self, db: &Db) -> Option<String> {
        Self::resolve(&self.claude, db)
    }
    pub fn codex(&self, db: &Db) -> Option<String> {
        Self::resolve(&self.codex, db)
    }
    pub fn kimi(&self, db: &Db) -> Option<String> {
        Self::resolve(&self.kimi, db)
    }
    pub fn muse(&self, db: &Db) -> Option<String> {
        Self::resolve(&self.muse, db)
    }
}

pub fn on_path(name: &str) -> Option<String> {
    which(name, &var)
}

struct Prompt<'a> {
    settings: &'a AppSettings,
}

impl PromptHost for Prompt<'_> {
    fn env(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
    fn home_dir(&self) -> PathBuf {
        dirs::home()
    }
    fn warn_deprecated_env(&self, old: &str, new: &str) {
        static WARNED: OnceLock<()> = OnceLock::new();
        WARNED.get_or_init(|| eprintln!("[env] {old} is deprecated, use {new}"));
    }
    fn setting_claude_effort(&self) -> Option<String> {
        app_settings::setting_claude_effort(self.settings)
    }
    fn setting_codex_effort(&self) -> Option<String> {
        app_settings::setting_codex_reasoning_effort(self.settings)
    }
    fn effort_tiers(&self) -> Vec<String> {
        effort::EFFORT_TIERS.map(String::from).to_vec()
    }
    fn codex_efforts(&self) -> Vec<String> {
        effort::CODEX_REASONING_EFFORTS.map(String::from).to_vec()
    }
    fn muse_efforts(&self) -> Vec<String> {
        effort::MUSE_REASONING_EFFORTS.map(String::from).to_vec()
    }
    fn bind_loopback_note(&self) -> String {
        background_work::BIND_LOOPBACK_NOTE.to_string()
    }
    fn run_script_bind_note(&self, how: &str) -> String {
        background_work::run_script_bind_note(how).to_string()
    }
    fn delegation_policy(&self) -> String {
        delegation_policy::delegation_policy().to_string()
    }
    fn has_command_shell(&self, platform: &str) -> bool {
        platform != "win32"
    }
}

pub fn platform() -> &'static str {
    topics_server_agents_around::terminals::pty_bridge_platform::node_platform()
}

impl HookScriptHost for Settings {
    fn claude_worktree_hooks(&self) -> String {
        self.0.clone()
    }
    fn write_file_atomic(&self, _: &Path, _: &str, _: u32) -> Result<(), String> {
        // The settings of a pane only name the scripts: boot writes them.
        Err("not used by a terminal pane".into())
    }
}

struct Settings(String);

/// The claude side of `createSession`: effort, argv and MCP config.
pub struct Pane<'a> {
    pub db: &'a Db,
    pub root: &'a Path,
}

impl Pane<'_> {
    /// `resolveClaudeEffort(topicEffortFor(db, topicId))`.
    pub fn effort(&self, topic_id: Option<&str>) -> Option<String> {
        let topic = topic_id.map(str::to_string);
        let topic = self.db.read_blocking(move |c| Ok(prompt::topic_effort_for(c, topic.as_deref()))).ok().flatten();
        let settings = settings(self.db);
        prompt::resolve_claude_effort(topic.as_deref(), &Prompt { settings: &settings })
    }

    pub fn codex_effort(&self) -> Option<String> {
        let settings = settings(self.db);
        let config = var("CODEX_HOME").map_or_else(|| dirs::home().join(".codex"), PathBuf::from).join("config.toml");
        prompt::resolve_codex_reasoning_effort(Some(&config), None, &Prompt { settings: &settings })
    }
}

impl PaneHost for Pane<'_> {
    fn agent_system_prompt(&self) -> String {
        let settings = settings(self.db);
        let lang = app_settings::resolve_output_language(&settings);
        let who = prompt::PromptFor { lang: &lang, platform: platform(), board_agent: false, headless: false, delegate: true };
        prompt::topics_agent_system_prompt(&who, &Prompt { settings: &settings })
    }

    fn pane_settings(&self) -> Value {
        let worktree = if settings(self.db).claude_worktree_hooks.as_deref() == Some("off") { "off" } else { "on" };
        hooks::claude_pane_settings(&dirs::topics_home(), &Settings(worktree.into()))
    }

    fn launch_args(&self, launch: &Value) -> Vec<String> {
        subagent_launch::launch_args(launch["model"].as_str(), launch["agent"].as_str(), launch["effort"].as_str())
    }
}

impl McpHost for Pane<'_> {
    fn topics_home(&self) -> String {
        dirs::topics_home().to_string_lossy().into_owned()
    }
    fn issue_session_token_file(&self, home: &str, session_key: &str) -> Result<(), String> {
        topics_server_metering::machine::session_token::issue_session_token_file(Path::new(home), session_key).map_err(|e| e.to_string())
    }
    fn bridge_launch(&self, flags: &[String]) -> (String, Vec<String>) {
        // Bun runs the script of a checkout; without either, this program is the bridge.
        let bun = on_path("bun");
        topics_server_mcp::bridge_argv::bridge_launch_or_own(flags, &self.root.join("server/lib"), bun.as_deref(), std::env::current_exe().ok(), |p| p.exists())
    }
    fn resolve_inherited_mcp(&self) -> InheritedMcp {
        let var = |name: &str| std::env::var(name).ok();
        let cwd = std::env::current_dir().unwrap_or_else(|_| self.root.to_path_buf());
        match crate::inherited_mcp::scoped(&crate::Host { cwd, var: &var }) {
            Some((servers, excluded)) => InheritedMcp {
                servers: servers.map(|list| list.into_iter().collect::<Map<String, Value>>()),
                excluded: excluded.into_iter().map(|(name, why)| McpExclusion { name, reason: why.into(), detail: String::new() }).collect(),
            },
            // Unreadable settings: stay additive, nothing is taken away.
            None => InheritedMcp::default(),
        }
    }
    fn gateway_server_spec(&self, base_url: &str, topics_home: &str) -> Option<Value> {
        topics_server_mcp::gateway::gateway_server_spec(base_url, &dirs::app_data_dir(), Path::new(topics_home))
    }
}
