//! `cloudCredentialsPresent` of `claude-cloud/keychain-boot-probe.ts`: is a
//! Claude Code login that can open cloud sessions on this machine? Asked once, at
//! boot; no secret leaves this function.

use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::Value;
use sha2::{Digest, Sha256};
use topics_server_core::secret_cache::keychain_unlocked;

use super::env;

const SESSION_SCOPES: [&str; 2] = ["user:profile", "user:sessions:claude_code"];
const SERVICE: &str = "Claude Code-credentials";

fn keychain_off() -> bool {
    !cfg!(target_os = "macos") || env("TOPICS_CREDENTIALS_KEYCHAIN").as_deref() == Some("0")
}

/// The login of a `CLAUDE_CONFIG_DIR` of its own can open sessions.
fn dir_login_opens_sessions(dir: &str) -> bool {
    let text = std::fs::read_to_string(Path::new(dir).join(".credentials.json")).ok().or_else(|| {
        if keychain_off() {
            return None;
        }
        let hash: String = Sha256::digest(dir.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        let out = Command::new("security")
            .args(["find-generic-password", "-s", &format!("{SERVICE}-{}", &hash[..8]), "-w"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    });
    let Some(json) = text.and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return false };
    let login = &json["claudeAiOauth"];
    if login["accessToken"].as_str().is_none_or(str::is_empty) {
        return false;
    }
    let scopes = login["scopes"].as_array();
    SESSION_SCOPES.iter().all(|wanted| scopes.is_some_and(|s| s.iter().any(|v| v == wanted)))
}

pub fn credentials_present() -> bool {
    if env("TOPICS_CLAUDE_CLOUD").as_deref() == Some("0") {
        return false;
    }
    let dirs = env("TOPICS_CLAUDE_CLOUD_CONFIG_DIRS").unwrap_or_default();
    let dirs: Vec<&str> = dirs.split(':').map(str::trim).filter(|d| !d.is_empty()).collect();
    if !dirs.is_empty() {
        return dirs.iter().any(|d| dir_login_opens_sessions(d));
    }
    if keychain_off() || keychain_unlocked() == Some(false) {
        return false;
    }
    Command::new("security")
        .args(["find-generic-password", "-s", SERVICE])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}
