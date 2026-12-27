//! The gates around a delivery and a land: checks, sight-ok, merge queue,
//! delivery proof.

use std::cell::RefCell;
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_attention::api::MailSend;
use topics_server_attention::ports::MailSendPorts;
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_landing::github::approval_merge_group_gate::ApprovalCiVerdict;
use topics_server_landing::github::approve_delivery_guard::{gh_pulls_of_branch, unrecorded_work_reason, GitProbes};
use topics_server_landing::github::land_gate::{self, GatePassed, Refusal};
use topics_server_landing::ports::flow::ChecksLeg;
use topics_server_landing::ports::{Card, GitNames};
use topics_server_review::api::ci::repo_from_remote;
use topics_server_review::api::evidence as sight;
use topics_server_review::ports::evidence::CommentAuthors;
use topics_server_tasks::pure::{board_questions, comment_author};
use topics_server_tasks::AddCommentArgs;
use topics_server_tasks_api::{Answer, PortError, TasksApi};
use topics_server_worktrees::branches::is_plain_branch_name;

use crate::wire::landing::{BoundedRunner, LandingDesk};
use crate::App;

use super::{
    arg, board_repo_path, card, failed, filled, first, git, missing, not_wired, read, settings, task_error, text, with_service, write, Env,
};

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    Some(match name {
        "clamp_leg_ms" => Ok(json!(topics_server_review::api::checks::clamp_leg_ms(arg(args, 0)))),
        "run_checks_gate" => run_checks_gate(env, first(args), text(arg(args, 1)), arg(args, 2)),
        "remember_delivery" => on_desk(env, |desk| {
            desk.remember_delivery(first(args), text(arg(args, 1)), arg(args, 2).as_object().cloned().unwrap_or_default());
            Ok(Value::Null)
        }),
        "forget_delivery_memo" => forget_delivery_memo(env, first(args)),
        "agent_barred" => {
            let task = first(args).to_string();
            read(env, move |c| topics_server_core::step_owners::agent_barred(c, &task)).map(|barred| json!(barred))
        }
        "delivery_bounces" => Ok(json!(crate::wire::review::bounces_of(args.first().and_then(Value::as_array).map_or(&[][..], Vec::as_slice)))),
        "settle_delivery" => on_desk(env, |desk| desk.settle_delivery(first(args)).map(|()| Value::Null)),
        "clear_checks_wait" => on_desk(env, |desk| {
            desk.clear_checks_wait(first(args));
            Ok(Value::Null)
        }),
        "tell_chat_about_checks_wait" => on_desk(env, |desk| {
            let task = args.get(4).filter(|t| !t.is_null());
            desk.tell_chat_about_checks_wait(text(arg(args, 0)), arg(args, 1).as_str(), text(arg(args, 2)), text(arg(args, 3)), task);
            Ok(Value::Null)
        }),
        // `preview_leg` of this server runs inside its own request and retains no verdict.
        "preview_forget" => Ok(Value::Null),
        "capture_delivery" => capture_delivery(env, first(args)),
        "capture_delivery_within" => capture_delivery(env, first(args)).map(|_| json!(true)),
        "is_confirm_reply" => Ok(json!(args.first().and_then(Value::as_str).is_some_and(|t| t.trim().to_lowercase() == "conferma"))),
        "answer_pending_mail_from_thread" => answer_pending_mail(env, args.first().and_then(Value::as_str), text(arg(args, 1))),
        "is_sight_ok_yes" => Ok(json!(sight::is_sight_ok_yes(args.first().and_then(Value::as_str)))),
        "sight_ok_hold" => sight_ok_hold(env, arg(args, 0), text(arg(args, 1)), filled(arg(args, 2))),
        "land_after_person_ok" => land_after_person_ok(env, first(args), text(arg(args, 1)), text(arg(args, 2))),
        "pass_queue_gate" => pass_queue_gate(env, first(args), text(arg(args, 1)), arg(args, 2)),
        "gate_then_load_before_land" => gate_then_load(env, first(args), text(arg(args, 1)), arg(args, 2), true),
        "approve_delivery_guard" => approve_delivery_guard(env, arg(args, 0)),
        "unrecorded_work_reason" => unrecorded_work(env, arg(args, 0)),
        "landed_on_main" => landed_on_main(env, arg(args, 0)).map(|b| json!(b)),
        _ => return None,
    })
}

