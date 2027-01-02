//! `tasks/comments.ts`: the thread of a card, and the notes of restarts and nudges.

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{params_from_iter, ToSql};

use super::core::*;
use super::mapping::row_to_comment;
use crate::api::*;
use crate::pure::board::{has_plan_approve_option, HUMAN_AUTHOR};
use crate::pure::board_questions::question_block;
use crate::pure::comment_author::{agent_author, canonical_agent_author, is_agent_author, UNIDENTIFIED_AGENT_ID};
use crate::pure::js_text;

const COMMENT_DEDUPE_MS: i64 = 10_000;
const DELIVERY_CLAIM_SLOT: &str = "[consegna]";
const RESTART_ASK_REFUSAL: &str = "restarting the server, the daemon or a Topics service is not a question for a person: it loses nothing. \
     Call POST /__daemon/restart-when-idle (a restart without losses, turns resume) and carry on by yourself.";

/// `restartAskRefusal` (`shared/ask-class.ts`): a restart of the server's own
/// services is no question, unless it names something outside them.
fn restart_ask_refusal(body: &str) -> Option<&'static str> {
    let lower = body.to_ascii_lowercase();
    // `\b` of a JavaScript regex: words are runs of ASCII letters, digits and `_`.
    let words: Vec<&str> = lower.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).collect();
    let restart = words.iter().any(|w| ["riavvi", "restart", "reboot", "relaunch", "rilanci"].iter().any(|p| w.starts_with(p)));
    const OUTSIDE: [&str; 19] = [
        "router", "modem", "pc", "computer", "mac", "macchina", "machine", "vps", "host", "switch", "nas", "firewall", "stampante", "printer",
        "windows", "hetzner", "wifi", "telefono", "phone",
    ];
    let outside = words.iter().any(|w| OUTSIDE.contains(w)) || lower.contains("wi-fi");
    (restart && !outside).then_some(RESTART_ASK_REFUSAL)
}

fn since(now: &str, window_ms: i64) -> String {
    js::iso_time(ms_of(now).unwrap_or_default() - window_ms)
}

fn comment_by_id(svc: &TaskService, id: &str) -> Result<TaskComment> {
    let row = one(svc.db, "SELECT * FROM task_comments WHERE id = ?", &[&id])?.ok_or_else(|| TaskError::new("not_found", format!("comment {id} not found")))?;
    Ok(row_to_comment(svc, &row))
}

/// `annotateDeliveryClaims`: the verifier's note on a delivery report.
pub(crate) fn annotate_delivery_claims(svc: &TaskService, task_id: &str, project_id: Option<&str>) {
    for note in svc.ports.delivery_claim_notes(svc.db, task_id, project_id) {
        if let Ok(args) = serde_json::from_value::<AddCommentArgs>(note) {
            let _ = add_comment(svc, &args);
        }
    }
}

pub(crate) fn recheck_recent_deliveries(svc: &TaskService, since_iso: &str) -> Result<i64> {
    let found = rows(
        svc.db,
        "SELECT id, project_id FROM tasks t WHERE t.status = 'review' AND t.delivered_by = 'agent' AND t.updated_at >= ? \
         AND NOT EXISTS (SELECT 1 FROM task_comments c WHERE c.task_id = t.id AND c.kind = 'review-note' AND c.content LIKE ?)",
        &[&since_iso, &format!("{DELIVERY_CLAIM_SLOT}%")],
    )?;
    for r in &found {
        annotate_delivery_claims(svc, &text(r, "id").unwrap_or_default(), text(r, "project_id").as_deref());
    }
    Ok(found.len() as i64)
}

fn openings_of(replaces: Option<&Value>) -> Vec<String> {
    let list = match replaces {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(v) => vec![v],
        None => Vec::new(),
    };
    list.into_iter().filter_map(Value::as_str).filter(|p| !js_text::trim(p).is_empty()).map(String::from).collect()
}

fn is_absolute(path: &str) -> bool {
    path.starts_with('/') || (cfg!(windows) && std::path::Path::new(path).has_root())
}

pub(crate) fn add_comment(svc: &TaskService, args: &AddCommentArgs) -> Result<TaskComment> {
    write_comment(svc, args, false)
}

impl TaskService<'_> {
    /// [`Self::add_comment`] without the ten-second dedupe: a question asked again must be seen again.
    pub fn add_comment_again(&self, args: &AddCommentArgs) -> Result<TaskComment> {
        write_comment(self, args, true)
    }
}

