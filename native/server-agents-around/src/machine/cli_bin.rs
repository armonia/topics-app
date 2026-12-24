//! `server/lib/cli-bin.ts`: the resolver of one agent CLI binary.

use std::path::Path;
use std::sync::Mutex;

use super::agent_bin_paths::agent_bin_path;
use super::expand_home::home_dir_in;
use super::{node_join, Env};
use crate::ports::AgentBinSettings;

/// `$HOME`, or `%USERPROFILE%` where there is none.
pub fn cli_home(env: &Env) -> String {
    let set = |name: &str| env(name).filter(|v| !v.is_empty());
    set("HOME").or_else(|| set("USERPROFILE")).unwrap_or_default()
}

/// The npm global bin directory on Windows.
pub fn windows_npm_dir(env: &Env) -> String {
    let data = env("APPDATA").filter(|v| !v.is_empty()).unwrap_or_else(|| node_join(&[&cli_home(env), "AppData/Roaming"]));
    node_join(&[&data, "npm"])
}

/// The names a CLI can have: on Windows an executable carries its extension.
pub fn binary_names(base: &str, windows: bool) -> Vec<String> {
    if windows {
        vec![format!("{base}.exe"), format!("{base}.cmd"), format!("{base}.bat"), base.to_owned()]
    } else {
        vec![base.to_owned()]
    }
}

fn executable(path: &Path) -> bool {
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

/// `Bun.which`: the first executable of that name on `PATH`.
pub fn which(name: &str, env: &Env) -> Option<String> {
    if name.is_empty() {
        return None;
    }
    if name.contains(std::path::is_separator) {
        return executable(Path::new(name)).then(|| name.to_owned());
    }
    let path = env("PATH")?;
    std::env::split_paths(&path).filter(|dir| !dir.as_os_str().is_empty()).map(|dir| dir.join(name)).find(|candidate| executable(candidate)).map(|p| p.to_string_lossy().into_owned())
}

pub struct CliBinSpec {
    /// Key of the path chosen in Settings.
    pub agent_id: &'static str,
    /// Bare executable name, also the `PATH` lookup.
    pub binary: &'static str,
    /// Environment variable that overrides the probe, e.g. `CLAUDE_BIN`.
    pub env_var: &'static str,
    /// Windows directories, each expanded to every extension.
    pub windows_dirs: Vec<String>,
    /// Absolute install locations on macOS and Linux.
    pub posix_paths: Vec<String>,
}

/// Order: the path chosen in Settings, the env override, `PATH`, the known
/// install locations. Memoized only while the file is still there.
pub struct BinResolver {
    spec: CliBinSpec,
    cached: Mutex<Option<String>>,
}

impl BinResolver {
    pub fn new(spec: CliBinSpec) -> Self {
        BinResolver { spec, cached: Mutex::new(None) }
    }

    fn cache(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.cached.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn reset_cache(&self) {
        *self.cache() = None;
    }

    pub fn resolve(&self, settings: &dyn AgentBinSettings, env: &Env) -> Option<String> {
        let mut cached = self.cache();
        if let Some(hit) = cached.as_ref().filter(|hit| Path::new(hit.as_str()).exists()) {
            return Some(hit.clone());
        }
        let spec = &self.spec;
        let found = agent_bin_path(settings, spec.agent_id, &home_dir_in(env))
            .or_else(|| env(spec.env_var).filter(|v| !v.is_empty() && Path::new(v).exists()))
            .or_else(|| which(spec.binary, env))
            .or_else(|| self.probes().into_iter().find(|p| Path::new(p).exists()));
        *cached = found.clone();
        found
    }

    fn probes(&self) -> Vec<String> {
        if !cfg!(windows) {
            return self.spec.posix_paths.clone();
        }
        let names = binary_names(self.spec.binary, true);
        self.spec.windows_dirs.iter().flat_map(|dir| names.iter().map(move |n| node_join(&[dir, n]))).collect()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    struct NoSettings;
    impl AgentBinSettings for NoSettings {
        fn agent_bin_paths(&self) -> Option<String> {
            None
        }
        fn set_agent_bin_paths(&self, _: Option<String>) {}
    }

    #[test]
    fn a_cached_path_that_vanished_is_resolved_again() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("agents-around-bin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let [first, second] = ["first", "second"].map(|name| {
            let path = dir.join(name);
            std::fs::write(&path, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path.to_string_lossy().into_owned()
        });
        let resolver = BinResolver::new(CliBinSpec {
            agent_id: "muse",
            binary: "topics-fake-cli-xyz",
            env_var: "FAKE_BIN",
            windows_dirs: Vec::new(),
            posix_paths: vec![second.clone()],
        });
        let env = |k: &str| (k == "FAKE_BIN").then(|| first.clone());
        assert_eq!(resolver.resolve(&NoSettings, &env).as_deref(), Some(first.as_str()));
        std::fs::remove_file(&first).unwrap();
        // The env override is gone too: the known place answers.
        assert_eq!(resolver.resolve(&NoSettings, &env).as_deref(), Some(second.as_str()));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