/// `true` when the reply was about a mail still waiting.
fn answer_pending_mail(env: &Env, ask_id: Option<&str>, reply: &str) -> Answer {
    let Some(ask) = ask_id.filter(|a| !a.is_empty()) else { return Ok(json!(false)) };
    if let Some(mail) = env.app.services.find::<MailSend<Arc<dyn MailSendPorts>>>() {
        return Ok(json!(mail.answer_pending_mail_from_thread(Some(ask), reply)));
    }
    // Without the router, only "no mail waits under this question" can be said.
    let ask = ask.to_string();
    let row = read(env, move |c| Ok(topics_server_attention::post::ledger::pending_by_ask(c, &ask)))?.map_err(failed)?;
    match row {
        Some(_) => missing("server-attention::MailSend::answer_pending_mail_from_thread"),
        None => Ok(json!(false)),
    }
}

/// Does the card have a branch of its own somewhere: a worktree, or a recorded delivery?
fn has_work_tree(env: &Env, task_id: &str) -> Result<bool, topics_server_tasks_api::PortError> {
    let task = task_id.to_string();
    let found = read(env, move |c| {
        c.query_row(
            "SELECT 1 FROM tasks t LEFT JOIN topics p ON p.id = t.assigned_topic_id
              WHERE t.id = ?1 AND (COALESCE(p.worktree_id, '') <> '' OR COALESCE(t.delivery_branch, '') <> ''
                    OR EXISTS (SELECT 1 FROM task_attempts a WHERE a.task_id = t.id AND a.worktree_id IS NOT NULL))",
            [task],
            |_| Ok(()),
        )
        .optional()
    })?;
    Ok(found.is_some())
}

/// The snapshot of a delivery: `true` when the card now has a branch to show. A
/// delivery is never refused over it.
fn capture_delivery(env: &Env, task_id: &str) -> Answer {
    let Some(desk) = env.app.services.find::<LandingDesk>() else {
        let _ = not_wired("server-landing::LandingDesk");
        return Ok(json!(false));
    };
    Ok(json!(desk.capture_delivery_for_edge(task_id)))
}

fn on_desk(env: &Env, ask: impl FnOnce(&LandingDesk) -> Result<Value, String>) -> Answer {
    match env.app.services.find::<LandingDesk>() {
        Some(desk) => ask(&desk).map_err(failed),
        None => missing("server-landing::LandingDesk"),
    }
}

/// One leg: `null` when no gate applies, else `{pending}`, `{interrupted}` or
/// `{ok, comment}`. With checks to run and no gate to run them, the delivery is
/// refused: the routes read an error here as "no checks".
fn run_checks_gate(env: &Env, task_id: &str, project_id: &str, leg_ms: &Value) -> Answer {
    let leg_ms = leg_ms.as_u64().unwrap_or(0);
    let desk = env.app.services.find::<LandingDesk>();
    match desk.map_or_else(|| Err("not wired: server-landing::LandingDesk".to_string()), |desk| desk.run_checks_gate(task_id, project_id, leg_ms, false)) {
        // No round of checks: the pull request CI is what holds the door.
        Ok(None) => Ok(super::entry_ci::gate(env, task_id, project_id)),
        Ok(Some(ChecksLeg::Pending)) => Ok(json!({ "pending": true })),
        Ok(Some(ChecksLeg::Interrupted(_))) => Ok(json!({ "interrupted": true })),
        Ok(Some(ChecksLeg::Verdict(v))) => Ok(json!({ "ok": v.ok, "comment": v.comment })),
        Err(error) => refuse_unchecked(env, task_id, project_id, &error),
    }
}

