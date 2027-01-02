//! `update`: the one door a person, an agent and the system write a card through.

use serde_json::{json, Value};
use topics_server_core::card_questions::{card_answer_lines, owed_answers_message};
use topics_server_core::js;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{params_from_iter, ToSql};

use super::{reread, sql_number, sql_text};
use crate::api::*;
use crate::pure::board_base::{missing_review_card_fields, FORMER_UNRESOLVED_PROJECT_PARK_REASON, LEGACY_UNRESOLVED_PROJECT_PARK_REASON, PARKED_STOPPED, UNRESOLVED_PROJECT_PARK_REASON};
use crate::pure::comment_author::recorded_actor;
use crate::pure::js_text;
use crate::service::core::*;
use crate::service::comments;
use crate::service::deps;

/// `STAGE_CI` of `shared/workflow.ts`, the one column that is not a status.
const STAGE_CI: &str = "ci";
const STATUSES: [&str; 5] = ["backlog", "todo", "in_progress", "review", "done"];
/// `ASK_CLASSES` of `shared/ask-class.ts`.
const ASK_CLASSES: [&str; 8] = ["visual", "money", "public", "people", "irreversible", "decision", "technical", "system"];

/// The status a workflow column rides on.
fn column_base(stage: &str) -> &str {
    if stage == STAGE_CI {
        "review"
    } else {
        stage
    }
}

fn parse_ask_class(raw: Option<&str>) -> Option<String> {
    let v = js_text::trim(raw?).to_lowercase();
    ASK_CLASSES.contains(&v.as_str()).then_some(v)
}

fn trimmed_or_none(value: Option<&str>) -> Option<String> {
    let t = js_text::trim(value.unwrap_or(""));
    (!t.is_empty()).then(|| t.to_string())
}

/// `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}`.
fn starts_like_instant(value: &str) -> bool {
    let shape = b"0000-00-00T00:00";
    value.len() >= shape.len()
        && shape.iter().zip(value.bytes()).all(|(s, b)| if *s == b'0' { b.is_ascii_digit() } else { *s == b })
}

fn is_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// `isOwnStep`: a checklist step of the calling agent, never its own card.
fn is_own_step(svc: &TaskService, task_id: &str, topic_id: &str) -> Result<bool> {
    let own = one(svc.db, "SELECT 1 FROM tasks WHERE id = ? AND parent_task_id IS NOT NULL AND created_by_topic_id = ?", &[&task_id, &topic_id])?;
    if own.is_some() {
        return Ok(true);
    }
    let row = one(
        svc.db,
        "WITH RECURSIVE anc(id, parent, topic) AS (SELECT id, parent_task_id, assigned_topic_id FROM tasks WHERE id = ? \
         UNION ALL SELECT t.id, t.parent_task_id, t.assigned_topic_id FROM tasks t JOIN anc a ON t.id = a.parent) \
         SELECT COUNT(*) AS c FROM anc WHERE topic = ? AND id != ?",
        &[&task_id, &topic_id, &task_id],
    )?;
    Ok(row.and_then(|r| int(&r, "c")).unwrap_or(0) > 0)
}

/// `assertParentValid`: moving a card under another must not close a loop.
fn assert_parent_valid(svc: &TaskService, task_id: &str, parent_id: &str) -> Result<()> {
    let own = get_task_row(svc, task_id)?;
    let parent = get_task_row(svc, parent_id)?;
    let Some(own) = own else { return Err(not_found(task_id)) };
    let Some(parent) = parent.filter(|p| raw(p, "project_id") == raw(&own, "project_id") && is_parent_alive(p)) else {
        return Err(TaskError::new("not_found", format!("parent task {parent_id} not found")));
    };
    if parent_id == task_id {
        return Err(invalid("a task cannot be its own parent"));
    }
    let mut current = truthy_text(&parent, "parent_task_id");
    let mut hops = 0;
    while let Some(id) = current {
        if hops >= 100 {
            break;
        }
        if id == task_id {
            return Err(invalid("parent chain would form a cycle"));
        }
        current = get_task_row(svc, &id)?.and_then(|r| truthy_text(&r, "parent_task_id"));
        hops += 1;
    }
    Ok(())
}

