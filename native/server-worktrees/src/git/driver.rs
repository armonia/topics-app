//! Parity entry points: `None` when the name is not this module's.

use std::path::Path;

use serde_json::{json, Value};

use super::*;

pub fn call(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let path = Path::new(text("path"));
    Some(match name {
        "isConflicted" => json!(is_conflicted(text("status"))),
        "isOwnGitRoot" => json!(is_own_git_root(path, args["strict"] != false)),
        "worktreeRegistrationLost" => json!(worktree_registration_lost(path)),
        "worktreeHasNoGit" => json!(worktree_has_no_git(path)),
        "parsePorcelainZ" => json!(parse_porcelain_z(text("text"))),
        "scopeToPrefix" => json!(scope_to_prefix(&parse_porcelain_z(text("text")), text("prefix"))),
        "repoPrefixOf" => {
            let (prefix, repo_name) = repo_prefix_of(path, text("root"));
            json!({ "prefix": prefix, "repoName": repo_name })
        }
        "statusOfPrefix" => json!(status_of_prefix(&parse_porcelain_z(text("text")), text("prefix"))),
        "parseNumstatZ" => json!(parse_numstat_z(text("text"))),
        "gitRelativeDate" => json!(git_relative_date(args["then"].as_i64().unwrap_or(0), args["now"].as_i64().unwrap_or(0))),
        "batchEditUnifiedDiff" => json!(batch_edit_unified_diff(args["edits"].as_array().map_or(&[][..], Vec::as_slice))),
        _ => return None,
    })
}
