//! Ports of the `bridge` area: what the broker client asks of server modules
//! that are not part of this crate.

use std::path::PathBuf;

pub trait BridgeHost: Send + Sync {
    /// `augmentPath()` of `server/utils/path-env.ts`: the daemon's `PATH`.
    fn augment_path(&self) -> String;
    /// `resolveStateDir(process.cwd())` of `server/lib/data-dir.ts`.
    fn state_dir(&self) -> PathBuf;
    /// `envDataDir()` of the same file.
    fn env_data_dir(&self) -> Option<String>;
    /// `registerFleetSocket("ai-bridge", path)` of `server/lib/fleet-usage.ts`.
    fn register_fleet_socket(&self, socket_path: &str);
}
