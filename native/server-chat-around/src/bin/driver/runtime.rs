use serde_json::Value;

pub fn call(name: &str, _args: &[Value]) -> Result<Value, String> {
    Err(format!("unknown function {name}"))
}
