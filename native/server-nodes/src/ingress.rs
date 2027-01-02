//! The writes of `/api/nodes/{runs,delegated-runs}`: a card mirrored from
//! another machine is born, and dies, here.

use std::path::Path;

use base64::Engine;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::ports::{CardError, NewCard, NotWired};
use crate::serve::{now_ms, strip, unclaimed, uuid, Call, Fail, Nodes, Routed};
use crate::{coded, error_response, json_answer, match_one, repo, runs, scope, Answer, Body, Identity, Request};

const RUN_KEY_PREFIX: &str = "node-run:";

/// `isPlainBranchName`.
fn is_plain_branch_name(name: &str) -> bool {
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'.' || b == b'_';
    name.len() <= 200
        && name.bytes().next().is_some_and(word)
        && name.bytes().all(|b| word(b) || b == b'/' || b == b'-')
        && !name.contains("..")
        && !name.ends_with('/')
        && !name.ends_with(".lock")
}

/// The `topics.mainBranch` this node wrote for a hub: another value there was set
/// by hand, and is neither replaced nor removed.
const FROM_HUB: &str = "topics.mainBranchFromHub";

/// What the hub declares for the repository holds on this checkout too: measure,
/// land and the agent's texts read it from git's config.
fn declare_work_branch(path: &str, work: Option<&str>) {
    let read = |key: &str| {
        let answer = repo::git(path, &["config", "--get", key]);
        (answer.0 == 0).then(|| answer.1.trim().to_owned())
    };
    let current = read("topics.mainBranch");
    if current.is_some() && current != read(FROM_HUB) {
        return;
    }
    match work {
        Some(branch) => {
            repo::git(path, &["fetch", "--no-tags", "origin", branch]);
            repo::git(path, &["config", "topics.mainBranch", branch]);
            repo::git(path, &["config", FROM_HUB, branch]);
        }
        None if current.is_some() => {
            repo::git(path, &["config", "--unset", "topics.mainBranch"]);
            repo::git(path, &["config", "--unset", FROM_HUB]);
        }
        None => {}
    }
}

/// `nodeRunBaseBranch`: `Ok(None)` when absent, `Err` when it is not a branch name.
fn base_branch(raw: Option<&Value>) -> Result<Option<String>, ()> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) => {
            let name = s.trim();
            is_plain_branch_name(name).then(|| Some(name.to_string())).ok_or(())
        }
        Some(_) => Err(()),
    }
}

fn carried_ref(branch: &str) -> String {
    format!("refs/topics/carried/{branch}")
}

/// `plantCarriedBranch`: the branch of a git bundle under its carried ref.
fn plant_carried_branch(repo_path: &str, branch: &str, bytes: &[u8]) -> Result<Result<(), String>, Fail> {
    let dir = std::env::temp_dir().join(format!("topics-carry-{}", uuid()?));
    // Private, as `mkdtemp` makes it: the bundle holds the repository's work.
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir).map_err(|e| Fail::Db(e.to_string()))?;
    let done = (|| {
        let file = dir.join("branch.bundle");
        std::fs::write(&file, bytes).map_err(|e| Fail::Db(e.to_string()))?;
        let file = file.to_string_lossy();
        let tail = |text: &str| {
            let text = text.trim();
            let skip = text.chars().count().saturating_sub(120);
            text.chars().skip(skip).collect::<String>()
        };
        let mut verified = repo::git_full(repo_path, &["bundle", "verify", &file]);
        // A checkout that has not fetched since the sender cut the bundle.
        if verified.0 != 0 && verified.1.to_lowercase().contains("prerequisite") {
            repo::git(repo_path, &["fetch", "--no-tags", "-q", "origin"]);
            verified = repo::git_full(repo_path, &["bundle", "verify", &file]);
        }
        if verified.0 != 0 {
            return Ok(Err(format!("invalid bundle: {}", tail(&verified.1))));
        }
        let refspec = format!("+refs/heads/{branch}:{}", carried_ref(branch));
        let fetched = repo::git_full(repo_path, &["fetch", "--no-tags", &file, &refspec]);
        Ok(if fetched.0 == 0 { Ok(()) } else { Err(format!("fetch from bundle failed: {}", tail(&fetched.1))) })
    })();
    let _ = std::fs::remove_dir_all(&dir);
    done
}

