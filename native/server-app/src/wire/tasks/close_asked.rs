//! A chat archived with a question on screen: the turn ends, the question stays
//! (`server/lib/close-asked-turn.ts`).

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_chat::resume::question_outlives_asker::{open_questions_on_rows, AskRow};
use topics_server_chat_around::ask_answer_routing::recent_active_rows;
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_tasks::side::runs::ask_routing::RoutedAsks;

use super::Board;
use crate::wire::chat::route;
use crate::wire::chat_api::turn::Columns;
use crate::App;

/// `recentActiveRows` looks this far back.
const RECENT_ROWS: usize = 20;

/// The turn of an archived chat parked on a question is stopped through the abort
/// route, which keeps the question on its row: an answer then reaches the model
/// as the next message. Only releasing the wait handed the model an error and let
/// it go on without the person.
///
/// Called inside the write that archives, so the stop runs on its own.
pub(crate) fn close_asked_session(app: &Arc<App>, session_key: &str, reason: &str) {
    let Some(bridge) = app.services.find::<AskUserBridge>() else { return };
    let runtime = app.services.find::<Board>().and_then(|board| board.runtime());
    let Some(runtime) = runtime.filter(|_| bridge.has_pending_ask(session_key)) else {
        return bridge.cancel_ask(session_key, Some(reason));
    };
    // Before the stop: a reply written on the card meanwhile must not go into a closing turn.
    if let Some(asks) = app.services.find::<RoutedAsks>() {
        asks.release(session_key);
    }
    let (app, session_key, reason) = (app.clone(), session_key.to_string(), reason.to_string());
    runtime.spawn(async move {
        let stop = json!({ "sessionKey": session_key, "cause": "superseded", "keepQuestions": true });
        match route::post(&app, "/api/chat/abort", stop.to_string()).await {
            Ok(response) if response.status().is_success() => {}
            Ok(response) => eprintln!("[archive] could not stop the turn asking on {session_key}: HTTP {}", response.status()),
            Err(error) => eprintln!("[archive] could not stop the turn asking on {session_key}: {error}"),
        }
        if !bridge.has_pending_ask(&session_key) {
            return;
        }
        // Still open: no stream to stop (a turn no route follows). The row is marked,
        // so the answer goes as a message, and the wait is released.
        if let Err(error) = leave_questions(&app, &session_key).await {
            eprintln!("[archive] the open question of {session_key} was not marked: {error}");
        }
        bridge.cancel_ask(&session_key, Some(&reason));
    });
}

/// Marks the questions open on the last rows of a chat as left by their asker.
async fn leave_questions(app: &App, session_key: &str) -> Result<(), String> {
    let prompt = app.services.find::<PromptService>().ok_or("not wired: server-prompt::PromptService")?;
    let session = session_key.to_string();
    let marked = app.ctx.db.write(move |db| {
        let mark = || -> Result<(), String> {
            let thread = prompt.thread(db);
            let skeleton = thread.load_thread_skeleton(&session, false).map_err(|e| e.to_string())?;
            let ids: Vec<String> = skeleton.iter().filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string)).collect();
            let rows = recent_active_rows(db, &Columns, &ids, RECENT_ROWS).map_err(|e| e.to_string())?;
            let rows: Vec<AskRow> = rows.into_iter().map(|r| AskRow { id: r.id.unwrap_or_default(), tool_calls: r.tool_calls, blocks: r.blocks }).collect();
            let gone = Map::from_iter([("askerGone".to_string(), Value::from(true))]);
            for (row, call) in open_questions_on_rows(&rows) {
                let Some(id) = call["id"].as_str() else { continue };
                thread.update_tool_call_fields(&session, id, &gone, Some(&row)).map_err(|e| e.to_string())?;
            }
            Ok(())
        };
        Ok(mark())
    });
    marked.await.map_err(|e| e.to_string())?
}
