//! The reasoning translation this process uses
//! (`server/reasoning-translation/default.ts`). The adapter, the service and
//! the settings belong to other slices: see `ports::Reasoning`.

use super::js;
use crate::ports::Reasoning;

const DEFAULT_LANGUAGE: &str = "it";
/// The `ui_state` key the client publishes its settings under.
const UI_SETTINGS_KEY: &str = "settings";

fn chat_language(value: Option<&str>) -> Option<&'static str> {
    let lower = js::trim(value?).to_lowercase();
    ["it", "en"].into_iter().find(|l| *l == lower)
}

/// The output language of the settings, else the interface language, else Italian.
pub fn resolve_reasoning_target(port: &dyn Reasoning) -> &'static str {
    if let Some(l) = chat_language(port.output_language().as_deref()) {
        return l;
    }
    port.ui_state(UI_SETTINGS_KEY)
        .and_then(|v| js::parse(&v))
        .and_then(|v| chat_language(v.get("language").and_then(|l| l.as_str())))
        .unwrap_or(DEFAULT_LANGUAGE)
}
