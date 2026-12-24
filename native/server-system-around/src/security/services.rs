//! What neighbours ask the registry for, by type: secret custody, the outbound
//! configuration and the model tokens of paired nodes.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::model_proxy::{machine_for_model_token, mint_model_token, revoke_model_token};
use super::outbound_config::{read_google_config, read_mail_config, ConfigError, EnvMap, GoogleConfig, MailConfig};
use super::ports::AtomicWrite;
use super::secrets::{create_secret_store, AgeOptions, Allowlist, SecretStore};

/// `createSecretStore({ stateDir })`: a fresh store at every [`Secrets::open`],
/// so a new allowlist or a new pack is seen without a restart. Its calls block.
pub struct Secrets {
    secrets_dir: PathBuf,
    files: Arc<dyn AtomicWrite>,
}

impl Secrets {
    pub fn new(secrets_dir: PathBuf, files: Arc<dyn AtomicWrite>) -> Self {
        Self { secrets_dir, files }
    }

    pub fn open(&self) -> Box<dyn SecretStore> {
        let options = AgeOptions {
            allowlist: Allowlist::load(&self.secrets_dir),
            credentials_dir: std::env::var_os("CREDENTIALS_DIRECTORY").filter(|v| !v.is_empty()).map(PathBuf::from),
            ..AgeOptions::default()
        };
        create_secret_store(std::env::consts::OS, &self.secrets_dir, options, self.files.clone())
    }
}

/// The outbound configuration, read from the environment at every call.
#[derive(Default)]
pub struct OutboundConfig;

impl OutboundConfig {
    pub fn env(&self) -> EnvMap {
        std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
    }
    pub fn mail(&self) -> Result<MailConfig, ConfigError> {
        read_mail_config(&self.env())
    }
    pub fn google(&self) -> Result<GoogleConfig, ConfigError> {
        read_google_config(&self.env())
    }
}

/// The per machine tokens of the model proxy (`services/model-proxy.ts`).
pub struct ModelTokens {
    state_dir: PathBuf,
}

impl ModelTokens {
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir }
    }
    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }
    pub fn mint(&self, machine_id: &str) -> Result<String, String> {
        mint_model_token(&self.state_dir, machine_id)
    }
    pub fn revoke(&self, machine_id: &str) -> Result<bool, String> {
        revoke_model_token(&self.state_dir, machine_id)
    }
    pub fn machine_for(&self, presented: &str) -> Option<String> {
        machine_for_model_token(&self.state_dir, presented)
    }
}
