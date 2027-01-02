//! A delivery never holds the agent (`reviewDeliveryGate` of `tasks-guards.ts`
//! and `tasks-delivery-reissue.ts`). The gates run as one job per card: past the
//! leg plus a margin the request is answered 202 and the job goes on alone. A
//! pass sends the same PATCH again, a refusal is written on the card and wakes
//! its agent.

use std::collections::{HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};

use crate::api::{Reply, Request, TasksApi};
use crate::call::{event, field, reply, str_of, truthy, Call};
use crate::guards::{review_delivery_gate_now, Chat};
use crate::ports::PortError;

/// The request header only this server can set: the PATCH it sends to itself.
/// The transport drops it from what arrives from outside.
pub const REISSUE_HEADER: &str = "x-topics-delivery-reissue";

/// What the whole gate may take on top of the leg the client asked for.
const ANSWER_MARGIN_MS: i64 = 2_000;
/// `MAX_AUTO_BOUNCES` of `services/red-bounce.ts`.
const MAX_AUTO_BOUNCES: i64 = 3;
const RED_BOUNCE_NOTE: &str = "Rimandata da sola all'agente: i check sono rossi"; // allow-italian: note on the card
const DELIVERY_REFUSED_NOTE: &str = "Consegna rifiutata in background"; // allow-italian: note on the card

type Gated = Result<Option<Reply>, PortError>;

#[derive(Default)]
struct JobState {
    done: Option<Gated>,
    /// Set by a request that timed out: the PATCH to send again on a pass. One
    /// follower per job, and the latest request wins.
    followed: Option<(String, Value)>,
}

#[derive(Default)]
struct Job {
    state: Mutex<JobState>,
    finished: Condvar,
}

#[derive(Default)]
pub(crate) struct Deliveries {
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    /// Cards whose remembered PATCH this server is sending to itself right now.
    reissuing: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) struct Ask<'a> {
    pub task_id: &'a str,
    pub project_id: &'a str,
    pub body: &'a Value,
    pub leg_ms: i64,
    pub path: &'a str,
}

