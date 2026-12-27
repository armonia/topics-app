//! `initProviders` and `initProvider` of `index.ts`: what gets registered on
//! this machine.

use std::path::Path;
use std::sync::Arc;

use crate::api::Provider;

use super::config::ProviderConfig;
use super::ports::BootSources;
use super::registry::Registry;

/// `FREE_ENDPOINT_ID` of `shared/free-models.ts`.
const FREE_ENDPOINT_ID: &str = "free-router";

pub fn free_models_configured(sources: &dyn BootSources) -> bool {
    sources.direct_endpoint_ids().is_ok_and(|ids| ids.iter().any(|id| id == FREE_ENDPOINT_ID))
}

/// The ACP agents to try: the runtime gate closes only for who asked `cli`.
pub fn resolve_acp_agents(registry_runtime: &str, sources: &dyn BootSources) -> Vec<serde_json::Value> {
    let agents = sources.acp_agents();
    if agents.skipped > 0 {
        eprintln!("[Providers] ACP_AGENTS: {} voce/i illeggibile/i, ignorate", agents.skipped);
    }
    if registry_runtime == "jcode" {
        return agents.merged;
    }
    let declared = |name: &str| agents.declared.iter().any(|d| d == name);
    let free = free_models_configured(sources);
    agents.merged.iter().filter(|spec| spec["name"] != "jcode" || declared("jcode") || free).cloned().collect()
}

fn set_env(sources: &dyn BootSources, name: &str) -> Option<String> {
    sources.env(name).filter(|v| !v.is_empty())
}

fn claude_code_installed(sources: &dyn BootSources) -> bool {
    if sources.claude_bin_found() {
        return true;
    }
    // The version-managed install has no binary at a fixed path.
    let home = set_env(sources, "HOME").or_else(|| set_env(sources, "USERPROFILE"));
    home.is_some_and(|home| Path::new(&format!("{home}/.local/share/claude/versions")).exists())
}

/// Creates, starts and records one provider; a failure is logged and skipped.
fn boot(registry: &Registry, label: &str, config: &ProviderConfig, started: &mut Vec<Arc<dyn Provider>>) {
    match registry.create(config) {
        Ok(provider) => {
            provider.start();
            let name = provider.name().to_string();
            registry.set(&name, provider.clone());
            started.push(provider);
        }
        Err(error) => eprintln!("[Providers] Failed to init {label}: {error}"),
    }
}

