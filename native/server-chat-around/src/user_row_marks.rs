//! What marks a `user` row as something nobody typed (`server/lib/user-row-marks.ts`).
//! Reads `messages` and `resend_counts`, writes nothing.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use crate::ports::{decode_column, RowCodec};
use crate::steered_row::NOT_STEERED_ROW;

const SUBAGENT_STATUSES: [&str; 5] = ["completed", "failed", "stopped", "undelivered", "lost"];
const WAKE_KINDS: [&str; 3] = ["process-exit", "subagent-result", "dispatched-envelope"];

fn positive(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| *n > 0.0)
}

/// `Math.floor` kept as an integer when it fits one.
fn floored(n: f64) -> Value {
    let n = n.floor();
    if n.abs() < 9e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn subagent_cards(raw: &Value) -> Vec<Value> {
    raw.as_array()
        .into_iter()
        .flatten()
        .filter(|c| {
            c["agentId"].is_string()
                && c["name"].is_string()
                && c["turn"].is_number()
                && c["status"].as_str().is_some_and(|s| SUBAGENT_STATUSES.contains(&s))
                && c["text"].is_string()
        })
        .cloned()
        .collect()
}

fn without_wake(mark: &Value) -> Value {
    let mut mark = mark.clone();
    if mark["kind"].as_str().is_some_and(|k| WAKE_KINDS.contains(&k)) {
        if let Some(map) = mark.as_object_mut() {
            map.shift_remove("wake");
        }
    }
    mark
}

/// The blocks to write on the row, or `None` when the person really typed it.
/// `origin` is the body of `POST /api/chat` plus `repeats` (the marks of the row a
/// declared repeat sends again), and `route` and `cards` of its sender
/// (`server-shared`, `message_route`).
pub fn user_row_marks(origin: &Value) -> Option<Vec<Value>> {
    let mut blocks: Vec<Value> = Vec::new();
    if let Some(n) = positive(&origin["goalNudge"]) {
        blocks.push(json!({ "kind": "goal-nudge", "attempt": floored(n) }));
    }
    if let Some(n) = positive(&origin["hookNudge"]) {
        let mut mark = json!({ "kind": "hook-nudge", "attempt": floored(n) });
        let by = &origin["hookAsker"];
        if let Some(hook) = filled(&by["hook"]) {
            mark["hook"] = hook.chars().take(80).collect::<String>().into();
        }
        if by["endOfWork"] == true {
            mark["endOfWork"] = true.into();
        }
        blocks.push(mark);
    }
    if positive(&origin["toolBudgetResume"]).is_some() {
        blocks.push(json!({ "kind": "tool-budget-resume" }));
    }
    let routed = |mut mark: Value| {
        if origin["route"].is_object() {
            mark["route"] = origin["route"].clone();
        }
        mark
    };
    if origin["dispatched"] == true {
        let ids: Vec<&str> = origin["commentIds"].as_array().into_iter().flatten().filter_map(filled).collect();
        let mut mark = if ids.is_empty() { json!({ "kind": "dispatched-envelope" }) } else { json!({ "kind": "dispatched-envelope", "commentIds": ids }) };
        if origin["byPerson"] == true {
            mark["byPerson"] = true.into();
        }
        blocks.push(routed(mark));
    } else if origin["cardOutcome"] == true {
        let mut mark = json!({ "kind": "dispatched-envelope", "wake": true });
        if origin["cards"].as_array().is_some_and(|c| !c.is_empty()) {
            mark["cards"] = origin["cards"].clone();
        }
        blocks.push(mark);
    }
    // A wake of several commands names the others in `also`: one block each.
    let first = &origin["processExit"];
    for exit in std::iter::once(first).chain(first["also"].as_array().into_iter().flatten()) {
        let Some(process_id) = filled(&exit["processId"]) else { continue };
        let code = if exit["exitCode"].is_number() { exit["exitCode"].clone() } else { Value::Null };
        blocks.push(json!({ "kind": "process-exit", "processId": process_id, "exitCode": code, "label": exit["label"].as_str().unwrap_or(""), "wake": true }));
    }
    let job = &origin["scheduledJob"];
    if let (Some(job_id), Some(run_id)) = (filled(&job["jobId"]), filled(&job["runId"])) {
        blocks.push(routed(json!({ "kind": "scheduled-job", "jobId": job_id, "runId": run_id })));
    }
    let cards = subagent_cards(&origin["subagentResults"]);
    if !cards.is_empty() {
        blocks.push(if origin["subagentResultsShown"] == true {
            json!({ "kind": "subagent-result", "results": cards, "shown": true, "wake": true })
        } else {
            json!({ "kind": "subagent-result", "results": cards, "wake": true })
        });
    }
    // Another session's words, or a channel's, with their sender: before the copied
    // marks, because the same text sent again is a new message, by whoever sends it now.
    if blocks.is_empty() && origin["route"].is_object() {
        blocks.push(json!({ "kind": "agent-message", "route": origin["route"] }));
    }
    if blocks.is_empty() {
        for mark in origin["repeats"].as_array().into_iter().flatten() {
            let kind = mark["kind"].as_str().unwrap_or_default();
            if matches!(kind, "goal-nudge" | "hook-nudge" | "tool-budget-resume") && origin["resumed"] != true {
                let mut copy = mark.as_object().cloned().unwrap_or_else(Map::new);
                copy.insert("byPerson".into(), Value::Bool(true));
                blocks.push(Value::Object(copy));
            } else if kind == "dispatched-envelope" {
                blocks.push(if mark["byPerson"] == true { json!({ "kind": "dispatched-envelope", "byPerson": true }) } else { json!({ "kind": "dispatched-envelope" }) });
            } else {
                blocks.push(without_wake(mark));
            }
        }
    }
    (!blocks.is_empty()).then_some(blocks)
}

/// `JSON.parse(decodeCol(column) ?? "null")`; `Err` where Bun would throw.
fn blocks_of(codec: &dyn RowCodec, column: &Sql) -> Result<Value, String> {
    match decode_column(codec, column)? {
        None => Ok(Value::Null),
        Some(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
    }
}

fn kind_in(block: &Value, kinds: &[String]) -> bool {
    block["kind"].as_str().is_some_and(|k| kinds.iter().any(|x| x == k))
}

/// The machine's marks on the chat's last user row, when `content` repeats it.
pub fn repeated_row_marks(db: &Connection, codec: &dyn RowCodec, session_key: &str, content: &str) -> Option<Vec<Value>> {
    let query = format!(
        "SELECT content = ?2 AS same, blocks, sort_order AS ord FROM messages WHERE session_key = ?1 AND role = 'user' AND {NOT_STEERED_ROW}\n        ORDER BY sort_order DESC, rowid DESC LIMIT 1"
    );
    let row = db
        .query_row(&query, [session_key, content], |r| Ok((r.get::<_, Sql>(0)?, r.get::<_, Sql>(1)?, r.get::<_, Sql>(2)?)))
        .optional()
        .ok()??;
    let (same, column, order) = row;
    if same != Sql::Integer(1) {
        return None;
    }
    let machine = codec.machine_row_kinds();
    let mut copied = machine.clone();
    copied.extend(["agent-message".into(), "tool-budget-resume".into()]);
    let blocks = blocks_of(codec, &column).ok()?;
    let mut marks: Vec<Value> = blocks.as_array().into_iter().flatten().filter(|b| kind_in(b, &copied)).cloned().collect();
    let order = match order {
        Sql::Integer(n) => n.to_string(),
        Sql::Real(n) => topics_server_core::js::number(n),
        Sql::Text(s) => s,
        _ => "null".into(),
    };
    if marks.iter().any(|b| b["kind"] == "hook-nudge") && answered_after(db, codec, session_key, &order, &machine).ok()? {
        marks.retain(|b| b["kind"] != "hook-nudge");
    }
    (!marks.is_empty()).then_some(marks)
}

/// A warning sign and the spaces after it, then trimmed.
fn bare(text: &str) -> &str {
    let text = match text.strip_prefix("⚠️") {
        Some(rest) => rest.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}'),
        None => text,
    };
    crate::goals::js_trim(text)
}

/// Has the model answered after the row at `order`?
fn answered_after(db: &Connection, codec: &dyn RowCodec, session_key: &str, order: &str, machine: &[String]) -> Result<bool, String> {
    let fail = |e: topics_server_core::rusqlite::Error| e.to_string();
    let mut statement = db.prepare("SELECT content, blocks FROM messages WHERE session_key = ?1 AND role = 'assistant' AND sort_order > ?2").map_err(fail)?;
    let rows = statement
        .query_map([session_key, order], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Sql>(1)?)))
        .map_err(fail)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(fail)?;
    Ok(rows.into_iter().any(|(content, column)| {
        let content = content.unwrap_or_default();
        let words = bare(&content);
        if words.is_empty() {
            return false;
        }
        let parsed = blocks_of(codec, &column).unwrap_or(Value::Null);
        let blocks = parsed.as_array().map(Vec::as_slice).unwrap_or_default();
        if blocks.iter().any(|b| kind_in(b, machine)) {
            return false;
        }
        let errors: Vec<&Value> = blocks.iter().filter(|b| b["kind"] == "error").collect();
        if errors.iter().any(|b| b.get("cause").is_some()) {
            return false;
        }
        !errors.iter().any(|b| b["text"].as_str().is_some_and(|t| bare(t) == words))
    }))
}

