//! Who does each step, "I'll take it" and "Give it back to the AI"
//! (`routes/tasks-owners.ts`, KANBAN-RECON-03, 04). Two doors: the board's, for
//! a person (handing anything to the AI needs the verified gesture), and the
//! chat's, which can only set `person` and keeps the quoted sentence. The
//! actions are here, the routes in `owners_routes.rs`.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::{js, step_owners};

use crate::call::{field, str_of, truthy, utf16_head, Call};
use crate::patch::js_trim;
use crate::ports::PortError;

const HAND_BACK_NOTE_PREFIX: &str = "Card ridata all'AI."; // allow-italian: user-facing board note

fn step_words(step: &str) -> &'static str {
    match step {
        "work" => "il lavoro",          // allow-italian: user-facing board note
        "review" => "la revisione",     // allow-italian: user-facing board note
        "approval" => "l'approvazione", // allow-italian: user-facing board note
        _ => "i conflitti",             // allow-italian: user-facing board note
    }
}

fn owner_words(owner: &str) -> &'static str {
    match owner {
        "ai" => "l'AI",                 // allow-italian: user-facing board note
        "person" => "una persona",      // allow-italian: user-facing board note
        _ => "l'AI, che poi chiede",    // allow-italian: user-facing board note
    }
}

pub(crate) fn now() -> String {
    js::iso_time(js::now_ms())
}

fn quoted(quote: Option<&str>) -> String {
    quote.map(|q| format!(" Dalla chat: «{q}».")).unwrap_or_default() // allow-italian: user-facing board note
}