/// `parkedChildRaisedStall`: a child stopped and the parent is left with nothing
/// in flight. A notice never fails the move that raised it.
fn parked_child_raised_stall(svc: &TaskService, parent_id: &str, child_id: &str, by: &str) {
    let tell = || -> Result<()> {
        let Some(parent) = get_task_row(svc, parent_id)? else { return Ok(()) };
        if int(&parent, "archived") == Some(1) || text(&parent, "status").as_deref() == Some("done") {
            return Ok(());
        }
        if !has_active_children(svc, parent_id)? || has_children_in_flight(svc, parent_id)? {
            return Ok(());
        }
        if !super::has_live_turn(&parent) {
            super::ask_parked_children(svc, parent_id, Some(by), false)?;
            return Ok(());
        }
        let title = get_task_row(svc, child_id)?
            .and_then(|r| truthy_text(&r, "text"))
            .map_or_else(|| "un sottotask".to_string(), |t| format!("«{t}»"));
        comments::add_comment(
            svc,
            &AddCommentArgs {
                task_id: parent_id.into(),
                author: "system".into(),
                content: format!(
                    "Sottotask fermo: {title}. Da qui in avanti non lo prende nessun dispatcher, \
                     e questo task non si può chiudere con un sottotask aperto: a fine turno ti chiedo se rimetterlo in coda o archiviarlo."
                ),
                ..Default::default()
            },
        )?;
        Ok(())
    };
    let _ = tell();
}

/// The `SET` list, in the order Bun builds it: of a column named twice SQLite
/// keeps the last.
#[derive(Default)]
struct Sets {
    columns: Vec<&'static str>,
    values: Vec<Sql>,
}

impl Sets {
    fn put(&mut self, column: &'static str, value: Sql) {
        self.columns.push(column);
        self.values.push(value);
    }
    fn null(&mut self, column: &'static str) {
        self.put(column, Sql::Null);
    }
    fn text(&mut self, column: &'static str, value: impl Into<String>) {
        self.put(column, Sql::Text(value.into()));
    }
    fn int(&mut self, column: &'static str, value: i64) {
        self.put(column, Sql::Integer(value));
    }
    fn raw(&mut self, column: &'static str, value: &Value) {
        let value = match value {
            Value::Null => Sql::Null,
            Value::String(s) => Sql::Text(s.clone()),
            Value::Number(n) => n.as_i64().map_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0)), Sql::Integer),
            Value::Bool(b) => Sql::Integer(i64::from(*b)),
            other => Sql::Text(js::stringify(other)),
        };
        self.put(column, value);
    }
}

fn comment(svc: &TaskService, args: AddCommentArgs) -> Result<TaskComment> {
    comments::add_comment(svc, &args)
}

fn system_note(task_id: &str, content: String, project_id: Option<String>) -> AddCommentArgs {
    AddCommentArgs { task_id: task_id.into(), author: "system".into(), kind: Some("service".into()), content, project_id, ..Default::default() }
}

