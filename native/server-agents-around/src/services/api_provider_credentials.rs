//! API keys Topics stores locally (`server/services/api-provider-credentials.ts`).

use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::js;

const UNREADABLE: &str = "Cannot read saved API credentials on this server.";
const UNSAVABLE: &str = "Cannot save the API key on this server.";

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ApiProviderName {
    Openai,
    Claude,
}

impl ApiProviderName {
    pub fn key(self) -> &'static str {
        match self {
            ApiProviderName::Openai => "openai",
            ApiProviderName::Claude => "claude",
        }
    }
    fn env_key(self) -> &'static str {
        match self {
            ApiProviderName::Openai => "OPENAI_API_KEY",
            ApiProviderName::Claude => "ANTHROPIC_API_KEY",
        }
    }
}

fn directory(root: &Path) -> PathBuf {
    root.join(".topics-secrets")
}

fn read(root: &Path) -> Result<Map<String, Value>, String> {
    let unreadable = || UNREADABLE.to_owned();
    let bytes = match fs::read(directory(root).join("providers.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(_) => return Err(unreadable()),
    };
    let parsed: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).map_err(|_| unreadable())?;
    let parsed = parsed.as_object().ok_or_else(unreadable)?;
    let mut result = Map::new();
    for name in ["openai", "claude"] {
        match parsed.get(name) {
            None => {}
            Some(Value::String(s)) if !js::trim(s).is_empty() => {
                result.insert(name.into(), s.clone().into());
            }
            Some(_) => return Err(unreadable()),
        }
    }
    Ok(result)
}

/// The saved key, else the one of the environment. A damaged store never
/// prevents the other providers from starting.
pub fn read_api_provider_key(name: ApiProviderName, root: &Path, env: &HashMap<String, String>) -> Option<String> {
    let from_env = || env.get(name.env_key()).map(|v| js::trim(v).to_owned()).filter(|v| !v.is_empty());
    match read(root) {
        Ok(saved) => saved.get(name.key()).and_then(Value::as_str).map(str::to_owned).or_else(from_env),
        Err(_) => {
            eprintln!("[Providers] Saved API credentials are unreadable; check the private server file.");
            from_env()
        }
    }
}

#[cfg(unix)]
fn private(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}
#[cfg(not(unix))]
fn private(_: &Path, _: u32) -> io::Result<()> {
    Ok(())
}

/// A directory only the owner enters.
pub(crate) fn make_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    private(dir, 0o700)
}

fn write_new(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(data)
}

pub fn save_api_provider_key(name: ApiProviderName, key: &str, root: &Path) -> Result<(), String> {
    let mut credentials = read(root)?;
    let dir = directory(root);
    make_private_dir(&dir).map_err(|e| e.to_string())?;
    let mut unique = [0u8; 16];
    getrandom::fill(&mut unique).map_err(|_| UNSAVABLE.to_owned())?;
    let unique: String = unique.iter().map(|b| format!("{b:02x}")).collect();
    let temp = dir.join(format!("providers-{unique}.tmp"));
    credentials.insert(name.key().into(), key.into());
    let saved = write_new(&temp, Value::Object(credentials).to_string().as_bytes())
        .and_then(|()| fs::rename(&temp, dir.join("providers.json")));
    let _ = fs::remove_file(&temp);
    saved.map_err(|_| UNSAVABLE.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::mac_bridge::tests::Scratch;

    #[test]
    fn saved_wins_over_env_and_a_damaged_store_falls_back() {
        let root = Scratch::new("credentials");
        let env = HashMap::from([("OPENAI_API_KEY".to_owned(), " from-env ".to_owned())]);
        let read = |n| read_api_provider_key(n, &root.0, &env);
        assert_eq!(read(ApiProviderName::Openai).as_deref(), Some("from-env"));
        save_api_provider_key(ApiProviderName::Claude, "c", &root.0).expect("save");
        save_api_provider_key(ApiProviderName::Openai, "o", &root.0).expect("save");
        assert_eq!(read(ApiProviderName::Openai).as_deref(), Some("o"));
        assert_eq!(read(ApiProviderName::Claude).as_deref(), Some("c"));
        let file = root.0.join(".topics-secrets/providers.json");
        fs::write(&file, "[1]").expect("damage");
        assert_eq!(read(ApiProviderName::Openai).as_deref(), Some("from-env"));
        assert_eq!(save_api_provider_key(ApiProviderName::Openai, "n", &root.0), Err(UNREADABLE.to_owned()));
    }
}
