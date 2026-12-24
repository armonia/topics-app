//! The token the hook scripts authenticate with (`routes/claude-hooks.ts`,
//! `resolveHookToken`). It lives under Topics' own home, never under `~/.claude`.

use std::fs;
use std::path::{Path, PathBuf};

pub fn hook_token_path(topics_home: &Path) -> PathBuf {
    topics_home.join("claude-hooks").join("hook-token")
}

/// Written by a previous version: read for adoption, never written.
pub fn legacy_hook_token_paths(claude_dir: &Path) -> [PathBuf; 2] {
    [claude_dir.join("topics-app").join("hook-token"), claude_dir.join("topics-hook-token")]
}

fn read_token(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let token = text.trim();
    ((32..=128).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_hexdigit())).then(|| token.to_owned())
}

fn persist(path: &Path, token: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(path)?, token.as_bytes())?;
    #[cfg(unix)]
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    Ok(())
}

/// Our own file wins; else a legacy value is adopted; else a new one is made.
/// A token that cannot be persisted lasts for this boot.
pub fn resolve_hook_token(own: &Path, legacy: &[PathBuf]) -> String {
    if let Some(token) = read_token(own) {
        return token;
    }
    let token = legacy.iter().find_map(|p| read_token(p)).unwrap_or_else(|| {
        format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
    });
    if let Err(error) = persist(own, &token) {
        eprintln!("[claude-hooks] Failed to persist hook token {error}");
    }
    token
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_legacy_token_is_adopted_and_then_the_own_file_wins() {
        let dir = std::env::temp_dir().join(format!("hook-token-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let own = hook_token_path(&dir);
        let legacy = legacy_hook_token_paths(&dir.join("claude"));
        fs::create_dir_all(dir.join("claude")).unwrap();
        let old = "a".repeat(64);
        fs::write(&legacy[1], format!("{old}\n")).unwrap();
        assert_eq!(resolve_hook_token(&own, &legacy), old);
        fs::write(&legacy[1], "b".repeat(64)).unwrap();
        assert_eq!(resolve_hook_token(&own, &legacy), old);
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&own).unwrap().permissions()) & 0o777, 0o600);
        fs::write(&own, "not a token").unwrap();
        fs::remove_file(&legacy[1]).unwrap();
        let fresh = resolve_hook_token(&own, &legacy);
        assert!(fresh.len() == 64 && fresh.bytes().all(|b| b.is_ascii_hexdigit()));
        let _ = fs::remove_dir_all(&dir);
    }
}
