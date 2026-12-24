//! Runs the topics code on the inputs of `topics.parity.test.ts`: one JSON
//! case per line in, one JSON result per line out. Not a server.

use std::io::{BufRead, Write};

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_chat_api::topics::{self, fake::Fake, projects, ui_state, Body, Request};

fn text<'a>(case: &'a Value, key: &str) -> &'a str {
    case[key].as_str().unwrap_or_default()
}

fn run(case: &Value) -> rusqlite::Result<Value> {
    let db = Connection::open_in_memory()?;
    for statement in case["sql"].as_array().into_iter().flatten() {
        db.execute_batch(statement.as_str().unwrap_or_default())?;
    }
    let fake = Fake::new(case["state"].clone());
    let mut value = case["value"].clone();
    Ok(match text(case, "op") {
        "route" => {
            let asked = &case["request"];
            let pairs = |key: &str| {
                asked[key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|p| (p[0].as_str().unwrap_or_default().to_string(), p[1].as_str().unwrap_or_default().to_string()))
                    .collect()
            };
            let req = Request {
                method: text(asked, "method").into(),
                path: text(asked, "path").into(),
                query: pairs("query"),
                headers: pairs("headers"),
                body: text(asked, "body").into(),
            };
            let answer = topics::dispatch(&fake, &db, &req)?.map(|a| {
                let body = match a.body {
                    Body::Json(v) => v,
                    Body::Raw { bytes, .. } => json!(String::from_utf8_lossy(&bytes)),
                };
                json!({ "status": a.status, "body": body })
            });
            json!({ "answer": answer, "effects": fake.effects() })
        }
        "uiPurge" => {
            let changed = ui_state::remove_topic_from_ui_state_value(&mut value, text(case, "topicId"), case["now"].as_i64().unwrap_or(0));
            json!({ "changed": changed, "value": value })
        }
        "uiRetract" => {
            let changed = ui_state::retract_topic_tombstone_from_ui_state_value(&mut value, text(case, "topicId"));
            json!({ "changed": changed, "value": value })
        }
        "uiUnpin" => {
            let changed = ui_state::remove_project_pin_from_ui_state_value(&mut value, text(case, "topicId"));
            json!({ "changed": changed, "value": value })
        }
        "lastModel" => json!({ "model": projects::last_transcript_model(text(case, "text")) }),
        "workspace" => json!({ "projects": projects::workspace_projects(std::path::Path::new(text(case, "dir"))) }),
        "resolveRef" => json!({ "dir": projects::resolve_project_ref(&fake, &db, text(case, "ref"), case["trust"] == true)? }),
        "register" => {
            let outcome = projects::register_adopted_worktree(
                &fake,
                text(case, "projectDir"),
                text(case, "absPath"),
                case["adminName"].as_str(),
                case["branch"].as_str(),
            );
            let result = match outcome {
                Ok(id) => json!({ "id": id }),
                Err(error) => json!({ "error": error }),
            };
            json!({ "result": result, "effects": fake.effects() })
        }
        other => json!({ "unknownOp": other }),
    })
}

fn main() -> std::io::Result<()> {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let case: Value = serde_json::from_str(&line?).unwrap_or(Value::Null);
        let result = run(&case).unwrap_or_else(|e| json!({ "sqlError": e.to_string() }));
        writeln!(out, "{}", topics_server_core::js::stringify(&result))?;
        out.flush()?;
    }
    Ok(())
}
