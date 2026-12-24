//! Does the worktree of a chat touch interface files? Decides whether a preview
//! starts by itself at the end of a turn.

use std::sync::LazyLock;

use regex::Regex;

use super::text::js_trim;
use crate::ports::preview::GitOut;

// `(?i-u:…)`: without the `u` flag JavaScript folds ASCII letters only.
static INTERFACE_EXT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u:\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html|htm)$)").expect("a literal"));
static INTERFACE_DIR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u:(^|/)(client|frontend|web|ui|public|static|landing)/(src/)?)").expect("a literal"));
static INTERFACE_DIR_EXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u:\.(ts|js|json|svg|png|jpe?g|webp)$)").expect("a literal"));
static NOT_INTERFACE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u:(^|/)(tests?|__tests__|e2e|docs?|node_modules)/|\.(test|spec)\.[a-z]+$|\.md$)").expect("a literal")
});

/// A part of a user interface, rather than server code, tests or docs.
pub fn is_interface_file(path: &str) -> bool {
    let path = js_trim(path).replace('\\', "/");
    if path.is_empty() || NOT_INTERFACE.is_match(&path) {
        return false;
    }
    INTERFACE_EXT.is_match(&path) || (INTERFACE_DIR.is_match(&path) && INTERFACE_DIR_EXT.is_match(&path))
}

/// Files changed against `main_ref`: committed, staged, unstaged and new.
pub async fn changed_files_of_worktree(git: &impl GitOut, cwd: &str, main_ref: &str) -> Vec<String> {
    let base = git.git_out(cwd, &["merge-base", main_ref, "HEAD"]).await;
    let base = match js_trim(&base) {
        "" => main_ref,
        base => base,
    };
    let (tracked, untracked) = (["diff", "--name-only", base], ["ls-files", "--others", "--exclude-standard"]);
    let (diff, fresh) = tokio::join!(git.git_out(cwd, &tracked), git.git_out(cwd, &untracked));
    format!("{diff}\n{fresh}").split('\n').map(js_trim).filter(|line| !line.is_empty()).map(str::to_owned).collect()
}

/// `main_ref`: `main` unless the host knows better.
pub async fn worktree_touches_interface(git: &impl GitOut, cwd: &str, main_ref: &str) -> bool {
    changed_files_of_worktree(git, cwd, main_ref).await.iter().any(|file| is_interface_file(file))
}
