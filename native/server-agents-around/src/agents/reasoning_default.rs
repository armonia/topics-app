//! The reasoning translation this process uses
//! (`server/reasoning-translation/default.ts`). The adapter, the service and
//! the settings belong to other slices: see `ports::Reasoning`.

use super::js;
use crate::ports::Reasoning;
use std::path::Path;
use std::sync::Arc;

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

/// Built on first use, never at boot.
pub struct ReasoningDefault<S> {
    helper_override: Option<String>,
    current: Option<Arc<S>>,
}

impl<S> Default for ReasoningDefault<S> {
    fn default() -> Self {
        Self { helper_override: None, current: None }
    }
}

impl<S> ReasoningDefault<S> {
    /// A ready-made helper executable instead of the compiled one (the e2e bench).
    pub fn set_helper_override(&mut self, path: Option<String>) {
        self.helper_override = path;
        self.current = None;
    }

    /// `build(cache_dir, helper_path)` makes the service of the other slice.
    pub fn service(&mut self, data_dir: &Path, build: impl FnOnce(&Path, Option<&str>) -> S) -> Arc<S> {
        let helper = self.helper_override.clone().or_else(|| std::env::var("TOPICS_REASONING_HELPER").ok());
        let helper = helper.filter(|h| !h.is_empty());
        self.current
            .get_or_insert_with(|| Arc::new(build(&data_dir.join("cache"), helper.as_deref())))
            .clone()
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn a_ready_made_helper_is_taken_from_the_variable() {
        std::env::set_var("TOPICS_REASONING_HELPER", "/bin/helper");
        let mut lazy: ReasoningDefault<Option<String>> = ReasoningDefault::default();
        let built = lazy.service(Path::new("/d"), |_, helper| helper.map(str::to_string));
        std::env::remove_var("TOPICS_REASONING_HELPER");
        assert_eq!(built.as_deref(), Some("/bin/helper"));
    }
}
