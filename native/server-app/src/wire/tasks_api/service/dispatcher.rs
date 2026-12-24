//! `services/task-dispatcher.ts` is not translated: nothing here launches,
//! resumes or parks an agent. `host_has("dispatcher")` answers `false`, so the
//! routes do what Bun does without a dispatcher and call none of these; each
//! still says so if it is reached.

use serde_json::Value;
use topics_server_tasks_api::Answer;

use super::super::not_wired;

pub(super) fn call(name: &str, args: &[Value]) -> Option<Answer> {
    let method = name.strip_prefix("dispatcher_")?;
    let card = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or("?");
    Some(match method {
        // Fire-and-forget: the card is already written, only nobody will run it.
        "on_enter_todo" => {
            eprintln!("[tasks] not wired: server-dispatcher::on_enter_todo (card {} is queued, nothing will launch it)", card(1));
            Ok(Value::Null)
        }
        "on_leave_todo" | "on_blocker_done" => {
            eprintln!("[tasks] not wired: server-dispatcher::{method} (card {})", card(0));
            Ok(Value::Null)
        }
        // `dispatcher?.x?.() ?? null`: Bun's own answer without a dispatcher.
        "dispatch_work" | "memory_queue_snapshot" | "night_status" | "admission_holds" | "start_anyway" => {
            eprintln!("[tasks] not wired: server-dispatcher::{method}");
            Ok(Value::Null)
        }
        _ => Err(not_wired(&format!("server-dispatcher::{method}"))),
    })
}
