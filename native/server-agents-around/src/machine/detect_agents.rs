//! `server/lib/detect-agents.ts`: which command-line agents are installed. A read.

use std::path::Path;

use serde_json::{json, Value};

use super::agent_bin_paths::{agent_bin_path, cli_agent_bin_name, read_agent_bin_paths};
use super::cli_bin::{binary_names, which, BinResolver};
use super::expand_home::{expand_home_with, home_dir_in};
use super::muse_bin::muse_resolver;
use super::Env;
use crate::ports::{AgentBinSettings, ForeignBins};

pub struct AgentPresence {
    pub id: &'static str,
    pub name: &'static str,
    pub path: Option<String>,
    pub installed: bool,
    pub install: &'static str,
    pub url: &'static str,
    /// The path typed in Settings, as typed.
    pub manual_path: Option<String>,
    pub manual_path_broken: bool,
    pub bin: &'static str,
}

impl AgentPresence {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "path": self.path, "install": self.install, "url": self.url,
            "installed": self.installed, "manualPath": self.manual_path,
            "manualPathBroken": self.manual_path_broken, "bin": self.bin,
        })
    }
}

/// Holds the memoized Muse resolver; the other three belong to other slices.
pub struct AgentDetector {
    muse: BinResolver,
}

impl AgentDetector {
    pub fn new(env: &Env) -> Self {
        AgentDetector { muse: muse_resolver(env) }
    }

    pub fn detect_agents(&self, settings: &dyn AgentBinSettings, others: &dyn ForeignBins, env: &Env) -> Vec<AgentPresence> {
        let home = home_dir_in(env);
        let lookup = |base: &str, id: &str| {
            agent_bin_path(settings, id, &home).or_else(|| binary_names(base, cfg!(windows)).iter().find_map(|n| which(n, env)))
        };
        let raw = [
            ("claude-code", "Claude Code", others.claude_bin(), "https://claude.com/product/claude-code", "https://claude.com/product/claude-code"),
            ("codex", "Codex", others.codex_bin(), "npm i -g @openai/codex", "https://developers.openai.com/codex/cli"),
            ("opencode", "opencode", lookup("opencode", "opencode"), "npm i -g opencode-ai", "https://opencode.ai"),
            ("kimi-code", "Kimi Code", others.kimi_bin(), "curl https://code.kimi.com/kimi-code/install.sh | bash", "https://code.kimi.com"),
            ("gemini", "Gemini CLI", lookup("gemini", "gemini"), "npm i -g @google/gemini-cli", "https://github.com/google-gemini/gemini-cli"),
            ("muse", "Muse", self.muse.resolve(settings, env), "https://www.meta.ai/code", "https://www.meta.ai/code"),
        ];
        let manual = read_agent_bin_paths(settings);
        raw.into_iter()
            .map(|(id, name, path, install, url)| {
                let manual_path = manual.get(id).and_then(Value::as_str).map(str::to_owned);
                let manual_path_broken = manual_path.as_ref().is_some_and(|p| !Path::new(&expand_home_with(p, &home)).exists());
                AgentPresence {
                    id,
                    name,
                    installed: path.is_some(),
                    path,
                    install,
                    url,
                    manual_path,
                    manual_path_broken,
                    bin: cli_agent_bin_name(id).unwrap_or(id),
                }
            })
            .collect()
    }

    /// Forget where the binaries were, so the next detection looks again.
    pub fn reset_agent_bin_caches(&self, others: &dyn ForeignBins) {
        others.reset_bin_caches();
        self.muse.reset_cache();
    }
}
