//! The pure readers of `shared/*`, answered by the crate that translated each
//! one. The few no crate exposes are written here from the TypeScript named.

use std::sync::{Mutex, OnceLock};

use serde_json::{json, Map, Value};
use topics_server_tasks::pure::board_questions::{self as questions, ThreadRow};
use topics_server_tasks::pure::{agent_card_contract, board, board_base, board_contract, board_feed, board_parking, comment_author, js_text, task_attempt, task_labels, task_session_peek as peek, task_similarity};
use topics_server_tasks::side::misc::board_alias::BoardAliases;
use topics_server_tasks::side::runs::model_catalog;
use topics_server_tasks_api::{Answer, PortError};

use super::super::{arg, Env};
use super::constants::ASK_CLASSES;
use super::text;

/// `commentMergedIntoNote` read back (`MERGED_INTO` of `shared/card-merge-note.ts`).
fn archived_sentence(comments: &Value) -> String {
    let merged = |c: &Value| -> Option<String> {
        if c["kind"] != json!("review-note") {
            return None;
        }
        let said = c["content"].as_str()?.strip_prefix("Fusa nella card ")?.strip_suffix("».")?; // allow-italian
        let (id, title) = said.split_once(", «")?;
        (id.len() == 8 && id.bytes().all(|b| b == b'-' || b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
            .then(|| format!("archived, merged into card {id} «{title}»"))
    };
    comments.as_array().into_iter().flatten().rev().find_map(merged).unwrap_or_else(|| "archived".into())
}

/// `parseAskClass` of `shared/ask-class.ts`.
fn ask_class(raw: &Value) -> Option<&'static str> {
    let said = js_text::trim(raw.as_str()?).to_lowercase();
    ASK_CLASSES.into_iter().find(|c| *c == said)
}

/// `askClassRefusal`.
fn ask_class_refusal(ask: &Value, raw_class: &Value, reserved: &Value) -> Value {
    let asked = ask.as_str().is_some_and(|a| !js_text::trim(a).is_empty());
    if reserved.as_array().is_none_or(Vec::is_empty) || !asked || ask_class(raw_class).is_some() {
        return Value::Null;
    }
    json!(format!("human_ask needs a class (human_ask_class), one of: {}", ASK_CLASSES.join(", ")))
}

/// `restartAskRefusal`: the two regexes of `shared/ask-class.ts`, whose `\b` and
/// `\w` are ASCII.
fn restart_ask_refusal(text: &Value) -> Value {
    const RESTART: [&str; 5] = ["riavvi", "restart", "reboot", "relaunch", "rilanci"]; // allow-italian
    const EXTERNAL: [&str; 19] = [
        "router", "modem", "pc", "computer", "mac", "macchina", "machine", "vps", "host", "switch", "nas", "firewall", "stampante", "printer",
        "windows", "hetzner", "wifi", "telefono", "phone",
    ]; // allow-italian
    let Some(text) = text.as_str() else { return Value::Null };
    let lower = text.to_ascii_lowercase();
    let words: Vec<&str> = lower.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).collect();
    let restart = words.iter().any(|w| RESTART.iter().any(|r| w.starts_with(r)));
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    let wi_fi = lower.match_indices("wi-fi").any(|(at, m)| !word(lower[..at].chars().last()) && !word(lower[at + m.len()..].chars().next()));
    if !restart || wi_fi || words.iter().any(|w| EXTERNAL.contains(w)) {
        return Value::Null;
    }
    json!("restarting the server, the daemon or a Topics service is not a question for a person: it loses nothing. Call POST /__daemon/restart-when-idle (a restart without losses, turns resume) and carry on by yourself.")
}

/// `commentAsksHuman` of `services/tasks/shared-constants.ts`.
fn comment_asks_human(content: &str) -> bool {
    match questions::parse_question_block(content) {
        Some(parsed) => questions::question_asks_human(Some(&parsed.options)),
        None => content.contains("```question"),
    }
}

fn rows(comments: &Value) -> Vec<ThreadRow> {
    comments.as_array().into_iter().flatten().filter_map(|c| serde_json::from_value(c.clone()).ok()).collect()
}

