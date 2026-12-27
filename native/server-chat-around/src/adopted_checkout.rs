//! The project an adopted session belongs to and the checkout its CLI works in
//! (`server/lib/adopted-checkout.ts`).

use std::path::Path;

use topics_server_core::paths;

use crate::pty_activity::{is_js_newline, is_js_space, js_trim};

pub trait CheckoutFs {
    /// File contents, `None` when absent, unreadable or not a file.
    fn read_file(&self, path: &str) -> Option<String>;
    fn is_dir(&self, path: &str) -> bool;
}

#[derive(Debug, Clone, PartialEq)]
pub struct AdoptedCheckout {
    pub project_dir: String,
    pub worktree_dir: Option<String>,
    pub worktree_name: Option<String>,
}

/// `/^gitdir:\s*(.+?)\s*$/m`, the first capture.
fn gitdir_of(text: &str) -> Option<&str> {
    let starts = std::iter::once(0).chain(text.char_indices().filter(|(_, c)| is_js_newline(*c)).map(|(i, c)| i + c.len_utf8()));
    for start in starts {
        let Some(after) = text.get(start..).and_then(|t| t.strip_prefix("gitdir:")) else { continue };
        let value = after.trim_start_matches(is_js_space);
        if value.is_empty() {
            // `\s*` gives back a blank for `.+?` to take.
            match after.char_indices().rev().find(|(_, c)| !is_js_newline(*c)) {
                Some((at, c)) => return Some(&after[at..at + c.len_utf8()]),
                None => continue,
            }
        }
        let line = value.split(is_js_newline).next().unwrap_or_default();
        return Some(line.trim_end_matches(is_js_space));
    }
    None
}

/// Only the top of a linked worktree (`<cwd>/.git` is a file) is recognised.
pub fn resolve_adopted_checkout(cwd: &str, fs: &dyn CheckoutFs) -> AdoptedCheckout {
    let plain = AdoptedCheckout { project_dir: cwd.to_string(), worktree_dir: None, worktree_name: None };
    let at = |base: &str, tail: &str| paths::text(&paths::resolve(Path::new(base).join(tail)));
    let Some(dot_git) = fs.read_file(&at(cwd, ".git")) else { return plain };
    let Some(gitdir) = gitdir_of(&dot_git) else { return plain };
    let admin = at(cwd, gitdir);
    let Some(common_file) = fs.read_file(&at(&admin, "commondir")) else { return plain };
    let common = js_trim(&common_file);
    if common.is_empty() {
        return plain;
    }
    let shared_git = at(&admin, common);
    let project_dir = Path::new(&shared_git).parent().map(paths::text).unwrap_or_else(|| shared_git.clone());
    if !fs.is_dir(&project_dir) || project_dir == cwd {
        return plain;
    }
    let name = admin.rsplit('/').next().filter(|n| !n.is_empty()).map(str::to_string);
    AdoptedCheckout { project_dir, worktree_dir: Some(cwd.to_string()), worktree_name: name }
}
