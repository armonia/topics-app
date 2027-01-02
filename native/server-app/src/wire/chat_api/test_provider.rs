//! A registry with one scripted provider, for the tests of this module.

use std::sync::Arc;

use topics_server_providers::registry::ports::{ProviderFactory, ProviderHolds, RegistrySettings};
use topics_server_providers::registry::{ProviderConfig, Registry};
use topics_server_providers::Provider;

use crate::App;

struct Makes(Arc<dyn Provider>);

impl ProviderFactory for Makes {
    fn create(&self, _: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        Ok(self.0.clone())
    }
    fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
        Ok(())
    }
}

impl RegistrySettings for Makes {
    fn ai_provider(&self) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> String {
        "cli".into()
    }
}

impl ProviderHolds for Makes {
    fn is_held(&self, _: &str) -> bool {
        false
    }
}

/// `provider` as the only and default one of `app`.
pub(in crate::wire::chat_api) fn only_provider(app: &App, provider: Arc<dyn Provider>) {
    let name = provider.name().to_string();
    let makes = Arc::new(Makes(provider));
    let registry = Registry::new(makes.clone(), makes.clone(), makes);
    registry.register(&ProviderConfig::new("openai")).expect("register");
    registry.set_default(&name).expect("default");
    app.services.swap(Arc::new(registry));
}
