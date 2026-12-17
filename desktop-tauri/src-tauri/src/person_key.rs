//! The person's signing key (card 023cba88).
//!
//! The web client signs every write to the data server with an Ed25519 key that
//! lives HERE, in the system keychain, and never reaches the page or the
//! server: the server keeps the public half only (`server/lib/person-signature.ts`).
//! An agent running as the same user can add the interface header to a curl, but
//! it cannot ask the keychain for this item without the app: that is the line
//! between "a header anyone can write" and "a gesture of the person".
//!
//! Where the key lives, in order: the system keychain (service
//! `io.armonia.topics`, account `person-signing-key`), then a 0600 file in the
//! app's data dir when no keychain answers (a Linux box without a secret
//! service). The key is generated on first use and kept in memory afterwards, so
//! a request does not read the keychain.

use std::path::PathBuf;
use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use ed25519_dalek::{Signer, SigningKey};
use rand::rngs::OsRng;
use tauri::Manager;

const KEYCHAIN_SERVICE: &str = "io.armonia.topics";
const KEYCHAIN_ACCOUNT: &str = "person-signing-key";
const KEY_FILE: &str = "person-signing-key";

/// The loaded key: read once per run.
static KEY: Mutex<Option<SigningKey>> = Mutex::new(None);

/// The exact bytes the server verifies: method (upper case), path, timestamp.
fn signed_payload(method: &str, path: &str, ts_ms: u128) -> String {
    format!("{}\n{}\n{}", method.to_uppercase(), path, ts_ms)
}

/// `"{ts_ms}.{base64 signature}"`, the header value the server expects.
fn sign_request(key: &SigningKey, method: &str, path: &str, ts_ms: u128) -> String {
    let signature = key.sign(signed_payload(method, path, ts_ms).as_bytes());
    format!("{}.{}", ts_ms, STANDARD.encode(signature.to_bytes()))
}

fn decode_secret(encoded: &str) -> Option<SigningKey> {
    let bytes = STANDARD.decode(encoded.trim()).ok()?;
    let secret: [u8; 32] = bytes.try_into().ok()?;
    Some(SigningKey::from_bytes(&secret))
}

fn encode_secret(key: &SigningKey) -> String {
    STANDARD.encode(key.to_bytes())
}

fn key_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join(KEY_FILE))
}

fn read_key_file(path: &PathBuf) -> Option<SigningKey> {
    decode_secret(&std::fs::read_to_string(path).ok()?)
}

/// Writes the secret readable by the owner only (0600 where the platform has modes).
fn write_key_file(path: &PathBuf, key: &SigningKey) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(encode_secret(key).as_bytes())
}

/// Reads the key, or makes it. Keychain first, file when the keychain is unavailable.
fn load_or_create(app: &tauri::AppHandle) -> Result<SigningKey, String> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).ok();
    // `Some(true)`: the keychain answered and holds no key yet. `Some(false)`: it holds one.
    // `None`: no keychain to rely on.
    let mut keychain_empty = None;
    if let Some(entry) = &entry {
        match entry.get_password() {
            Ok(secret) => {
                if let Some(key) = decode_secret(&secret) {
                    return Ok(key);
                }
                // An unreadable item is not ours to overwrite silently: use the file path.
            }
            Err(keyring::Error::NoEntry) => keychain_empty = Some(true),
            Err(_) => {}
        }
    }
    let file = key_file(app);
    if let Some(key) = file.as_ref().and_then(read_key_file) {
        return Ok(key);
    }
    let key = SigningKey::generate(&mut OsRng);
    if let (Some(entry), Some(true)) = (&entry, keychain_empty) {
        if entry.set_password(&encode_secret(&key)).is_ok() {
            return Ok(key);
        }
    }
    let path = file.ok_or_else(|| "no keychain and no data dir for the signing key".to_string())?;
    write_key_file(&path, &key).map_err(|e| format!("cannot store the signing key: {e}"))?;
    Ok(key)
}

fn with_key<T>(app: &tauri::AppHandle, f: impl FnOnce(&SigningKey) -> T) -> Result<T, String> {
    let mut slot = KEY.lock().map_err(|_| "signing key lock poisoned".to_string())?;
    if slot.is_none() {
        *slot = Some(load_or_create(app)?);
    }
    Ok(f(slot.as_ref().expect("key loaded above")))
}

/// The 32 raw bytes of the PUBLIC key, base64: what the server enrols.
#[tauri::command(async)]
pub fn person_public_key(app: tauri::AppHandle) -> Result<String, String> {
    with_key(&app, |key| STANDARD.encode(key.verifying_key().to_bytes()))
}

/// Signs a request: `"{ts_ms}.{base64 signature}"` over `METHOD\npath\nts_ms`.
#[tauri::command(async)]
pub fn person_sign(app: tauri::AppHandle, method: String, path: String) -> Result<String, String> {
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    with_key(&app, |key| sign_request(key, &method, &path, ts_ms))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier};

    #[test]
    fn payload_uppercases_the_method_and_keeps_the_path() {
        assert_eq!(signed_payload("post", "/api/x", 42), "POST\n/api/x\n42");
    }

    #[test]
    fn header_verifies_against_the_public_key_and_binds_method_and_path() {
        let key = SigningKey::generate(&mut OsRng);
        let header = sign_request(&key, "put", "/api/a", 1700000000000);
        let (ts, sig) = header.split_once('.').expect("ts.signature");
        assert_eq!(ts, "1700000000000");
        let signature = Signature::from_slice(&STANDARD.decode(sig).unwrap()).unwrap();
        let verifying = key.verifying_key();
        assert!(verifying.verify(b"PUT\n/api/a\n1700000000000", &signature).is_ok());
        assert!(verifying.verify(b"PUT\n/api/b\n1700000000000", &signature).is_err());
    }

    #[test]
    fn secret_round_trips_through_its_stored_form() {
        let key = SigningKey::generate(&mut OsRng);
        let back = decode_secret(&encode_secret(&key)).expect("decodes");
        assert_eq!(back.to_bytes(), key.to_bytes());
        assert!(decode_secret("not base64 !!").is_none());
        assert!(decode_secret(&STANDARD.encode([1u8; 5])).is_none());
    }
}
