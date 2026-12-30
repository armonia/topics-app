//! `ProviderConfig`, kept as the JSON object Bun passes around, and
//! `providerNameForConfig` of `types.ts`.

use serde_json::{Map, Value};

pub use topics_server_shared::shared::direct_endpoints::DIRECT_PROVIDER_PREFIX;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProviderConfig(pub Map<String, Value>);

impl ProviderConfig {
    pub fn new(kind: &str) -> Self {
        let mut map = Map::new();
        map.insert("type".into(), Value::from(kind));
        Self(map)
    }

    /// Adds the key unless the value is absent, as `undefined` in Bun.
    pub fn with(mut self, key: &str, value: Option<String>) -> Self {
        if let Some(value) = value {
            self.0.insert(key.into(), Value::from(value));
        }
        self
    }

    pub fn kind(&self) -> &str {
        self.0.get("type").and_then(Value::as_str).unwrap_or("")
    }

    pub fn text(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(Value::as_str)
    }

    /// The name the config registers under.
    pub fn provider_name(&self) -> String {
        match self.kind() {
            "native" => "topics".into(),
            "openai-compatible" => {
                let id = self.0.get("endpoint").and_then(|e| e["id"].as_str()).unwrap_or("undefined");
                format!("{DIRECT_PROVIDER_PREFIX}{id}")
            }
            "acp" => self.text("name").unwrap_or("").into(),
            kind => kind.into(),
        }
    }

    pub(crate) fn is_known(&self) -> bool {
        matches!(self.kind(), "claude" | "claude-code" | "codex" | "muse" | "openai" | "openai-compatible" | "acp" | "claude-cloud" | "native")
    }
}