/// The live project whose `origin` is this key: never creates anything.
fn projects_of_this_machine(db: &Connection) -> rusqlite::Result<Vec<(String, String)>> {
    let mut stmt = db.prepare("SELECT id, path FROM projects WHERE archived = 0 ORDER BY updated_at DESC")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?;
    rows.collect()
}

/// `projectIsPaused`: fail open.
fn project_is_paused(db: &Connection, project: &str) -> bool {
    db.query_row("SELECT paused_at, hold_until FROM project_quota WHERE project_id = ?", [project], |r| {
        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?))
    })
    .optional()
    .ok()
    .flatten()
    .is_some_and(|(paused, hold)| match hold {
        Some(until) => now_ms() < until,
        None => paused.is_some_and(|p| !p.is_empty()),
    })
}

/// A refused card write, as `fail` answers it.
fn card_failed(error: CardError) -> Fail {
    match error {
        CardError::NotWired(missing) => Fail::NotWired(missing),
        CardError::Task { code, message } => {
            let status = if code == "not_found" { 404 } else { 400 };
            Fail::Answer(json_answer(status, json!({ "error": message, "code": code })))
        }
    }
}

struct Prior {
    id: String,
    project: String,
    archived: bool,
    status: String,
    dispatch_state: Option<String>,
    text: String,
    base_branch: Option<String>,
}

struct Binding {
    authorization: String,
    capability: String,
    person: Option<String>,
    device: String,
    machine: String,
    repository: String,
    model: String,
    effort: String,
    max_duration_minutes: i64,
    max_attempts: i64,
    fanout: i64,
    expires_at: Option<i64>,
}

impl Nodes {
    fn project_for_origin(&self, origin: &str) -> Result<Option<(String, String)>, Fail> {
        let projects = self.read(projects_of_this_machine)?;
        Ok(projects.into_iter().find(|(_, path)| repo::origin_of(path).as_deref() == Some(origin)))
    }

    fn entered_todo(&self, project: &str, task: &str) {
        // The card is there and in `todo`: a dispatcher that is not wired is not a failed run.
        if let Err(missing) = self.host.on_enter_todo(project, task) {
            eprintln!("[nodes] run {task} stays queued: not wired: {}", missing.0);
        }
    }

