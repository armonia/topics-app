//! `server/services/channels-db-path.ts`: the channel bridge's own database.

use crate::api::Env;
use crate::server::data_dir::node_join;
use crate::services::app_settings::js_trim;

pub fn channels_db_path(env: &Env, home: &str) -> String {
    // `env.X?.trim() || …`
    if let Some(set) = env.get("JARVIS_CHANNELS_DB").map(|v| js_trim(v)).filter(|v| !v.is_empty()) {
        return set.to_string();
    }
    node_join(&[home, "Library", "Application Support", "jarvis-channels", "channels.sqlite"])
}
