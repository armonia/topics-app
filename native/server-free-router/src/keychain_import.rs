//! One-off move of the free-channel keys from the macOS Keychain and an env file
//! into the server credentials (`keychain-import.ts`).
//!
//! Which Keychain items to read is a parameter: the list in the Bun code names one
//! setup's accounts, and no such name is built in here.
//!
//! The values never leave memory except into the credentials file.

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

use crate::channels::CredentialName;
use crate::js;
use crate::key_store::save_free_credentials;

const NIM_ENV_NAME: &str = "OPENAI_COMPAT_API_KEY";

/// Where one key lives in the Keychain.
pub struct KeychainSource<'a> {
    pub name: CredentialName,
    pub service: &'a str,
    pub account: &'a str,
}

/// The env file jcode keeps the NIM key in, under `home` (macOS layout).
pub fn nim_env_file(home: &Path) -> PathBuf {
    home.join("Library")
        .join("Application Support")
        .join("jcode")
        .join("openai-compatible.env")
}

/// Reads one generic password; `Ok(None)` when absent or refused, `Err` when the
/// tool cannot be run at all.
pub type KeychainReader = dyn Fn(&str, &str) -> io::Result<Option<String>>;

/// `security find-generic-password`, given ten seconds. Off macOS there is no
/// such tool and this errs, as the Bun reader throws.
pub fn security_keychain_reader(service: &str, account: &str) -> io::Result<Option<String>> {
    let mut child = Command::new("security")
        .args(["find-generic-password", "-s", service, "-a", account, "-w"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let mut out = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        stdout.read_to_end(&mut out)?;
    }
    if !status.success() {
        return Ok(None);
    }
    let value = js::trim(&String::from_utf8_lossy(&out)).to_owned();
    Ok((!value.is_empty()).then_some(value))
}

/// `VAR=value` from an env file, quotes stripped; `None` when the file or the
/// line is missing.
pub fn read_env_file_value(path: &Path, variable: &str) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some((name, value)) = line.split_once('=') else {
            continue;
        };
        if js::trim(name) != variable {
            continue;
        }
        let value = js::trim(value);
        let value = value.strip_prefix('"').unwrap_or(value);
        let value = value.strip_suffix('"').unwrap_or(value);
        return (!value.is_empty()).then(|| value.to_owned());
    }
    None
}

pub struct ImportOptions<'a> {
    pub secrets_dir: &'a Path,
    pub sources: &'a [KeychainSource<'a>],
    pub read_keychain: &'a KeychainReader,
    pub nim_env_file: &'a Path,
    /// The account id the Workers AI channel needs; not a secret.
    pub cloudflare_account: Option<&'a str>,
}

#[derive(Debug)]
pub struct ImportResult {
    pub imported: Vec<CredentialName>,
    pub missing: Vec<CredentialName>,
}

pub fn import_free_keys_from_keychain(options: &ImportOptions<'_>) -> io::Result<ImportResult> {
    let mut found = Map::new();
    let mut missing = Vec::new();
    let mut take =
        |name: CredentialName, value: Option<String>| match value.filter(|v| !v.is_empty()) {
            Some(value) => {
                found.insert(name.as_str().to_owned(), Value::String(value));
            }
            None => missing.push(name),
        };
    for source in options.sources {
        take(
            source.name,
            (options.read_keychain)(source.service, source.account)?,
        );
    }
    take(
        CredentialName::Nim,
        read_env_file_value(options.nim_env_file, NIM_ENV_NAME),
    );
    take(
        CredentialName::CloudflareAccount,
        options.cloudflare_account.map(|a| js::trim(a).to_owned()),
    );
    let imported = save_free_credentials(&found, options.secrets_dir)?;
    Ok(ImportResult { imported, missing })
}
