use serde_json::Value;

/// `None`: not a function of this group.
pub fn call(_name: &str, _args: &[Value]) -> Option<Result<Value, String>> {
    None
}
