//! `tasks-owners.ts`: WHO DOES EACH STEP, and "I'll take it" / "Give it back to
//! the AI" (KANBAN-RECON-03, 04). Two doors:
//!
//! - the board's, for a person. Anything that hands a step to the AI needs the
//!   person's verified gesture; handing it to a person only needs the interface.
//! - the session's, for a chat acting on the words a person typed in it: it can
//!   only ever set `person`, and the quoted sentence stays on the card.

use serde_json::{json, Value};

use crate::call::{field, match_route, not_found, object, ok, param, refuse, status, str_of, task_not_found, truthy, utf16_head, Call, Routed};
use crate::patch::js_trim;
use crate::ports::PortError;

const QUOTE_MAX: usize = 300;
const STEPS: [&str; 4] = ["work", "review", "approval", "conflict"];
const STEP_OWNERS: [&str; 3] = ["ai", "person", "ai_ask"];
const HAND_BACK_NOTE_PREFIX: &str = "Card ridata all'AI."; // allow-italian: user-facing board note
/// `spawnCapped` of `ci-evidence.ts`.
const GIT_TIMEOUT_MS: u64 = 60_000;

fn step_words(step: &str) -> &'static str {
    match step {
        "work" => "il lavoro",         // allow-italian: user-facing board note
        "review" => "la revisione",    // allow-italian: user-facing board note
        "approval" => "l'approvazione", // allow-italian: user-facing board note
        _ => "i conflitti",            // allow-italian: user-facing board note
    }
}

fn owner_words(owner: &str) -> &'static str {
    match owner {
        "ai" => "l'AI",             // allow-italian: user-facing board note
        "person" => "una persona",  // allow-italian: user-facing board note
        _ => "l'AI, che poi chiede", // allow-italian: user-facing board note
    }
}

fn person_only(call: &Call, what: &str) -> Routed {
    status(403, call.ports.person_only_body(json!(what))?)
}

fn bad_input(error: &str) -> Routed {
    refuse(400, error, "invalid_input")
}

fn verified(call: &Call) -> Result<bool, PortError> {
    Ok(truthy(&call.ports.is_verified_person(call.headers())?))
}

fn by_interface(call: &Call) -> Result<bool, PortError> {
    Ok(truthy(&call.ports.is_person_by_interface(call.headers())?))
}

/// `{ step, owner }` of a body; `None` when either is not one of the words.
fn choice_of(body: &Value) -> Option<(String, Option<String>)> {
    let step = str_of(body, "step").filter(|s| STEPS.contains(s))?;
    let owner = match body.get("owner")? {
        Value::Null => None,
        Value::String(owner) if STEP_OWNERS.contains(&owner.as_str()) => Some(owner.clone()),
        _ => return None,
    };
    Some((step.to_string(), owner))
}

/// Who is acting, on which card.
struct Gesture<'a> {
    project_id: &'a str,
    actor: &'a str,
    quote: Option<&'a str>,
}

