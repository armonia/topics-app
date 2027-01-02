//! The keys of the free channels, in the server's private secrets folder
//! (`key-store.ts`). The folder is a parameter: where it is belongs to the host.
//!
//! Nothing here logs a value. A damaged file reads as "no keys".

use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

use crate::channels::CredentialName;
use crate::js;

pub const KEYS_FILE: &str = "free-router-keys.json";

/// The stored keys as `name → value`, in the order of the file.
pub fn read_free_credentials(secrets_dir: &Path) -> Map<String, Value> {
    let parsed = fs::read(secrets_dir.join(KEYS_FILE))
        .ok()
        .and_then(|bytes| js::parse(&String::from_utf8_lossy(&bytes)));
    match parsed {
        Some(Value::Object(entries)) => admit(&entries),
        _ => Map::new(),
    }
}

/// Known names with a non-empty string, trimmed.
fn admit(entries: &Map<String, Value>) -> Map<String, Value> {
    entries
        .iter()
        .filter(|(name, _)| CredentialName::parse(name).is_some())
        .filter_map(|(name, value)| {
            let value = js::trim(value.as_str()?);
            (!value.is_empty()).then(|| (name.clone(), Value::String(value.to_owned())))
        })
        .collect()
}

/// Merge `entries` into the file; names outside the list are ignored, empty
/// values skipped. Returns the names written.
pub fn save_free_credentials(
    entries: &Map<String, Value>,
    secrets_dir: &Path,
) -> io::Result<Vec<CredentialName>> {
    let admitted = admit(entries);
    let names: Vec<CredentialName> = admitted
        .keys()
        .filter_map(|n| CredentialName::parse(n))
        .collect();
    if names.is_empty() {
        return Ok(names);
    }
    create_private_dir(secrets_dir)?;
    let mut merged = read_free_credentials(secrets_dir);
    merged.extend(admitted);
    write_private_file(
        &secrets_dir.join(KEYS_FILE),
        js::stringify(&Value::Object(merged)).as_bytes(),
    )?;
    Ok(names)
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)?;
    #[cfg(unix)]
    fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(())
}

/// Temp next to the file, then rename: a reader sees the old file or the new one
/// (`scripts/lib/state/atomic-write.ts`, same temp name, mode 0600 before the rename).
fn write_private_file(path: &Path, data: &[u8]) -> io::Result<()> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let mut seq = 0u32;
    let (tmp, mut file) = loop {
        seq += 1;
        let mut name = path.as_os_str().to_owned();
        name.push(format!(".tmp.{}.{millis}.{seq}", std::process::id()));
        let tmp = std::path::PathBuf::from(name);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&tmp) {
            Ok(file) => break (tmp, file),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && seq < 1000 => continue,
            Err(e) => return Err(e),
        }
    };
    let written = (|| {
        file.write_all(data)?;
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        drop(file);
        fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}