/// The refusal of a delivery whose checks cannot run; `null` when it has none.
fn refuse_unchecked(env: &Env, task_id: &str, project_id: &str, why: &str) -> Answer {
    let project = project_id.to_string();
    let raw = read(env, move |c| c.query_row("SELECT review_checks FROM board_settings WHERE project_id = ?1", [project], |r| r.get::<_, Option<String>>(0)).optional())?;
    if settings::review_checks(raw.flatten().as_deref()).is_empty() || !has_work_tree(env, task_id)? {
        return Ok(Value::Null);
    }
    Ok(json!({ "ok": false, "comment": format!("the board's review checks cannot run: {why}") }))
}

fn forget_delivery_memo(env: &Env, task_id: &str) -> Answer {
    let task = task_id.to_string();
    write(env, move |c| c.execute("DELETE FROM pending_deliveries WHERE task_id = ?1", params![task]))?;
    on_desk(env, |desk| {
        desk.forget_delivery_memo(task_id);
        Ok(Value::Null)
    })
}

struct Authors;

impl CommentAuthors for Authors {
    fn agent_author(&self, id: Option<&str>) -> String {
        comment_author::agent_author(id)
    }
    fn canonical_agent_author(&self, author: Option<&str>) -> Option<String> {
        comment_author::canonical_agent_author(author)
    }
    fn unnamed_agent_ids(&self) -> Vec<String> {
        vec!["unknown".into(), "unidentified".into()]
    }
    fn is_person_speech(&self, kind: Option<&str>, author: Option<&str>, quiet: bool) -> bool {
        board_questions::is_person_speech(kind, author, Some(quiet))
    }
}

/// `landingFiles`: what the merge of the delivered commit would bring to main.
fn landing_files(repo: &str, commit: &str) -> Option<Vec<String>> {
    let target = commit.trim();
    if target.is_empty() {
        return None;
    }
    let hex = (7..=64).contains(&target.len()) && target.bytes().all(|b| b.is_ascii_hexdigit());
    let mut end = format!("refs/heads/{target}");
    if hex {
        if let Some((0, out)) = git(repo, &["rev-parse", "--verify", "--quiet", &format!("{target}^{{commit}}")], 30) {
            if !out.trim().is_empty() {
                end = out.trim().to_string();
            }
        }
    }
    let mut base = "refs/heads/main".to_string();
    let remote = "refs/remotes/origin/main";
    if let Some((0, out)) = git(repo, &["rev-parse", "--verify", "--quiet", &format!("{remote}^{{commit}}")], 30) {
        if !out.trim().is_empty() && matches!(git(repo, &["merge-base", "--is-ancestor", &base, remote], 30), Some((0, _))) {
            base = remote.to_string();
        }
    }
    let (code, out) = git(repo, &["diff", "--name-only", "--no-renames", "-z", &format!("{base}...{end}"), "--"], 30)?;
    (code == 0).then(|| out.split('\0').filter(|p| !p.is_empty()).map(String::from).collect())
}

