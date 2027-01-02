//! A card this session's board does not hold (KANBAN-OTHER-BOARD-CARD-01): it is
//! read whole, with the project it belongs to. Writing on it is refused, except
//! for the chat that created it: that one comments on it and starts it.

use serde_json::{json, Value};

use crate::api::Reply;
use crate::call::{field, not_found, ok, reply, str_of, task_not_found, Call, Routed};
use crate::guards::Session;
use crate::ports::PortError;

/// A card on a board that is not the session's.
struct Far {
    id: String,
    board: String,
    /// The chat that speaks, proven by its token, is the one that created it.
    mine: bool,
}

fn far(call: &Call, session: &Session, reference: &str) -> Option<Far> {
    let asked = reference.to_string();
    let (id, board, creator) = call
        .ports
        .db()
        .read_blocking(move |db| {
            let rows = |filter: &str| -> topics_server_core::rusqlite::Result<Vec<(String, String, Option<String>)>> {
                let mut read = db.prepare(&format!("SELECT id, project_id, created_by_topic_id FROM tasks WHERE {filter} LIMIT 2"))?;
                let found = read.query_map([&asked], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
                found.collect()
            };
            let mut found = rows("id = ?1")?;
            if found.is_empty() && asked.len() >= 8 {
                found = rows("substr(id, 1, length(?1)) = ?1")?;
            }
            Ok((found.len() == 1).then(|| found.remove(0)))
        })
        .ok()
        .flatten()?;
    let mine = session.topic_id.as_ref().is_some_and(|topic| !topic.is_empty() && creator.as_ref() == Some(topic));
    (board != session.project_id).then_some(Far { id, board, mine })
}

fn project_name(call: &Call, board: &str) -> Result<String, PortError> {
    let named = call.ports.project_name_of_board(json!(board))?;
    Ok(named.as_str().filter(|n| !n.is_empty()).unwrap_or_else(|| without_hash(board)).to_string())
}

/// Before a write on `reference`: the session is put on the board of a card it
/// created, and the full id is answered; anybody else's card is refused with the
/// project it is on. `None`: the card is on the session's board, or nowhere.
pub(crate) fn open_to_its_creator(call: &Call, session: &mut Session, reference: &str) -> Result<Result<Option<String>, Reply>, PortError> {
    let Some(card) = far(call, session, reference) else { return Ok(Ok(None)) };
    if !card.mine {
        let name = project_name(call, &card.board)?;
        let refusal = not_found(&format!("this card is on the board of «{name}», another project, and this chat did not create it: from here you can read it, not change it or comment on it"))?;
        return Ok(refusal.map_or(Ok(None), Err));
    }
    session.project_id = card.board;
    Ok(Ok(Some(card.id)))
}

/// The one change a creator makes from another board: backlog to todo.
pub(crate) fn only_the_start(call: &Call, card: &Value, patch: &Value) -> Result<Option<Reply>, PortError> {
    let status = str_of(card, "status").unwrap_or("");
    if status == "backlog" && *patch == json!({ "status": "todo" }) {
        return Ok(None);
    }
    let name = project_name(call, &field(card, "projectId"))?;
    Ok(Some(reply(
        &json!({
            "error": format!("this card is on the board of «{name}», another project. You created it: from here you can comment on it and move it from backlog to todo, nothing else. It is in {status} and nothing was changed."),
            "code": "other_board",
        }),
        403,
    )))
}

/// The new card, with the project it was born on when it is not the chat's. It
/// never fails: the card is already there, and an error would have it made twice.
pub(crate) fn say_where_it_was_born(call: &Call, mut task: Value, session_board: &str) -> Value {
    let board = field(&task, "projectId");
    if !board.is_empty() && board != session_board {
        task["otherProject"] = json!(project_name(call, &board).unwrap_or_else(|_| without_hash(&board).to_string()));
    }
    task
}

/// `reference` is a full or short id the session's own board did not match.
pub(crate) fn read_from_another_board(call: &mut Call, session: &Session, reference: &str) -> Routed {
    let found = call.ports.resolve_task_id_ref(json!(reference), json!(null))?;
    if let Some(conflict) = found.get("conflict") {
        return Ok(Some(reply(conflict, 409)));
    }
    let Some(mut got) = call.get(&field(&found, "id"), None)?.filter(|got| !got["task"].is_null()) else { return task_not_found() };
    let board = field(&got["task"], "projectId");
    got["otherProject"] = json!(project_name(call, &board)?);
    if far(call, session, &field(&got["task"], "id")).is_some_and(|card| card.mine) {
        got["createdHere"] = json!(true);
    }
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
        let session = Session { project_id: "beta-1a2b3c".into(), actor: "agent".into(), topic_id: None };
        let reply = read_from_another_board(&mut Call::new(&api, &request), &session, "abc").unwrap().unwrap();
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
