//! Where Bun keeps things (`scripts/lib/state/data-dir.ts`), from the same environment.

use std::path::{Path, PathBuf};

fn var(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// The home folder of the user running the server.
pub fn home() -> PathBuf {
    var("HOME").or_else(|| var("USERPROFILE")).unwrap_or_default()
}

/// `resolveStateDir`; `root` is the checkout the server runs from.
pub fn state_dir(root: &Path) -> PathBuf {
    var("TOPICS_DATA_DIR").or_else(|| var("DATA_DIR")).or_else(|| var("TOPICS_STATE_ROOT")).unwrap_or_else(|| root.to_path_buf())
}

/// `resolveDataDir`.
pub fn data_dir(root: &Path) -> PathBuf {
    var("DATA_DIR").unwrap_or_else(|| state_dir(root).join("data"))
}

/// `topicsHome`: `~/.topics` unless `TOPICS_HOME` says otherwise.
pub fn topics_home() -> PathBuf {
    var("TOPICS_HOME").unwrap_or_else(|| home().join(".topics"))
}

/// `resolveAppDataDir`.
pub fn app_data_dir() -> PathBuf {
    var("APP_DATA_DIR").unwrap_or_else(topics_home)
}