    pub(crate) fn start_run(&self, call: &Call) -> Routed {
        let Some(body) = call.json().filter(truthy) else { return Ok(error_response(400, "body required")) };
        let origin_task = strip(body.get("originTaskId"));
        let text = strip(body.get("text"));
        let Some(origin_task) = origin_task else { return Ok(error_response(400, "originTaskId required")) };
        let Some(text) = text else { return Ok(error_response(400, "text required")) };
        let Some(origin) = body["originUrl"].as_str().and_then(repo::normalize_remote_url) else {
            return Ok(error_response(400, "originUrl must be a git remote URL"));
        };
        if let Some(model) = body["model"].as_str().filter(|m| !m.is_empty()) {
            if self.host.is_stale_model(model)? {
                return Ok(json_answer(400, json!({ "error": "Il modello scelto non è nel catalogo attuale o appartiene a una generazione superata.", "code": "invalid_task_model" })));
            }
        }
        let Some((_, path)) = self.project_for_origin(&origin)? else {
            return Ok(json_answer(404, json!({ "error": "no_such_repo", "code": "no_such_repo", "originUrl": body["originUrl"] })));
        };
        let Ok(work) = base_branch(body.get("workBranch")) else {
            return Ok(error_response(400, "workBranch must be a branch name"));
        };
        let board = repo::board_id(&path);
        let key = format!("{RUN_KEY_PREFIX}{origin_task}");
        let wanted = key.clone();
        let prior = self.read(move |db| {
            db.query_row(
                "SELECT id, project_id, archived, status, dispatch_state, text, base_branch FROM tasks WHERE claude_task_id = ?",
                [&wanted],
                |r| {
                    Ok(Prior {
                        id: r.get(0)?,
                        project: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                        archived: r.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0,
                        status: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                        dispatch_state: r.get(4)?,
                        text: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                        base_branch: r.get(6)?,
                    })
                },
            )
            .optional()
        })?;
        // The same origin card from another server's credential is not its run to resend.
        let node_caller = match call.device().map(str::to_string) {
            Some(device) => {
                let probe = device.clone();
                self.read(move |db| Ok(scope::is_node_device(db, &probe).then_some(device)))?
            }
            None => None,
        };
        if let (Some(prior), Some(device)) = (&prior, node_caller.clone()) {
            let task = prior.id.clone();
            if !self.read(move |db| scope::owns_node_run(db, &task, &device))? {
                return Ok(coded(403, "not a run this credential created", "node_run_scope"));
            }
        }

        // Everything that can refuse the run before a card is created.
        let preflight = || -> Result<Option<String>, Fail> {
            let project = board.clone();
            if body["originPaused"] == true || self.read(move |db| Ok(project_is_paused(db, &project)))? {
                return Err(coded(409, "project paused", "project_paused").into());
            }
            let Ok(base) = base_branch(body.get("baseBranch")) else {
                return Err(error_response(400, "baseBranch must be a branch name").into());
            };
            declare_work_branch(&path, work.as_deref());
            let base = base.or_else(|| work.clone());
            if let Some(base) = &base {
                match body["branchBundle"].as_str().filter(|b| !b.is_empty()) {
                    Some(bundle) => {
                        // `Buffer.from(s, "base64")` is lenient: whitespace and padding do not matter.
                        let clean: String = bundle.chars().filter(|c| !c.is_whitespace() && *c != '=').collect();
                        let bytes = base64::engine::general_purpose::STANDARD_NO_PAD.decode(clean).unwrap_or_default();
                        if let Err(reason) = plant_carried_branch(&path, base, &bytes)? {
                            return Err(error_response(400, &format!("branchBundle: {reason}")).into());
                        }
                    }
                    None => {
                        if repo::git(&path, &["fetch", "--no-tags", "origin", base]).0 != 0 {
                            return Err(json_answer(409, json!({ "error": "branch_unreachable", "code": "branch_unreachable", "baseBranch": base })).into());
                        }
                        // Origin answered: a copy planted by an earlier bundle must not shadow it.
                        repo::git(&path, &["update-ref", "-d", &carried_ref(base)]);
                    }
                }
            }
            Ok(base)
        };

        let mut checked: Option<Option<String>> = None;
        let mut repoint: Vec<String> = Vec::new();
        if let Some(prior) = prior.as_ref().filter(|p| !p.archived) {
            // A finished or parked copy is a resend: archive it, or its old delivery replays.
            let idle = !matches!(prior.dispatch_state.as_deref(), Some("working" | "starting"));
            let requested = base_branch(body.get("baseBranch")).ok().flatten().or_else(|| work.clone());
            let stale = idle
                && (matches!(prior.status.as_str(), "review" | "done" | "backlog")
                    || (prior.status == "todo" && (prior.base_branch != requested || prior.text != text)));
            if !stale {
                return Ok(json_answer(200, json!({ "runId": prior.id, "projectId": prior.project })));
            }
            // Before anything is taken off the board: a new copy must be possible.
            self.host.board_ready()?;
            let Some(reply) = self.host.delete_card(&prior.project, &prior.id)? else {
                return Ok(coded(500, "board delete unavailable", "internal"));
            };
            if !reply.ok() {
                let refused = passthrough(&reply.body, reply.status);
                // A card that still blocks a live dependent may stay on the board,
                // unless the dispatcher could claim it again beside the new copy.
                if reply.body["code"] != "blocks_live_dependent" {
                    return Ok(refused);
                }
                if matches!(prior.status.as_str(), "todo" | "backlog") {
                    let blocker = prior.id.clone();
                    let dependents = self.read(move |db| {
                        db.prepare("SELECT id, claude_task_id FROM tasks WHERE blocked_by_task_id = ? AND archived = 0")?
                            .query_map([&blocker], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
                            .collect::<rusqlite::Result<Vec<_>>>()
                    })?;
                    // Only blockers born on this node are unhooked: a mirrored one has an origin card to disagree with.
                    let native = !dependents.is_empty() && dependents.iter().all(|(_, key)| !key.as_deref().is_some_and(|k| k.starts_with(RUN_KEY_PREFIX)));
                    if !native {
                        return Ok(refused);
                    }
                    // A refusal found after the unhook would strand the node-born card: ask first.
                    checked = Some(preflight()?);
                    let ids: Vec<String> = dependents.into_iter().map(|(id, _)| id).collect();
                    self.set_blocker(&ids, None)?;
                    let retry = self.host.delete_card(&prior.project, &prior.id)?;
                    if !retry.as_ref().is_some_and(|r| r.ok()) {
                        self.set_blocker(&ids, Some(&prior.id))?;
                        return Ok(retry.map_or(refused, |r| passthrough(&r.body, r.status)));
                    }
                    repoint = ids;
                }
            }
        }
        self.host.board_ready()?;
        if let Some(prior) = &prior {
            let id = prior.id.clone();
            self.write(move |db| db.execute("UPDATE tasks SET claude_task_id = NULL WHERE id = ?", [&id]))?;
        }
        let base = match checked {
            Some(base) => base,
            None => preflight()?,
        };
        let card = NewCard {
            project_id: board.clone(),
            text,
            description: body["description"].as_str().map(str::to_string),
            model: body["model"].as_str().map(str::to_string),
            idempotency_key: key,
            base_branch: base,
        };
        let task = self.create(card, |_, _| Ok(()))?;
        let id = task["id"].as_str().unwrap_or_default().to_string();
        let content = format!("Card specchiata da {origin} (task {origin_task}).");
        let (host, run, project) = (self.host.clone(), id.clone(), board.clone());
        let written = self.write(move |db| {
            if let Some(device) = &node_caller {
                scope::record_node_run_caller(db, &run, device, now_ms())?;
            }
            for dependent in &repoint {
                db.execute("UPDATE tasks SET blocked_by_task_id = ? WHERE id = ?", [&run, dependent])?;
            }
            Ok(host.add_service_comment(db, &run, &project, &content))
        })?;
        written.map_err(card_failed)?;
        self.host.broadcast(json!({ "type": "task:created", "projectId": board, "task": task }));
        self.entered_todo(&board, &id);
        Ok(json_answer(201, json!({ "runId": id, "projectId": board })))
    }

    /// `svc.create` and what goes in the same transaction.
    fn create(
        &self,
        card: NewCard,
        also: impl FnOnce(&Connection, &str) -> rusqlite::Result<()> + Send + 'static,
    ) -> Result<Value, Fail> {
        let host = self.host.clone();
        let made = self.write(move |db| {
            let tx = db.unchecked_transaction()?;
            let task = match host.create_card(&tx, &card) {
                Ok(task) => task,
                Err(error) => return Ok(Err(error)),
            };
            also(&tx, task["id"].as_str().unwrap_or_default())?;
            tx.commit()?;
            Ok(Ok(task))
        })?;
        made.map_err(card_failed)
    }

    fn set_blocker(&self, tasks: &[String], blocker: Option<&str>) -> Result<(), Fail> {
        let (tasks, blocker) = (tasks.to_vec(), blocker.map(str::to_string));
        self.write(move |db| {
            for task in &tasks {
                db.execute("UPDATE tasks SET blocked_by_task_id = ? WHERE id = ?", rusqlite::params![blocker, task])?;
            }
            Ok(())
        })
    }

    /// `nodeAuthorization`: the live policy this delegated credential may run.
    fn authorization(&self, call: &Call, repository: &str) -> Result<Option<Binding>, Fail> {
        let capability = call.header("x-topics-delegated-capability").map(|c| c.trim().to_string()).unwrap_or_default();
        let Some(id) = call.delegated_id().filter(|_| !capability.is_empty()).map(str::to_string) else { return Ok(None) };
        let binding = self.read(move |db| {
            db.query_row(
                "SELECT id, capability_id, subject_person_id, subject_device_id, machine_id, repository_key, model, effort,
                        max_duration_minutes, max_attempts, fanout, expires_at
                   FROM delegated_node_authorizations
                  WHERE id = ? AND capability_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
                rusqlite::params![id, capability, now_ms()],
                |r| {
                    Ok(Binding {
                        authorization: r.get(0)?,
                        capability: r.get(1)?,
                        person: r.get(2)?,
                        device: r.get(3)?,
                        machine: r.get(4)?,
                        repository: r.get(5)?,
                        model: r.get(6)?,
                        effort: r.get(7)?,
                        max_duration_minutes: r.get(8)?,
                        max_attempts: r.get(9)?,
                        fanout: r.get(10)?,
                        expires_at: r.get(11)?,
                    })
                },
            )
            .optional()
        })?;
        let Some(binding) = binding.filter(|b| b.repository == repository) else { return Ok(None) };
        let (machine, repository) = (binding.machine.clone(), binding.repository.clone());
        let authorized = self.read(move |db| Ok(runs::repository_authorized(db, &machine, &repository)))?;
        Ok(authorized.then_some(binding))
    }

    pub(crate) fn start_delegated_run(&self, call: &Call) -> Routed {
        let Some(body) = call.json().filter(truthy) else { return Ok(error_response(400, "body required")) };
        const FORBIDDEN: [&str; 8] = ["capabilityId", "machineId", "model", "effort", "maxDurationMinutes", "maxAttempts", "fanout", "delegation"];
        if FORBIDDEN.iter().any(|key| body.get(key).is_some()) {
            return Ok(coded(400, "execution policy is derived by the node", "delegated_policy_in_body"));
        }
        let origin_task = strip(body.get("originTaskId"));
        let text = strip(body.get("text"));
        let origin = body["originUrl"].as_str().and_then(repo::normalize_remote_url);
        let (Some(origin_task), Some(text), Some(origin)) = (origin_task, text, origin) else {
            return Ok(error_response(400, "invalid delegated run input"));
        };
        let denied = || Ok(coded(403, "delegated run denied", "delegated_run_denied"));
        let Some(binding) = self.authorization(call, &origin)? else { return denied() };
        let Some((project, path)) = self.project_for_origin(&origin)? else { return denied() };

        let (task, capability) = (origin_task.clone(), binding.capability.clone());
        let prior = self.read(move |db| {
            db.query_row("SELECT run_id FROM delegated_node_runs WHERE origin_task_id = ? AND capability_id = ?", [&task, &capability], |r| r.get::<_, String>(0))
                .optional()
        })?;
        if let Some(run) = prior {
            let Some((id, project)) = self.confined(call, &run)? else { return Ok(coded(404, "run not found", "not_found")) };
            return Ok(json_answer(200, json!({ "runId": id, "projectId": project })));
        }
        // The card lives on the board (id from the path); the binding keeps the store id.
        let board = repo::board_id(&path);
        let card = NewCard {
            project_id: board.clone(),
            text,
            description: body["description"].as_str().map(str::to_string),
            model: Some(binding.model.clone()),
            idempotency_key: format!("{RUN_KEY_PREFIX}delegated:{}:{origin_task}", binding.capability),
            base_branch: None,
        };
        let task = self.create(card, move |db, run| {
            let now = now_ms();
            let deadline = (now + binding.max_duration_minutes * 60_000).min(binding.expires_at.unwrap_or(i64::MAX));
            db.execute(
                "INSERT INTO delegated_node_runs
                    (run_id, origin_task_id, project_id, capability_id, authorization_id, subject_person_id,
                     subject_device_id, machine_id, repository_key, model, effort,
                     max_duration_minutes, max_attempts, fanout, expires_at, deadline_at, created_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                rusqlite::params![
                    run, origin_task, project, binding.capability, binding.authorization, binding.person, binding.device,
                    binding.machine, binding.repository, binding.model, binding.effort, binding.max_duration_minutes,
                    binding.max_attempts, binding.fanout, binding.expires_at, deadline, now,
                ],
            )
            .map(|_| ())
        })?;
        let id = task["id"].as_str().unwrap_or_default().to_string();
        self.host.broadcast(json!({ "type": "task:created", "projectId": board, "task": task }));
        self.entered_todo(&board, &id);
        Ok(json_answer(201, json!({ "runId": id, "projectId": board })))
    }

    /// `confinedRun`: the run this delegated credential may touch, with its board
    /// id. The first one to see a dead binding records the revocation.
    fn confined(&self, call: &Call, run: &str) -> Result<Option<(String, String)>, Fail> {
        let dead = run.to_string();
        let found = self.read(move |db| Ok(runs::binding_is_newly_dead(db, &dead)))?;
        if found {
            let run = run.to_string();
            self.write(move |db| db.execute("UPDATE delegated_node_runs SET revoked_at = COALESCE(revoked_at, ?) WHERE run_id = ?", rusqlite::params![now_ms(), run]))?;
        }
        let headers = call.headers.clone();
        let identity = call.identity.clone().unwrap_or_default();
        let run = run.to_string();
        self.read(move |db| {
            let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
            let request = Request { method: "GET", pathname: "", query: None, header: &header, identity: &identity };
            runs::confined_task(db, &request, &run)
        })
    }

    /// The routes of one run that exists: report, bundle, media, delete.
    pub(crate) fn existing_run(&self, call: &Call) -> Routed {
        let (path, method) = (call.pathname.as_str(), call.method.as_str());
        let confined = path.starts_with("/api/nodes/delegated-runs");
        let base = if confined { "/api/nodes/delegated-runs/:id" } else { "/api/nodes/runs/:id" };
        if method == "POST" && !confined {
            if let Some(id) = match_one(path, "/api/nodes/runs/:id/answers") {
                return self.answer_run(call, &id);
            }
        }
        let tail = ["/bundle", "/media", ""].into_iter().find(|tail| match_one(path, &format!("{base}{tail}")).is_some());
        let Some(tail) = tail else { return Ok(unclaimed()) };
        let id = match_one(path, &format!("{base}{tail}")).unwrap_or_default();
        if method == "GET" {
            if confined {
                self.confined(call, &id)?;
            }
            let mut answer = self.read_run(call)?;
            if tail.is_empty() && !confined {
                self.add_doing(&id, &mut answer);
            }
            return Ok(answer);
        }
        if method != "DELETE" || !tail.is_empty() {
            return Ok(unclaimed());
        }
        if confined {
            let Some((run, project)) = self.confined(call, &id)? else { return Ok(coded(404, "run not found", "not_found")) };
            let Some(reply) = self.host.delete_card(&project, &run)? else { return Ok(coded(500, "board delete unavailable", "internal")) };
            if !reply.ok() {
                return Ok(passthrough(&reply.body, reply.status));
            }
            let row = run.clone();
            self.write(move |db| db.execute("UPDATE delegated_node_runs SET revoked_at = COALESCE(revoked_at, ?) WHERE run_id = ?", rusqlite::params![now_ms(), row]))?;
            return Ok(json_answer(200, json!({ "ok": true, "runId": run })));
        }
        let (hostname, run) = (self.host.env().hostname.clone(), id.clone());
        let found = self.read(move |db| {
            let task = db
                .query_row("SELECT project_id, assigned_topic_id, machine_id FROM tasks WHERE id = ?", [&run], |r| {
                    Ok((r.get::<_, Option<String>>(0)?.unwrap_or_default(), r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
                })
                .optional()?;
            let Some((project, topic, machine)) = task else { return Ok(None) };
            let worktree = repo::worktree_of_task(db, &hostname, &run, topic.as_deref(), machine.as_deref())?;
            Ok(Some((project, worktree.map(|w| w.path))))
        })?;
        let Some((project, worktree)) = found else { return Ok(coded(404, "run not found", "not_found")) };
        let Some(reply) = self.host.delete_card(&project, &id)? else { return Ok(coded(500, "board delete unavailable", "internal")) };
        if !reply.ok() {
            return Ok(passthrough(&reply.body, reply.status));
        }
        if let Some(worktree) = worktree.filter(|w| !w.is_empty()) {
            if let Err(NotWired(missing)) = self.host.sweep_run_leftovers(&worktree) {
                eprintln!("[nodes] leftovers of run {id} not swept: not wired: {missing}");
            }
        }
        Ok(json_answer(200, json!({ "ok": true, "runId": id })))
    }

    /// The person's answers to what this run's agent asked while it works: the run is not stopped to take them.
    fn answer_run(&self, call: &Call, id: &str) -> Routed {
        let run = id.to_string();
        let project = self.read(move |db| db.query_row("SELECT project_id FROM tasks WHERE id = ?", [&run], |r| r.get::<_, Option<String>>(0)).optional())?;
        let Some(project) = project else { return Ok(coded(404, "run not found", "not_found")) };
        let answers = call.json().unwrap_or(Value::Null)["answers"].clone();
        let Some(reply) = self.host.answer_card(&project.unwrap_or_default(), id, &answers)? else { return Ok(coded(404, "run not found", "not_found")) };
        if !reply.ok() {
            return Ok(passthrough(&reply.body, reply.status));
        }
        Ok(json_answer(200, json!({ "ok": true, "runId": id })))
    }

    /// The board's live line of a run at work. Memory of this process, so it is not
    /// in the report built from the database; without it the report still goes.
    fn add_doing(&self, id: &str, answer: &mut Answer) {
        let Body::Json(Value::Object(report)) = &mut answer.body else { return };
        if answer.status != 200 || report.get("status").and_then(Value::as_str) != Some("in_progress") {
            return;
        }
        match self.host.run_doing(id) {
            Ok(Some(doing)) => {
                report.insert("doing".into(), doing);
            }
            Ok(None) => {}
            Err(NotWired(missing)) => eprintln!("[nodes] what run {id} is doing: not wired: {missing}"),
        }
    }

    fn read_run(&self, call: &Call) -> Routed {
        let env = self.host.env().clone();
        let root = self.host.root().to_path_buf();
        let (path, query, headers) = (call.pathname.clone(), call.query.clone(), call.headers.clone());
        let identity: Identity = call.identity.clone().unwrap_or(Identity { owner: true, ..Default::default() });
        let answer = self.read(move |db| {
            // A range is not served: the whole file is a valid answer to it.
            let header = |name: &str| headers.iter().find(|(k, _)| k == name && k != "range").map(|(_, v)| v.clone());
            let request = Request { method: "GET", pathname: &path, query: query.as_deref(), header: &header, identity: &identity };
            runs::route_from(db, &env, &request, Some(Path::new(&root)))
        })?;
        Ok(answer.unwrap_or_else(unclaimed))
    }
}

/// JavaScript's `!body` on a parsed value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The board's refusal, handed back as it came.
fn passthrough(body: &Value, status: u16) -> Answer {
    let mut answer = json_answer(status, Value::Null);
    answer.body = Body::Json(body.clone());
    answer
}
