//! An origin that refuses every push (archived, or no write access) is told apart
//! once and remembered in the repository itself, so no round knocks again.

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

const KEY: &str = "topics.readOnlyOrigin";
/// After this long one push is tried again: a repository can be unarchived, and a
/// denied permission mended. Longer would hold every delivery after the mend.
const RETRY_AFTER_S: u64 = 60 * 60;

/// What a person is told in place of git's transcript.
pub const READ_ONLY_REASON: &str = "origin è in sola lettura (repository archiviato o senza permesso di scrittura): non riprovo"; // allow-italian: reason a person reads

/// Is this push output a refusal no retry will change? A protected branch or a
/// hook is not one: other branches still go through.
pub fn is_read_only_refusal(output: &str) -> bool {
    let text = output.to_ascii_lowercase();
    ["repository was archived", "requested url returned error: 403"].iter().any(|s| text.contains(s))
        || (text.contains("permission to ") && text.contains(" denied to "))
}

fn git(repo: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).current_dir(repo).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// When the refusal was last heard from the origin this repository has now.
fn heard_at(repo: &Path) -> Option<u64> {
    let mark = git(repo, &["config", "--get", KEY])?;
    let (at, url) = mark.split_once(' ')?;
    (git(repo, &["remote", "get-url", "origin"])? == url).then(|| at.parse().ok())?
}

/// Is a push to this repository's origin known to be refused?
pub fn is_read_only(repo: &Path) -> bool {
    heard_at(repo).is_some_and(|at| now().saturating_sub(at) < RETRY_AFTER_S)
}

/// Remembers a push that failed for good. `true` when `output` is such a refusal.
/// The log says it the first time only.
pub fn note_refusal(repo: &Path, output: &str) -> bool {
    if !is_read_only_refusal(output) {
        return false;
    }
    let known = heard_at(repo).is_some();
    let Some(url) = git(repo, &["remote", "get-url", "origin"]) else { return true };
    if git(repo, &["config", KEY, &format!("{} {url}", now())]).is_some() && !known {
        eprintln!("[git] {}: origin {url} is read only, no more pushes to it (`git config --unset {KEY}` to try now)", repo.display());
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_refusal_for_good_counts() {
        assert!(is_read_only_refusal("remote: This repository was archived so it is read-only."));
        assert!(is_read_only_refusal("remote: Permission to a/b.git denied to c."));
        assert!(!is_read_only_refusal("! [remote rejected] main -> main (protected branch hook declined)"));
        assert!(!is_read_only_refusal("fatal: unable to access: Could not resolve host: github.com"));
    }
}
