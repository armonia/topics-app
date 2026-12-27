//! Which build this is: the commit CI compiled and the key of its sources
//! (`scripts/server-program-key.sh`). A release runs only the program of its own
//! key, so the program says it itself.

use serde_json::{json, Value};

fn stamped(value: Option<&'static str>) -> Option<&'static str> {
    value.filter(|v| !v.is_empty())
}

/// The commit this program was compiled from. `None` for a build made by hand.
pub fn commit() -> Option<&'static str> {
    stamped(option_env!("TOPICS_PROGRAM_COMMIT"))
}

/// The answer to `--program`.
pub fn identity() -> Value {
    json!({ "commit": commit(), "key": stamped(option_env!("TOPICS_PROGRAM_KEY")) })
}
