//! Where the routes look, resolved from the variables Bun reads
//! (`scripts/lib/state/data-dir.ts`, `server/agents/registry.ts`).

use std::path::PathBuf;

use topics_server_core::dirs;

#[derive(Clone, Debug)]
pub struct Env {
    /// The checkout Bun runs from: its working directory.
    pub root: PathBuf,
    /// `os.homedir()`.
    pub home: PathBuf,
    pub topics_home: PathBuf,
    /// Runtime state files (`resolveStateDir`).
    pub state_dir: PathBuf,
    /// Home of the channel engine (`registryHome`).
    pub channels_home: PathBuf,
    /// Database of the channel bridge, another repository's data: read only.
    pub channels_db: PathBuf,
    /// Where `/api/agents` creates the folders (`<app data>/agents`).
    pub agents_root: PathBuf,
    pub app_data: PathBuf,
}

impl Env {
    /// `root` is the checkout Bun runs from.
    pub fn from_process(root: PathBuf) -> Self {
        let home = dirs::home();
        let app_data = dirs::app_data_dir();
        // The folder name is the channel engine's own, the same default Bun has.
        let engine = home.join("Library").join("Application Support").join("jarvis-channels");
        let trimmed = |name: &str| std::env::var(name).ok().map(|v| crate::js::trim(&v).to_string()).filter(|v| !v.is_empty()).map(PathBuf::from);
        Self {
            channels_home: trimmed("JARVIS_CHANNELS_HOME").unwrap_or_else(|| engine.clone()),
            channels_db: trimmed("JARVIS_CHANNELS_DB").unwrap_or_else(|| engine.join("channels.sqlite")),
            agents_root: app_data.join("agents"),
            app_data,
            topics_home: dirs::topics_home(),
            state_dir: dirs::state_dir(&root),
            home,
            root,
        }
    }

    /// `^~(?=\/|$)` replaced with the home.
    pub fn expand(&self, path: &str) -> String {
        match path.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", self.home.display()),
            _ => path.to_string(),
        }
    }
}