/// `resolveBoardPath` of `lib/board-alias.ts`. It writes (it learns an alias and
/// moves stranded cards), so it goes through the one writer.
fn resolve_board_path(env: &Env, path: String) -> Answer {
    // The memory of which empty boards were already looked for.
    static ALIASES: OnceLock<Mutex<BoardAliases>> = OnceLock::new();
    let aliases = ALIASES.get_or_init(|| Mutex::new(BoardAliases::new(env.app.ctx.home.clone())));
    env.board()
        .write(move |s| {
            let mut aliases = aliases.lock().unwrap_or_else(|e| e.into_inner());
            Ok(json!(aliases.resolve_path(s.db, s.ports, &path)))
        })
        .map_err(|e| PortError::new(e.message))
}

/// What the providers list says now, `null` when nobody can say: Bun's "no
/// catalog, no verdict".
fn snapshot(env: &Env) -> Value {
    super::super::host::call(env, "task_model_snapshot", &[]).and_then(Result::ok).unwrap_or(Value::Null)
}

/// `tasks.map(f)` over the cards of a feed.
fn cards(tasks: &Value, f: fn(&Map<String, Value>) -> Map<String, Value>) -> Value {
    tasks.as_array().into_iter().flatten().map(|t| t.as_object().map(|t| Value::Object(f(t))).unwrap_or_else(|| t.clone())).collect()
}

fn session_peek(args: &[Value]) -> Value {
    let task: peek::PeekTask = serde_json::from_value(arg(args, 0).clone()).unwrap_or_default();
    let messages: Vec<peek::PeekMessage> = arg(args, 1).as_array().into_iter().flatten().filter_map(|m| serde_json::from_value(m.clone()).ok()).collect();
    let stream: Option<peek::PeekStream> = serde_json::from_value(arg(args, 3).clone()).ok();
    let found = peek::select_task_session_peek(&task, &messages, arg(args, 2).as_str(), stream.as_ref());
    serde_json::to_value(found).unwrap_or(Value::Null)
}

fn remote_peek(args: &[Value]) -> Value {
    let task: peek::PeekTask = serde_json::from_value(arg(args, 0).clone()).unwrap_or_default();
    serde_json::to_value(peek::remote_session_peek(&task, arg(args, 1))).unwrap_or(Value::Null)
}

