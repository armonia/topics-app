//! `direct-endpoint-registry.ts`: the registry and the endpoint file say the
//! same thing. Called at boot and after any change in Settings.

use super::compatible_config::{provider_name, DirectEndpointProviderConfig, EndpointAuth};
use super::ports::{EndpointRegistry, EndpointStore};

/// The config of every stored endpoint, token included.
pub fn direct_endpoint_configs(store: &dyn EndpointStore) -> Vec<DirectEndpointProviderConfig> {
    store
        .list()
        .into_iter()
        .map(|endpoint| {
            let token = (endpoint.auth == EndpointAuth::Bearer).then(|| store.secret(&endpoint.id)).flatten();
            DirectEndpointProviderConfig { endpoint, token }
        })
        .collect()
}

/// Registers what the file declares and drops what it no longer declares.
pub fn sync_direct_endpoint_providers(registry: &dyn EndpointRegistry, store: &dyn EndpointStore) -> Vec<String> {
    let configs = direct_endpoint_configs(store);
    let mut wanted: Vec<String> = Vec::new();
    for name in configs.iter().map(|c| provider_name(&c.endpoint)) {
        if !wanted.contains(&name) {
            wanted.push(name);
        }
    }
    for name in registry.provider_names() {
        if name.starts_with("direct-") && !wanted.contains(&name) {
            registry.remove_provider(&name);
        }
    }
    for config in configs {
        registry.register_endpoint(config);
    }
    wanted
}
