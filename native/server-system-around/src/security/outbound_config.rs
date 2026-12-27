//! `lib/outbound-config.ts`: what is needed before anything can be sent out,
//! read from a map the caller hands over and from nowhere else.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::Value;

use super::js;

pub const ENV_FILE_HINT: &str = "~/.topics-server-env (sourced by scripts/start-prod.sh)";

pub type EnvMap = HashMap<String, String>;

/// A configuration problem, phrased for the person who has to fix it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConfigError {
    pub variable: String,
    pub message: String,
}

impl ConfigError {
    pub fn new(variable: &str, message: String) -> Self {
        Self { variable: variable.into(), message }
    }
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ConfigError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MailAccount {
    pub name: String,
    /// Never logged, never put in an error message.
    pub address: String,
    /// `default` or `exchange`.
    pub transport: &'static str,
    pub cli: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailConfig {
    pub accounts: Vec<MailAccount>,
    pub default_account: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleConfig {
    pub cli: String,
    pub config_dir: String,
    pub client_secret_file: String,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleClient {
    pub client_id: String,
    pub client_secret: String,
}

fn required(env: &EnvMap, variable: &str) -> Result<String, ConfigError> {
    let value = js::trim(env.get(variable).map(String::as_str).unwrap_or(""));
    if value.is_empty() {
        return Err(ConfigError::new(variable, format!("{variable} is not set: write it in {ENV_FILE_HINT} and restart the server")));
    }
    Ok(value.into())
}

fn accounts_error(message: String) -> ConfigError {
    ConfigError::new("TOPICS_MAIL_ACCOUNTS", message)
}

/// `name:address,name:address`, parsed strictly.
fn parse_accounts(raw: &str) -> Result<Vec<(String, String)>, ConfigError> {
    let malformed = || accounts_error(format!("TOPICS_MAIL_ACCOUNTS is malformed: every entry is \"name:address\", separated by commas ({ENV_FILE_HINT})"));
    let mut out: Vec<(String, String)> = Vec::new();
    for item in raw.split(',').map(js::trim).filter(|i| !i.is_empty()) {
        let (name, address) = item.split_once(':').ok_or_else(malformed)?;
        let (name, address) = (js::trim(name), js::trim(address));
        if name.is_empty() || address.is_empty() {
            return Err(malformed());
        }
        if out.iter().any(|(n, _)| n == name) {
            return Err(accounts_error(format!("TOPICS_MAIL_ACCOUNTS declares the account \"{name}\" twice: one name, one mailbox ({ENV_FILE_HINT})")));
        }
        out.push((name.into(), address.into()));
    }
    if out.is_empty() {
        return Err(accounts_error(format!("TOPICS_MAIL_ACCOUNTS is empty: write at least one \"name:address\" entry in {ENV_FILE_HINT}")));
    }
    Ok(out)
}

fn names(accounts: &[MailAccount]) -> String {
    accounts.iter().map(|a| a.name.as_str()).collect::<Vec<_>>().join(", ")
}

pub fn read_mail_config(env: &EnvMap) -> Result<MailConfig, ConfigError> {
    let cli = required(env, "TOPICS_MAIL_CLI")?;
    let default_account = required(env, "TOPICS_MAIL_ACCOUNT")?;
    required(env, "TOPICS_MAIL_FROM")?;
    let declared = parse_accounts(&required(env, "TOPICS_MAIL_ACCOUNTS")?)?;
    let optional = |key: &str| js::trim(env.get(key).map(String::as_str).unwrap_or("")).to_string();
    let (exchange_from, exchange_cli) = (optional("TOPICS_MAIL_EDM_FROM"), optional("TOPICS_MAIL_EDM_CLI"));
    let accounts = declared
        .into_iter()
        .map(|(name, address)| {
            let exchange = !exchange_from.is_empty() && address.to_lowercase() == exchange_from.to_lowercase();
            if exchange && exchange_cli.is_empty() {
                return Err(ConfigError::new(
                    "TOPICS_MAIL_EDM_CLI",
                    format!("the account \"{name}\" is the Exchange mailbox (TOPICS_MAIL_EDM_FROM) but TOPICS_MAIL_EDM_CLI is not set: write it in {ENV_FILE_HINT}"),
                ));
            }
            let (transport, cli) = if exchange { ("exchange", exchange_cli.clone()) } else { ("default", cli.clone()) };
            Ok(MailAccount { name, address, transport, cli })
        })
        .collect::<Result<Vec<_>, _>>()?;
    if !accounts.iter().any(|a| a.name == default_account) {
        return Err(ConfigError::new(
            "TOPICS_MAIL_ACCOUNT",
            format!("TOPICS_MAIL_ACCOUNT names \"{default_account}\", which is not declared in TOPICS_MAIL_ACCOUNTS (declared: {}). Fix it in {ENV_FILE_HINT}", names(&accounts)),
        ));
    }
    Ok(MailConfig { accounts, default_account })
}

/// The account to send from. An unknown name is refused, never substituted.
pub fn pick_account<'a>(config: &'a MailConfig, requested: Option<&str>) -> Result<&'a MailAccount, ConfigError> {
    let wanted = requested.map(js::trim).filter(|r| !r.is_empty()).unwrap_or(&config.default_account);
    config
        .accounts
        .iter()
        .find(|a| a.name == wanted)
        .ok_or_else(|| accounts_error(format!("unknown account \"{wanted}\": declared accounts are {}", names(&config.accounts))))
}

pub fn read_google_config(env: &EnvMap) -> Result<GoogleConfig, ConfigError> {
    Ok(GoogleConfig {
        cli: required(env, "TOPICS_GOOGLE_CLI")?,
        config_dir: required(env, "TOPICS_GOOGLE_CONFIG_DIR")?,
        client_secret_file: required(env, "TOPICS_GOOGLE_CLIENT_SECRET")?,
    })
}

/// The OAuth client from its file; errors name the file and the field, never a value.
pub fn read_google_client(file: &str, read: impl FnOnce(&str) -> std::io::Result<String>) -> Result<GoogleClient, ConfigError> {
    let error = |tail: String| ConfigError::new("TOPICS_GOOGLE_CLIENT_SECRET", tail);
    let raw = read(file).map_err(|_| error(format!("TOPICS_GOOGLE_CLIENT_SECRET points at \"{file}\", which cannot be read ({ENV_FILE_HINT})")))?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| error(format!("TOPICS_GOOGLE_CLIENT_SECRET points at \"{file}\", which is not JSON")))?;
    let holder = if parsed["installed"].is_null() { &parsed["web"] } else { &parsed["installed"] };
    let field = |key: &str| holder[key].as_str().unwrap_or("").to_string();
    let (client_id, client_secret) = (field("client_id"), field("client_secret"));
    if client_id.is_empty() || client_secret.is_empty() {
        return Err(error(format!("the OAuth client at \"{file}\" has no installed/web client_id and client_secret: it is not the file Google hands out for a desktop client")));
    }
    Ok(GoogleClient { client_id, client_secret })
}
