//! The person's signing key in the Secure Enclave (card b08e24b5), macOS only.
//!
//! The key and the signing live in a small Swift helper (`swift/person-key-helper.swift`, built by
//! `build.rs`, embedded here and written beside the key). Every signature asks the person for Touch ID
//! or the Mac password, so a process of the same user that runs the helper itself still cannot sign
//! without the gesture. The key blob on disk is useless without this Mac's Secure Enclave.

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use tauri::Manager;

use crate::person_key::{clean_body_hash, new_nonce, signed_payload};

const HELPER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/person-key-helper"));
const KEY_FILE: &str = "person-se-key.blob";
const HELPER_FILE: &str = "person-key-helper";

struct Paths {
    helper: PathBuf,
    key: PathBuf,
}

/// Where the helper and the key blob live, writing the helper when it is missing or differs from the embedded one.
fn paths(app: &tauri::AppHandle) -> Result<Paths, String> {
    if HELPER.is_empty() {
        return Err("this build has no Secure Enclave helper".to_string());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let helper = dir.join(HELPER_FILE);
    if std::fs::read(&helper).map(|b| b != HELPER).unwrap_or(true) {
        let tmp = dir.join(format!("{HELPER_FILE}.tmp"));
        std::fs::write(&tmp, HELPER).map_err(|e| e.to_string())?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &helper).map_err(|e| e.to_string())?;
    }
    Ok(Paths { helper, key: dir.join(KEY_FILE) })
}

fn run(paths: &Paths, args: &[&str], stdin: &[u8]) -> Result<String, String> {
    let mut child = Command::new(&paths.helper)
        .arg(&paths.key)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot start the key helper: {e}"))?;
    if let Some(mut input) = child.stdin.take() {
        input.write_all(stdin).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// True when this Mac already holds the person's key.
pub fn exists(app: &tauri::AppHandle) -> Result<bool, String> {
    Ok(paths(app)?.key.exists())
}

/// The raw public key in base64. With `create`, makes the key first when there is none.
pub fn public_key(app: &tauri::AppHandle, create: bool) -> Result<String, String> {
    let p = paths(app)?;
    if !p.key.exists() {
        if !create {
            return Err("no signing key".to_string());
        }
        return run(&p, &["create"], &[]);
    }
    run(&p, &["public"], &[])
}

/// Signs raw bytes: the person's gesture happens here, under a prompt that says `reason`
/// (already cleaned by `person_key::prompt_reason`).
pub fn sign_raw(app: &tauri::AppHandle, payload: &[u8], reason: &str) -> Result<String, String> {
    let p = paths(app)?;
    if !p.key.exists() {
        return Err("no signing key".to_string());
    }
    run(&p, &["sign", reason], payload)
}

/// `"{ts_ms}.{nonce}.{base64 DER signature}"` over the v2 payload.
pub fn sign_request(app: &tauri::AppHandle, method: &str, path: &str, body_hash: &str, reason: &str) -> Result<String, String> {
    let body_hash = clean_body_hash(body_hash)?;
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    let nonce = new_nonce();
    let signature = sign_raw(app, signed_payload(method, path, &body_hash, ts_ms, &nonce).as_bytes(), reason)?;
    Ok(format!("{ts_ms}.{nonce}.{signature}"))
}