pub(crate) fn read<T>(call: &Call, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, PortError> {
    call.ports.db().read_blocking(query).map_err(|e| PortError::new(e.to_string()))
}

/// One transaction: a change and its line in the log land together.
pub(crate) fn write<T>(call: &Call, change: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, PortError> {
    call.ports
        .db()
        .write_blocking(|db| {
            let tx = db.unchecked_transaction()?;
            let done = change(&tx)?;
            tx.commit()?;
            Ok(done)
        })
        .map_err(|e| PortError::new(e.to_string()))
}

fn log(db: &Connection, card: &str, step: &str, owner: Option<&str>, actor: &str, quote: Option<&str>) -> rusqlite::Result<()> {
    db.execute("INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES (?, ?, ?, ?, ?, ?)", params![card, step, owner, actor, quote, now()])?;
    Ok(())
}

fn touch(db: &Connection, card: &str) -> rusqlite::Result<()> {
    db.execute("UPDATE tasks SET updated_at = ? WHERE id = ?", params![now(), card])?;
    Ok(())
}

pub(crate) fn auto_merge(call: &Call, project_id: &str) -> Result<bool, PortError> {
    Ok(truthy(&call.ports.svc_get_board_settings(json!(project_id))?["dispatchAutoMerge"]))
}

pub(crate) fn announce(call: &Call, project_id: &str, task_id: &str) -> Result<Value, PortError> {
    let task = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
    call.task_updated(project_id, task.clone())?;
    Ok(task)
}

/// Best effort: the change stands without its line.
fn note(call: &Call, project_id: &str, task_id: &str, content: String) {
    let _ = call.comment(json!({ "taskId": task_id, "projectId": project_id, "author": "system", "kind": "service", "content": content }));
}

/// Stops the live turn and leaves the card, its topic and its files where they are.
/// A run on a paired machine needs no cancel here: this server delegates none.
fn stop_turn(call: &Call, task: &Value) -> Result<(), PortError> {
    if !matches!(str_of(task, "status"), Some("in_progress" | "todo")) {
        return Ok(());
    }
    call.ports.cut_live_turn(task.clone(), json!("card taken by a person"), json!("user"))?;
    if call.has("dispatcher")? {
        call.ports.dispatcher_on_leave_todo(task["id"].clone())?;
    }
    if str_of(task, "dispatchState").is_some_and(|s| !s.is_empty()) {
        // The chip follows the next pass when this fails.
        let _ = call.ports.svc_set_dispatch_state(task["id"].clone(), Value::Null);
    }
    Ok(())
}

pub(crate) fn take(call: &Call, project_id: &str, task: &Value, actor: &str, quote: Option<&str>) -> Result<Value, PortError> {
    let id = field(task, "id");
    if !read(call, |db| step_owners::is_held(db, &id))? {
        write(call, |db| {
            db.execute("INSERT INTO card_holds (card_id, held_by, quote, held_at) VALUES (?, ?, ?, ?) ON CONFLICT(card_id) DO NOTHING", params![id, actor, quote, now()])?;
            touch(db, &id)?;
            log(db, &id, "take", Some("person"), actor, quote)
        })?;
        // The hold is written first: the end of the aborted turn finds the card taken.
        stop_turn(call, task)?;
        note(call, project_id, &id, format!("Presa in mano da una persona: nessuna automazione tocca la card finché non la ridà all'AI. Il lavoro già fatto, i file e la conversazione restano.{}", quoted(quote))); // allow-italian: user-facing board note
    }
    announce(call, project_id, &id)
}

/// The card's stored choice for a step; `approval` is the card's merge intent.
fn card_choice(db: &Connection, card: &str, step: &str) -> rusqlite::Result<Option<String>> {
    if step == "approval" {
        let intent: Option<Option<String>> = db.query_row("SELECT auto_merge_intent FROM tasks WHERE id = ?", [card], |r| r.get(0)).optional()?;
        return Ok(match intent.flatten().as_deref() {
            Some("yes") => Some("ai".into()),
            Some("no") => Some("person".into()),
            Some("ai_ask") => Some("ai_ask".into()),
            _ => None,
        });
    }
    if !step_owners::has_tables(db)? {
        return Ok(None);
    }
    db.query_row("SELECT owner FROM card_step_owners WHERE card_id = ? AND step = ?", [card, step], |r| r.get(0)).optional()
}

pub(crate) fn set_step(call: &Call, project_id: &str, task: &Value, step: &str, owner: Option<&str>, actor: &str, quote: Option<&str>) -> Result<Value, PortError> {
    let id = field(task, "id");
    if read(call, |db| card_choice(db, &id, step))?.as_deref() == owner {
        return Ok(task.clone());
    }
    let merge = auto_merge(call, project_id)?;
    let work_before = read(call, |db| step_owners::card_owners(db, &id, merge))?.work;
    write(call, |db| {
        if step == "approval" {
            let intent = match owner {
                Some("ai") => "yes",
                Some("person") => "no",
                Some(_) => "ai_ask",
                None => "board",
            };
            db.execute("UPDATE tasks SET auto_merge_intent = ? WHERE id = ?", [intent, id.as_str()])?;
        } else if let Some(owner) = owner {
            db.execute("INSERT INTO card_step_owners (card_id, step, owner) VALUES (?, ?, ?) ON CONFLICT(card_id, step) DO UPDATE SET owner = excluded.owner", [id.as_str(), step, owner])?;
        } else {
            db.execute("DELETE FROM card_step_owners WHERE card_id = ? AND step = ?", [id.as_str(), step])?;
        }
        touch(db, &id)?;
        log(db, &id, step, owner, actor, quote)
    })?;
    let who = owner.map_or_else(|| "vale la scelta della board".to_string(), |o| format!("decide {}", owner_words(o))); // allow-italian: user-facing board note
    note(call, project_id, &id, format!("Per {} ora {who}.{}", step_words(step), quoted(quote))); // allow-italian: user-facing board note
    // The work handed back on a card nobody is working: it goes on from where it is.
    if step == "work" && work_before == "person" {
        carry_on(call, project_id, &id, "Il lavoro torna all'AI.")?; // allow-italian: user-facing board note
    }
    announce(call, project_id, &id)
}

/// Puts an open card with no live turn back on its way.
fn carry_on(call: &Call, project_id: &str, task_id: &str, message: &str) -> Result<(), PortError> {
    if !call.has("dispatcher")? || read(call, |db| step_owners::agent_barred(db, task_id))? {
        return Ok(());
    }
    let Some(task) = call.task(task_id, Some(project_id))? else { return Ok(()) };
    let bound = str_of(&task, "assignedTopicId").is_some_and(|t| !t.is_empty());
    let outcome = match str_of(&task, "status") {
        Some("todo") => call.ports.dispatcher_on_enter_todo(json!(project_id), json!(task_id)).map(|_| ()),
        Some("in_progress") if bound => call.ports.dispatcher_resume(json!(task_id), json!(message), json!({ "origin": { "kind": "person" } })).map(|_| ()),
        Some("in_progress") => call
            .ports
            .svc_update(json!({ "taskId": task_id, "actor": "human", "by": "system", "projectId": project_id, "patch": { "status": "todo" } }))
            .and_then(|_| call.ports.dispatcher_on_enter_todo(json!(project_id), json!(task_id)))
            .map(|_| ()),
        _ => Ok(()),
    };
    if let Err(error) = outcome {
        eprintln!("[owners] {task_id} not carried on: {error}");
    }
    Ok(())
}

fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git").args(args).current_dir(cwd).output().ok()?;
    out.status.success().then(|| js_trim(&String::from_utf8_lossy(&out.stdout)).to_string())
}

/// What the person did while the card was theirs: their commits and comments, for the agent.
fn hand_back_brief(call: &Call, task_id: &str, since: Option<&str>) -> Result<String, PortError> {
    let mut lines: Vec<String> = Vec::new();
    let checkout = if call.has("taskCheckoutRef")? { call.ports.task_checkout_ref(json!(task_id), Value::Null)? } else { Value::Null };
    if let (Some(cwd), Some(since)) = (str_of(&checkout, "cwd"), since) {
        if let Some(log) = git(cwd, &["log", &format!("--since={since}"), "--max-count=20", "--format=%h %an: %s"]).filter(|l| !l.is_empty()) {
            lines.push("Modifiche salvate nel frattempo:".into()); // allow-italian: user-facing board note
            lines.extend(log.lines().map(|l| format!("- {l}")));
        }
        if git(cwd, &["status", "--porcelain"]).is_some_and(|d| !d.is_empty()) {
            lines.push("Nei file ci sono modifiche non ancora salvate: controllale prima di toccare.".into()); // allow-italian: user-facing board note
        }
    }
    let got = call.get(task_id, None)?.unwrap_or(Value::Null);
    let comments: Vec<String> = got["comments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["author"] == "user" && c["kind"] == "comment" && since.is_none_or(|s| str_of(c, "createdAt").is_some_and(|at| at >= s)))
        .map(|c| format!("- {}", utf16_head(str_of(c, "content").unwrap_or(""), 500)))
        .collect();
    if !comments.is_empty() {
        lines.push("Commenti della persona:".into()); // allow-italian: user-facing board note
        lines.extend(comments.iter().skip(comments.len().saturating_sub(10)).cloned());
    }
    Ok(if lines.is_empty() { "Nessuna modifica né commento nuovo nel frattempo.".into() } else { lines.join("\n") }) // allow-italian: user-facing board note
}

/// `None` when nobody had taken the card.
pub(crate) fn give_back(call: &Call, project_id: &str, task: &Value, actor: &str) -> Result<Option<Value>, PortError> {
    let id = field(task, "id");
    let cards = [(id.clone(), project_id.to_string())];
    let since = read(call, |db| step_owners::read_ownership(db, &cards, &Default::default()))?
        .get(&id)
        .and_then(|o| o["hold"]["at"].as_str().map(String::from));
    let brief = hand_back_brief(call, &id, since.as_deref())?;
    let gone = write(call, |db| {
        let gone = db.execute("DELETE FROM card_holds WHERE card_id = ?", [&id])? > 0;
        if gone {
            touch(db, &id)?;
            log(db, &id, "give_back", Some("ai"), actor, None)?;
        }
        Ok(gone)
    })?;
    if !gone {
        return Ok(None);
    }
    let message = format!("{HAND_BACK_NOTE_PREFIX} Riparti da quello che trovi, non da capo.\n{brief}"); // allow-italian: user-facing board note
    note(call, project_id, &id, message.clone());
    // A delivery in review may have moved: its commit is read again.
    if str_of(task, "status") == Some("review") {
        if let Err(error) = call.ports.capture_delivery(json!(id)) {
            eprintln!("[owners] delivery of {id} not read again: {error}");
        }
    }
    carry_on(call, project_id, &id, &message)?;
    Ok(Some(announce(call, project_id, &id)?))
}