impl Gesture<'_> {
    fn quoted(&self) -> String {
        self.quote.map(|q| format!(" Dalla chat: «{q}».")).unwrap_or_default() // allow-italian: user-facing board note
    }

    fn fresh(&self, call: &Call, task_id: &str) -> Result<Value, PortError> {
        call.task(task_id, Some(self.project_id))?.ok_or_else(|| PortError::new("task not found"))
    }

    fn announce(&self, call: &Call, task_id: &str) -> Result<Value, PortError> {
        let task = self.fresh(call, task_id)?;
        call.task_updated(self.project_id, task.clone())?;
        Ok(task)
    }

    /// The change stands without its line.
    fn note(&self, call: &Call, task_id: &str, content: String) {
        if let Err(error) = call.comment(json!({ "taskId": task_id, "projectId": self.project_id, "author": "system", "kind": "service", "content": content })) {
            eprintln!("[owners] note on {task_id} not written: {error}");
        }
    }

    /// Stops the live turn and leaves the card, its topic and its files exactly where they are.
    fn stop_turn(&self, call: &Call, task: &Value) -> Result<(), PortError> {
        let id = field(task, "id");
        let dispatching = call.has("dispatcher")?;
        // A run on another machine is not a local turn: it is cancelled there.
        if dispatching {
            if let Err(error) = call.ports.dispatcher_cancel_remote_run(json!(id)) {
                eprintln!("[owners] remote run of {id} not cancelled: {error}");
            }
        }
        if !matches!(str_of(task, "status"), Some("in_progress" | "todo")) {
            return Ok(());
        }
        call.ports.cut_live_turn(task.clone(), json!("card taken by a person"), json!("user"))?;
        if dispatching {
            call.ports.dispatcher_on_leave_todo(json!(id))?;
        }
        if truthy(&task["dispatchState"]) {
            // The chip follows the next pass.
            let _ = call.ports.svc_set_dispatch_state(json!(id), Value::Null);
        }
        Ok(())
    }

    fn take(&self, call: &Call, task: &Value) -> Result<Value, PortError> {
        let id = field(task, "id");
        // The hold is written first: the aborted turn's end finds the card taken and does not resume it.
        if truthy(&call.ports.owners_take(json!(id), json!(self.actor), json!(self.quote))?) {
            // The hold stands even when the turn could not be stopped: said in the log, never a refusal.
            if let Err(error) = self.stop_turn(call, task) {
                eprintln!("[owners] turn of {id} not stopped: {error}");
            }
            self.note(call, &id, format!("Presa in mano da una persona: nessuna automazione tocca la card finché non la ridà all'AI. Il lavoro già fatto, i file e la conversazione restano.{}", self.quoted())); // allow-italian: user-facing board note
        }
        self.announce(call, &id)
    }

    fn set_step(&self, call: &Call, task: &Value, step: &str, owner: Option<&str>) -> Result<Value, PortError> {
        let id = field(task, "id");
        if call.ports.owners_card_choice(json!(id), json!(step))?.as_str() == owner {
            return Ok(task.clone());
        }
        let settings = call.ports.svc_get_board_settings(json!(self.project_id))?;
        let work_before = call.ports.owners_work_of(json!(id), settings["dispatchAutoMerge"].clone())?;
        call.ports.owners_set_card_choice(object([
            ("cardId", Some(json!(id))),
            ("step", Some(json!(step))),
            ("owner", Some(json!(owner))),
            ("actor", Some(json!(self.actor))),
            ("quote", Some(json!(self.quote))),
        ]))?;
        let now = owner.map_or("vale la scelta della board".to_string(), |o| format!("decide {}", owner_words(o))); // allow-italian: user-facing board note
        self.note(call, &id, format!("Per {} ora {now}.{}", step_words(step), self.quoted())); // allow-italian: user-facing board note
        // The work handed back to the AI on a card nobody is working: it goes on from where it is.
        if step == "work" && work_before == "person" {
            self.carry_on(call, &id, "Il lavoro torna all'AI.")?; // allow-italian: user-facing board note
        }
        self.announce(call, &id)
    }

    /// Puts an open card with no live turn back on its way.
    fn carry_on(&self, call: &Call, task_id: &str, message: &str) -> Result<(), PortError> {
        if !call.has("dispatcher")? || truthy(&call.ports.agent_barred(json!(task_id))?) {
            return Ok(());
        }
        let task = self.fresh(call, task_id)?;
        let enter = |call: &Call| call.ports.dispatcher_on_enter_todo(json!(self.project_id), json!(task_id)).map(drop);
        match str_of(&task, "status") {
            Some("todo") => enter(call)?,
            Some("in_progress") if truthy(&task["assignedTopicId"]) => {
                let person = call.constant("PERSON")?;
                if let Err(error) = call.ports.dispatcher_resume(json!(task_id), json!(message), json!({ "origin": person })) {
                    eprintln!("[owners] resume of {task_id} failed: {error}");
                }
            }
            Some("in_progress") => {
                let requeue = json!({ "taskId": task_id, "actor": "human", "by": "system", "projectId": self.project_id, "patch": { "status": "todo" } });
                if let Err(error) = call.ports.svc_update(requeue).and_then(|_| enter(call)) {
                    eprintln!("[owners] {task_id} not requeued: {error}");
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// `null`: nobody had taken the card.
    fn give_back(&self, call: &Call, task: &Value) -> Result<Option<Value>, PortError> {
        let id = field(task, "id");
        let since = call.ports.owners_held_since(json!(id))?;
        let brief = hand_back_brief(call, &id, since.as_str());
        if !truthy(&call.ports.owners_give_back(json!(id), json!(self.actor))?) {
            return Ok(None);
        }
        let message = format!("{HAND_BACK_NOTE_PREFIX} Riparti da quello che trovi, non da capo.\n{brief}"); // allow-italian: user-facing board note
        self.note(call, &id, message.clone());
        // A delivery in review may have moved: read its commit again, so the next step starts from it.
        if str_of(task, "status") == Some("review") {
            if let Err(error) = call.ports.capture_delivery(json!(id)) {
                eprintln!("[owners] delivery of {id} not read again: {error}");
            }
        }
        self.carry_on(call, &id, &message)?;
        self.announce(call, &id).map(Some)
    }
}

/// What the person did while the card was theirs: their commits and comments, for the agent.
fn hand_back_brief(call: &Call, task_id: &str, since: Option<&str>) -> String {
    let mut lines: Vec<String> = Vec::new();
    let git = |cwd: &str, args: Value| -> Option<String> {
        let out = call.ports.run_git(json!(cwd), args, json!(GIT_TIMEOUT_MS), Value::Null).ok()?;
        let text = js_trim(str_of(&out, "stdout").unwrap_or("")).to_string();
        (out["code"] == json!(0) && !text.is_empty()).then_some(text)
    };
    // No checkout to read: the thread still says what happened.
    let checkout = call.ports.task_checkout_ref(json!(task_id), Value::Null).unwrap_or(Value::Null);
    if let (Some(cwd), Some(since)) = (str_of(&checkout, "cwd"), since) {
        if let Some(log) = git(cwd, json!(["log", format!("--since={since}"), "--max-count=20", "--format=%h %an: %s"])) {
            lines.push("Modifiche salvate nel frattempo:".into()); // allow-italian: user-facing board note
            lines.extend(log.split('\n').map(|l| format!("- {l}")));
        }
        if git(cwd, json!(["status", "--porcelain"])).is_some() {
            lines.push("Nei file ci sono modifiche non ancora salvate: controllale prima di toccare.".into()); // allow-italian: user-facing board note
        }
    }
    let thread = call.get(task_id, None).ok().flatten().unwrap_or(Value::Null);
    let said: Vec<&str> = thread["comments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| str_of(c, "author") == Some("user") && str_of(c, "kind") == Some("comment"))
        .filter(|c| since.is_none_or(|s| str_of(c, "createdAt").is_some_and(|at| at >= s)))
        .filter_map(|c| str_of(c, "content"))
        .collect();
    if !said.is_empty() {
        lines.push("Commenti della persona:".into()); // allow-italian: user-facing board note
        lines.extend(said[said.len().saturating_sub(10)..].iter().map(|c| format!("- {}", utf16_head(c, 500))));
    }
    if lines.is_empty() {
        return "Nessuna modifica né commento nuovo nel frattempo.".into(); // allow-italian: user-facing board note
    }
    lines.join("\n")
}

fn board_owners(call: &mut Call, project_id: &str, write: bool) -> Routed {
    if write {
        let body = call.body();
        if !verified(call)? {
            return person_only(call, "changing who does a step on a board");
        }
        let Some((step, owner)) = choice_of(&body) else { return bad_input("send { step, owner } (owner: ai, person, ai_ask or null)") };
        // `approval` ai/person IS the board's merge switch: one setting, not two.
        if step == "approval" {
            if let Some(owner) = owner.as_deref().filter(|o| *o != "ai_ask") {
                call.ports.svc_update_board_settings(json!(project_id), json!({ "dispatchAutoMerge": owner == "ai" }))?;
            }
        }
        call.ports.owners_set_board_choice(json!(project_id), json!(step), json!(owner))?;
        let settings = call.ports.svc_get_board_settings(json!(project_id))?;
        call.broadcast(json!({ "type": "board:settings", "projectId": project_id, "settings": settings }))?;
    }
    let settings = call.ports.svc_get_board_settings(json!(project_id))?;
    ok(object([("choices", Some(call.ports.owners_board_choices(json!(project_id))?)), ("autoMerge", settings.get("dispatchAutoMerge").cloned())]))
}

fn card_gesture(call: &mut Call, door: &str, project_id: &str, task_id: &str) -> Routed {
    let Some(task) = call.task(task_id, Some(project_id))? else { return task_not_found() };
    let person = Gesture { project_id, actor: "user", quote: None };
    match door {
        "take" => {
            if !by_interface(call)? {
                return person_only(call, "taking a card");
            }
            if str_of(&task, "status") == Some("done") {
                return refuse(409, "the card is closed", "invalid_transition");
            }
            ok(person.take(call, &task)?)
        }
        "give-back" => {
            if !verified(call)? {
                return person_only(call, "giving a card back to the AI");
            }
            match person.give_back(call, &task)? {
                Some(back) => ok(back),
                None => refuse(409, "nobody took this card", "invalid_transition"),
            }
        }
        "review-ok" => {
            if !verified(call)? {
                return person_only(call, "clearing a review");
            }
            let commit = str_of(&task, "deliveryCommit").filter(|c| !c.is_empty() && str_of(&task, "status") == Some("review"));
            let Some(commit) = commit else { return refuse(409, "there is no delivered commit to clear", "invalid_transition") };
            call.ports.owners_review_ok(json!(task_id), json!(commit))?;
            ok(person.announce(call, task_id)?)
        }
        _ => {
            let body = call.body();
            let Some((step, owner)) = choice_of(&body) else { return bad_input("send { step, owner } (owner: ai, person, ai_ask or null)") };
            // Only `person` tightens; everything else can take `person` away.
            let allowed = if owner.as_deref() == Some("person") { by_interface(call)? } else { verified(call)? };
            if !allowed {
                return person_only(call, "changing who does a step");
            }
            ok(person.set_step(call, &task, &step, owner.as_deref())?)
        }
    }
}

/// `createOwnerRoutes`: `None` = not one of these routes.
pub(crate) fn owner_routes(call: &mut Call, path: &str) -> Result<Option<Routed>, PortError> {
    let method = call.req.method.clone();
    if let Some(p) = match_route(path, "/api/boards/:projectId/step-owners")?.filter(|_| matches!(method.as_str(), "GET" | "PUT")) {
        return Ok(Some(call.tried(|call| board_owners(call, param(&p, "projectId"), method == "PUT"))));
    }
    let doors = [
        ("PUT", "step-owners", "/api/boards/:projectId/tasks/:taskId/step-owners"),
        ("POST", "take", "/api/boards/:projectId/tasks/:taskId/take"),
        ("POST", "give-back", "/api/boards/:projectId/tasks/:taskId/give-back"),
        ("POST", "review-ok", "/api/boards/:projectId/tasks/:taskId/review-ok"),
    ];
    for (verb, door, pattern) in doors {
        if let Some(p) = match_route(path, pattern)?.filter(|_| method == verb) {
            return Ok(Some(call.tried(|call| card_gesture(call, door, param(&p, "projectId"), param(&p, "taskId")))));
        }
    }
    Ok(None)
}

/// The chat's door: "I'll do this one" typed by a person. It can only set
/// `person` (one step, or the whole card), and the sentence is required.
pub(crate) fn hand_card_to_person(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    let body = call.body();
    call.tried(|call| {
        let quote = utf16_head(js_trim(str_of(&body, "quote").unwrap_or("")), QUOTE_MAX);
        if quote.is_empty() {
            return bad_input("quote is required: the person's own words asking to do it themselves");
        }
        if body.get("owner").is_some_and(|o| o != "person") {
            return refuse(403, "a chat can only hand a step to the person: giving it back to the AI is the person's, from the card", "person_only");
        }
        let step = match body.get("step") {
            None => None,
            Some(step) => match step.as_str().filter(|s| STEPS.contains(s)) {
                Some(step) => Some(step),
                None => return bad_input("step must be work, review, approval or conflict"),
            },
        };
        let Some(task) = call.task(task_id, Some(project_id))? else { return not_found("task not found") };
        if str_of(&task, "status") == Some("done") {
            return refuse(409, "the card is closed", "invalid_transition");
        }
        let person = Gesture { project_id, actor: "user:chat", quote: Some(&quote) };
        ok(match step {
            None => person.take(call, &task)?,
            Some(step) => person.set_step(call, &task, step, Some("person"))?,
        })
    })
}
