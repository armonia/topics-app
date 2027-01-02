//! Where the agent CLIs are (`lib/cli-bin.ts` and its four resolvers), which of
//! them are installed (`lib/detect-agents.ts`) and the path typed by hand
//! (`lib/configure-agent-bin.ts`).

use std::path::Path;
use std::sync::Arc;

use serde_json::Value;
use topics_server_agents_around::machine::agent_bin_paths::{cli_agent_bin_name, is_cli_agent_id, write_agent_bin_path};
use topics_server_agents_around::machine::cli_bin::{self, BinResolver, CliBinSpec};
use topics_server_agents_around::machine::detect_agents::AgentDetector;
use topics_server_agents_around::machine::expand_home::expand_home_with;
use topics_server_agents_around::machine::muse_bin::muse_resolver;
use topics_server_agents_around::ports::{AgentBinSettings, ForeignBins};
use topics_server_core::rusqlite;
use topics_server_core::Db;

use super::{env, settings};

/// The Settings column of the hand-typed paths.
pub struct BinSettings(pub Db);

impl AgentBinSettings for BinSettings {
    fn agent_bin_paths(&self) -> Option<String> {
        settings::settings(&self.0).agent_bin_paths
    }

    /// Called off the async threads, or from a route that waits for it.
    fn set_agent_bin_paths(&self, value: Option<String>) {
        let write = async {
            let value = value.map_or(rusqlite::types::Value::Null, rusqlite::types::Value::Text);
            settings::update(&self.0, vec![("agent_bin_paths", value)]).await
        };
        let done = match tokio::runtime::Handle::try_current() {
            Ok(runtime) => topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(|| runtime.block_on(write)).join())),
            Err(_) => return eprintln!("[providers] agent path not stored: no runtime"),
        };
        if !matches!(done, Ok(Ok(()))) {
            eprintln!("[providers] agent path not stored");
        }
    }
}

fn home() -> String {
    cli_bin::cli_home(&env)
}

fn under(tail: &str) -> String {
    Path::new(&home()).join(tail).to_string_lossy().into_owned()
}

fn codex_spec() -> CliBinSpec {
    CliBinSpec {
        agent_id: "codex",
        binary: "codex",
        env_var: "CODEX_BIN",
        windows_dirs: vec![under(".local/bin"), under(".bun/bin"), cli_bin::windows_npm_dir(&env), under("AppData/Local/Microsoft/WinGet/Links"), under("AppData/Local/Programs/codex")],
        posix_paths: vec![
            "/opt/homebrew/bin/codex".into(),
            "/usr/local/bin/codex".into(),
            "/Applications/Codex.app/Contents/Resources/codex".into(),
            under("Applications/Codex.app/Contents/Resources/codex"),
            under(".bun/bin/codex"),
            under(".local/bin/codex"),
            under(".npm-global/bin/codex"),
        ],
    }
}

fn claude_spec() -> CliBinSpec {
    CliBinSpec {
        agent_id: "claude-code",
        binary: "claude",
        env_var: "CLAUDE_BIN",
        windows_dirs: vec![under(".local/bin"), under(".bun/bin"), cli_bin::windows_npm_dir(&env), under("AppData/Local/Microsoft/WinGet/Links")],
        posix_paths: vec![
            under(".local/bin/claude"),
            under(".claude/local/claude"),
            "/opt/homebrew/bin/claude".into(),
            "/usr/local/bin/claude".into(),
            under(".bun/bin/claude"),
            under(".npm-global/bin/claude"),
            under(".local/share/claude/bin/claude"),
        ],
    }
}

fn kimi_spec() -> CliBinSpec {
    let spec = topics_server_chat_around::kimi_bin::kimi_bin_spec(&home(), &cli_bin::windows_npm_dir(&env));
    CliBinSpec {
        agent_id: spec.agent_id,
        binary: spec.binary,
        env_var: spec.env_var,
        windows_dirs: spec.windows_dirs,
        posix_paths: spec.posix_paths,
    }
}