/// `sightOkHoldOf`: the sentence that holds the card, or `null`.
fn sight_ok_hold(env: &Env, got: &Value, task_id: &str, delegation_project: Option<&str>) -> Answer {
    if got["task"]["status"] != json!("review") || got["task"]["landIntent"] == json!("human") {
        return Ok(Value::Null);
    }
    let hold: sight::HoldCard = serde_json::from_value(got.clone()).map_err(failed)?;
    let task = &hold.task;
    let mut files = None;
    if let Some(commit) = task.delivery_commit.as_deref().filter(|c| !c.is_empty()) {
        if let Some(repo) = board_repo_path(env, text(&got["task"]["projectId"]))? {
            files = landing_files(&repo, commit);
        }
    }
    let delegated = match delegation_project {
        Some(project) => env.board().read(|svc| svc.get_board_settings(project)).map_err(task_error)?["delegateSightOk"] == json!(true),
        None => false,
    };
    let found: RefCell<Option<sight::DelegatedSightOk>> = RefCell::new(None);
    let delegate = || {
        let given = sight::delegated_sight_of_card(&Authors, &hold);
        *found.borrow_mut() = given.clone();
        given
    };
    let brief = format!("{}\n{}", task.text, task.description.as_deref().unwrap_or_default());
    let approvers = sight::approvers_from(std::env::var("TOPICS_SIGHT_OK_APPROVERS").ok().as_deref());
    let reason = sight::visual_ok_hold(
        &Authors,
        sight::SightAsk { brief: &brief, review_at: task.review_at.as_deref(), thread: &hold.comments },
        files.as_deref(),
        &approvers,
        if delegated { Some(&delegate) } else { None },
    );
    if let (Some(project), Some(given)) = (delegation_project, found.into_inner()) {
        trace_delegated(env, project, task_id, got, &given);
    }
    Ok(json!(reason))
}

/// One audit note per verdict. The trace never blocks the land.
fn trace_delegated(env: &Env, project: &str, task_id: &str, got: &Value, given: &sight::DelegatedSightOk) {
    let marker = format!("[verdict:{}]", given.verdict_id.as_deref().unwrap_or(&given.reviewer));
    let noted = got["comments"].as_array().into_iter().flatten().any(|c| c["kind"] == json!("review-note") && text(&c["content"]).contains(&marker));
    if noted {
        return;
    }
    let proofs: Vec<&str> = given.proofs.iter().map(|p| p.rsplit('/').next().unwrap_or_default()).collect();
    let note = AddCommentArgs {
        task_id: task_id.into(),
        project_id: Some(project.into()),
        author: "system".into(),
        kind: Some("review-note".into()),
        content: format!(
            "{}: ha rivisto {}, verdetto «unire», prove: {} {marker}", // allow-italian: text a person reads
            topics_server_agents_around::services::sight_ok_delegation::DELEGATED_NOTE_HEAD,
            given.reviewer,
            proofs.join(", "),
        ),
        ..Default::default()
    };
    if let Err(error) = with_service(env, move |_, svc, _| svc.add_comment(&note)) {
        eprintln!("[sight-ok] delegated note not written: {error}");
    }
}

pub(super) fn landed_on_main(env: &Env, task: &Value) -> Result<bool, topics_server_tasks_api::PortError> {
    if task["landingState"] != json!("landed") {
        return Ok(false);
    }
    let id = text(&task["id"]).to_string();
    let witnessed = read(env, move |c| c.query_row("SELECT landing_witnessed FROM tasks WHERE id = ?1", [id], |r| r.get::<_, Option<i64>>(0)).optional())?;
    Ok(witnessed.flatten() == Some(1))
}

/// The merge queue's gate over a card that has something to land (`passQueueGate`):
/// `{response}` to refuse, else what the land must get.
fn pass_queue_gate(env: &Env, project_id: &str, task_id: &str, force: &Value) -> Answer {
    match queue_gate(&env.app, project_id, task_id, force == &json!(true))? {
        Ok(passed) => Ok(json!({ "force": passed.force, "warning": passed.warning })),
        Err(refusal) => Ok(json!({ "response": { "status": refusal.status, "body": refusal.body } })),
    }
}

