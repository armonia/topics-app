//! The answer for a card this session's board does not hold
//! (KANBAN-OTHER-BOARD-CARD-01): it is read whole, with the project it belongs
//! to. Only the read comes here, every write keeps the session's own board.

use serde_json::json;

use crate::call::{field, ok, reply, task_not_found, Call, Routed};

/// `reference` is a full or short id the session's own board did not match.
pub(crate) fn read_from_another_board(call: &mut Call, reference: &str) -> Routed {
    let found = call.ports.resolve_task_id_ref(json!(reference), json!(null))?;
    if let Some(conflict) = found.get("conflict") {
        return Ok(Some(reply(conflict, 409)));
    }
    let Some(mut got) = call.get(&field(&found, "id"), None)?.filter(|got| !got["task"].is_null()) else { return task_not_found() };
    let board = field(&got["task"], "projectId");
    let named = call.ports.project_name_of_board(json!(board))?;
    got["otherProject"] = json!(named.as_str().filter(|n| !n.is_empty()).unwrap_or_else(|| without_hash(&board)));
    ok(got)
}

/// `boardId.replace(/-[a-z0-9]{5,7}$/, "")`.
fn without_hash(board: &str) -> &str {
    match board.rsplit_once('-') {
        Some((name, hash)) if (5..=7).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) => name,
        _ => board,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::{json, Value};
    use topics_server_core::Db;

    use super::*;
    use crate::api::{Request, TasksApi};
    use crate::ports::{Answer, Forward};

    fn answer(card: Value, name: Value) -> (u16, String) {
        let call = move |port: &str, args: Vec<Value>| -> Answer {
            Ok(match port {
                "resolve_task_id_ref" => json!({ "id": args[0] }),
                "svc_get" => card.clone(),
                "project_name_of_board" => name.clone(),
                _ => Value::Null,
            })
        };
        let api = TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }));
        let request = Request::default();
        let reply = read_from_another_board(&mut Call::new(&api, &request), "abc").unwrap().unwrap();
        (reply.status, String::from_utf8(reply.body).unwrap())
    }

    /// @covers KANBAN-OTHER-BOARD-CARD-01
    #[test]
    fn a_card_of_another_board_is_read_whole_with_the_name_of_its_project() {
        let card = json!({ "task": { "id": "abc-1", "projectId": "alpha-1a2b3c", "status": "done", "text": "Header" }, "comments": [{ "content": "shipped" }] });
        let (status, body) = answer(card.clone(), json!("Alpha"));
        let mut whole = card.clone();
        whole["otherProject"] = json!("Alpha");
        assert_eq!((status, serde_json::from_str::<Value>(&body).unwrap()), (200, whole));
        // No store project for the folder: the board id without its hash.
        assert!(answer(card, Value::Null).1.contains(r#""otherProject":"alpha""#));
    }

    #[test]
    fn a_card_nobody_has_stays_not_found() {
        assert_eq!(answer(Value::Null, Value::Null), (404, r#"{"error":"task not found","code":"not_found"}"#.into()));
    }
}
