mod board;
mod window;

pub use board::global_board_snapshot;
pub use window::*;

use serde_json::Value;

/// One operation of the parity driver (`src/bin/driver.rs`).
pub fn drive(op: &str, _args: &Value) -> Result<Value, String> {
    Err(format!("unknown op {op}"))
}