fn duplicate_groups(tasks: &Value) -> Answer {
    let cards: Vec<task_similarity::SimilarTask> =
        tasks.as_array().into_iter().flatten().map(|t| serde_json::from_value(t.clone())).collect::<Result<_, _>>().map_err(|e| PortError::new(e.to_string()))?;
    serde_json::to_value(task_similarity::find_duplicate_groups(&cards)).map_err(|e| PortError::new(e.to_string()))
}

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    let first = arg(args, 0);
    let said = first.as_str();
    let attempt = || serde_json::from_value::<task_attempt::TaskAttempt>(first.clone()).map_err(|e| PortError::new(e.to_string()));
    Some(Ok(match name {
        "project_id_for_path" => json!(board_base::project_id_for_path(&text(args, 0))),
        "resolve_board_path" => return Some(resolve_board_path(env, text(args, 0))),
        "cap_mode" => json!(topics_server_capacity::capacity::pressure::cap_mode(first["mode"].as_str())),
        "budget_share" => json!(topics_server_metering::machine::budget::budget_share(first["budgetShare"].as_f64())),
        "to_feed_task" => cards(first, board_feed::to_feed_task),
        "select_task_session_peek" => session_peek(args),
        "remote_session_peek" => remote_peek(args),
        "decode_memory_queue_ref" => json!(said.and_then(topics_server_prompt::memory_gate::decode_memory_queue_ref)),
        "is_task_label" => json!(said.is_some_and(task_labels::is_task_label)),
        "normalize_labels" => json!(task_labels::normalize_labels(first.as_array().map(Vec::as_slice).unwrap_or_default())),
        "find_duplicate_groups" => return Some(duplicate_groups(first)),
        "attempt_stat" => return Some(attempt().map(|a| json!(task_attempt::format_attempt_stat(&a)))),
        "attempt_has_work" => return Some(attempt().map(|a| json!(task_attempt::attempt_has_work(&a)))),
        "has_code_to_land" => {
            let evidence: board::CodeToLandEvidence = serde_json::from_value(first.clone()).unwrap_or_default();
            json!(board::has_code_to_land(&evidence))
        }
        "is_landed_work" => json!(questions::is_landed_work(first["landingState"].as_str())),
        "is_land_action_label" => json!(board_parking::is_land_action_label(said)),
        "is_publish_action_label" => json!(board_parking::is_publish_action_label(said)),
        "comment_asks_human" => json!(comment_asks_human(said.unwrap_or(""))),
        "is_agent_author" => json!(comment_author::is_agent_author(said)),
        // `awaitsHuman` of `shared/workflow.ts`.
        "awaits_human" => json!(first["status"] == json!("review") && first["stage"] != json!("ci")),
        "review_ready_reading" => {
            let thread = rows(first);
            let question = questions::pending_question(&thread).map(|q| json!({ "text": q.text, "options": q.options }));
            let last = thread.iter().rev().find(|c| questions::is_thread_speech(c.kind.as_deref()));
            json!({ "question": question, "isAsk": comment_asks_human(last.map_or("", |c| c.content.as_str())) })
        }
        "archived_sentence" => json!(archived_sentence(first)),
        "resumes_nobody" => json!(questions::resumes_nobody(&rows(first), &text(args, 1))),
        "pressed_a_dead_quick_reply" => json!(questions::pressed_a_dead_quick_reply(&rows(first), &text(args, 1), &text(args, 2))),
        "stale_answer" => {
            let runs = board_parking::is_board_action_label(Some(&text(args, 2))) || args.get(3) == Some(&json!(true));
            json!(questions::stale_answer(&rows(first), &text(args, 1), runs))
        }
        "offers_pending" => json!(questions::offers_pending(&rows(first), &text(args, 1))),
        "button_of" => json!(questions::button_of(&rows(first), &text(args, 1), &text(args, 2))),
        "ci_evidence_names_a_job" => json!(board_contract::ci_evidence_names_a_job(said.unwrap_or(""))),
        // `FALLBACK_ENGINES` of `shared/fallback-engines.ts`.
        "is_fallback_engine" => json!(said.is_some_and(|e| ["claude", "codex", "jcode"].contains(&e))),
        "is_reminder_sync_source" => json!(agent_card_contract::is_reminder_sync_source(said)),
        "ask_class_refusal" => ask_class_refusal(first, arg(args, 1), arg(args, 2)),
        "restart_ask_refusal" => restart_ask_refusal(first),
        "ask_patch_errors" => topics_server_tasks::ask_patch_errors(first == &json!(true), arg(args, 1)),
        "delivery_ask_refusal" => json!(topics_server_tasks::delivery_ask_refusal(first)),
        "comment_ask_refusal" => json!(topics_server_tasks::comment_ask_refusal(first)),
        "parse_ask_class" => json!(ask_class(first)),
        "parse_requires" => match topics_server_fleet::machine::capabilities::parse_requires(first) {
            Ok(value) => json!({ "ok": true, "value": value }),
            Err(error) => json!({ "ok": false, "error": error }),
        },
        // ISO 8601 only: the free formats of `Date.parse` read as `NaN`.
        "parse_date" => json!(said.and_then(js_text::date_parse)),
        "is_task_model_current" => json!(model_catalog::task_model_is_current(&*env.board(), first, arg(args, 1))),
        "stale_task_model_error" => model_catalog::stale_task_model_error(first, arg(args, 1)),
        "is_stale_model_change" => json!(model_catalog::is_stale_model_change(&*env.board(), Some(first), arg(args, 1).as_str(), &snapshot(env))),
        _ => return None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restart_of_ours_is_not_a_question_and_one_of_a_machine_is() {
        for ours in ["ok to restart the server?", "posso riavviare il daemon?"] { // allow-italian
            assert!(restart_ask_refusal(&json!(ours)).is_string(), "{ours}");
        }
        for theirs in ["restart the router?", "reboot the Wi-Fi?", "unrestarted", "ship it?"] {
            assert!(restart_ask_refusal(&json!(theirs)).is_null(), "{theirs}");
        }
    }

    #[test]
    fn an_archived_card_says_where_it_went() {
        let thread = json!([{ "kind": "review-note", "content": "Fusa nella card 0a1b2c3d, «Titolo»." }]); // allow-italian
        assert_eq!(archived_sentence(&thread), "archived, merged into card 0a1b2c3d «Titolo»");
        assert_eq!(archived_sentence(&json!([])), "archived");
    }
}
