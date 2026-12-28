//! `repoIdentity` of `git-identity.ts`. The fallback identity of a commit is
//! `topics_server_files::exec::identity_env`.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::api::git;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RepoIdentity {
    pub name: String,
    pub email: String,
}

/// Who signs the commits of this checkout, with no stand-in: `None` must stop the
/// dispatch to another machine, whose commits the land would refuse.
pub fn repo_identity(cwd: &Path) -> Option<RepoIdentity> {
    let value = |key: &str| {
        let out = git(cwd, &["config", key]);
        if out.ok() { out.stdout.trim().to_owned() } else { String::new() }
    };
    let found = RepoIdentity { name: value("user.name"), email: value("user.email") };
    (!found.name.is_empty() || !found.email.is_empty()).then_some(found)
}
