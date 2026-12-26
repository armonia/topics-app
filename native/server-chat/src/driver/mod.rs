mod checks;
mod external;
mod resume;
mod turn;

use serde_json::Value;

/// Runs one parity operation, as `parity/driver.ts` asks for it.
pub fn dispatch(op: &str, args: &Value) -> Result<Value, String> {
    let groups = [checks::dispatch, external::dispatch, resume::dispatch, turn::dispatch];
    groups.iter().find_map(|group| group(op, args)).unwrap_or_else(|| Err(format!("unknown operation {op}")))
}
