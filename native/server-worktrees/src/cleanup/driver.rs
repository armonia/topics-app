//! Parity entry points: `None` when the name is not this module's.

use std::path::Path;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::*;

fn read<T: DeserializeOwned>(args: &Value) -> Result<T, Value> {
    serde_json::from_value(args.clone()).map_err(|error| json!({ "badArgs": error.to_string() }))
}

pub fn call(name: &str, args: &Value) -> Option<Value> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    Some(match name {
        "decideWorktreeReap" => read::<ReapInput>(args).map_or_else(|e| e, |input| json!(decide_worktree_reap(&input))),
        "decidePostLandReap" => read::<PostLandInput>(args).map_or_else(|e| e, |input| json!(decide_post_land_reap(&input))),
        "decideGhostRow" => {
            let status = read::<Option<TaskStatus>>(&args["taskStatus"]).unwrap_or_default();
            json!(decide_ghost_row(status, args["taskArchived"] == true, args["deliveryLanded"].as_bool()))
        }
        "normalizeKeepReason" => json!(normalize_keep_reason(text("reason"))),
        "isWorktreeJunk" => json!(is_worktree_junk(text("path"))),
        "realDirtPaths" => json!(real_dirt_paths(text("porcelain"))),
        "commitWorktreeResidue" => json!(commit_worktree_residue(Path::new(text("path")))),
        _ => return None,
    })
}
