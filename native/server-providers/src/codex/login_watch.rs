//! `lib/codex-login-watch.ts`: a Codex wall ends when the person logs in as
//! someone else.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::ports::CodexHost;

/// Where the CLI keeps its login.
pub fn auth_path(env: impl Fn(&str) -> Option<String>) -> PathBuf {
    let set = |key: &str| env(key).filter(|v| !v.is_empty());
    let home = match set("CODEX_HOME") {
        Some(home) => PathBuf::from(home),
        None => Path::new(&set("HOME").or_else(|| set("USERPROFILE")).unwrap_or_default()).join(".codex"),
    };
    home.join("auth.json")
}

/// `Buffer.from(s, "base64url")`: either alphabet, anything else is skipped.
fn decode_base64(s: &str) -> Vec<u8> {
    let (mut out, mut bits, mut count) = (Vec::new(), 0u32, 0u32);
    for c in s.bytes().take_while(|c| *c != b'=') {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
        }
    }
    out
}

fn subject(id_token: &Value) -> String {
    let Some(token) = id_token.as_str() else { return String::new() };
    let payload = decode_base64(token.split('.').nth(1).unwrap_or(""));
    serde_json::from_str::<Value>(&String::from_utf8_lossy(&payload)).ok().and_then(|p| p["sub"].as_str().map(str::to_string)).unwrap_or_default()
}

/// Who the CLI is logged in as, opaque; `None` when no login can be read.
pub fn login_identity(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let raw: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
    let account = raw["tokens"]["account_id"].as_str().unwrap_or("");
    let subject = subject(&raw["tokens"]["id_token"]);
    let api_key = raw["OPENAI_API_KEY"].as_str().unwrap_or("");
    if account.is_empty() && subject.is_empty() && api_key.is_empty() {
        return None;
    }
    let digest = Sha256::digest(format!("{account}|{subject}|{api_key}"));
    Some(digest.iter().map(|b| format!("{b:02x}")).collect())
}

/// Remembers whose wall the hold in force is.
#[derive(Default)]
pub struct LoginWatch {
    held_under: Mutex<Option<String>>,
}

impl LoginWatch {
    fn held(&self) -> MutexGuard<'_, Option<String>> {
        self.held_under.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Called when a Codex hold is recorded.
    pub fn remember(&self, path: &Path) {
        *self.held() = login_identity(path);
    }

    /// Lifts the hold when somebody else is logged in now. A hold restored
    /// after a restart takes the current login as its baseline.
    pub fn release_if_changed(&self, host: &dyn CodexHost, now_ms: i64, path: &Path) -> bool {
        let mut held = self.held();
        if host.provider_hold(now_ms, "codex").is_none() {
            *held = None;
            return false;
        }
        let Some(current) = login_identity(path) else { return false };
        match held.as_ref() {
            None => {
                *held = Some(current);
                false
            }
            Some(before) if *before == current => false,
            Some(_) => {
                *held = None;
                host.clear_provider_hold("codex");
                true
            }
        }
    }
}
