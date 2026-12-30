//! The one place where the crate meets the server around it. `topics-server-core`
//! (`Ctx`, `Db`, `Bun`, `Events`, `Reply`, `Slice`) plugs in here: it is not on
//! the port base yet, so only the parts that need none of its types are here.

use std::collections::HashMap;

use serde_json::Value;

/// The read that gives `Host::declared_windows`, answered by Bun.
pub const DECLARED_WINDOWS_PATH: &str = "/api/providers/snapshot";

/// The windows the providers declare, by lower-case model name, out of Bun's
/// snapshot answer (`server/usage/declared-windows.ts`).
pub fn declared_windows(snapshot: &Value) -> HashMap<String, u64> {
    let mut out = HashMap::new();
    for provider in snapshot["providers"].as_array().into_iter().flatten() {
        for (model, tokens) in provider["modelContextWindows"].as_object().into_iter().flatten() {
            if let Some(tokens) = tokens.as_f64().filter(|t| *t > 0.0) {
                out.insert(model.to_lowercase(), topics_server_js::round(tokens) as u64);
            }
        }
    }
    out
}