/// Registers every provider this machine can serve and picks the default.
pub fn init_providers(registry: &Registry, sources: &dyn BootSources, runtime: &str) -> Vec<Arc<dyn Provider>> {
    let mut started = Vec::new();
    let key = |name: &str| sources.api_provider_key(name).filter(|k| !k.is_empty());

    if let Some(api_key) = key("claude").filter(|_| !registry.has("claude")) {
        boot(registry, "claude", &ProviderConfig::new("claude").with("apiKey", Some(api_key)), &mut started);
    }

    if !registry.has("claude-code") {
        let enabled = sources.claude_code_enabled();
        if claude_code_installed(sources) || enabled {
            let config = ProviderConfig::new("claude-code")
                .with("model", sources.claude_code_model().filter(|m| !m.is_empty()))
                .with("permissionMode", Some(sources.claude_code_permission_mode()))
                .with("defaultWorkspace", set_env(sources, "CLAUDE_CODE_WORKSPACE"));
            boot(registry, "claude-code", &config, &mut started);
        }
    }

    if !registry.has("codex") && (set_env(sources, "CODEX_BIN").is_some() || sources.codex_bin_found()) {
        let config = ProviderConfig::new("codex")
            .with("model", sources.codex_model())
            .with("approvalMode", Some(sources.codex_approval_mode()))
            .with("defaultWorkspace", set_env(sources, "CODEX_WORKSPACE"));
        boot(registry, "codex", &config, &mut started);
    }

    // An installed but logged-out muse would be a dead picker entry.
    if !registry.has("muse") && (set_env(sources, "MUSE_BIN").is_some() || sources.muse_bin_found()) {
        if !sources.muse_stored_session() {
            eprintln!("[Providers] muse CLI detected but no stored session at {}; skipping registration", sources.muse_auth_path());
        } else {
            let config = ProviderConfig::new("muse")
                .with("model", sources.muse_model())
                .with("approvalMode", Some(sources.muse_approval_mode()))
                .with("defaultWorkspace", set_env(sources, "MUSE_WORKSPACE"));
            boot(registry, "muse", &config, &mut started);
        }
    }

    if !registry.has("topics") {
        match sources.native_credentials() {
            Ok(true) => {
                let config = ProviderConfig::new("native")
                    .with("defaultWorkspace", set_env(sources, "TOPICS_WORKSPACE"))
                    .with("model", sources.claude_model());
                boot(registry, "native runtime", &config, &mut started);
            }
            Ok(false) => {}
            Err(error) => eprintln!("[Providers] Failed to init native runtime: {error}"),
        }
    }

    if !registry.has("claude-cloud") {
        match sources.cloud_credentials() {
            Ok(true) => {
                let config = ProviderConfig::new("claude-cloud").with("account", set_env(sources, "TOPICS_CLAUDE_CLOUD_ACCOUNT"));
                boot(registry, "claude-cloud", &config, &mut started);
            }
            Ok(false) => {}
            Err(error) => eprintln!("[Providers] Failed to init claude-cloud: {error}"),
        }
    }

    if let Some(api_key) = key("openai").filter(|_| !registry.has("openai")) {
        boot(registry, "openai", &ProviderConfig::new("openai").with("apiKey", Some(api_key)), &mut started);
    }

    match sources.sync_direct_endpoints(registry) {
        Ok(names) => started.extend(names.iter().filter_map(|name| registry.find(name))),
        Err(error) => eprintln!("[Providers] Failed to init configured endpoints: {error}"),
    }

    for spec in resolve_acp_agents(runtime, sources) {
        let name = spec["name"].as_str().unwrap_or("").to_string();
        if registry.has(&name) {
            continue;
        }
        let command = spec["command"].as_str().unwrap_or("");
        if !command.contains('/') && !sources.command_on_path(command) {
            continue;
        }
        let mut config = ProviderConfig::new("acp");
        if let Some(fields) = spec.as_object() {
            config.0.extend(fields.clone());
        }
        let config = config.with("defaultWorkspace", set_env(sources, "ACP_WORKSPACE"));
        boot(registry, &format!("acp:{name}"), &config, &mut started);
    }

    registry.recompute_default();
    if started.is_empty() {
        eprintln!("[Providers] No providers configured. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, or install codex/claude-code CLIs.");
    }
    started
}

/// `init_providers` on a thread of its own. `Registry::wait_booted` waits for it.
pub fn init_in_background(registry: &Arc<Registry>, sources: Arc<dyn BootSources>, runtime: String) {
    let (background, booting) = (registry.clone(), registry.begin_boot());
    tokio::task::spawn_blocking(move || {
        let _booting = booting;
        init_providers(&background, sources.as_ref(), &runtime);
    });
}

/// The legacy entry of the boot: starts `config` as the default, then detects
/// the others in the background.
pub fn init_provider(
    registry: &Arc<Registry>,
    sources: Arc<dyn BootSources>,
    runtime: String,
    config: Option<&ProviderConfig>,
) -> Result<Arc<dyn Provider>, String> {
    let primary = match config {
        Some(config) => {
            if let Some(existing) = registry.delete(&config.provider_name()) {
                Registry::retire(existing);
            }
            let provider = registry.create(config)?;
            provider.start();
            let name = provider.name().to_string();
            registry.set(&name, provider.clone());
            if registry.default_is_unset() {
                registry.assign_default(&name);
            }
            Some(provider)
        }
        None => None,
    };
    init_in_background(registry, sources, runtime);
    match primary {
        Some(provider) => Ok(provider),
        None => registry.default_provider(),
    }
}
