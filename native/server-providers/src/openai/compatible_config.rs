//! `openai-compatible-config.ts`, with the endpoint record of
//! `shared/direct-endpoints.ts` it carries.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EndpointAuth {
    #[default]
    None,
    Bearer,
}

/// An endpoint as the store has validated it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DirectEndpointConfig {
    pub id: String,
    pub label: String,
    /// Without the trailing slash.
    pub base_url: String,
    pub auth: EndpointAuth,
    pub model_filter: Option<Vec<String>>,
    pub timeout_ms: Option<u64>,
    pub include_usage: Option<bool>,
    pub context_windows: Option<BTreeMap<String, f64>>,
}

/// `providerNameForEndpoint`.
pub fn provider_name(endpoint: &DirectEndpointConfig) -> String {
    format!("direct-{}", endpoint.id)
}

#[derive(Debug, Clone, Default)]
pub struct DirectEndpointProviderConfig {
    pub endpoint: DirectEndpointConfig,
    pub token: Option<String>,
}