/// Blocking. The same gate for a caller outside the routes (a person's ok in a chat).
pub(crate) fn queue_gate(app: &App, project_id: &str, task_id: &str, force: bool) -> Result<Result<GatePassed, Refusal>, PortError> {
    let (Some(desk), Some(api)) = (app.services.find::<LandingDesk>(), app.services.find::<TasksApi>()) else {
        return Err(not_wired("server-landing::LandingDesk"));
    };
    let checks = |project: &str, task: &str, force: bool| checks_refusal(&api, project, task, force);
    // A question that could not be asked refuses: it never reads as a clear queue.
    let queue = |project: &str, task: &str, force: bool| {
        desk.approval_gate(project, task, force).unwrap_or_else(|error| ApprovalCiVerdict { refusal: Some(Refusal { status: 500, body: json!({ "error": error }) }), ..Default::default() })
    };
    Ok(land_gate::pass_queue_gate(&checks, Some(&queue), project_id, task_id, force))
}

/// `checksRedGate` as a refusal. A card whose checks cannot be read is refused.
pub(crate) fn checks_refusal(api: &TasksApi, project_id: &str, task_id: &str, force: bool) -> Option<Refusal> {
    match api.checks_red_gate(project_id, task_id, &json!(force)) {
        Ok(None) => None,
        Ok(Some(reply)) => Some(Refusal { status: reply.status, body: serde_json::from_slice(&reply.body).unwrap_or(Value::Null) }),
        Err(error) => Some(Refusal { status: 500, body: json!({ "error": error.to_string() }) }),
    }
}

/// The red checks of the card, then the merge queue: `{response: {status, body}}`
/// to refuse, else the fresh card with what the land must get.
pub(super) fn gate_then_load(env: &Env, project_id: &str, task_id: &str, force: &Value, with_queue: bool) -> Answer {
    let api = env.app.services.get::<TasksApi>();
    if let Some(reply) = api.checks_red_gate(project_id, task_id, force)? {
        let body: Value = serde_json::from_slice(&reply.body).map_err(failed)?;
        return Ok(json!({ "response": { "status": reply.status, "body": body } }));
    }
    let mut passed = if with_queue { pass_queue_gate(env, project_id, task_id, force)? } else { json!({ "force": force, "warning": null }) };
    if !passed["response"].is_null() {
        return Ok(passed);
    }
    let task = card(env, task_id, Some(project_id))?;
    if task.is_null() {
        return Ok(json!({ "response": { "status": 404, "body": { "error": "task not found", "code": "not_found" } } }));
    }
    passed["task"] = task;
    Ok(passed)
}

/// `landAfterPersonOk`: the card stays in review and the land closes it; a hold
/// leaves a line on the card.
fn land_after_person_ok(env: &Env, project_id: &str, task_id: &str, origin: &str) -> Answer {
    let gated = gate_then_load(env, project_id, task_id, &Value::Null, true)?;
    let publish = |env: &Env, task: Value| {
        if !task.is_null() {
            env.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project_id, "task": task }));
        }
    };
    if !gated["response"].is_null() {
        let why = text(&gated["response"]["body"]["error"]).to_string();
        let tail = if why.is_empty() { ".".to_string() } else { format!(": {why}") };
        let note = AddCommentArgs {
            task_id: task_id.into(),
            project_id: Some(project_id.into()),
            author: "system".into(),
            kind: Some("service".into()),
            origin: Some(origin.into()),
            content: format!("Ok a vista registrato: la card resta in review, ma il land è fermo{tail}"), // allow-italian: line shown on the board
            ..Default::default()
        };
        // The line is an explanation: it never fails the saved comment.
        if let Err(error) = with_service(env, move |_, svc, _| svc.add_comment(&note)) {
            eprintln!("[person-ok] hold note not written: {error}");
        }
        publish(env, card(env, task_id, Some(project_id))?);
        return Ok(json!({ "held": if why.is_empty() { "the land is held".to_string() } else { why } }));
    }
    let ticket = super::super::call(env, "enqueue_land", vec![json!(project_id), json!(task_id), json!({})])?;
    let queued = card(env, task_id, Some(project_id))?;
    publish(env, if queued.is_null() { gated["task"].clone() } else { queued });
    Ok(json!({ "landing": ticket }))
}