fn write_comment(svc: &TaskService, args: &AddCommentArgs, again: bool) -> Result<TaskComment> {
    let task_id = args.task_id.as_str();
    // The kind is whitelisted: an unknown value is a plain comment.
    let kind = args.kind.as_deref().filter(|k| matches!(*k, "review-note" | "service" | "delivery")).unwrap_or("comment");
    let author = canonical_agent_author(Some(&args.author)).unwrap_or_else(|| args.author.clone());
    let mut body = js_text::trim(&args.content).to_string();
    let media = args.media.as_deref().unwrap_or_default();
    if body.is_empty() && media.is_empty() {
        return Err(invalid("comment content is required"));
    }
    if body.is_empty() {
        body = "(allegato)".into();
    }
    let files: Vec<&String> = media.iter().filter(|p| is_absolute(p)).take(8).collect();
    let asked = args.question_options.as_deref().unwrap_or_default();
    let mut plan_delivery = false;
    if !asked.is_empty() {
        // The one writer of the question block the quick replies parse.
        let options: Vec<&str> = asked.iter().map(|o| js_text::trim(o)).filter(|o| !o.is_empty()).collect();
        if options.is_empty() {
            return Err(invalid("question options are empty"));
        }
        if let Some(refusal) = restart_ask_refusal(&body) {
            return Err(invalid(refusal));
        }
        if body.contains("```") {
            return Err(invalid("question content must not contain code fences"));
        }
        plan_delivery = has_plan_approve_option(&options);
        body = question_block(&body, &options);
    }
    let row = get_task_row(svc, task_id)?;
    let project = args.project_id.as_deref().filter(|p| !p.is_empty());
    let Some(row) = row.filter(|r| project.is_none_or(|p| text(r, "project_id").as_deref() == Some(p))) else {
        return Err(not_found(task_id));
    };
    let from = if args.once == Some(true) { "0000-01-01T00:00:00.000Z".to_string() } else { since(&svc.ports.now(), COMMENT_DEDUPE_MS) };
    let openings = openings_of(args.replaces.as_ref());
    // A quiet row is a note: words spoken after it are not a repeat of it.
    let spoken = if args.quiet != Some(true) && has_column(svc.db, "task_comments", "quiet") { "AND COALESCE(quiet, 0) = 0" } else { "" };
    let duplicate = one(
        svc.db,
        &format!("SELECT * FROM task_comments WHERE task_id = ? AND author = ? AND content = ? AND created_at >= ? {spoken} ORDER BY created_at DESC LIMIT 1"),
        &[&task_id, &author, &body, &from],
    )?;
    // A slot note someone wrote under moves down.
    let buried = match &duplicate {
        Some(dupe) if !openings.is_empty() => one(
            svc.db,
            "SELECT 1 AS b FROM task_comments WHERE task_id = ? AND created_at > ? AND NOT (author = ? AND kind = ?) LIMIT 1",
            &[&task_id, &text(dupe, "created_at"), &author, &kind],
        )?
        .is_some(),
        _ => false,
    };
    if let Some(dupe) = duplicate.filter(|_| !buried && !again) {
        let id = text(&dupe, "id").unwrap_or_default();
        for opening in &openings {
            run(
                svc.db,
                "DELETE FROM task_comments WHERE task_id = ? AND author = ? AND kind = ? AND content LIKE ? AND id != ?",
                &[&task_id, &author, &kind, &format!("{opening}%"), &id],
            )?;
        }
        return Ok(row_to_comment(svc, &dupe));
    }
    for opening in &openings {
        run(svc.db, "DELETE FROM task_comments WHERE task_id = ? AND author = ? AND kind = ? AND content LIKE ?", &[&task_id, &author, &kind, &format!("{opening}%")])?;
    }
    let id = args.id.clone().unwrap_or_else(|| svc.ports.uuid());
    let ts = svc.ports.now();
    let origin = args.origin.clone().or_else(|| matches!(author.as_str(), "system" | "dispatcher" | "verifier").then(|| "system".into()));
    let columns = columns(svc.db, "task_comments");
    let has = |name: &str| columns.iter().any(|c| c == name);
    let text_or_null = |v: Option<String>| v.map_or(Sql::Null, Sql::Text);
    let json_or_null = |items: Vec<&String>| {
        text_or_null((!items.is_empty()).then(|| js::stringify(&Value::Array(items.iter().map(|s| Value::from(s.as_str())).collect()))))
    };
    let mut names = vec!["id", "task_id", "author", "content", "mentions", "media", "kind", "created_at", "message_id"];
    let mut values = vec![
        Sql::Text(id.clone()),
        Sql::Text(task_id.into()),
        Sql::Text(author.clone()),
        Sql::Text(body.clone()),
        json_or_null(args.mentions.iter().flatten().collect()),
        json_or_null(files.clone()),
        Sql::Text(kind.into()),
        Sql::Text(ts.clone()),
        text_or_null(args.message_id.clone()),
    ];
    if has("origin") {
        names.push("origin");
        values.push(text_or_null(origin));
    }
    if has("quiet") && args.quiet == Some(true) {
        names.push("quiet");
        values.push(Sql::Integer(1));
    }
    if args.agent_note == Some(true) && !plan_delivery && asked.is_empty() && !body.contains("```question") && has("agent_note") {
        let spoken = one(
            svc.db,
            "SELECT author FROM task_comments WHERE task_id = ? AND kind IN ('comment', 'delivery') AND author != 'system' ORDER BY created_at DESC, rowid DESC LIMIT 1",
            &[&task_id],
        )?
        .and_then(|r| text(&r, "author"));
        // A note under a person's words stays a reply to them.
        if !spoken.is_some_and(|a| a == HUMAN_AUTHOR || a.starts_with("guest:")) {
            names.push("agent_note");
            values.push(Sql::Integer(1));
        }
    }
    let marks = vec!["?"; names.len()].join(", ");
    svc.db.execute(&format!("INSERT INTO task_comments ({}) VALUES ({marks})", names.join(", ")), params_from_iter(values))?;
    run(svc.db, "UPDATE tasks SET updated_at = ? WHERE id = ?", &[&ts, &task_id])?;
    if plan_delivery && truthy(&row, "plan_first") && is_agent_author(Some(&author)) {
        run(svc.db, "UPDATE tasks SET plan_comment_id = ? WHERE id = ?", &[&id, &task_id])?;
    }
    if !files.is_empty() {
        svc.ports.promote_review_preview(svc.db, task_id);
    }
    comment_by_id(svc, &id)
}

