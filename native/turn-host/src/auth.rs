//! What the host reads from the machine: the credential and the API address.
//! Port of the file paths of `auth.ts` and `base-url.ts`. NOT ported: the OAuth
//! refresh and the macOS Keychain; a token that is expired or only in the
//! Keychain ends the turn with an error, and the server's own host (Bun) keeps
//! serving such machines (see `docs/perf-map.md`).

use serde_json::Value;
use std::path::{Path, PathBuf};

pub const DEFAULT_BASE_URL: &str = "https://api.anthropic.com";
/// The floor of `cli-user-agent.ts`.
const CLI_VERSION_FLOOR: &str = "2.1.280";

pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub enum Credential {
    Token(String),
    Missing,
    Expired,
}

pub fn credential(home: &Path, now_ms: u64) -> Credential {
    let Some(doc) = read_json(&home.join(".claude").join(".credentials.json")) else { return Credential::Missing };
    let Some(oauth) = doc.get("claudeAiOauth") else { return Credential::Missing };
    let Some(token) = oauth.get("accessToken").and_then(Value::as_str).filter(|t| !t.is_empty()) else {
        return Credential::Missing;
    };
    let expires = oauth.get("expiresAt").and_then(Value::as_u64).unwrap_or(0);
    if expires <= now_ms {
        return Credential::Expired;
    }
    Credential::Token(token.to_string())
}

/// `ANTHROPIC_BASE_URL`, else `env.ANTHROPIC_BASE_URL` of `settings.json`, else the API.
pub fn base_url(home: &Path) -> String {
    let from_env = std::env::var("ANTHROPIC_BASE_URL").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let from_settings = || {
        let doc = read_json(&home.join(".claude").join("settings.json"))?;
        let v = doc.get("env")?.get("ANTHROPIC_BASE_URL")?.as_str()?.trim().to_string();
        (!v.is_empty()).then_some(v)
    };
    from_env.or_else(from_settings).unwrap_or_else(|| DEFAULT_BASE_URL.to_string()).trim_end_matches('/').to_string()
}

/// `encodeURIComponent`.
fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The account switcher's folder header; never sent to the real API.
pub fn cwd_header(workspace: &str, base_url: &str) -> Option<String> {
    (!workspace.is_empty() && base_url != DEFAULT_BASE_URL).then(|| percent_encode(workspace))
}

fn version_key(v: &str) -> Option<[u32; 3]> {
    let mut it = v.split('.').map(|p| p.parse::<u32>());
    let key = [it.next()?.ok()?, it.next()?.ok()?, it.next()?.ok()?];
    it.next().is_none().then_some(key)
}

pub fn user_agent(home: &Path) -> String {
    let dir = home.join(".local").join("share").join("claude").join("versions");
    let mut best = CLI_VERSION_FLOOR.to_string();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for name in entries.flatten().filter_map(|e| e.file_name().into_string().ok()) {
            if let (Some(k), Some(b)) = (version_key(&name), version_key(&best)) {
                if k > b {
                    best = name;
                }
            }
        }
    }
    format!("claude-cli/{best} (external, cli)")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_header_is_encoded_and_skipped_for_the_real_api() {
        assert_eq!(cwd_header("/a b/è", "http://127.0.0.1:1").unwrap(), "%2Fa%20b%2F%C3%A8");
        assert!(cwd_header("/a", DEFAULT_BASE_URL).is_none());
        assert!(cwd_header("", "http://x").is_none());
    }

    #[test]
    fn versions_compare_numerically() {
        assert!(version_key("2.1.300") > version_key("2.1.280"));
        assert!(version_key("2.1.x").is_none());
    }
}