/// A nudge or budget-resume row the person did not retry: it continues the turn before it.
fn continues_row(t: &str) -> String {
    format!(
        "(typeof({t}blocks) = 'text' AND ({t}blocks LIKE '%\"kind\":\"goal-nudge\"%'\n  OR {t}blocks LIKE '%\"kind\":\"hook-nudge\"%' OR {t}blocks LIKE '%\"kind\":\"tool-budget-resume\"%')\n  AND {t}blocks NOT LIKE '%\"byPerson\":true%')"
    )
}

/// Did the user row a resumed or continued turn answers come from an automatic wake?
pub fn answers_wake_row(db: &Connection, codec: &dyn RowCodec, session_key: &str, message_id: Option<&str>) -> bool {
    walk_to_wake(db, codec, session_key, message_id).unwrap_or(false)
}

fn walk_to_wake(db: &Connection, codec: &dyn RowCodec, session_key: &str, message_id: Option<&str>) -> Result<bool, String> {
    let fail = |e: topics_server_core::rusqlite::Error| e.to_string();
    let opener_sql = format!(
        "SELECT id FROM messages WHERE session_key = ?1 AND role = 'user' AND {NOT_STEERED_ROW} AND NOT {}\n        AND (?2 IS NULL OR sort_order < ?2) ORDER BY sort_order DESC, rowid DESC LIMIT 1",
        continues_row("")
    );
    let opener = |before: Option<Sql>| -> Result<Option<String>, String> {
        db.query_row(&opener_sql, params![session_key, before.unwrap_or(Sql::Null)], |r| r.get(0)).optional().map_err(fail)
    };
    let named: Option<String> = match message_id.filter(|m| !m.is_empty()) {
        Some(id) => db.query_row("SELECT id FROM messages WHERE id = ?2 AND session_key = ?1 AND role = 'user'", [session_key, id], |r| r.get(0)).optional().map_err(fail)?,
        None => None,
    };
    let mut id = match named {
        Some(id) => Some(id),
        None => opener(None)?,
    };
    let row_sql = format!(
        "SELECT r.blocks AS blocks, r.sort_order AS ord, {} AS continues,\n          EXISTS (\n            SELECT 1 FROM messages s WHERE s.session_key = ?1 AND s.sort_order > r.sort_order AND s.role = 'user'\n              AND typeof(s.blocks) = 'text' AND s.blocks LIKE '%\"kind\":\"steered\"%' AND s.blocks NOT LIKE '%\"byAgent\":true%'\n          ) AS attended\n          FROM messages r WHERE r.session_key = ?1 AND r.id = (\n            WITH RECURSIVE up(id, hop) AS (\n              SELECT ?2, 0\n              UNION ALL\n              SELECT c.message_id, up.hop + 1 FROM resend_counts c JOIN up ON c.last_copy_id = up.id\n                WHERE c.session_key = ?1 AND up.hop < 8\n            ) SELECT id FROM up ORDER BY hop DESC LIMIT 1\n          )",
        continues_row("r.")
    );
    for _ in 0..8 {
        let Some(current) = id.take().filter(|i| !i.is_empty()) else { break };
        let row = db
            .query_row(&row_sql, [session_key, current.as_str()], |r| Ok((r.get::<_, Sql>(0)?, r.get::<_, Sql>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, i64>(3)?)))
            .optional()
            .map_err(fail)?;
        let Some((column, order, continues, attended)) = row else { return Ok(false) };
        if continues.unwrap_or(0) != 0 {
            id = opener(Some(order))?;
            continue;
        }
        if attended != 0 {
            return Ok(false);
        }
        let blocks = blocks_of(codec, &column)?;
        return Ok(blocks.as_array().into_iter().flatten().any(|b| b["kind"].as_str().is_some_and(|k| WAKE_KINDS.contains(&k)) && b["wake"] == true));
    }
    Ok(false)
}