pub(crate) fn claim_interruption(svc: &TaskService, task_id: &str, note: &str, by: Option<&str>, slot: Option<&Value>) -> Result<Option<TaskComment>> {
    let body = js_text::trim(note);
    if body.is_empty() {
        return Ok(None);
    }
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    let from = since(&svc.ports.now(), INTERRUPT_CLAIM_MS);
    if truthy_text(&row, "interrupt_claimed_at").is_some_and(|held| held >= from) {
        return Ok(None);
    }
    // One opening or a list of them, as `replaces` takes it.
    let slot = slot.filter(|s| !openings_of(Some(s)).is_empty());
    let written = add_comment(
        svc,
        &AddCommentArgs {
            task_id: task_id.into(),
            author: by.unwrap_or("system").into(),
            content: body.into(),
            kind: Some("service".into()),
            replaces: slot.cloned(),
            once: slot.map(|_| true),
            ..Default::default()
        },
    )?;
    run(svc.db, "UPDATE tasks SET interrupt_claimed_at = ? WHERE id = ?", &[&svc.ports.now(), &task_id])?;
    Ok(Some(written))
}

pub(crate) fn pending_reopen(svc: &TaskService, task_id: &str) -> Result<Option<Value>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    if !matches!(text(&row, "reopened_actor").as_deref(), Some("human" | "agent")) {
        return Ok(None);
    }
    let Some(at) = text(&row, "reopened_at").and_then(|at| ms_of(&at)) else { return Ok(None) };
    let from = js::iso_time(at - REOPEN_COMMENT_SLACK_MS);
    let quiet = if has_column(svc.db, "task_comments", "quiet") { "AND COALESCE(c.quiet, 0) = 0" } else { "" };
    let messages = has_column(svc.db, "messages", "blocks") && has_column(svc.db, "topics", "session_key");
    let delivered = if messages {
        "AND NOT EXISTS (SELECT 1 FROM messages m JOIN topics tp ON tp.session_key = m.session_key \
         WHERE tp.id = ? AND m.blocks LIKE '%' || c.id || '%')"
    } else {
        ""
    };
    let topic = truthy_text(&row, "assigned_topic_id");
    let own = topic.as_deref().map(|t| agent_author(Some(t)));
    let unidentified = agent_author(Some(UNIDENTIFIED_AGENT_ID));
    let bound_topic = text(&row, "assigned_topic_id").unwrap_or_default();
    let mut params: Vec<&dyn ToSql> = vec![&task_id, &HUMAN_AUTHOR, &from];
    if messages {
        params.push(&bound_topic);
    }
    let sql = format!(
        "SELECT c.id AS id, c.content AS content, c.author AS author FROM task_comments c WHERE c.task_id = ? \
         AND (c.author = ? OR LTRIM(c.author) LIKE 'agent%:%') AND c.kind = 'comment' {quiet} \
         AND TRIM(c.content) <> '' AND c.created_at >= ? {delivered} ORDER BY c.created_at, c.rowid"
    );
    let Ok(found) = rows(svc.db, &sql, &params) else { return Ok(None) };
    let said: Vec<&Row> = found
        .iter()
        .filter(|r| {
            let author = text(r, "author").unwrap_or_default();
            author == HUMAN_AUTHOR
                || canonical_agent_author(Some(&author)).is_some_and(|signer| Some(&signer) != own.as_ref() && signer != unidentified)
        })
        .collect();
    if said.is_empty() {
        return Ok(None);
    }
    let words: Vec<String> = said.iter().map(|r| js_text::trim(&text(r, "content").unwrap_or_default()).to_string()).collect();
    Ok(Some(json!({ "text": words.join("\n\n"), "commentIds": said.iter().map(|r| raw(r, "id")).collect::<Vec<_>>() })))
}

