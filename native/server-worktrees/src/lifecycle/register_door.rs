//! `server/boot/worktree-register-wiring.ts`: what the registration of a worktree
//! made elsewhere asks of this crate. The decisions are in `worktree-register.ts`,
//! of another slice.

use std::path::{Path, PathBuf};

use topics_server_files::paths;

use super::WorktreeManager;
use crate::api::git;
use crate::ports::KnownProject;

impl WorktreeManager {
    /// The current root, and the default one when it is another.
    pub fn registration_roots(&self) -> Vec<PathBuf> {
        let mut roots = vec![paths::resolve(self.ports.root()), self.ports.default_root()];
        roots.dedup_by(|b, a| paths::resolve(b) == *a);
        roots
    }

    pub fn registration_project(&self, path: &Path) -> Option<KnownProject> {
        let of_row = |at: &str| self.store.get_by_abs_path(at).ok().flatten().map(|row| row.project_id);
        self.ports.canonical_project(path, &of_row)
    }

    /// By slug or by id.
    pub fn project_by_ref(&self, reference: &str) -> Option<KnownProject> {
        self.ports.projects().into_iter().find(|p| p.slug == reference || p.id == reference)
    }
}

/// The branch a checkout is on; `None` when detached or unknown.
pub fn head_branch(path: &Path) -> Option<String> {
    let out = git(path, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let name = out.stdout.trim();
    (out.ok() && !name.is_empty() && name != "HEAD").then(|| name.to_owned())
}
