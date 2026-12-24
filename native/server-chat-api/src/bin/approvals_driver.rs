//! Talks to `approvals.parity.test.ts`: one scenario per line in, the answer and
//! the calls made to the ports out. Not a server.

use std::io::{BufRead, Write};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat_api::{approvals, ports, terminal};

#[path = "../approvals/scripted.rs"]
mod scripted;

use approvals::{permission, tool_response, Answer};
use scripted::Scripted;

fn answered(answer: Answer) -> Value {
    json!({ "status": answer.status, "body": answer.body })
}

async fn run(line: Value) -> Value {
    let fake = Scripted::new(&line["script"]);
    let input = &line["input"];
    let text = |key: &str| input[key].as_str().unwrap_or("").to_string();
    let request = ports::RequestInfo { method: text("method"), target: text("path"), ..Default::default() };
    let result = match line["op"].as_str().unwrap_or("") {
        "permission" => match permission::route(&fake, &request, &text("path"), &input["body"]).await {
            Ok(Some(answer)) => answered(answer),
            Ok(None) => Value::Null,
            Err(_) => json!("threw"),
        },
        "label" => json!(permission::permission_label(&text("toolName"), &input["input"])),
        "approvable" => answered(tool_response::approvable_cards(
            &fake,
            input["sessionKey"].as_str(),
            input["ids"].as_str(),
        )),
        "toolResponse" => {
            let answer = tool_response::tool_response(Arc::new(fake.clone()), &request, &input["body"]).await;
            if input["unclaimed"] == true {
                fake.unclaimed();
            }
            answered(answer)
        }
        "bridge" => {
            let handler = terminal::bridge_messages::BridgeMessages::default();
            for message in input["messages"].as_array().into_iter().flatten() {
                handler.handle(&fake, message);
            }
            Value::Null
        }
        "create" => match serde_json::from_value(input["request"].clone()) {
            Ok(request) => match terminal::session_create::create_session(Arc::new(fake.clone()), request).await {
                Ok(session) => json!({ "session": session }),
                Err(error) => json!({ "error": error }),
            },
            Err(error) => json!({ "badRequest": error.to_string() }),
        },
        "autoName" => {
            use terminal::session_create as s;
            match input["kind"].as_str() {
                Some("claude") => s::auto_name_claude_session(&fake, &text("id"), input["transcript"].as_str()),
                Some("codex") => s::auto_name_codex_session(&fake, &text("id")),
                _ => s::auto_name_opencode_session(&fake, &text("id")),
            }
            Value::Null
        }
        _ => json!("unknown op"),
    };
    json!({ "result": result, "calls": fake.calls() })
}

fn main() -> std::io::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build()?;
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let reply = match serde_json::from_str(&line?) {
            Ok(line) => runtime.block_on(run(line)),
            Err(error) => json!({ "result": error.to_string(), "calls": [] }),
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
