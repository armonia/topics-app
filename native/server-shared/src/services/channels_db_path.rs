//! `server/services/channels-db-path.ts`: the channel bridge's own database.

use std::path::Path;

use crate::api::Env;

pub fn channels_db_path(env: &Env, home: &str) -> String {
    // `env.X?.trim() || …`
    if let Some(set) = env.get("JARVIS_CHANNELS_DB").map(|v| v.trim()).filter(|v| !v.is_empty()) {
        return set.to_string();
    }
    let path = Path::new(home).join("Library").join("Application Support").join("jarvis-channels").join("channels.sqlite");
    path.to_string_lossy().into_owned()
}
