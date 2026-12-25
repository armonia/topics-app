//! Differential runner: `{world, requests}` as JSON on stdin, one verdict per
//! request on stdout. Driven by `scripts/rust-port/gate-diff.ts`.

#[path = "../tests/support/mod.rs"]
mod support;

use serde_json::Value;
use std::io::Read;

fn main() {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input).unwrap();
    let input: Value = serde_json::from_str(&input).unwrap();
    let file = std::env::temp_dir().join(format!("topics-gate-diff-{}.db", std::process::id()));
    let db = support::open_world(&input["world"], &file);
    let answers: Vec<Value> = input["requests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| support::verdict(&db, &input["world"], r.as_object().unwrap()))
        .collect();
    println!("{}", Value::Array(answers));
    let _ = std::fs::remove_file(&file);
}