/// `isPlainBranchName`.
fn is_plain_branch(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.starts_with(['/', '-'])
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        && !name.contains("..")
        && !name.ends_with('/')
        && !name.ends_with(".lock")
}

/// Why the delivery of a card with a delivered commit does not hold; only a
/// definite answer of git refuses.
fn delivery_missing(repo: &str, branch: &str, commit: &str) -> Option<String> {
    let run = |args: &[&str]| git(repo, args, 300).map(|(code, _)| code);
    if !is_plain_branch(branch) || !(7..=64).contains(&commit.len()) || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let on_origin = match run(&["ls-remote", "--exit-code", "--heads", "origin", &format!("refs/heads/{branch}")]) {
        Some(0) => Some(true),
        Some(2) => Some(false),
        _ => None,
    };
    if run(&["cat-file", "-e", &format!("{commit}^{{commit}}")]) != Some(0) {
        let spec = format!("refs/heads/{branch}:refs/remotes/origin/{branch}");
        let mut fetch = vec!["fetch", "--no-tags", "origin", "main"];
        if on_origin == Some(true) {
            fetch.push(&spec);
        }
        run(&fetch);
    }
    let contains = |refs: [String; 2]| -> Option<bool> {
        for r in refs {
            if run(&["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")]) != Some(0) {
                continue;
            }
            match run(&["merge-base", "--is-ancestor", commit, &r]) {
                Some(0) => return Some(true),
                Some(1) => return Some(false),
                _ => return None,
            }
        }
        None
    };
    let in_main = contains(["refs/remotes/origin/main".into(), "refs/heads/main".into()]);
    if in_main == Some(true) {
        return None;
    }
    if on_origin == Some(false) {
        return Some(format!("consegna mancante: il ramo di consegna `{branch}` non esiste su origin")); // allow-italian
    }
    let in_branch = contains([format!("refs/remotes/origin/{branch}"), format!("refs/heads/{branch}")]);
    (in_branch == Some(false) && in_main == Some(false)).then(|| {
        format!("consegna mancante: il commit consegnato {} non è contenuto né nel ramo `{branch}` né in main", &commit[..commit.len().min(12)]) // allow-italian
    })
}

struct Names;

impl GitNames for Names {
    fn is_plain_branch_name(&self, name: &str) -> bool {
        is_plain_branch_name(name)
    }
    fn repo_from_remote(&self, url: &str) -> Option<String> {
        repo_from_remote(url)
    }
}

/// A card with nothing recorded that holds a later branch of its own outside main.
fn unrecorded_work(env: &Env, task: &Value) -> Answer {
    let Some(repo) = board_repo_path(env, text(&task["projectId"]))? else { return Ok(Value::Null) };
    let runner = BoundedRunner::default();
    let repo_path = |_: &str| Some(repo.clone());
    let pulls = |cwd: &str, slug: &str, branch: &str| gh_pulls_of_branch(&runner, cwd, slug, branch);
    let probes = GitProbes { runner: &runner, names: &Names, repo_path: &repo_path, pulls: &pulls };
    Ok(json!(unrecorded_work_reason(&Card(task.clone()), &probes)))
}

fn approve_delivery_guard(env: &Env, task: &Value) -> Answer {
    let commit = text(&task["deliveryCommit"]).trim();
    if commit.is_empty() {
        // Bun captures the commit here and then looks for earlier work of the card.
        return missing("server-landing::history::capture_delivery (approve without a delivered commit)");
    }
    let branch = text(&task["deliveryBranch"]).trim();
    let reason = match board_repo_path(env, text(&task["projectId"]))? {
        Some(repo) if !branch.is_empty() => delivery_missing(&repo, branch, commit),
        _ => None,
    };
    let refusal = match reason {
        Some(error) => json!({ "error": error, "code": "delivery_missing" }),
        None => Value::Null,
    };
    value!(json!({ "task": task, "refusal": refusal }))
}
