//! One JSON case per line in, one JSON result per line out: the intake of
//! `POST /api/chat` over a fake world. For the parity test; not a server.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use topics_server_chat_api::intake::{self, fake::FakePort, Answer, ChatRequest, IntakeState, Outcome};

fn answer_json(answer: &Answer) -> Value {
    match answer {
        Answer::Json { status, body } => json!({ "status": status, "body": body }),
        Answer::Sse { body } => json!({ "status": 200, "sse": body }),
        Answer::Thrown(_) => json!({ "thrown": true }),
    }
}

async fn run(case: Value) -> Value {
    let port = FakePort::new(case["world"].clone());
    if case["op"] == "steer" {
        return json!({ "answer": answer_json(&intake::steer_status(&port, case["sessionKey"].as_str(), case["id"].as_str())) });
    }
    let state = IntakeState::default();
    let request = ChatRequest {
        body: case["body"].as_str().and_then(|b| serde_json::from_str(b).ok()),
        idempotency_header: case["idempotencyHeader"].as_str().map(str::to_string),
        ..ChatRequest::default()
    };
    let answer = match intake::intake(&port, &state, request) {
        Outcome::Answer(answer) | Outcome::Queued { answer, .. } => Some(answer),
        // The driver's port has no machine ceiling.
        Outcome::WaitPlace { .. } => None,
        Outcome::Proceed(mut turn) => {
            intake::take_turn_checkpoint(&port, &turn).await;
            match intake::resolve_turn_provider(&port, &mut turn) {
                Some(answer) => Some(answer),
                None => {
                    intake::finish_scope(&mut turn);
                    if turn.use_ws {
                        None
                    } else {
                        let messages = json!([]);
                        Some(match intake::run_http_fallback(&port, &turn, &messages).await {
                            Ok(answer) => answer,
                            Err(fail) => fail.answer(),
                        })
                    }
                }
            }
        }
    };
    json!({ "answer": answer.as_ref().map(answer_json), "effects": port.recorded() })
}

fn main() {
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_time().build() {
        Ok(runtime) => runtime,
        Err(error) => return eprintln!("{error}"),
    };
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let case = serde_json::from_str(&line).unwrap_or(Value::Null);
        let result = runtime.block_on(run(case));
        let mut out = stdout.lock();
        let _ = writeln!(out, "{}", topics_server_core::js::stringify(&result));
        let _ = out.flush();
    }
}