/// The memoized resolvers of the server.
pub struct Bins {
    pub settings: BinSettings,
    claude: BinResolver,
    codex: BinResolver,
    kimi: BinResolver,
    muse: BinResolver,
    detector: AgentDetector,
}

struct Others<'a>(&'a Bins);

impl ForeignBins for Others<'_> {
    fn claude_bin(&self) -> Option<String> {
        self.0.claude()
    }
    fn codex_bin(&self) -> Option<String> {
        self.0.codex()
    }
    fn kimi_bin(&self) -> Option<String> {
        self.0.kimi.resolve(&self.0.settings, &env)
    }
    fn reset_bin_caches(&self) {
        self.0.claude.reset_cache();
        self.0.codex.reset_cache();
        self.0.kimi.reset_cache();
        self.0.muse.reset_cache();
    }
}

impl Bins {
    pub fn new(db: Db) -> Arc<Self> {
        Arc::new(Self {
            settings: BinSettings(db),
            claude: BinResolver::new(claude_spec()),
            codex: BinResolver::new(codex_spec()),
            kimi: BinResolver::new(kimi_spec()),
            muse: muse_resolver(&env),
            detector: AgentDetector::new(&env),
        })
    }

    pub fn claude(&self) -> Option<String> {
        self.claude.resolve(&self.settings, &env)
    }

    pub fn codex(&self) -> Option<String> {
        self.codex.resolve(&self.settings, &env)
    }

    pub fn muse(&self) -> Option<String> {
        self.muse.resolve(&self.settings, &env)
    }

    /// The `agents` of `GET /api/providers/cli`.
    pub fn detect(&self) -> Vec<Value> {
        self.detector.detect_agents(&self.settings, &Others(self), &env).iter().map(|a| a.to_json()).collect()
    }

    pub fn reset(&self) {
        self.detector.reset_agent_bin_caches(&Others(self));
        Others(self).reset_bin_caches();
    }

    /// `configureAgentBin`: the stored path, `None` when cleared, or why not.
    pub fn configure(&self, agent: &str, typed: Option<&str>) -> Result<Option<String>, String> {
        let Some(typed) = typed.filter(|t| !t.trim().is_empty()) else {
            write_agent_bin_path(&self.settings, agent, None);
            return Ok(None);
        };
        let path = resolve_typed_bin_path(agent, typed)?;
        write_agent_bin_path(&self.settings, agent, Some(&path));
        Ok(Some(path))
    }
}

/// Is this a CLI agent of the list?
pub fn is_agent(id: &str) -> bool {
    is_cli_agent_id(id)
}

fn runnable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// What the person typed (a file, a folder, an app bundle) as a runnable path.
pub fn resolve_typed_bin_path(agent: &str, typed: &str) -> Result<String, String> {
    let expanded = expand_home_with(typed, &env("HOME").or_else(|| env("USERPROFILE")).unwrap_or_default());
    if expanded.is_empty() {
        return Err("The path is empty.".into());
    }
    let path = Path::new(&expanded);
    if !path.is_absolute() {
        return Err("Use the full path, starting from the root of the disk.".into());
    }
    let Ok(meta) = std::fs::metadata(path) else { return Err("There is nothing at that path.".into()) };
    if meta.is_dir() {
        let name = cli_agent_bin_name(agent).unwrap_or(agent);
        let inside = [
            path.join(name),
            path.join("Contents/Resources").join(name),
            path.join("bin").join(name),
            path.join(format!("{name}.exe")),
            path.join(format!("{name}.cmd")),
        ];
        return inside
            .iter()
            .find(|p| runnable(p))
            .map(|p| topics_server_core::paths::text(p))
            .ok_or_else(|| format!("That folder does not contain \"{name}\". Point at the file itself."));
    }
    if !runnable(path) {
        return Err("That file is not executable.".into());
    }
    Ok(expanded)
}