/// The job of this card, started if none is running.
fn job_of(api: &TasksApi, request: &Request, ask: &Ask, chat: &Chat) -> Arc<Job> {
    let mut jobs = lock(&api.deliveries.jobs);
    if let Some(job) = jobs.get(ask.task_id) {
        return job.clone();
    }
    let job = Arc::new(Job::default());
    jobs.insert(ask.task_id.to_string(), job.clone());
    let (api, request, running) = (api.clone(), request.clone(), job.clone());
    let (task_id, project_id, body, path) = (ask.task_id.to_string(), ask.project_id.to_string(), ask.body.clone(), ask.path.to_string());
    let (session_key, topic_id, leg_ms) = (chat.session_key.to_string(), chat.topic_id.map(str::to_string), ask.leg_ms);
    // The neighbours may need the runtime of the request that started the job.
    let runtime = tokio::runtime::Handle::try_current().ok();
    std::thread::spawn(move || {
        let _inside = runtime.as_ref().map(tokio::runtime::Handle::enter);
        let mut call = Call::new(&api, &request);
        let gated = catch_unwind(AssertUnwindSafe(|| {
            let chat = Chat { session_key: &session_key, topic_id: topic_id.as_deref() };
            review_delivery_gate_now(&mut call, &task_id, &project_id, &body, leg_ms, &path, chat)
        }))
        .unwrap_or_else(|_| Err(PortError::new("the delivery gates panicked")));
        let after = std::mem::take(&mut call.after);
        lock(&api.deliveries.jobs).remove(&task_id);
        let followed = {
            let mut state = lock(&running.state);
            state.done = Some(gated.clone());
            running.finished.notify_all();
            state.followed.take()
        };
        after.into_iter().for_each(|job| job());
        let Some((path, body)) = followed else { return };
        let followup = match gated {
            // The inner gates drop the memo on a pass: written again, then re-issued.
            Ok(None) => call.ports.remember_delivery(json!(task_id), json!(path), body).and_then(|_| call.ports.settle_delivery(json!(task_id))).map(drop),
            Ok(Some(refusal)) if refusal.status != 202 => {
                refuse(&call, &task_id, refusal.status, &serde_json::from_slice(&refusal.body).unwrap_or(Value::Null))
            }
            Ok(Some(_)) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = followup {
            eprintln!("[review-gate] background delivery of {task_id} failed: {error}");
        }
    });
    job
}

/// The gates of one delivery request, never longer than its leg plus the margin.
pub(crate) fn gate(call: &Call, ask: Ask, chat: Chat) -> Gated {
    let job = job_of(call.api, call.req, &ask, &chat);
    let wait = Duration::from_millis(u64::try_from(ask.leg_ms.saturating_add(ANSWER_MARGIN_MS)).unwrap_or(0));
    let state = lock(&job.state);
    let (mut state, _) = job.finished.wait_timeout_while(state, wait, |s| s.done.is_none()).unwrap_or_else(PoisonError::into_inner);
    let answered = state.done.clone();
    let payload = match answered {
        Some(Ok(Some(pending))) if pending.status == 202 => serde_json::from_slice(&pending.body).unwrap_or_else(|_| json!({ "pending": true })),
        Some(gated) => return gated,
        None => {
            // Under the job's lock: the job cannot finish between these two.
            state.followed = Some((ask.path.to_string(), ask.body.clone()));
            call.ports.remember_delivery(json!(ask.task_id), json!(ask.path), ask.body.clone())?;
            let task = call.task(ask.task_id, Some(ask.project_id))?.unwrap_or(Value::Null);
            json!({ "pending": true, "code": "review_checks_running", "legMs": ask.leg_ms, "status": task["status"], "checksState": task["checksState"] })
        }
    };
    drop(state);
    let mut payload = payload;
    // Every pending answer says whether a refusal will wake the agent.
    if let Some(object) = payload.as_object_mut() {
        object.insert("wakes".into(), json!(wakes_on_refusal(call, ask.task_id)));
    }
    Ok(Some(reply(&payload, 202)))
}

/// Only a card in progress, bound to a chat and not taken by a person can be woken.
fn can_wake(call: &Call, task: &Value, task_id: &str) -> Result<bool, PortError> {
    Ok(call.has("dispatcher")?
        && str_of(task, "status") == Some("in_progress")
        && truthy(&task["assignedTopicId"])
        && !truthy(&call.ports.agent_barred(json!(task_id))?))
}

fn bounces(call: &Call, comments: &Value) -> Result<i64, PortError> {
    Ok(call.ports.delivery_bounces(comments.clone())?.as_i64().unwrap_or(0))
}

fn wakes_on_refusal(call: &Call, task_id: &str) -> bool {
    let answer = || -> Result<bool, PortError> {
        let Some(got) = call.get(task_id, None)? else { return Ok(false) };
        Ok(can_wake(call, &got["task"], task_id)? && bounces(call, &got["comments"])? < MAX_AUTO_BOUNCES)
    };
    answer().unwrap_or(false)
}

/// A delivery refused with nobody listening: the reason is always written on the
/// card, and a card that can be woken gets its agent back, capped like every
/// automatic send-back.
fn refuse(call: &Call, task_id: &str, status: u16, refusal: &Value) -> Result<(), PortError> {
    call.ports.forget_delivery_memo(json!(task_id))?;
    call.ports.clear_checks_wait(json!(task_id))?;
    let error = str_of(refusal, "error").map(str::to_string).unwrap_or_else(|| format!("HTTP {status}"));
    let Some(got) = call.get(task_id, None)? else { return Ok(()) };
    let wake = can_wake(call, &got["task"], task_id)?;
    let done = bounces(call, &got["comments"])?;
    let exhausted = wake && done >= MAX_AUTO_BOUNCES;
    // The red of the checks is already on the thread, written by the round.
    let red = str_of(refusal, "code") == Some("review_needs_green_checks");
    let why = if red { "i check sono rossi, comando e log sono nei check della card." } else { &error }; // allow-italian: note on the card
    let round = format!("({} di {MAX_AUTO_BOUNCES})", done + 1); // allow-italian: note on the card
    let note = if !wake || exhausted {
        format!("{DELIVERY_REFUSED_NOTE}: {why}")
    } else if red {
        format!("{RED_BOUNCE_NOTE} {round}: comando e log sono nei check della card.") // allow-italian: note on the card
    } else {
        format!("{DELIVERY_REFUSED_NOTE} {round}: {error}")
    };
    call.comment(json!({ "taskId": task_id, "author": "system", "kind": "comment", "content": note }))?;
    if exhausted {
        let reason = format!("La consegna è stata rifiutata {MAX_AUTO_BOUNCES} volte di fila: serve una persona."); // allow-italian: note on the card
        call.ports.svc_release(json!({ "taskId": task_id, "requeue": false, "parkState": "failed", "reason": reason }))?;
    }
    if let Some(task) = call.task(task_id, None)? {
        call.broadcast(event("task:updated", &field(&task, "projectId"), task))?;
    }
    if wake && !exhausted {
        call.ports.dispatcher_resume(json!(task_id), json!(format!("{note}\n\n{error}")), Value::Null)?;
    }
    Ok(())
}

impl TasksApi {
    /// A delivery of this card is being gated with nobody waiting on it, or its
    /// PATCH is on its way back.
    pub fn delivering(&self, task_id: &str) -> bool {
        lock(&self.deliveries.jobs).contains_key(task_id) || lock(&self.deliveries.reissuing).contains(task_id)
    }

    /// Only the gates still at work: what a re-issue must wait for.
    pub fn gating(&self, task_id: &str) -> bool {
        lock(&self.deliveries.jobs).contains_key(task_id)
    }

    pub fn reissue_started(&self, task_id: &str) {
        lock(&self.deliveries.reissuing).insert(task_id.to_string());
    }

    /// The re-issued PATCH answered: a refusal has nobody else to read it.
    pub fn reissue_answered(&self, task_id: &str, status: u16, body: &[u8]) {
        if status >= 400 {
            let request = Request::default();
            let call = Call::new(self, &request);
            if let Err(error) = refuse(&call, task_id, status, &serde_json::from_slice(body).unwrap_or(Value::Null)) {
                eprintln!("[review-gate] refusal of the delivery of {task_id} not delivered: {error}");
            }
        }
        lock(&self.deliveries.reissuing).remove(task_id);
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use topics_server_core::Db;

    use super::*;
    use crate::ports::{Answer, Forward};

    type Calls = Arc<Mutex<Vec<(String, Vec<Value>)>>>;

    /// A card in progress on a chat, whose checks last `checks_ms` and come back red.
    fn api(checks_ms: u64, calls: Calls) -> TasksApi {
        api_answering(checks_ms, calls, json!({ "ok": false, "comment": "bun test failed" }))
    }

    fn api_answering(checks_ms: u64, calls: Calls, outcome: Value) -> TasksApi {
        let call = move |name: &str, args: Vec<Value>| -> Answer {
            lock(&calls).push((name.to_string(), args.clone()));
            Ok(match name {
                "constants" => json!({}),
                "host_has" => json!(args[0] == "dispatcher"),
                "svc_get" => json!({ "task": { "id": "t1", "projectId": "p", "status": "in_progress", "assignedTopicId": "chat", "labels": [] }, "comments": [] }),
                "run_checks_gate" => {
                    std::thread::sleep(Duration::from_millis(checks_ms));
                    outcome.clone()
                }
                "delivery_bounces" => json!(0),
                "agent_barred" => json!(false),
                _ => Value::Null,
            })
        };
        TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }))
    }

    fn deliver(api: &TasksApi) -> Reply {
        let request = Request::default();
        let call = Call::new(api, &request);
        let body = json!({ "status": "review" });
        // The margin is two seconds: a negative leg leaves a tenth of one.
        let ask = Ask { task_id: "t1", project_id: "p", body: &body, leg_ms: -1_900, path: "/api/sessions/s/tasks/t1" };
        gate(&call, ask, Chat { session_key: "s", topic_id: None }).expect("gate").expect("a reply")
    }

    fn until(calls: &Calls, name: &str) {
        until_times(calls, name, 1);
    }

    fn until_times(calls: &Calls, name: &str, times: usize) {
        let from = Instant::now();
        while count(calls, name) < times {
            assert!(from.elapsed() < Duration::from_secs(10), "{name} never asked");
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(200));
    }

    fn count(calls: &Calls, name: &str) -> usize {
        lock(calls).iter().filter(|(n, _)| n == name).count()
    }

    #[test]
    fn a_delivery_does_not_hold_the_agent_and_a_refusal_wakes_it() {
        let calls = Calls::default();
        let api = api(800, calls.clone());
        let from = Instant::now();
        let reply = deliver(&api);
        assert!(from.elapsed() < Duration::from_millis(700), "held for {:?}", from.elapsed());
        let body: Value = serde_json::from_slice(&reply.body).expect("json");
        assert_eq!((reply.status, &body["pending"], &body["wakes"]), (202, &json!(true), &json!(true)));
        assert!(api.delivering("t1"));
        until(&calls, "dispatcher_resume");
        assert!(!api.delivering("t1"));
        let seen = lock(&calls);
        let note = seen.iter().find(|(n, _)| n == "svc_add_comment").expect("a note").1[0]["content"].as_str().unwrap_or("").to_string();
        assert!(note.starts_with(DELIVERY_REFUSED_NOTE) && note.contains("(1 di 3)") && note.contains("bun test failed") || note.starts_with(RED_BOUNCE_NOTE), "{note}");
    }

    /// What the gate answers for a CI with no outcome is a pass: the card goes on, whoever delivered it stays asleep.
    /// @covers KANBAN-15
    #[test]
    fn three_deliveries_let_through_wake_nobody_and_a_red_is_the_first_of_three() {
        let calls = Calls::default();
        let passing = api_answering(300, calls.clone(), json!({ "ok": true, "comment": "" }));
        for delivery in 1..=3 {
            assert_eq!(deliver(&passing).status, 202);
            until_times(&calls, "settle_delivery", delivery);
        }
        for silent in ["dispatcher_resume", "svc_add_comment", "svc_release"] {
            assert_eq!(count(&calls, silent), 0, "{silent}");
        }

        deliver(&api(300, calls.clone()));
        until(&calls, "dispatcher_resume");
        let seen = lock(&calls);
        let note = &seen.iter().find(|(n, _)| n == "svc_add_comment").expect("a note").1[0]["content"];
        assert!(note.as_str().is_some_and(|n| n.starts_with(RED_BOUNCE_NOTE) && n.contains("(1 di 3)")), "{note}"); // allow-italian: note on the card
    }

    #[test]
    fn two_calls_on_one_job_wake_the_agent_once() {
        let calls = Calls::default();
        let api = api(800, calls.clone());
        assert_eq!((deliver(&api).status, deliver(&api).status), (202, 202));
        until(&calls, "dispatcher_resume");
        assert_eq!((count(&calls, "run_checks_gate"), count(&calls, "dispatcher_resume"), count(&calls, "svc_add_comment")), (1, 1, 1));
    }
}
