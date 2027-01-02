//! `tasks-other-board.ts`: the answer for a card this session's board does not
//! hold (KANBAN-OTHER-BOARD-CARD-01). The status stays 404, the words say where
//! the card is; nothing of its content is returned and no write is opened.

use serde_json::json;

use crate::call::{field, flag, reply, str_of, task_not_found, Call, Routed};

/// `reference` is a full or short id the session's own board did not match.
pub(crate) fn answer_missing_card(call: &mut Call, reference: &str) -> Routed {
    let found = call.ports.resolve_task_id_ref(json!(reference), json!(null))?;
    if let Some(conflict) = found.get("conflict") {
        return Ok(Some(reply(conflict, 409)));
    }
    let Some(task) = call.task(&field(&found, "id"), None)? else { return task_not_found() };
    let board = field(&task, "projectId");
    let named = call.ports.project_name_of_board(json!(board))?;
    let name = named.as_str().filter(|n| !n.is_empty()).unwrap_or_else(|| without_hash(&board));
    let archived = if flag(&task, "archived") == Some(true) { ", archived" } else { "" };
    let error = format!(
        "card {} is not on this project's board: it exists in project «{name}», status {}{archived}. From this session you can neither read its thread nor change it",
        str_of(&task, "id").unwrap_or_default(),
        str_of(&task, "status").unwrap_or_default(),
    );
    Ok(Some(reply(&json!({ "error": error, "code": "other_project" }), 404)))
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
        let reply = answer_missing_card(&mut Call::new(&api, &request), "abc").unwrap().unwrap();
        (reply.status, String::from_utf8(reply.body).unwrap())
    }

    /// @covers KANBAN-OTHER-BOARD-CARD-01
    #[test]
    fn a_card_of_another_board_names_its_project_and_status_and_nothing_else() {
        let card = json!({ "task": { "id": "abc-1", "projectId": "alpha-1a2b3c", "status": "done", "archived": true, "text": "secret" } });
        let (status, body) = answer(card.clone(), json!("Alpha"));
        assert_eq!(status, 404);
        assert!(body.contains("it exists in project «Alpha», status done, archived."), "{body}");
        assert!(body.contains(r#""code":"other_project""#) && !body.contains("secret"));
        // No store project for the folder: the board id without its hash.
        assert!(answer(card, Value::Null).1.contains("project «alpha»"));
    }

    #[test]
    fn a_card_nobody_has_stays_not_found() {
        assert_eq!(answer(Value::Null, Value::Null), (404, r#"{"error":"task not found","code":"not_found"}"#.into()));
    }
}
