//! Parity entry points: `None` when the name is not this module's.

use serde_json::{json, Value};

use super::*;

pub fn call(name: &str, args: &Value) -> Option<Value> {
    Some(match name {
        "isValidWorktreeName" => json!(is_valid_worktree_name(args["name"].as_str().unwrap_or_default())),
        "clampInto" => {
            let bounds = Bounds { min: args["min"].as_i64().unwrap_or(0), max: args["max"].as_i64().unwrap_or(0), default: args["fallback"].as_i64().unwrap_or(0) };
            json!(clamp_into(args["n"].as_f64(), bounds))
        }
        _ => return None,
    })
}
