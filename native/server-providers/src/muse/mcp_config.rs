//! `muse/mcp-config.ts`: `muse exec` has no `--mcp-config`, so each turn gets a
//! private copy of the settings with the Topics bridge added.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{js, ports::BridgeSpec, Env};

/// A server entry in Muse's dialect (`transport`, not `type`).
pub fn bridge_entry(spec: &BridgeSpec) -> Value {
    json!({ "transport": "stdio", "command": spec.command, "args": spec.args })
}

/// The real settings plus the bridge under `topics`, which wins over a
/// same-named entry of the person. `Err` for `null`, as Bun throws.
pub fn merge_settings(real: &Value, bridge: Value) -> Result<Value, String> {
    if real.is_null() {
        return Err("null is not an object (evaluating 'real.mcpServers')".into());
    }
    let mut servers = real.get("mcpServers").filter(|s| s.is_object() || s.is_array()).map(js::spread).unwrap_or_default();
    servers.insert("topics".into(), bridge);
    let mut merged = js::spread(real);
    merged.insert("mcpServers".into(), Value::Object(servers));
    Ok(Value::Object(merged))
}

/// Where the person's Muse config lives.
pub fn real_config_dir(env: &Env) -> PathBuf {
    match js::truthy(env, "XDG_CONFIG_HOME") {
        Some(dir) => Path::new(dir).join("muse"),
        None => Path::new(js::truthy(env, "HOME").unwrap_or("")).join(".config").join("muse"),
    }
}

/// A temporary folder removed when dropped.
#[derive(Debug)]
pub struct TempDir(pub PathBuf);

impl TempDir {
    /// `mkdtempSync(join(tmpdir(), prefix))`.
    pub fn new(prefix: &str) -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("{prefix}{}", &crate::core::procs::random_uuid()[..8]));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path)?;
        Ok(Self(path))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        // An orphan in tmp is harmless.
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(unix)]
fn link(from: &Path, to: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(from, to)
}

#[cfg(windows)]
fn link(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::os::windows::fs::symlink_dir(from, to)
    } else {
        std::os::windows::fs::symlink_file(from, to)
    }
}

/// Writes the per-turn config. The folder is the `XDG_CONFIG_HOME` to spawn
/// with; on error the caller runs without the bridge.
pub fn stage(bridge: Value, real_dir: &Path) -> Result<TempDir, String> {
    let said = |e: std::io::Error| e.to_string();
    // A malformed file starts empty: the CLI would refuse it too.
    let real = std::fs::read(real_dir.join("settings.json"))
        .ok()
        .and_then(|bytes| serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)).ok())
        .unwrap_or_else(|| json!({}));
    let config_home = TempDir::new("topics-muse-xdg-").map_err(said)?;
    let staged = config_home.0.join("muse");
    std::fs::create_dir(&staged).map_err(said)?;
    // 0600: the settings carry the person's own servers, with their secrets.
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let text = topics_server_core::js::stringify(&merge_settings(&real, bridge)?);
    options.open(staged.join("settings.json")).and_then(|mut f| f.write_all(text.as_bytes())).map_err(said)?;
    for name in ["auth.json", "trust.json", "skills"] {
        if real_dir.join(name).exists() {
            link(&real_dir.join(name), &staged.join(name)).map_err(said)?;
        }
    }
    Ok(config_home)
}
