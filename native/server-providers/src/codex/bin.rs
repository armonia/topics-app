//! `lib/codex-bin.ts`: where the `codex` CLI may be.

use std::path::Path;

use super::ports::{BinSpec, CodexHost};

/// The candidates of the CLI; the Codex.app bundle is not on `PATH`.
pub fn spec(env: impl Fn(&str) -> Option<String>) -> BinSpec {
    let set = |key: &str| env(key).filter(|v| !v.is_empty());
    let home = set("HOME").or_else(|| set("USERPROFILE")).unwrap_or_default();
    let home = Path::new(&home);
    let npm = set("APPDATA").map(Into::into).unwrap_or_else(|| home.join("AppData/Roaming")).join("npm");
    BinSpec {
        agent_id: "codex",
        binary: "codex",
        env_var: "CODEX_BIN",
        windows_dirs: vec![home.join(".local/bin"), home.join(".bun/bin"), npm, home.join("AppData/Local/Microsoft/WinGet/Links"), home.join("AppData/Local/Programs/codex")],
        posix_paths: vec![
            "/opt/homebrew/bin/codex".into(),
            "/usr/local/bin/codex".into(),
            "/Applications/Codex.app/Contents/Resources/codex".into(),
            home.join("Applications/Codex.app/Contents/Resources/codex"),
            home.join(".bun/bin/codex"),
            home.join(".local/bin/codex"),
            home.join(".npm-global/bin/codex"),
        ],
    }
}

pub fn resolve(host: &dyn CodexHost) -> Option<String> {
    host.resolve_bin(&spec(|k| host.env(k)))
}
