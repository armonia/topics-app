//! Parity entry points: `None` when the name is not this module's.

use std::path::Path;

use serde_json::{json, Value};

use super::*;

pub fn call(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    Some(match name {
        "guardBranchDelete" => json!(guard_branch_delete(Path::new(text("repoPath")), text("branch"), args["baseRef"].as_str())),
        "custodyRefName" => json!(custody_ref_name(text("branch"), args["seconds"].as_i64().unwrap_or(0))),
        "worktreeHasUncommitted" => {
            let repo = args["repoPath"].as_str();
            let fallback = repo.map(|repo| (Path::new(repo), text("branch")));
            json!(worktree_has_uncommitted(Path::new(text("absPath")), fallback))
        }
        _ => return None,
    })
}