pub(crate) fn claim_nudge(svc: &TaskService, task_id: &str, nudge: &str) -> Result<String> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(nudge.to_string()) };
    let string = |key: &str| row.get(key).filter(|v| v.is_string()).cloned().unwrap_or(Value::Null);
    let claim = json!({
        "at": string("nudge_claimed_at"),
        "fingerprint": string("nudge_fingerprint"),
        "repeats": row.get("nudge_repeats").filter(|v| v.is_number()).cloned().unwrap_or_else(|| json!(0)),
    });
    let verdict = svc.ports.gate_nudge(&claim, nudge, &svc.ports.now(), task_id);
    let next = &verdict["claim"];
    // Best effort: the resume matters more than the gate.
    let _ = run(
        svc.db,
        "UPDATE tasks SET nudge_claimed_at = ?, nudge_fingerprint = ?, nudge_repeats = ? WHERE id = ?",
        &[&next["at"].as_str(), &next["fingerprint"].as_str(), &next["repeats"].as_i64(), &task_id],
    );
    Ok(verdict["text"].as_str().unwrap_or(nudge).to_string())
}

pub(crate) fn mark_interrupted(svc: &TaskService, task_ids: &[String], by: &str) -> Result<i64> {
    let mut seen = std::collections::HashSet::new();
    let ts = svc.ports.now();
    let mut marked = 0;
    for id in task_ids.iter().filter(|id| !id.is_empty() && seen.insert(id.as_str())) {
        let changed = run(
            svc.db,
            "UPDATE tasks SET interrupted_at = ?, interrupted_by = ?, updated_at = ? WHERE id = ? AND status = 'in_progress'",
            &[&ts, &by, &ts, id],
        );
        // Best effort: shutting down never fails for a note.
        if changed.is_ok_and(|n| n > 0) {
            marked += 1;
        }
    }
    Ok(marked)
}

pub(crate) fn note_stranded(svc: &TaskService, task_id: &str, note: &str) -> Result<Option<TaskComment>> {
    let body = js_text::trim(note);
    if body.is_empty() {
        return Ok(None);
    }
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    // Not cut by a shutdown of ours, or already told.
    let Some(cut) = truthy_text(&row, "interrupted_at") else { return Ok(None) };
    if truthy_text(&row, "interrupted_notified_at").is_some_and(|told| told >= cut) {
        return Ok(None);
    }
    let written = add_comment(
        svc,
        &AddCommentArgs { task_id: task_id.into(), author: "system".into(), content: body.into(), kind: Some("service".into()), ..Default::default() },
    )?;
    run(svc.db, "UPDATE tasks SET interrupted_notified_at = ? WHERE id = ?", &[&svc.ports.now(), &task_id])?;
    Ok(Some(written))
}