pub(crate) fn update(svc: &TaskService, args: &UpdateArgs) -> Result<Task> {
    let task_id = args.task_id.as_str();
    let by = args.by.as_str();
    let actor = args.actor;
    let actor_name = match actor {
        Actor::Human => "human",
        Actor::Agent => "agent",
    };
    let agent = actor == Actor::Agent;
    let system_action = args.system_action.as_ref();
    let system_close = agent && system_action.and_then(|s| s.close_proof.as_deref()).is_some_and(|p| !js_text::trim(p).is_empty());
    // A wake release is a fresh mandate, like a human drag.
    let fresh_mandate = !agent || by == "schedule";
    let agent_topic = args.agent_topic_id.as_deref().filter(|t| !t.is_empty());
    let project_arg = args.project_id.as_deref().filter(|p| !p.is_empty());
    let origin = args.origin.as_deref();

    let row = get_task_row(svc, task_id)?;
    let Some(row) = row.filter(|r| project_arg.is_none_or(|p| text(r, "project_id").as_deref() == Some(p))) else {
        return Err(not_found(task_id));
    };
    let current = text(&row, "status").unwrap_or_default();
    let project_id = text(&row, "project_id").unwrap_or_default();
    let comment_project = Some(args.project_id.clone().unwrap_or_else(|| project_id.clone()));
    let mut patch = args.patch.clone();

    // A card bounced too often goes to a person (review slice).
    let root = !truthy(&row, "parent_task_id");
    if root && current == "review" && patch.status.as_deref().is_some_and(|s| !s.is_empty() && s != "review") {
        let description = patch.description.clone().flatten().or_else(|| text(&row, "description")).unwrap_or_default();
        let target = patch.status.clone().unwrap_or_default();
        if let Some(verdict) = svc.ports.cap_review_bounce(svc.db, task_id, &row.to_value(), &target, &description, actor_name, by, None) {
            if let Some(note) = verdict.note {
                let _ = comment(svc, system_note(task_id, note, None));
            }
            if let Some(description) = verdict.description {
                patch.description = Some(Some(description));
            }
            if verdict.refused {
                patch.status = None;
                patch.stage = None;
            }
        }
    }

    if let Some(model) = &patch.model {
        if truthy(&row, "assigned_topic_id") && trimmed_or_none(model.as_deref()) != truthy_text(&row, "model") {
            return Err(invalid("Il modello è fissato alla sessione già assegnata a questo task. Non è possibile cambiarlo dal task dopo l'avvio."));
        }
    }

    // The workflow column rides on top of the status. `None` = untouched.
    let mut next_stage: Option<Option<String>> = None;
    let wants_stage: Option<Option<String>> = patch.stage.as_ref().map(|s| trimmed_or_none(s.as_deref()));
    let mut human_ask: Option<String> = match &patch.human_ask {
        Some(ask) => trimmed_or_none(ask.as_deref()),
        None => text(&row, "human_ask"),
    };
    let mut ask_from_thread = false;
    let mut ask_from_fallback = false;
    let assigned = text(&row, "assigned_topic_id");
    let created_by_topic = text(&row, "created_by_topic_id");
    let mine = |topic: &str| -> Result<bool> {
        Ok(assigned.as_deref() == Some(topic) || created_by_topic.as_deref() == Some(topic) || is_own_step(svc, task_id, topic)?)
    };

    // The question for the person is written by the card's own side only.
    if let Some(topic) = agent_topic {
        if patch.human_ask.is_some() && agent && !mine(topic)? && args.as_coordinator != Some(true) {
            return Err(TaskError::new("task_not_yours", "this card is not yours: you cannot write the question for the person on it. Write a comment instead."));
        }
    }
    if root && (wants_stage.is_some() || patch.status.as_deref().is_some_and(|s| s != current)) {
        if human_ask.as_deref().is_none_or(str::is_empty) && patch.status.as_deref() == Some("review") {
            human_ask = agent_ask_on_thread(svc, task_id);
            ask_from_thread = human_ask.as_deref().is_some_and(|a| !a.is_empty());
        }
        match wants_stage.clone().flatten() {
            Some(stage) => {
                if agent {
                    let owns = match agent_topic {
                        Some(topic) => mine(topic)?,
                        None => false,
                    };
                    if !owns {
                        return Err(TaskError::new("task_not_yours", "this card is not yours: you cannot move it to another column. Write a comment instead."));
                    }
                }
                next_stage = Some(checked_stage(svc, &project_id, &stage, patch.status.as_deref())?);
                let base = column_base(&stage);
                if patch.status.is_none() && base != current {
                    patch.status = Some(base.to_string());
                }
            }
            // No column named: the default column of the status.
            None => next_stage = Some(None),
        }
    }
    let to = patch.status.clone();
    let to = to.as_deref();
    // Into review without a question for the person: the card says one anyway.
    if root && to == Some("review") && current != "review" && human_ask.as_deref().is_none_or(str::is_empty) {
        let description = patch.description.clone().flatten();
        human_ask = review_ask_fallback(svc, text(&row, "description").as_deref(), None, description.as_deref());
        ask_from_thread = human_ask.as_deref().is_some_and(|a| !a.is_empty());
        ask_from_fallback = ask_from_thread;
    }
    let has_ask = |ask: &Option<String>| ask.as_deref().is_some_and(|a| !a.is_empty());
    let dispatch_state = text(&row, "dispatch_state");
    let chip = dispatch_state.as_deref();

    if let Some(to) = to {
        if !STATUSES.contains(&to) {
            return Err(invalid(format!("invalid status \"{to}\"")));
        }
        // A card the dispatcher took away is not the agent's to move.
        let released = row.get("assigned_topic_id").is_none_or(Value::is_null)
            && (matches!(chip, Some("queued" | "failed" | "blocked")) || chip == Some(PARKED_STOPPED));
        let elsewhere = assigned.is_some() && assigned.as_deref() != args.agent_topic_id.as_deref();
        if let Some(topic) = agent_topic {
            if agent && (elsewhere || released) && !is_own_step(svc, task_id, topic)? {
                return Err(TaskError::new(
                    "task_not_yours",
                    "questo task non è più assegnato a te (rimesso in coda o parcheggiato dal dispatcher): non puoi cambiarne lo stato. Se hai lavoro da consegnare, scrivilo come commento.",
                ));
            }
        }
        // An agent delivers to review; it closes only its own steps.
        if to == "done" && agent && !system_close {
            let own = match agent_topic {
                Some(topic) => is_own_step(svc, task_id, topic)?,
                None => false,
            };
            if !own {
                return Err(TaskError::new(
                    "agent_cannot_complete",
                    "agents deliver to 'review' for human approval; only a human moves 'review' → 'done' (exception: subtask steps of YOUR assigned task). Set status to 'review' instead.",
                ));
            }
        }
        if current == "done" && to != "done" && agent && text(&row, "done_actor").as_deref() == Some("human") {
            return Err(TaskError::new(
                "reopen_needs_human",
                "questa card è stata chiusa da una decisione umana (approvazione in review o spostamento sulla board): non puoi riaprirla. Se il lavoro va rifatto, scrivi un commento con il motivo e chiedi la riapertura.",
            ));
        }
        if to == "done" && has_active_children(svc, task_id)? {
            return Err(TaskError::new("open_subtasks", "task has open subtasks. Complete or archive them before marking it done."));
        }
        if to == "review" && agent && system_action.is_none() && current != "review" {
            let summary = js_text::trim(patch.summary.as_deref().unwrap_or("")).to_string();
            if summary.is_empty() {
                return Err(TaskError::new(
                    "review_needs_summary",
                    "una consegna si dichiara: richiama update_task con `summary` = 1-2 frasi su COSA hai fatto in questo turno e DOVE si guarda (anche \"niente di nuovo\" col perché). È quella la riga che la card mostra al reviewer: la cronaca dei commit non la sostituisce.",
                ));
            }
            if root {
                if let Some((missing, list)) = svc.ports.unanswered_feedback(svc.db, task_id, &summary) {
                    let owed = owed_answers_message(svc.db, task_id).map(|o| o.answers).unwrap_or_default();
                    let list = [vec![list], card_answer_lines(&owed)].concat().join("\n");
                    return Err(TaskError::new(
                        "review_unanswered_feedback",
                        format!("Mancano le risposte a {missing} feedback della persona. Nel `summary` una riga per tag, `[f:xxxxxx] sì|no: prova`:\n{list}"),
                    ));
                }
                if let Some(zone) = svc.ports.zone_check(svc.db, task_id) {
                    let note = AddCommentArgs {
                        media: Some(zone.files),
                        content: format!("Check zona ROSSO: {}. Prima, dopo e mappa (zona in blu, cambi fuori zona in rosso).", zone.reason),
                        ..system_note(task_id, String::new(), comment_project.clone())
                    };
                    let _ = comment(svc, note);
                    return Err(TaskError::new(
                        "review_zone_changed",
                        format!("Il dopo cambia cose fuori dalla zona indicata: {}. Ripristina il fuori zona e riconsegna.", zone.reason),
                    ));
                }
            }
            // The summary enters the thread before the status moves.
            comment(
                svc,
                AddCommentArgs {
                    task_id: task_id.into(),
                    author: by.into(),
                    content: summary.clone(),
                    project_id: comment_project.clone(),
                    kind: Some("delivery".into()),
                    message_id: args.message_id.clone(),
                    ..Default::default()
                },
            )?;
            for note in svc.ports.delivery_claim_notes(svc.db, task_id, comment_project.as_deref()) {
                if let Ok(note) = serde_json::from_value::<AddCommentArgs>(note) {
                    comment(svc, note)?;
                }
            }
            let missing = if root { missing_review_card_fields(&summary) } else { Vec::new() };
            if !missing.is_empty() {
                let content = format!(
                    "Consegna non leggibile dalla card: mancano {}. Alla prossima consegna scrivi il riassunto nei cinque campi.",
                    missing.join(", ")
                );
                let _ = comment(svc, system_note(task_id, content, comment_project.clone()));
            }
            let id = svc.ports.uuid();
            run(
                svc.db,
                "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) VALUES (?, ?, ?, 'review', ?, 'done', 'pending', ?)",
                &[&id, &task_id, &by, &current, &svc.ports.now()],
            )?;
        }
    }

    let mut sets = Sets::default();
    if let Some(v) = &patch.text {
        sets.text("text", v.clone());
    }
    if let Some(v) = &patch.description {
        sets.put("description", sql_text(v.clone()));
    }
    if let Some(v) = &patch.bar {
        sets.put("bar", sql_text(trimmed_or_none(v.as_deref())));
    }
    if let Some(v) = &patch.created_source {
        let kept = trimmed_or_none(v.as_deref()).map(|s| js_text::head(&s, 160));
        sets.put("created_source", sql_text(kept));
    }
    if let Some(v) = &patch.channel_topic_id {
        let link = trimmed_or_none(v.as_deref());
        if let Some(link) = &link {
            if !matches!(one(svc.db, "SELECT name, icon, project_path FROM topics WHERE id = ?", &[link]), Ok(Some(_))) {
                return Err(invalid(format!("channel chat {link} not found")));
            }
        }
        sets.put("channel_topic_id", sql_text(link));
    }
    if let Some(v) = patch.priority {
        sets.put("priority", sql_number(v));
        sets.int("priority_auto", 0);
    }
    if let Some(v) = &patch.assigned_to {
        sets.put("assigned_to", sql_text(v.clone()));
    }
    if let Some(v) = &patch.due_date {
        sets.put("due_date", sql_text(v.clone()));
    }
    if let Some(scheduled) = &patch.scheduled {
        let scheduler = trimmed_or_none(scheduled.as_ref().and_then(|s| s["by"].as_str()));
        let at = match (&scheduler, scheduled) {
            (Some(_), Some(s)) => s["at"].clone(),
            _ => Value::Null,
        };
        sets.put("scheduled_by", sql_text(scheduler.clone()));
        sets.raw("scheduled_at", &at);
        if scheduler.is_some() && chip == Some("queued") {
            sets.null("dispatch_state");
        }
    }
    if let Some(wake) = &patch.wake_at {
        let wake = trimmed_or_none(wake.as_deref());
        let mut stored = None;
        if let Some(wake) = &wake {
            let parsed = ms_of(wake).filter(|_| starts_like_instant(wake)).ok_or_else(|| invalid("wakeAt must be an ISO date"))?;
            if ms_of(&svc.ports.now()).is_some_and(|now| parsed <= now) {
                return Err(invalid("wakeAt must be in the future"));
            }
            if to.unwrap_or(&current) != "backlog" {
                return Err(invalid("wakeAt only applies to a backlog card"));
            }
            stored = Some(js::iso_time(parsed));
        }
        sets.put("wake_at", sql_text(stored));
    } else if to.is_some() {
        sets.null("wake_at");
    }
    if let Some(v) = patch.kanban_order {
        sets.put("kanban_order", sql_number(v));
    }
    if let Some(v) = &patch.output_url {
        let url = js_text::trim(v.as_deref().unwrap_or(""));
        if !url.is_empty() && !is_http_url(url) {
            return Err(invalid("output_url must be an http(s) URL"));
        }
        sets.put("output_url", sql_text((!url.is_empty()).then_some(url)));
    }
    let mut explicit_preview: Option<String> = None;
    if let Some(v) = &patch.preview_image {
        let path = js_text::trim(v.as_deref().unwrap_or("")).to_string();
        if !path.is_empty() && !std::path::Path::new(&path).has_root() {
            return Err(invalid("preview_image must be an absolute file path"));
        }
        explicit_preview = (!path.is_empty()).then_some(path);
        sets.put("preview_image", sql_text(explicit_preview.clone()));
        // A new preview supersedes a retirement.
        if explicit_preview.is_some() {
            sets.null("preview_retired_at");
            sets.null("preview_retired_reason");
        }
    }
    if let Some(v) = &patch.model {
        sets.put("model", sql_text(trimmed_or_none(v.as_deref())));
        sets.null("model_effort");
    }
    if let Some(v) = patch.topics_routing {
        sets.put("topics_routing", v.map_or(Sql::Null, |b| Sql::Integer(i64::from(b))));
    }
    if let Some(v) = &patch.machine_id {
        sets.put("machine_id", sql_text(trimmed_or_none(v.as_deref())));
        sets.null("overflowed_at");
    }
    if let Some(v) = patch.stay_local {
        sets.int("stay_local", i64::from(v));
    }
    if let Some(v) = &patch.auto_merge_intent {
        if !["board", "yes", "no", "ai_ask"].contains(&v.as_str()) {
            return Err(invalid(format!("autoMergeIntent ammette uno di: board, yes, no, ai_ask, ricevuto \"{v}\"")));
        }
        sets.text("auto_merge_intent", v.clone());
    }
    // A person's mark holds for good: it clears the dispatcher's deadline.
    if let Some(v) = &patch.stay_local_until {
        sets.put("stay_local_until", sql_text(v.clone()));
    } else if patch.stay_local.is_some() {
        sets.null("stay_local_until");
    }
    if let Some(skip) = &patch.overflow_skip {
        let part = |key: &str| skip.as_ref().map_or(Value::Null, |s| s[key].clone());
        sets.raw("overflow_skip_machine", &part("machineId"));
        sets.raw("overflow_skip_until", &part("until"));
    }
    patch.blocked_by_pr.flatten().map(super::assert_pr_number).transpose()?.into_iter().for_each(|pr| sets.int("blocked_by_pr", pr));
    // A single id replaces the whole list, as it always did.
    let blockers: Option<Vec<String>> = match (&patch.blocked_by_task_ids, &patch.blocked_by_task_id) {
        (Some(list), _) => Some(deps::clean_list(list)),
        (None, Some(one)) => Some(one.iter().filter(|b| !b.is_empty()).cloned().collect()),
        (None, None) => None,
    };
    if let Some(list) = &blockers {
        deps::assert_blockers_valid(svc, task_id, list)?;
        sets.put("blocked_by_task_id", sql_text(list.first()));
    }
    let new_parent = patch.parent_task_id.clone().flatten().filter(|p| !p.is_empty());
    if patch.parent_task_id.is_some() {
        if let Some(parent) = &new_parent {
            assert_parent_valid(svc, task_id, parent)?;
            if matches!(chip, Some("working" | "starting")) || current == "in_progress" {
                return Err(invalid("task has live work: a subtask is never dispatched on its own, so stop the agent before nesting it under a parent"));
            }
            if chip == Some("queued") {
                sets.null("dispatch_state");
            }
        }
        sets.put("parent_task_id", sql_text(new_parent.clone()));
    }
    if let Some(v) = patch.reuse_blocker_context {
        sets.int("reuse_blocker_context", i64::from(v));
    }
    if let Some(v) = patch.plan_first {
        sets.int("plan_first", i64::from(v));
    }
    if let Some(v) = &patch.requires {
        sets.put("requires", sql_text(v.as_ref().map(|list| js::stringify(&json!(list)))));
    }
    // An archived card that goes back to done keeps the day it was closed.
    if patch.completed_at.is_some() {
        if !truthy(&row, "archived") {
            return Err(invalid("completedAt si scrive solo su una card archiviata: su una card viva la data di chiusura la mette il passaggio a done"));
        }
        if to.unwrap_or(&current) != "done" {
            return Err(invalid("completedAt vale solo per una card in done"));
        }
    }
    let closed_at = || {
        patch.completed_at.clone().unwrap_or_else(|| {
            truthy_text(&row, "completed_at").filter(|_| truthy(&row, "archived")).unwrap_or_else(|| svc.ports.now())
        })
    };
    if to.is_none() {
        if let Some(at) = &patch.completed_at {
            sets.text("completed_at", at.clone());
        }
    }
    if let Some(to) = to {
        sets.text("status", to);
        sets.put("completed_at", sql_text((to == "done").then(closed_at)));
        if to == "done" {
            sets.text("done_actor", if system_close { "system" } else { recorded_actor(actor_name, Some(by)) });
            sets.null("reopened_at");
            sets.null("reopened_by");
            sets.null("reopened_actor");
        } else if current == "done" || (current == "review" && to != "review") {
            // Leaving review is a reopening as much as leaving done.
            if current == "done" {
                sets.null("done_actor");
            }
            let signature = if by.is_empty() { "system" } else { by };
            let reopened = if matches!(signature, "system" | "dispatcher") { "system" } else { recorded_actor(actor_name, Some(signature)) };
            // The machine never erases a person's mark.
            if reopened == "human" || text(&row, "reopened_actor").as_deref() != Some("human") {
                sets.text("reopened_at", svc.ports.now());
                sets.text("reopened_by", signature);
                sets.text("reopened_actor", reopened);
            }
        }
        // A card back in the queue does not carry the previous delivery.
        if (current == "done" || current == "review") && to != "done" && to != "review" {
            let branch = truthy_text(&row, "delivery_branch");
            if let Some(branch) = &branch {
                let ahead = !matches!(text(&row, "landing_state").as_deref(), Some("landed" | "superseded" | "unpushed"));
                sets.put("prior_branch", sql_text(ahead.then_some(branch.clone())));
            }
            if truthy(&row, "delivery_commit") {
                sets.raw("prior_commit", &raw(&row, "delivery_commit"));
            }
            if let Some(branch) = &branch {
                let past = format!("{} {branch}", text(&row, "past_delivery_branches").unwrap_or_default());
                sets.text("past_delivery_branches", js_text::trim(&past));
            }
            if row.get("delivery_uncommitted_files").is_some_and(|v| !v.is_null()) {
                let count = raw(&row, "delivery_uncommitted_files");
                sets.raw("prior_uncommitted_files", if truthy(&row, "delivery_uncommitted_files") { &count } else { &Value::Null });
            }
            for column in DELIVERY_SNAPSHOT_COLUMNS {
                sets.null(column);
            }
            sets.null("landing_state");
            sets.null("landing_checked_at");
            sets.int("landing_witnessed", 0);
        }
        if to == "review" && current != "review" && !truthy(&row, "delivery_branch") && truthy(&row, "prior_branch") {
            sets.raw("delivery_branch", &raw(&row, "prior_branch"));
        }
        if to == "done" {
            sets.null("dispatch_state");
        }
        // Whoever leaves todo leaves the queue.
        if to != "todo" && current == "todo" && chip == Some("queued") {
            sets.null("dispatch_state");
            sets.null("dispatch_error");
        }
        let error = text(&row, "dispatch_error");
        if to == "backlog"
            && current == "backlog"
            && !agent
            && chip == Some("blocked")
            && matches!(
                error.as_deref(),
                Some(UNRESOLVED_PROJECT_PARK_REASON | FORMER_UNRESOLVED_PROJECT_PARK_REASON | LEGACY_UNRESOLVED_PROJECT_PARK_REASON)
            )
        {
            sets.null("dispatch_state");
            sets.null("dispatch_error");
        }
        if to == "review" && matches!(chip, Some("working" | "starting")) {
            sets.text("dispatch_state", "delivered");
        }
        if to == "review" && current != "review" {
            sets.text("delivered_by", if system_action.is_some() { "system" } else { actor_name });
            sets.put("delivered_reason", sql_text(system_action.map(|s| s.reason.clone())));
            if system_action.is_some() && has_ask(&human_ask) {
                sets.text("dispatch_state", "needs_input");
            }
        }
        // A fresh mandate, or a card back from done: the fault returned, whoever reopened it.
        if to == "todo" && (fresh_mandate || current == "done") {
            sets.int("dispatch_attempts", 0);
            sets.null("dispatch_deferred_until");
        }
        if to == "todo" && fresh_mandate {
            sets.null("dispatch_error");
            if current != "todo" || chip != Some("queued") {
                sets.null("dispatch_state");
            }
        }
        if (to == "todo" && fresh_mandate) || to == "review" || to == "done" {
            sets.int("auto_requeues", 0);
            sets.null("wait_source");
            sets.int("wait_streak", 0);
            sets.null("wait_reason");
            sets.null("wait_since");
            if to == "review" {
                sets.int("visible_preview_bounces", 0);
            }
        }
        // A closed card does not wear a failure.
        if to == "done" {
            sets.null("dispatch_error");
        }
    }
    if to == Some("review") && current != "review" {
        sets.text("review_at", svc.ports.now());
    }
    if let Some(stage) = &next_stage {
        if stage.is_some() || row.get("stage").is_some_and(|v| !v.is_null()) {
            sets.put("stage", sql_text(stage.clone()));
        }
    }
    // A land a person already decided has no sight-ok left to ask.
    if human_ask.as_deref().is_some_and(|a| !a.is_empty() && svc.ports.asks_sight_ok(a)) && to == Some("review") && text(&row, "land_intent").as_deref() == Some("human") {
        human_ask = None;
        ask_from_thread = true;
    }
    if patch.human_ask.is_some() || ask_from_thread {
        sets.put("human_ask", sql_text(human_ask.clone()));
        let server_wrote = ask_from_fallback || (patch.human_ask.is_some() && (system_action.is_some() || by == "system"));
        let agent_wrote = has_ask(&human_ask) && !server_wrote && agent && by != "system";
        let declared = parse_ask_class(patch.human_ask_class.as_ref().and_then(|c| c.as_deref()));
        let class = declared.filter(|c| !(c == "system" && agent_wrote));
        let class = class.or_else(|| server_wrote.then(|| "system".to_string())).filter(|_| has_ask(&human_ask));
        sets.put("human_ask_class", sql_text(class));
        sets.put("human_ask_by", sql_text(agent_wrote.then_some("agent")));
        let value = |p: &Patch<String>| match p { Some(Some(v)) => Value::from(v.as_str()), _ => Value::Null };
        let sent = crate::service::ask_fields::Sent {
            options: match &patch.human_ask_options { Some(Some(v)) => Value::from(v.clone()), _ => Value::Null },
            short: value(&patch.human_ask_short),
            yes: value(&patch.human_ask_yes),
            kind: value(&patch.human_ask_kind),
            topic: value(&patch.human_ask_topic),
        };
        let kept = row.get("human_ask_fields").and_then(Value::as_str);
        if let Some(next) = crate::service::ask_fields::next_ask_fields(kept, human_ask.as_deref(), &sent, by) {
            sets.put("human_ask_fields", sql_text(next));
        }
    } else if row.get("human_ask").is_some_and(|v| !v.is_null()) && to.is_some_and(|t| t != "review" && t != "done") {
        sets.null("human_ask");
        sets.null("human_ask_class");
        sets.null("human_ask_by");
    }
    // A card moved to another machine no longer waits for the old one.
    let moved = patch.machine_id.as_ref().is_some_and(|m| m.as_deref() != text(&row, "machine_id").as_deref())
        || (patch.stay_local == Some(true) && !truthy(&row, "stay_local"));
    let waiting = row.get("wait_reason").is_some_and(|v| !v.is_null()) || row.get("wait_since").is_some_and(|v| !v.is_null());
    if moved && waiting && to.is_none() {
        sets.int("wait_streak", 0);
        sets.null("wait_reason");
        sets.null("wait_since");
        sets.null("wait_source");
    }
    sets.text("updated_at", svc.ports.now());

    let assignments: Vec<String> = sets.columns.iter().map(|c| format!("{c} = ?")).collect();
    sets.values.push(Sql::Text(task_id.to_string()));
    svc.db.execute(
        &format!("UPDATE tasks SET {} WHERE id = ?", assignments.join(", ")),
        params_from_iter(sets.values.iter().map(|v| v as &dyn ToSql)),
    )?;
    blockers.as_ref().map(|list| deps::set_extra_blockers(svc, task_id, list)).transpose()?;
    super::settle_pr_wait(svc, task_id, patch.blocked_by_pr)?;
    if to == Some("todo") {
        deps::assign_agent_in_todo(svc, task_id)?;
    }
    if to == Some("done") && current != "done" {
        svc.ports.card_closed(task_id);
    }

    // A permanent pin says why on the thread.
    if patch.stay_local == Some(true) && patch.stay_local_until.is_none() && by != "dispatcher" {
        let reason = js_text::trim(patch.stay_local_reason.as_ref().and_then(|r| r.as_deref()).unwrap_or(""));
        let content = if reason.is_empty() {
            "«Solo Mac», senza scadenza: pin manuale, nessuna ragione scritta.".to_string()
        } else {
            format!("«Solo Mac», senza scadenza: {reason}")
        };
        let _ = comment(svc, AddCommentArgs { task_id: task_id.into(), author: by.into(), content, kind: Some("service".into()), ..Default::default() });
    }
    if let Some(parent) = &new_parent {
        release_container_from_card_contract(svc, parent)?;
    }
    // A card that leaves review takes its approval request with it.
    if current == "review" && to.is_some_and(|t| t != "review") {
        let outcome = if to == Some("done") { "approved" } else { "expired" };
        settle_review_approval(svc, task_id, outcome, by, &svc.ports.now(), None);
        svc.ports.mark_task_notifications_seen(svc.db, task_id);
    }
    if let Some(to) = to.filter(|t| *t != current) {
        log_status(svc, task_id, &current, to, by, args.status_reason.as_deref(), origin);
    }
    if to == Some("review") {
        svc.ports.promote_review_preview(svc.db, task_id);
    }
    if to == Some("review") && root && has_ask(&human_ask) && !ask_from_fallback {
        if let Some(latest) = get_task_row(svc, task_id)? {
            let card = json!({
                "id": task_id, "text": raw(&latest, "text"), "projectId": raw(&latest, "project_id"), "humanAsk": human_ask,
                "humanAskClass": raw(&latest, "human_ask_class"), "channelTopicId": raw(&latest, "channel_topic_id"),
                "previewImage": raw(&latest, "preview_image"),
            });
            svc.ports.open_review_thread(svc.db, &card);
        }
    }
    if let Some(path) = &explicit_preview {
        svc.ports.note_duplicate_preview(svc.db, task_id, path);
    }
    // Parking a child the parent waits for is said at once; one already parked raises nothing.
    let was_parked = matches!(current.as_str(), "backlog" | "todo") && !crate::pure::board::ACTIVE_DISPATCH_STATES.contains(&chip.unwrap_or(""));
    let parent = truthy_text(&row, "parent_task_id");
    if let (Some(to @ ("backlog" | "todo")), Some(parent)) = (to, &parent) {
        if current != to && !was_parked {
            parked_child_raised_stall(svc, parent, task_id, by);
        }
    }
    if to == Some("done") && current != "done" {
        if let Some(parent) = &parent {
            child_left_flight(svc, parent, by, &|id, by| super::ask_parked_children(svc, id, Some(by), false).map(|_| ()));
        }
        release_waits_on_blocker(svc, task_id, &svc.ports.now())?;
    }
    // A recurring agent card that only reports closes itself.
    let real_question = has_ask(&human_ask) && !ask_from_fallback;
    if to == Some("review")
        && current != "review"
        && agent
        && system_action.is_none()
        && parent.is_none()
        && svc.ports.report_closes_itself(svc.db, task_id, real_question, patch.summary.as_deref())
        && !has_active_children(svc, task_id)?
    {
        return update(
            svc,
            &UpdateArgs {
                task_id: task_id.into(),
                actor: Actor::Agent,
                by: "system".into(),
                patch: UpdateTaskPatch { status: Some("done".into()), ..Default::default() },
                project_id: args.project_id.clone(),
                status_reason: Some("recurring report with no question".into()),
                system_action: Some(SystemAction {
                    reason: "recurring_report".into(),
                    close_proof: Some(js_text::trim(patch.summary.as_deref().unwrap_or("")).to_string()),
                }),
                ..Default::default()
            },
        );
    }
    reread(svc, task_id)
}
