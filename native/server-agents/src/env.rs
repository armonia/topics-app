//! Where the routes look, resolved from the variables Bun reads
//! (`server/lib/data-dir.ts`, `server/agents/registry.ts`).

use std::path::PathBuf;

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
    pub fn from_process(root: PathBuf) -> Self {
        Self::from(root, |name| std::env::var(name).ok().filter(|v| !v.is_empty()))
    }

    pub fn from(root: PathBuf, var: impl Fn(&str) -> Option<String>) -> Self {
        let home = PathBuf::from(var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default());
        let topics_home = var("TOPICS_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".topics"));
        let app_data = var("APP_DATA_DIR").map(PathBuf::from).unwrap_or_else(|| topics_home.clone());
        let wanted = var("TOPICS_DATA_DIR").or_else(|| var("DATA_DIR")).or_else(|| var("TOPICS_STATE_ROOT")).map(PathBuf::from).unwrap_or_else(|| root.clone());
        let state_dir = if std::fs::create_dir_all(&wanted).is_ok() { wanted } else { home.join(".topics").join("app-data") };
        // The folder name is the channel engine's own, the same default Bun has.
        let engine = home.join("Library").join("Application Support").join("jarvis-channels");
        let trimmed = |name: &str| var(name).map(|v| crate::js::trim(&v).to_string()).filter(|v| !v.is_empty()).map(PathBuf::from);
        Self {
            channels_home: trimmed("JARVIS_CHANNELS_HOME").unwrap_or_else(|| engine.clone()),
            channels_db: trimmed("JARVIS_CHANNELS_DB").unwrap_or_else(|| engine.join("channels.sqlite")),
            agents_root: app_data.join("agents"),
            app_data,
            topics_home,
            state_dir,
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
