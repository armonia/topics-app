//! `server/services/relay-config.ts`: how this installation presents itself to
//! the relay, and whether it does at all.
//!
//! Where the secrets folder is (`resolveSecretsDir` in Bun, which reads the
//! environment) is a parameter: [`Dirs`].

use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Value};
use url::Url;

use crate::identity::{create_identity, Identity, KeyError};
use crate::js;

#[derive(Debug, Clone)]
pub struct Dirs {
    /// The state directory, where keys used to live.
    pub state: PathBuf,
    /// Where they live now: 0700, files 0600.
    pub secrets: PathBuf,
}

/// The secret is deliberately not here: this ends up in API responses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayConfig {
    /// `None` means the relay is off.
    pub base_url: Option<String>,
    pub installation_id: String,
    pub relay_id: String,
}

/// Where the warnings go (`console.warn` in Bun).
pub type Warn<'a> = &'a dyn Fn(&str);

fn private_file(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn ensure_secrets_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        builder.mode(0o700);
        builder.create(dir)?;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    builder.create(dir)?;
    Ok(())
}

fn with_suffix(file: &Path, suffix: &str) -> PathBuf {
    let mut s = file.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// Creates `file` only if nothing is there, never showing half of it.
fn place_new(file: &Path, data: &[u8]) -> io::Result<()> {
    let staging = with_suffix(file, &format!(".{}.tmp", std::process::id()));
    let result =
        private_file(&staging).and_then(|mut f| f.write_all(data)).and_then(|()| fs::hard_link(&staging, file));
    let _ = fs::remove_file(&staging);
    result
}

/// A key still in the state root moves to the secrets folder, once.
fn adopt_legacy(dirs: &Dirs, name: &str) {
    let from = dirs.state.join(name);
    let to = dirs.secrets.join(name);
    if from == to || !from.exists() {
        return;
    }
    let _ = (|| -> io::Result<()> {
        ensure_secrets_dir(&dirs.secrets)?;
        if to.exists() {
            return Ok(());
        }
        place_new(&to, &fs::read(&from)?)?;
        fs::remove_file(&from)
    })();
}

/// Three outcomes: "not there" generates a key, "could not read" must not.
enum KeyRead {
    Ok { text: String, file: PathBuf },
    Missing,
    Error(String),
}

fn read_key(dirs: &Dirs, name: &str) -> KeyRead {
    adopt_legacy(dirs, name);
    for file in [dirs.secrets.join(name), dirs.state.join(name)] {
        match fs::read(&file) {
            Ok(bytes) => return KeyRead::Ok { text: String::from_utf8_lossy(&bytes).into_owned(), file },
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(e) => return KeyRead::Error(format!("{:?}", e.kind())),
        }
    }
    KeyRead::Missing
}

pub(crate) fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

/// An unusable file is set aside, never overwritten.
fn set_aside(file: &Path) {
    let _ = fs::rename(file, with_suffix(file, &format!(".corrupt-{}", now_ms())));
}

/// Writes the new key and answers with the key that is on disk.
fn write_key<T>(dirs: &Dirs, name: &str, text: &str, parse: fn(&str) -> Option<T>, fallback: T) -> T {
    let file = dirs.secrets.join(name);
    match ensure_secrets_dir(&dirs.secrets).and_then(|()| place_new(&file, text.as_bytes())) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists => match read_key(dirs, name) {
            KeyRead::Ok { text, .. } => parse(&text).unwrap_or(fallback),
            _ => fallback,
        },
        _ => fallback,
    }
}

fn parse_installation_id(text: &str) -> Option<String> {
    let t = js::trim(text);
    crate::identity::valid_relay_id(t).then(|| t.to_owned())
}

fn parse_identity(text: &str) -> Option<Identity> {
    let v = js::parse(text)?;
    Some(Identity {
        relay_id: v.get("relayId").and_then(Value::as_str)?.to_owned(),
        secret: v.get("segreto").and_then(Value::as_str)?.to_owned(),
    })
}

/// 24 hex characters of a version 4 UUID.
fn random_installation_id() -> Result<String, KeyError> {
    let mut b = [0u8; 16];
    SystemRandom::new().fill(&mut b).map_err(|_| KeyError)?;
    b[6] = b[6] & 0x0f | 0x40;
    b[8] = b[8] & 0x3f | 0x80;
    Ok(b[..12].iter().map(|x| format!("{x:02x}")).collect())
}

/// `leggiInstallationId`: read, or generate the first time.
pub fn read_installation_id(dirs: &Dirs, warn: Warn) -> Result<String, KeyError> {
    let read = read_key(dirs, "installation-id");
    if let KeyRead::Ok { text, file } = &read {
        if let Some(v) = parse_installation_id(text) {
            return Ok(v);
        }
        set_aside(file);
    }
    let fresh = random_installation_id()?;
    if let KeyRead::Error(code) = read {
        warn(&format!("[relay] installation-id unreadable ({code}): temporary id, nothing written"));
        return Ok(fresh);
    }
    Ok(write_key(dirs, "installation-id", &format!("{fresh}\n"), parse_installation_id, fresh.clone()))
}

/// `leggiRelayUrl`, from the value of `TOPICS_RELAY_URL`.
pub fn relay_url(raw: Option<&str>) -> Option<String> {
    let raw = js::trim(raw.unwrap_or(""));
    if raw.is_empty() {
        return None;
    }
    let u = Url::parse(raw).ok()?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return None;
    }
    let path = u.path();
    Some(format!("{}{}", u.origin().ascii_serialization(), path.strip_suffix('/').unwrap_or(path)))
}

fn read_identity(dirs: &Dirs, warn: Warn) -> Result<Identity, KeyError> {
    let read = read_key(dirs, "relay-identity.json");
    if let KeyRead::Ok { text, file } = &read {
        if let Some(v) = parse_identity(text) {
            return Ok(v);
        }
        set_aside(file);
    }
    let created = create_identity()?;
    if let KeyRead::Error(code) = read {
        warn(&format!("[relay] identity unreadable ({code}): temporary identity, nothing written"));
        return Ok(created);
    }
    let text = format!("{}\n", json!({"relayId": created.relay_id, "segreto": created.secret}));
    Ok(write_key(dirs, "relay-identity.json", &text, parse_identity, created.clone()))
}

/// `leggiRelaySegreto`.
pub fn read_relay_secret(dirs: &Dirs, warn: Warn) -> Result<String, KeyError> {
    Ok(read_identity(dirs, warn)?.secret)
}

/// `leggiRelayConfig`.
pub fn read_relay_config(relay_url_setting: Option<&str>, dirs: &Dirs, warn: Warn) -> Result<RelayConfig, KeyError> {
    let identity = read_identity(dirs, warn)?;
    Ok(RelayConfig {
        base_url: relay_url(relay_url_setting),
        installation_id: read_installation_id(dirs, warn)?,
        relay_id: identity.relay_id,
    })
}
