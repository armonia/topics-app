use crate::ports::CardPorts;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{to_value, Answer};
use crate::api::{AddCommentArgs, ListTasksInput, Result, Task, TaskComment, TaskError, TaskService, UpdateArgs};
use crate::fake::FakePorts;
use crate::side::cards::outcome_registry::{CardOutcomeRegistry, CoverWindows};
use crate::side::cards::outcome_wake::{CardFrame, CardOutcomeWake, Outcome, Step, WakeContext, WakeTimes};
use crate::side::cards::*;

/// A board service that answers from the request and records the writes.
struct Canned<'a> {
    answers: &'a Value,
    calls: RefCell<Vec<Value>>,
}

fn task_of(value: &Value) -> Task {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

impl CardService for Canned<'_> {
    fn get(&self, task_id: &str, _project_id: Option<&str>) -> Result<Option<(Task, Vec<TaskComment>)>> {
        let thread = &self.answers["threads"][task_id];
        if thread.is_null() {
            return Ok(None);
        }
        let comments = serde_json::from_value(thread["comments"].clone()).unwrap_or_default();
        Ok(Some((task_of(&thread["task"]), comments)))
    }
    fn list(&self, input: &ListTasksInput) -> Result<Vec<Task>> {
        let cards = self.answers["list"].as_array().cloned().unwrap_or_default();
        Ok(cards.iter().map(task_of).filter(|t| input.status.as_deref() == Some(t.status.as_str())).collect())
    }
    fn update(&self, args: &UpdateArgs) -> Result<Task> {
        let p = &args.patch;
        let mut patch = serde_json::Map::new();
        if let Some(status) = &p.status {
            patch.insert("status".into(), json!(status));
        }
        if let Some(ask) = &p.human_ask {
            patch.insert("humanAsk".into(), json!(ask));
        }
        if let Some(class) = &p.human_ask_class {
            patch.insert("humanAskClass".into(), json!(class));
        }
        let mut call = json!({ "update": args.task_id, "actor": args.actor, "by": args.by, "projectId": args.project_id, "patch": patch });
        if let Some(reason) = &args.status_reason {
            call["statusReason"] = json!(reason);
        }
        self.calls.borrow_mut().push(call);
        if self.answers["refuse"].as_array().is_some_and(|r| r.iter().any(|id| id == &args.task_id)) {
            return Err(TaskError::new("invalid_transition", "refused"));
        }
        Ok(Task { id: args.task_id.clone(), ..Default::default() })
    }
    fn add_comment(&self, args: &AddCommentArgs) -> Result<TaskComment> {
        let mut call = json!({ "comment": args.task_id, "author": args.author, "content": args.content, "kind": args.kind });
        if let Some(once) = args.once {
            call["once"] = json!(once);
        }
        if let Some(replaces) = &args.replaces {
            call["replaces"] = replaces.clone();
        }
        self.calls.borrow_mut().push(call);
        Ok(TaskComment::default())
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
}

fn outcome_of(name: &str) -> Outcome {
    match name {
        "done" => Outcome::Done,
        "failed" => Outcome::Failed,
        "land_failed" => Outcome::LandFailed,
        _ => Outcome::Review,
    }
}

fn frame_of(v: &Value) -> CardFrame {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn env_of(v: &Value) -> HashMap<String, String> {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn pr_read(v: &Value) -> pull_request::PullRequestRead {
    match v["error"].as_str() {
        Some(error) => Err(error.into()),
        None => Ok(pull_request::parse_card_pull_request(&v["pr"], v["defaultBranch"].as_str())),
    }
}

fn live_weight(args: &Value) -> Result<Value> {
    let mut ledger = live_weight::CardLiveWeights::default();
    let mut out = Vec::new();
    for op in args["ops"].as_array().into_iter().flatten() {
        let now = op["now"].as_i64().unwrap_or(0);
        let task = str_of(op, "taskId");
        out.push(match str_of(op, "op") {
            "record" => {
                let samples: Vec<live_weight::CardLoadSample> = serde_json::from_value(op["samples"].clone()).unwrap_or_default();
                let disk = |pid: i64| op["disk"][pid.to_string()].as_f64();
                ledger.record(&samples, op["readAt"].as_i64(), now, &disk);
                Value::Null
            }
            "get" => to_value(ledger.get(task, now))?,
            "list" => to_value(ledger.list())?,
            "peak" => json!(ledger.last_peak_mb(task, op["min"].as_i64().unwrap_or(1))),
            "noteCheck" => {
                ledger.note_check_tree(task, op["mb"].as_f64());
                json!([ledger.check_tree_mb(task), ledger.check_peak_mb(task)])
            }
            "checkTrees" => to_value(ledger.check_trees())?,
            "noteCost" => {
                ledger.note_cost(op["cpuMs"].as_f64().unwrap_or(f64::NAN), now);
                Value::Null
            }
            "cost" => to_value(ledger.cost(op["cores"].as_f64().unwrap_or(1.0)))?,
            _ => Value::Null,
        });
    }
    Ok(Value::Array(out))
}

fn registry(args: &Value) -> Value {
    let mut r = CardOutcomeRegistry::default();
    let mut out = Vec::new();
    for op in args["ops"].as_array().into_iter().flatten() {
        let (s, c, at) = (str_of(op, "s"), str_of(op, "c"), op["at"].as_i64().unwrap_or(0));
        out.push(match str_of(op, "op") {
            "queued" => {
                r.note_queued(s, c, at);
                Value::Null
            }
            "delivered" => {
                r.note_delivered(s, c, at);
                Value::Null
            }
            "forget" => {
                r.forget(s, c);
                Value::Null
            }
            "names" => {
                let w = CoverWindows { max_pending_ms: op["pending"].as_i64().unwrap_or(0), delivered_grace_ms: op["grace"].as_i64().unwrap_or(0) };
                json!(r.text_names_noted_card(s, str_of(op, "text"), w, at))
            }
            "open" => {
                r.note_open(s, c, at);
                Value::Null
            }
            "closed" => {
                r.note_closed(s, c);
                Value::Null
            }
            "awaits" => json!(r.session_awaits_outcome(s, at)),
            _ => Value::Null,
        });
    }
    Value::Array(out)
}

fn wake(svc: &TaskService, ports: &FakePorts, args: &Value) -> Result<Value> {
    let mut registry = CardOutcomeRegistry::default();
    let mut wake = CardOutcomeWake::default();
    wake.times = WakeTimes { poll_ms: 5, busy_retry_ms: 5, debounce_ms: 10, quiet_ms: 10, max_wait_ms: 600_000, fresh_ms: 60_000 };
    let mut clock = topics_server_core::js::now_ms();
    for step in args["steps"].as_array().into_iter().flatten() {
        let mut cx = WakeContext { db: svc.db, ports, registry: &mut registry, now: clock };
        if step["observe"].is_object() {
            wake.observe(&mut cx, &frame_of(&step["observe"]))?;
        } else if let Some(session) = step["resume"].as_str() {
            wake.resume(&mut cx, session)?;
        } else {
            // Run every delivery to its end, letting the clock run.
            for _ in 0..100 {
                let chats = wake.waiting_chats();
                if chats.is_empty() {
                    break;
                }
                clock += 1_000_000;
                for chat in chats {
                    let mut cx = WakeContext { db: svc.db, ports, registry: &mut registry, now: clock };
                    while wake.step(&mut cx, &chat)? == Step::Sleep(1_000) {}
                }
            }
        }
    }
    Ok(Value::Null)
}

pub(crate) fn call(svc: &TaskService, name: &str, args: &Value) -> Answer {
    // The driver's fake ports, rebuilt here to have them by their own type.
    let ports = FakePorts { now: str_of(args, "now").into(), answers: args["answers"].clone(), ..Default::default() };
    ports.ids.store(0, std::sync::atomic::Ordering::SeqCst);
    let canned = Canned { answers: &args["service"], calls: RefCell::new(Vec::new()) };
    let answer = dispatch(svc, &ports, &canned, name, args)?;
    let mut calls = ports.calls.lock().unwrap_or_else(|p| p.into_inner()).clone();
    calls.extend(canned.calls.into_inner());
    Some(answer.map(|value| json!({ "value": value, "calls": calls })))
}

fn dispatch(svc: &TaskService, ports: &FakePorts, canned: &Canned, name: &str, args: &Value) -> Answer {
    let db = svc.db;
    let text = |key: &str| str_of(args, key);
    let opt = |key: &str| args[key].as_str();
    Some(match name {
        "live_weight" => live_weight(args),
        "registry" => Ok(registry(args)),
        "wake" => wake(svc, ports, args),
        "outcome_text" => {
            let frame = frame_of(&args["frame"]);
            let outcome = outcome_of(text("outcome"));
            Ok(json!([outcome_wake::card_outcome_text(&frame, outcome), outcome_wake::card_outcome(&frame.status, frame.dispatch_state.as_deref()).map(Outcome::name)]))
        }
        "facts" => {
            let frame = frame_of(&args["frame"]);
            Ok(json!([outcome_news::facts_of(&frame, outcome_of(text("outcome"))), outcome_news::land_problem(&frame)]))
        }
        "hashes" => Ok(json!(strings(&args["texts"]).iter().map(|t| outcome_news::hash(t)).collect::<Vec<_>>())),
        "news" => {
            let told = strings(&args["told"]).into_iter().collect();
            let facts = strings(&args["facts"]);
            let outcome = outcome_of(text("outcome"));
            let mut dropped = strings(&args["told"]);
            let changed = outcome_news::drop_stale(&mut dropped, args["outcome"].as_str().map(outcome_of), args["sentBack"] == true);
            Ok(json!([
                outcome_news::news_in(&told, &facts, outcome, args["entered"] == true),
                outcome_news::merge_facts(&strings(&args["told"]), &facts),
                changed,
                dropped,
            ]))
        }
        "channel_start" => {
            channel_origin::on_turn_start(db, canned, text("sessionKey"));
            Ok(Value::Null)
        }
        "channel_end" => {
            channel_origin::on_turn_end(db, canned, text("sessionKey"), text("end"), opt("detail"));
            Ok(Value::Null)
        }
        "approvals" => {
            let found = chat_approval::approvals_in_answer(&args["args"], &args["answers_given"]);
            let comments: Vec<String> = found.iter().map(|a| chat_approval::approval_comment(a, opt("chatTitle"))).collect();
            Ok(json!([chat_approval::clean_approve_task_ids(&args["ids"]), found, comments]))
        }
        "task_id_ref" => task_id_prefix::resolve_task_id_ref(db, text("ref"), opt("projectId")).and_then(to_value),
        "workflow_read" => workflow::read_workflow_rules(db, text("scope")).and_then(to_value),
        "workflow_own" => workflow::read_own_workflow_rules(db, text("scope")).and_then(to_value),
        "workflow_write" => workflow::write_workflow_rules(db, text("scope"), &args["patch"], ports.now.as_str()).map(|()| Value::Null),
        "check_stage" => Ok(match workflow::check_stage(&workflow::WORKFLOW_COLUMNS, text("stage"), opt("status")) {
            Ok(stage) => json!({ "stage": stage }),
            Err(error) => json!({ "error": error }),
        }),
        "origin" => {
            let input = serde_json::from_value(args["input"].clone()).unwrap_or_default();
            Ok(json!(origin_notice::confirm_card_origin(db, ports, &input)))
        }
        "branches" => {
            let option = |v: &Value| v.as_str().map(str::to_string);
            let list = |v: &Value| v.as_array().into_iter().flatten().map(option).collect::<Vec<_>>();
            let session = |id: &str| option(&args["sessions"][id]);
            let children = |key: &str| list(&args["children"][key]);
            Ok(json!(branches::card_own_branches_of(branches::OwnBranchWiring {
                card: serde_json::from_value(args["card"].clone()).ok(),
                attempt_branches: list(&args["attempts"]),
                worktree_branch: option(&args["worktree"]),
                session_key_of_topic: &session,
                child_branches_of: &children,
            })))
        }
        "pr" => {
            let read = pr_read(args);
            to_value(json!([read.clone().ok().flatten(), pull_request::queued_on_github(&read), pull_request::merged_on_github(&read)]))
        }
        "pr_hold" => {
            let rearm: Option<pull_request::Rearm> = serde_json::from_value(args["rearm"].clone()).ok();
            Ok(json!(pull_request::merge_queue_hold(&(ports as &dyn CardPorts), &pr_read(args), text("repo"), text("branch"), opt("localTip"), rearm.as_ref())))
        }
        "pr_read" => Ok(match pull_request::read_card_pull_request(&(ports as &dyn CardPorts), text("cwd"), text("branch")) {
            Ok(pr) => json!({ "ok": true, "value": pr }),
            Err(error) => json!({ "ok": false, "error": error }),
        }),
        "publish" => {
            let card = (!args["card"].is_null()).then(|| task_of(&args["card"]));
            Ok(json!(pull_request::publish_card_branch(ports, canned, card.as_ref(), text("taskId"))))
        }
        "cap_question" => {
            let env = env_of(&args["env"]);
            let input = serde_json::from_value(args["input"].clone()).unwrap_or_default();
            Ok(json!([spend_cap::card_attempt_cap(&env), spend_cap::card_cost_cap_cents(&env), spend_cap::card_cap_question(&input)]))
        }
        "over_cap" => {
            let ready: Vec<Task> = args["ready"].as_array().into_iter().flatten().map(task_of).collect();
            Ok(json!(spend_cap::stop_cards_over_cap(canned, ports, &ready, &env_of(&args["env"]), true)))
        }
        "stuck" => {
            let machines = args["machines"].as_array().cloned().unwrap_or_default();
            let load = |id: &str| args["loads"][id].as_i64().unwrap_or(0);
            let busy = |id: &str| strings(&args["busy"]).iter().any(|b| b == id);
            let cx = stuck::StuckContext { ports, now_ms: args["nowMs"].as_i64().unwrap_or(0), machines: &machines, load_of: &load, busy: &busy };
            let requeued = RefCell::new(Vec::new());
            let spoke = stuck::sweep_stuck_cards(canned, &cx, &|id, skip, note| {
                requeued.borrow_mut().push(json!([id, skip, note]));
                true
            });
            spoke.and_then(|s| Ok(json!([to_value(s)?, requeued.into_inner()])))
        }
        "release_waking" => wake::release_waking_tasks(db, canned, ports.now.as_str()).map(|r| json!(r.iter().map(|t| &t.id).collect::<Vec<_>>())),
        "idle_days" => {
            let at = |topic: &str| args["transcripts"][topic].as_i64();
            Ok(json!(worktree_of::task_idle_days(db, text("taskId"), Some(&at), args["nowMs"].as_i64().unwrap_or(0))))
        }
        "transcript_mtime" => Ok(json!(worktree_of::transcript_mtime(db, ports, text("topicId")))),
        "task_of_worktree" => worktree_of::task_of_worktree(db, text("worktreeId")).and_then(to_value),
        "worktree_of_task" => {
            let option = |v: &Value| v.as_str().map(str::to_string);
            let task = |id: &str| args["tasks"].get(id).map(|t| (option(&t["assignedTopicId"]), option(&t["machineId"])));
            let topic = |id: &str| option(&args["topics"][id]);
            let worktree = |id: &str| args["worktrees"].get(id).cloned();
            let attempt = |id: &str| if args["attemptsBroken"] == true { Err("broken".into()) } else { Ok(option(&args["attempts"][id])) };
            let local = || option(&args["local"]);
            let deps = worktree_of::TaskWorktreeDeps { task: &task, topic_worktree_id: &topic, worktree: &worktree, last_attempt_worktree_id: &attempt, local_machine_id: &local };
            Ok(json!(worktree_of::worktree_of_task(&deps, text("taskId"))))
        }
        "node_card" => Ok(json!(is_node_card(ports, opt("machineId")))),
        "delegated_delete" => Ok(delegated_board_delete(ports, text("projectId"), text("taskId"))),
        "discard" => {
            let git = |cwd: &Path, argv: &[&str]| {
                let _ = std::process::Command::new("git").arg("-C").arg(cwd).args(argv).output();
            };
            let repo = opt("repo").map(PathBuf::from);
            worktree_discard::discard_worktree(&git, repo.as_deref(), Path::new(text("path")), &worktree_discard::delete_tree);
            Ok(Value::Null)
        }
        "repo_of" => Ok(json!(worktree_discard::worktree_repo_of(Path::new(text("dir"))))),
        _ => return None,
    })
}
