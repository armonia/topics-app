//! `tests/gate-table/table.json`, recorded from the Bun server's gate, answered
//! by this one. The two must agree on every row.

mod support;

use serde_json::{json, Value};

/// @covers AUTH-01, AUTHGATE-01, GUEST-01, GUEST-01b, GUEST-02, GUEST-03, GUEST-09, GUEST-10, ORG-02
#[test]
fn answers_the_truth_table_as_the_bun_gate_does() {
    let table: Value = serde_json::from_str(
        &std::fs::read_to_string(support::table_dir().join("table.json")).unwrap(),
    )
    .unwrap();
    let file = std::env::temp_dir().join(format!("topics-gate-table-{}.db", std::process::id()));
    let db = support::open_world(&table["world"], &file);
    let rows = table["cases"].as_array().unwrap();
    assert!(
        rows.len() > 3000,
        "the table is not all there: {} rows",
        rows.len()
    );

    let mut different = Vec::new();
    for row in rows {
        let mut request = row["c"]
            .as_str()
            .map(|c| table["callers"][c].as_object().expect("caller").clone())
            .unwrap_or_default();
        request.extend(row["q"].as_object().unwrap().clone());
        let mut expected = row["e"].as_object().unwrap().clone();
        if let Some(error) = expected.remove("error") {
            let code = expected["verdict"]
                .as_str()
                .unwrap()
                .split_once(' ')
                .unwrap()
                .1;
            let body = json!({ "error": error, "code": code }).to_string();
            expected.insert("body".into(), json!(body));
        }
        let got = support::verdict(&db, &table["world"], &request);
        if got != Value::Object(expected.clone()) {
            different.push(format!(
                "{}\n  bun  {}\n  rust {got}",
                row["n"],
                Value::Object(expected)
            ));
        }
    }
    let _ = std::fs::remove_file(&file);
    assert!(
        different.is_empty(),
        "{} of {} rows differ:\n{}",
        different.len(),
        rows.len(),
        different[..different.len().min(20)].join("\n")
    );
}
