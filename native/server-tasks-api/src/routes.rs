//! `tasks.ts`: the guest filter, the machine-wide routes, the agent and
//! coordinator surfaces. The human board is `board.rs`.

use topics_server_core::page;
use std::collections::VecDeque;

use serde_json::{json, Value};
use topics_server_core::js;

use crate::api::{FeedWalk, PublishCache, Reply};
use crate::call::{
    either, field, match_route, not_found, object, ok, param, refuse, reply, revalidate, spread, status, str_of, string, strings, task_not_found,
    truthy, utf16_len, Call, Routed,
};
use crate::guards::{
    after_agent_update, as_task_status, created, fail_in, fan_out_gate, filter_media, parse_patch, patch_global_orchestrator_task,
    proven_global_orchestrator, proven_session, refuse_archived, reject_delivery_patch, reject_unexpected_global_fields,
    resolve_explicit_global_board, resolve_global_task, resolve_session, review_delivery_gate, step_timeout, take_leg_ms, Chat,
};
use crate::guests::{match_guest_task_action, GuestAction};
use crate::patch::{js_trim, Parsed, Scope};
use crate::ports::PortError;

/// How many CLOSED cards the global feed carries.
const DONE_FEED_LIMIT: u32 = 120;
/// Cap of the comments an AGENT writes; people are uncapped.
const AGENT_COMMENT_MAX_CHARS: usize = 600;
const PUBLISH_STATUS_TTL_MS: i64 = 30_000;
/// Projects whose git state is read at once.
const PUBLISH_STATUS_CONCURRENCY: usize = 3;

fn invalid(message: impl Into<String>) -> Routed {
    status(400, json!({ "error": message.into(), "code": "invalid_input" }))
}

/// The mirror-card sign is reserved: only the node-run handoff mints it.
fn reserved_key(call: &Call, body: &Value) -> Result<Option<Value>, PortError> {
    let prefix = call.text("MIRROR_KEY_PREFIX")?;
    Ok(str_of(body, "idempotency_key").filter(|k| !prefix.is_empty() && k.starts_with(&prefix)).map(|_| {
        json!({ "error": format!("idempotency_key may not start with \"{prefix}\": that prefix is reserved for node runs"), "code": "reserved_idempotency_key" })
    }))
}

/// The per-card auto-merge choice of a creator, under either name.
fn auto_merge_intent(body: &Value) -> Option<&str> {
    either(body, "autoMergeIntent", "auto_merge_intent").and_then(Value::as_str)
}

/// Scheduled or waiting work an agent opens starts in todo, waiting: `(reason, minutes)`.
fn scheduled_wait(body: &Value) -> Option<(String, Value)> {
    let reason = str_of(body, "wait_reason").map(js_trim).filter(|r| !r.is_empty())?;
    let minutes = body.get("wait_minutes").filter(|m| m.as_f64().is_some_and(|m| m >= 1.0))?;
    Some((reason.to_string(), minutes.clone()))
}

fn defer_new_card(call: &Call, task: &Value, body: &Value, by: &str) -> Result<Value, PortError> {
    let Some((reason, minutes)) = scheduled_wait(body) else { return Ok(task.clone()) };
    call.ports.svc_defer_for_wait(json!({ "taskId": task["id"], "reason": reason, "minutes": minutes, "by": by }))?;
    Ok(call.task(&field(task, "id"), None)?.unwrap_or_else(|| task.clone()))
}

/// `tried` with the CHECK reading of `fail`.
fn guarded(call: &mut Call, run: impl FnOnce(&mut Call) -> Routed) -> Routed {
    match run(call) {
        Ok(answer) => Ok(answer),
        Err(error) => Ok(Some(fail_in(call, &error))),
    }
}

// ── Guests ──

fn guest_run(call: &mut Call, task_id: &str, device: &str, principals: &Value) -> Routed {
    let raw = String::from_utf8_lossy(&call.req.body).into_owned();
    let empty = || refuse(400, "body must be empty", "guest_run_body_not_empty");
    if !js_trim(&raw).is_empty() {
        match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Null) => {}
            Ok(Value::Object(map)) if map.is_empty() => {}
            _ => return empty(),
        }
    }
    let Some(loaded) = call.get(task_id, None)? else { return refuse(403, "not shared", "not_shared") };
    let project = loaded["task"]["projectId"].clone();
    let capability = || -> Result<Value, PortError> {
        let _local = call.ports.machine_upsert_local_id()?;
        call.ports.live_agent_start_capability(principals.clone(), project)
    };
    let capability = capability().unwrap_or(Value::Null);
    if !truthy(&capability) {
        return refuse(403, "agent start not authorized", "agent_start_denied");
    }
    let person = call.ports.resolve_principals(json!(device))?["personId"].clone();
    let queued = call.ports.queue_delegated_run(json!({ "taskId": task_id, "capability": capability, "initiatorPersonId": person, "initiatorDeviceId": device }));
    if let Err(error) = queued {
        let code = if error.message.is_empty() { "task_not_executable" } else { &error.message };
        return refuse(if code == "task_not_executable" { 409 } else { 403 }, "task cannot be started", code);
    }
    let task = call.task(task_id, None)?.ok_or_else(|| PortError::new("task not found"))?;
    let project = field(&task, "projectId");
    call.task_updated(&project, task.clone())?;
    if call.has("dispatcher")? {
        call.ports.dispatcher_on_enter_todo(json!(project), task["id"].clone())?;
    }
    status(202, json!({ "task": task, "queued": true }))
}

/// A guest sees only the cards shared with them; everything else is denied.
fn guest(call: &mut Call, path: &str, device: Option<&str>) -> Routed {
    if matches!(path, "/api/dispatch/memory-queue" | "/api/dispatch/brakes" | "/api/dispatch/brakes/lift") {
        return refuse(403, "dispatch data is not available to guests", "guest_forbidden");
    }
    let Some(device) = device.filter(|d| !d.is_empty()) else { return refuse(403, "guest without an identity", "forbidden") };
    // ALL the principals: a card shared with the PERSON is shared with the device.
    let principals = call.ports.resolve_principals(json!(device))?["list"].clone();
    let shared = call.ports.readable_task_ids(principals.clone())?;
    let method = call.req.method.clone();
    if path == "/api/all-boards/tasks" {
        if method != "GET" {
            return refuse(403, "read only", "guest_read_only");
        }
        let mut ids: Vec<Value> = Vec::new();
        for id in shared.as_array().into_iter().flatten() {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        let cards = call.ports.svc_list(json!({ "scope": "all", "rootsOnly": true, "ids": ids, "doneLimit": DONE_FEED_LIMIT }))?;
        return ok(json!({ "tasks": call.ports.to_feed_task(cards)? }));
    }
    let in_path = path.match_indices("/api/tasks/").find_map(|(at, found)| path[at + found.len()..].split('/').next().filter(|s| !s.is_empty()));
    let Some(in_path) = in_path else { return refuse(403, "not shared", "not_shared") };
    let task_id = crate::call::decode_component(in_path)?;
    let level = call.ports.level_for(principals.clone(), json!(task_id))?;
    if level.is_null() || level == json!("deny") {
        return refuse(403, "not shared", "not_shared");
    }
    let action = match_guest_task_action(path, in_path, &method);
    let needed = match action {
        GuestAction::Unsupported => return refuse(403, "read only", "guest_read_only"),
        GuestAction::Comment => Some("comment"),
        GuestAction::Edit => Some("edit"),
        GuestAction::Read => Some("read"),
        GuestAction::Run => None,
    };
    if let Some(needed) = needed.filter(|_| action != GuestAction::Read) {
        if !truthy(&call.ports.meets_level(level.clone(), json!(needed))?) {
            return status(403, json!({ "error": "insufficient level", "code": "guest_level_denied", "need": needed, "have": level }));
        }
    }
    match action {
        GuestAction::Run => guest_run(call, &task_id, device, &principals),
        GuestAction::Comment => crate::guests::guest_comment(call, &task_id, device),
        GuestAction::Edit => crate::guests::guest_edit(call, &task_id, device),
        _ => match call.get(&task_id, None)? {
            Some(loaded) => {
                let mut comments = loaded["comments"].clone();
                if comments.as_array().is_some_and(|c| c.iter().any(|c| c.get("sender").is_some())) {
                    comments = call.ports.comments_for_guest(principals, comments)?;
                }
                ok(spread(&loaded["task"], json!({ "comments": comments })))
            }
            None => task_not_found(),
        },
    }
}

// ── Machine-wide routes ──

fn brakes_body(call: &Call) -> Result<Value, PortError> {
    let brakes = call.ports.dispatch_brakes()?;
    let work = if call.has("dispatcher")? { call.ports.dispatcher_dispatch_work()? } else { Value::Null };
    let work = if work.is_null() { json!({ "held": [], "working": {} }) } else { work };
    let mut body = spread(&json!({ "brakes": brakes }), work);
    body["claudeFiveHour"] = call.ports.claude_five_hour_utilization()?;
    Ok(body)
}

/// How long the later pages of one walk of the feed are cut from what its first page read.
const FEED_WALK_FOR: std::time::Duration = std::time::Duration::from_secs(10);

/// The whole feed, in the order of the service.
fn feed_rows(call: &Call, wanted: Value) -> Result<Value, PortError> {
    let input = object([
        ("scope", Some(json!("all"))),
        ("status", Some(wanted).filter(|s| !s.is_null())),
        ("rootsOnly", Some(json!(true))),
        ("includeOrphanSubtasks", Some(json!(true))),
        ("doneLimit", Some(json!(DONE_FEED_LIMIT))),
    ]);
    call.ports.to_feed_task(call.ports.svc_list(input)?)
}

/// One page (FEEDCOST-06), cut in id order so that a card that moves changes its own page only.
///
/// The first page reads the board, the others are cut from that same read: each page
/// used to read the whole board again, six times for one refresh of a window. A page
/// is never older than the first one of its walk, and a new walk always reads.
fn feed_page(call: &Call, status: Option<String>, wanted: Value, from: usize) -> Result<Value, PortError> {
    let kept = || call.api.feed_walk.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let same_walk = kept().take().filter(|walk| from > 0 && walk.status == status && walk.read_at.elapsed() < FEED_WALK_FOR);
    let walk = match same_walk {
        Some(walk) => walk,
        None => {
            let read_at = std::time::Instant::now();
            let mut rows = match feed_rows(call, wanted)? {
                Value::Array(rows) => rows,
                _ => Vec::new(),
            };
            rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
            FeedWalk { status, read_at, rows }
        }
    };
    let (rows, next) = page::take_page(&walk.rows, from);
    let body = json!({ "tasks": rows, "next": next });
    // Nothing is held once the last page has left.
    if next.is_some() {
        *kept() = Some(walk);
    }
    Ok(body)
}

fn feed_query(call: &mut Call) -> Routed {
    let raw = call.req.param("status").map(String::from);
    let from = page::parse_from(call.req.param("from"));
    guarded(call, |call| {
        let wanted = as_task_status(call, raw.as_deref())?;
        // `conditionalJson`: an unchanged feed answers 304 with no body.
        let body = match from {
            None => json!({ "tasks": feed_rows(call, wanted)? }),
            Some(from) => feed_page(call, raw, wanted, from)?,
        };
        Ok(Some(revalidate(call, reply(&body, 200))))
    })
}

fn peek(call: &mut Call, reference: &str) -> Routed {
    guarded(call, |call| {
        let task_id = string(&call.ports.decode_memory_queue_ref(json!(reference))?);
        if task_id.is_empty() {
            return refuse(400, "invalid task reference", "invalid_reference");
        }
        let none = || ok(json!({ "peek": null }));
        let task = call.task(&task_id, None)?.unwrap_or(Value::Null);
        if !truthy(&task["assignedTopicId"]) {
            return none();
        }
        let topic = call.ports.topic_by_id(task["assignedTopicId"].clone())?;
        if topic.is_null() {
            return none();
        }
        let session = str_of(&topic, "sessionKey").map(String::from);
        let key = session.clone();
        let rows = call.ports.db().read_blocking(move |db| {
            let mut read = db.prepare(
                "SELECT content, timestamp FROM messages WHERE session_key = ? AND role = 'assistant' AND TRIM(content) <> '' ORDER BY sort_order DESC, rowid DESC LIMIT 1",
            )?;
            let rows = read.query_map([key], |r| Ok(json!({ "content": r.get::<_, String>(0)?, "timestamp": r.get::<_, Option<String>>(1)? })))?;
            rows.collect::<Result<Vec<_>, _>>()
        });
        let rows = rows.map_err(|e| PortError::new(e.to_string()))?;
        let stream = call.ports.stream_of(json!(session))?;
        let tool = if stream.is_null() {
            Value::Null
        } else {
            let message = call.ports.message_by_id(stream["messageId"].clone())?;
            let running = message["toolCalls"].as_array().and_then(|calls| calls.iter().find(|c| c["status"] == json!("running")));
            running.map(|c| c["name"].clone()).unwrap_or(Value::Null)
        };
        let peek = call.ports.select_task_session_peek(task, json!(rows), tool, stream)?;
        ok(json!({ "peek": peek }))
    })
}

fn capacity(call: &mut Call) -> Routed {
    let dispatching = call.has("dispatcher")?;
    let ports = call.ports.clone();
    let or = |answer: Result<Value, PortError>, fallback: Value| answer.ok().filter(|v| dispatching && !v.is_null()).unwrap_or(fallback);
    let running = or(if dispatching { ports.dispatcher_busy_count() } else { Ok(Value::Null) }, json!(0));
    let board = json!(call.req.param("board"));
    let admission = or(if dispatching { ports.dispatcher_admission_preview(board) } else { Ok(Value::Null) }, Value::Null);
    let nodes = or(if dispatching { ports.dispatcher_node_status() } else { Ok(Value::Null) }, json!([]));
    let cap = ports.svc_get_global_cap()?;
    let measured = ports.dispatch_capacity(running, cap)?;
    ok(spread(&measured, json!({ "admission": admission, "nodes": nodes })))
}

/// `path.basename`.
fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

/// `upstream..HEAD`, or the branch of origin without an upstream.
fn publish_range(call: &Call, path: &str, branch: &str) -> Result<String, PortError> {
    let upstream = git(call, path, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])?;
    Ok(if !upstream.is_empty() && !upstream.contains("fatal") { format!("{upstream}..HEAD") } else { format!("origin/{branch}..HEAD") })
}

/// The trimmed output of a bounded git.
fn git(call: &Call, path: &str, args: &[&str]) -> Result<String, PortError> {
    Ok(js_trim(&crate::git::run_git_cap(&*call.ports, path, args, "write")?.out).to_string())
}

/// `parseInt(text, 10)` of a count, 0 for none.
fn leading_count(text: &str) -> i64 {
    let digits: String = text.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().unwrap_or(0)
}

/// One project of the publish status; `Null` when it is not publishable.
fn publish_state(call: &Call, path: &str) -> Result<Value, PortError> {
    let branch = git(call, path, &["symbolic-ref", "--short", "HEAD"])?;
    let remotes = git(call, path, &["remote"])?;
    if branch.is_empty() || remotes.is_empty() {
        return Ok(Value::Null);
    }
    let range = publish_range(call, path, &branch)?;
    let ahead = leading_count(&git(call, path, &["rev-list", "--count", &range])?);
    let mut commits = Vec::new();
    if ahead > 0 {
        let log = crate::git::run_git_cap(&*call.ports, path, &["log", &range, "--pretty=format:%h%x1f%s%x1f%an%x1f%ar", "--max-count=50"], "write")?;
        for line in log.out.split('\n').filter(|l| !l.is_empty()) {
            let mut fields = line.split('\u{1f}');
            let mut next = || fields.next().unwrap_or("");
            commits.push(json!({ "hash": next(), "subject": next(), "author": next(), "when": next() }));
        }
    }
    Ok(json!({ "projectId": call.project_id_for(path)?, "name": basename(path), "branch": branch, "ahead": ahead, "commits": commits }))
}

/// Shares what the publish status needs across its threads.
fn publish_status(call: &mut Call) -> Routed {
    let dirs = call.project_dirs();
    // The answer only moves on a commit or a push: a short cache is honest.
    let key = dirs.join("\n");
    let lock = |cache: &std::sync::Mutex<Option<PublishCache>>| cache.lock().map(|c| c.clone()).unwrap_or_default();
    if let Some(hit) = lock(&call.api.publish_cache).filter(|h| h.key == key && h.until > js::now_ms()) {
        return ok(hit.body);
    }
    let queue = std::sync::Mutex::new(dirs.iter().enumerate().collect::<VecDeque<_>>());
    let found = std::sync::Mutex::new(vec![Ok(Value::Null); dirs.len()]);
    let (api, req) = (call.api, call.req);
    std::thread::scope(|scope| {
        for _ in 0..PUBLISH_STATUS_CONCURRENCY.min(dirs.len()) {
            scope.spawn(|| {
                let worker = Call::new(api, req);
                loop {
                    let next = queue.lock().ok().and_then(|mut q| q.pop_front());
                    let Some((at, path)) = next else { break };
                    let state = publish_state(&worker, path);
                    if let Ok(mut found) = found.lock() {
                        found[at] = state;
                    }
                }
            });
        }
    });
    let found = found.into_inner().map_err(|_| PortError::new("publish status failed"))?;
    let projects: Vec<Value> = found.into_iter().collect::<Result<Vec<_>, _>>()?.into_iter().filter(|p| !p.is_null()).collect();
    let body = json!({ "projects": projects });
    if let Ok(mut cache) = call.api.publish_cache.lock() {
        *cache = Some(PublishCache { key, until: js::now_ms() + PUBLISH_STATUS_TTL_MS, body: body.clone() });
    }
    ok(body)
}

fn publish(call: &mut Call, project_id: &str) -> Routed {
    if let Ok(mut cache) = call.api.publish_cache.lock() {
        *cache = None;
    }
    let mut result = crate::deploy::publish_project(&*call.ports, project_id)?;
    if truthy(&result["ok"]) {
        return ok(result);
    }
    let code = crate::deploy::publish_status_code(&result);
    if truthy(&result["branch"]) {
        if let Some(map) = result.as_object_mut() {
            map.shift_remove("code");
        }
    } else {
        result["code"] = json!("invalid_input");
    }
    status(code, result)
}

fn base64_decode(text: &str) -> Vec<u8> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    let (mut out, mut bits, mut held) = (Vec::new(), 0u32, 0u32);
    for sextet in text.bytes().filter_map(value) {
        held = (held << 6) | u32::from(sextet);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    out
}

/// `serveDiffBlob` as the port describes its response.
fn diff_blob(call: &Call, range: Value, file: &str, blob: &str) -> Routed {
    let served = call.ports.serve_diff_blob(range, json!(file), json!(blob))?;
    let headers = served["headers"].as_object().map(|h| h.iter().map(|(k, v)| (k.clone(), string(v))).collect()).unwrap_or_default();
    let body = base64_decode(str_of(&served, "bodyBase64").unwrap_or(""));
    Ok(Some(Reply { status: served["status"].as_u64().unwrap_or(500) as u16, headers, body }))
}

/// `?file=` on a range: the patch of that file, or the 400.
fn one_file(call: &Call, cwd: &str, range: &str, file: &str, untracked: Option<bool>) -> Result<Option<Value>, PortError> {
    let opts = object([
        ("includeUntracked", untracked.map(Value::from)),
        ("fullContext", Some(json!(call.req.param("context") == Some("full")))),
        ("origPath", Some(json!(call.req.param("orig")))),
    ]);
    let one = call.ports.diff_file_patch(json!(cwd), json!(range), json!(file), opts)?;
    Ok(Some(one).filter(|o| !o.is_null()))
}

fn publish_diff(call: &mut Call, project_id: &str) -> Routed {
    let Some(path) = call.dir_of_board(project_id)? else { return not_found("project not found") };
    let branch = git(call, &path, &["symbolic-ref", "--short", "HEAD"])?;
    if branch.is_empty() {
        return invalid("detached HEAD");
    }
    let range = publish_range(call, &path, &branch)?;
    let file = call.req.param("file");
    if let (Some(file), Some(blob)) = (file, call.req.param("blob")) {
        return diff_blob(call, json!({ "cwd": path, "range": range, "live": false }), file, blob);
    }
    if let Some(file) = file {
        return match one_file(call, &path, &range, file, None)? {
            Some(one) => ok(spread(&json!({ "branch": branch, "range": range }), one)),
            None => invalid("invalid file path"),
        };
    }
    let bundle = call.ports.diff_bundle(json!(path), json!(range), Value::Null)?;
    let revs = call.ports.revs_of_range(json!(path), json!(range), json!(false))?;
    ok(spread(&json!({ "branch": branch, "range": range, "revs": revs }), bundle))
}

/// What one card changed: the live worktree, then the merge on main, then the delivery commit.
fn task_diff(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    let miss = |code: &str, branch: Value| ok(json!({ "code": code, "branch": branch, "stat": [], "patch": "", "truncated": false, "base": null, "source": null, "revs": null }));
    let Some(found) = call.get(task_id, Some(project_id)).ok().flatten() else { return miss("not_dispatched", Value::Null) };
    let task = &found["task"];
    // `?attempt=<id>`: the diff of THAT attempt, of this card only.
    let attempt = call.req.param("attempt").filter(|a| !a.is_empty());
    let mut topic_id = task["assignedTopicId"].clone();
    if let Some(attempt) = attempt {
        let row = call.ports.attempts_get(json!(attempt))?;
        topic_id = if str_of(&row, "taskId") == Some(task_id) { row["topicId"].clone() } else { Value::Null };
    }
    let worktree_id = if truthy(&topic_id) { call.ports.topic_by_id(topic_id.clone())?["worktreeId"].clone() } else { Value::Null };
    let worktree = if truthy(&worktree_id) { call.ports.worktree_get(worktree_id)? } else { Value::Null };
    let mut live = Value::Null;
    if str_of(&worktree, "mode") == Some("branch") {
        if let Some(path) = str_of(&worktree, "absPath").filter(|p| !p.is_empty()) {
            if std::path::Path::new(path).exists() {
                live = json!({ "cwd": path, "branch": worktree["branchName"] });
            }
        }
    }
    // An attempt lives only in its worktree; the durable references speak of the CARD.
    let repo = if attempt.is_none() { call.dir_of_board(project_id)? } else { None };
    let delivery = match attempt {
        Some(_) => Value::Null,
        None => object([("branch", task.get("deliveryBranch").cloned()), ("commit", task.get("deliveryCommit").cloned())]),
    };
    let range = call.ports.resolve_task_diff_range(json!({ "taskId": task_id, "worktree": live, "repoPath": repo, "delivery": delivery }))?;
    let file = call.req.param("file");
    if let (Some(file), Some(blob)) = (file, call.req.param("blob")) {
        return diff_blob(call, range, file, blob);
    }
    let branch = [&live["branch"], &worktree["branchName"], &task["deliveryBranch"]].into_iter().find(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    if range.is_null() {
        let worked = truthy(&topic_id) || (attempt.is_none() && (truthy(&task["deliveryBranch"]) || truthy(&task["deliveryCommit"])));
        return miss(if worked { "unreadable" } else { "not_dispatched" }, branch);
    }
    let (cwd, spec, in_tree) = (field(&range, "cwd"), field(&range, "range"), truthy(&range["live"]));
    let head = object([("branch", Some(branch)), ("base", Some(range["range"].clone())), ("source", range.get("source").cloned())]);
    // Untracked files count only on the LIVE range.
    if let Some(file) = file {
        return match one_file(call, &cwd, &spec, file, Some(in_tree))? {
            Some(one) => ok(spread(&head, one)),
            None => invalid("invalid file path"),
        };
    }
    let bundle = call.ports.diff_bundle(json!(cwd), json!(spec), json!(in_tree))?;
    let revs = call.ports.revs_of_range(json!(cwd), json!(spec), json!(in_tree))?;
    let body = spread(&spread(&head, json!({ "revs": revs })), bundle.clone());
    if bundle["stat"].as_array().is_some_and(Vec::is_empty) {
        return ok(spread(&json!({ "code": "no_changes" }), body));
    }
    ok(body)
}

/// The labels of the body outside the closed vocabulary, and the whole list.
fn labels_of(call: &mut Call) -> Result<(Vec<String>, Value), PortError> {
    let body = call.body();
    let raw = body.get("labels").filter(|l| l.is_array()).cloned().unwrap_or_else(|| json!([]));
    let mut unknown = Vec::new();
    for label in strings(&raw) {
        if !truthy(&call.ports.is_task_label(json!(label))?) {
            unknown.push(label);
        }
    }
    Ok((unknown, raw))
}

fn set_labels(call: &mut Call, project_id: &str, task_id: &str, who: &str, raw: Value) -> Routed {
    guarded(call, |call| {
        let labels = call.ports.normalize_labels(raw)?;
        let task = call.ports.svc_set_labels(json!({ "taskId": task_id, "projectId": project_id, "labels": labels, "actor": who, "source": who }))?;
        call.task_updated(project_id, task.clone())?;
        ok(task)
    })
}

fn select_attempt(call: &mut Call, project_id: &str, task_id: &str, attempt_id: &str) -> Routed {
    guarded(call, |call| {
        if call.get(task_id, Some(project_id))?.is_none() {
            return task_not_found();
        }
        // A live attempt may commit in a moment: choosing now would prune under it.
        if call.ports.attempts_running_count(json!(task_id))?.as_i64().unwrap_or(0) > 0 {
            return refuse(409, "the fan-out is not settled yet: wait for every attempt to finish", "fanout_running");
        }
        let target = call.ports.attempts_get(json!(attempt_id))?;
        if str_of(&target, "taskId") != Some(task_id) {
            return not_found("attempt not found");
        }
        if !truthy(&target["topicId"]) {
            return refuse(409, "this attempt never had a session: there is nothing to keep", "invalid_input");
        }
        // The choice is made ONCE: the others are pruned.
        let list = call.ports.attempts_list(json!(task_id))?;
        if let Some(chosen) = list.as_array().into_iter().flatten().find(|a| a["state"] == json!("selected")) {
            if str_of(chosen, "id") != Some(attempt_id) {
                return status(409, object([
                    ("error", Some(json!(format!("the fan-out of this task is already decided: attempt #{} won, and the other worktrees were pruned", js::stringify(&chosen["idx"]))))),
                    ("code", Some(json!("fanout_already_decided"))),
                    ("attemptId", chosen.get("id").cloned()),
                ]));
            }
        }
        let picked = call.ports.attempts_select(json!(task_id), json!(attempt_id))?;
        if picked.is_null() {
            return not_found("attempt not found");
        }
        let winner = picked["winner"].clone();
        let mut task = call.ports.svc_bind_topic(json!({ "taskId": task_id, "topicId": winner["topicId"], "ownChat": true }))?;
        // The delivery is of NOW: branch and commit are the winner's.
        if truthy(&call.ports.capture_delivery(json!(task_id))?) {
            task = call.task(task_id, Some(project_id))?.unwrap_or(task);
        }
        let losers = picked["losers"].as_array().cloned().unwrap_or_default();
        for loser in &losers {
            crate::reap::reap_attempt_workspace(&*call.ports, loser);
        }
        let stat = if truthy(&call.ports.attempt_has_work(winner.clone())?) {
            format!(" ({})", string(&call.ports.attempt_stat(winner.clone())?))
        } else {
            ", che però non ha modificato niente".to_string() // allow-italian
        };
        let tail = if losers.is_empty() { String::new() } else { format!(" Gli altri {} tentativi sono stati buttati: worktree, branch e chat.", losers.len()) }; // allow-italian
        let branch = str_of(&winner, "branch").filter(|b| !b.is_empty()).map(|b| format!(" · `{b}`")).unwrap_or_default();
        call.comment(json!({
            "taskId": task_id, "projectId": project_id, "author": "system",
            "content": format!("Scelto il **tentativo {}**{branch}{stat}.{tail}", js::stringify(&winner["idx"])), // allow-italian
        }))?;
        // The card's worktree is now the winner's: the preview has something to show.
        if call.has("preparePreview")? {
            let _ = call.ports.prepare_preview(json!(task_id), json!({ "background": true })); // started, not awaited
        }
        let task = call.task(task_id, Some(project_id))?.unwrap_or(task);
        call.task_updated(project_id, task.clone())?;
        ok(json!({ "task": task, "attempts": call.ports.attempts_list(json!(task_id))? }))
    })
}

fn global_cap_fields(call: &Call) -> Result<Value, PortError> {
    let cap = call.ports.svc_get_global_cap()?;
    let mode = call.ports.cap_mode(cap.clone())?;
    Ok(object([
        ("maxAgentsAuto", cap.get("auto").cloned()),
        ("maxAgents", cap.get("max").cloned()),
        ("maxAgentsMode", Some(mode)),
        ("budgetShare", Some(call.ports.budget_share(cap.clone())?)),
    ]))
}

fn checks_floor_fields(call: &Call) -> Result<Value, PortError> {
    Ok(json!({ "checksMemFloorGB": call.ports.svc_get_checks_mem_floor_gb()? }))
}

fn get_global_settings(call: &mut Call) -> Routed {
    guarded(call, |call| {
        let mut body = json!({ "autoDispatch": call.ports.svc_get_global_auto_dispatch()? });
        body = spread(&body, global_cap_fields(call)?);
        body = spread(&body, checks_floor_fields(call)?);
        body = spread(&body, crate::spend::spend_snapshot(call)?);
        ok(spread(&body, call.ports.dispatch_default_fields()?))
    })
}

fn patch_global_settings(call: &mut Call) -> Routed {
    let body = call.body();
    let auto = body.get("autoDispatch").filter(|v| v.is_boolean()).cloned();
    let number = |key: &str| body.get(key).filter(|v| v.is_number()).cloned();
    let cap_auto = body.get("maxAgentsAuto").filter(|v| v.is_boolean()).cloned();
    let cap_max = number("maxAgents");
    let cap_mode = body.get("maxAgentsMode").filter(|v| *v == "count" || *v == "resources").cloned();
    let budget = number("budgetShare");
    let floor = number("checksMemFloorGB");
    let spend = crate::spend::has_spend_cap_patch(&body);
    let defaults = truthy(&call.ports.has_dispatch_default_patch(body.clone())?);
    let has_cap = cap_auto.is_some() || cap_max.is_some() || cap_mode.is_some() || budget.is_some();
    if auto.is_none() && !has_cap && floor.is_none() && !spend && !defaults {
        return invalid("autoDispatch, maxAgentsAuto (boolean), maxAgents, maxAgentsMode ('count'|'resources'), budgetShare, checksMemFloorGB, agentCostCapCents, agentCostCapCents24h (number), dispatchModel (string) and/or dispatchFallbackOrder (array) required");
    }
    guarded(call, |call| {
        let mut dispatching = call.ports.svc_get_global_auto_dispatch()?;
        if let Some(on) = auto {
            dispatching = call.ports.svc_set_global_auto_dispatch(on)?;
            call.broadcast(json!({ "type": "board:dispatch", "autoDispatch": dispatching }))?;
        }
        // The ONE machine-wide cap lives on the reserved '*' row.
        if has_cap {
            call.ports.svc_set_global_cap(object([("auto", cap_auto), ("max", cap_max), ("mode", cap_mode), ("budgetShare", budget)]))?;
        }
        if let Some(floor) = floor {
            call.ports.svc_set_checks_mem_floor_gb(floor)?;
        }
        if spend {
            crate::spend::apply_spend_cap_patch(call, &body)?;
        }
        if defaults {
            call.ports.apply_dispatch_default_patch(body.clone())?;
        }
        let cap_fields = global_cap_fields(call)?;
        let floor = checks_floor_fields(call)?;
        let caps = crate::spend::spend_cap_fields(call)?;
        // The defaults travel only when written.
        let written = call.ports.dispatch_default_fields()?;
        let mut frame = spread(&json!({ "type": "board:global-cap" }), cap_fields.clone());
        frame = spread(&spread(&frame, floor.clone()), caps.clone());
        if defaults {
            frame = spread(&frame, written.clone());
        }
        call.broadcast(frame)?;
        let answer = spread(&json!({ "autoDispatch": dispatching }), cap_fields);
        ok(spread(&spread(&spread(&answer, floor), caps), written))
    })
}

fn projects_index(call: &mut Call, method: &str) -> Routed {
    let known = call.project_dirs();
    let workspace = string(&call.ports.workspace_dir()?);
    if method == "GET" {
        let picker = call.ports.list_picker_projects(json!(known))?;
        let parent = if workspace.is_empty() { Value::Null } else { call.ports.new_project_parent_dir(json!(known), json!(workspace))? };
        let families = call.ports.project_families()?;
        let orphaned = call.ports.orphaned_members()?;
        return ok(object([
            ("projects", picker.get("projects").cloned()),
            ("labelOnly", picker.get("labelOnly").cloned()),
            ("newProjectDir", Some(parent)),
            ("families", Some(families)),
            ("orphanedMembers", Some(orphaned)),
        ]));
    }
    if method != "POST" {
        return Ok(None);
    }
    if workspace.is_empty() {
        return status(500, json!({ "error": "workspace not configured", "code": "invalid_input" }));
    }
    let body = call.body();
    let name: String = js_trim(str_of(&body, "name").unwrap_or("")).chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    if name.is_empty() {
        return invalid("name (alphanumeric) is required");
    }
    guarded(call, |call| {
        let scaffolded = call.ports.scaffold_new_project(json!(name), json!(workspace), json!(known))?;
        if truthy(&scaffolded["exists"]) {
            return refuse(409, &format!("project \"{name}\" already exists"), "project_exists");
        }
        let dir = field(&scaffolded, "dir");
        status(201, json!({ "projectId": call.project_id_for(&dir)?, "name": name, "path": dir }))
    })
}

// ── Coordinator ──

fn coordinator_list(call: &mut Call) -> Routed {
    let raw = call.req.param("status").map(String::from);
    // A real cross-board read, cut as the human board cuts it.
    guarded(call, |call| {
        let wanted = as_task_status(call, raw.as_deref())?;
        let tasks = call.ports.svc_list(object([
            ("scope", Some(json!("all"))),
            ("status", Some(wanted).filter(|s| !s.is_null())),
            ("rootsOnly", Some(json!(true))),
            ("includeOrphanSubtasks", Some(json!(true))),
            ("doneLimit", Some(json!(DONE_FEED_LIMIT))),
        ]))?;
        ok(json!({ "tasks": tasks }))
    })
}

const COORDINATOR_CREATE: &[&str] = &["board_id", "text", "description", "priority", "assignee", "idempotency_key", "allow_duplicate", "bar", "source", "createdSource", "created_source", "origin_topic_id", "originTopicId", "createdBy", "created_by"];

/// The answers of the duplicate gate both agent surfaces share; `None` to create.
fn repeated_request(call: &Call, input: Value, body: &Value, advice: &str) -> Result<Option<Routed>, PortError> {
    let verdict = call.ports.absorb_repeated_request(input, json!({ "allowDuplicate": body.get("allow_duplicate") == Some(&json!(true)) }))?;
    Ok(match str_of(&verdict, "kind") {
        Some("absorbed") => Some(ok(spread(&verdict["task"], json!({ "deduped": true, "id": verdict["task"]["id"] })))),
        Some("similar") => {
            let twin = field(&verdict["twins"][0], "text");
            Some(status(409, json!({ "error": format!("a card already says it: \"{twin}\". {advice}"), "code": "duplicate", "duplicates": verdict["twins"] })))
        }
        _ => None,
    })
}

fn confirm_origin(call: &Call, task: &Value, project_id: &str, by: &str, session_key: &str, topic_id: &str) -> Result<(), PortError> {
    call.ports.confirm_card_origin(json!({ "taskId": task["id"], "projectId": project_id, "title": task["text"], "createdBy": by, "sessionKey": session_key, "topicId": topic_id }))?;
    Ok(())
}

fn coordinator_create(call: &mut Call, session_key: &str, topic_id: &str) -> Routed {
    // Tolerant on purpose: contract fields are accepted or ignored, the identity is the session's.
    let body = call.body();
    if let Some(unexpected) = reject_unexpected_global_fields(&body, COORDINATOR_CREATE) {
        return Ok(Some(unexpected));
    }
    if let Some(refusal) = reserved_key(call, &body)? {
        return status(400, refusal);
    }
    let Some(board) = str_of(&body, "board_id").filter(|b| !js_trim(b).is_empty()) else { return invalid("board_id is required") };
    let Some(project_id) = resolve_explicit_global_board(call, board)? else {
        return invalid("board_id must name a known explicit board; auto, unassigned, and catch-all boards are not valid targets");
    };
    let text = str_of(&body, "text").unwrap_or("").to_string();
    let input = json!({
        "projectId": project_id, "text": text, "description": str_of(&body, "description"),
        "idempotencyKey": str_of(&body, "idempotency_key"), "by": "agent:coordinator", "rootsOnly": true,
    });
    if let Some(answer) = repeated_request(call, input, &body, "Read that one and comment on it with comment_global_task; if it really is different work, create again with allow_duplicate: true.")? {
        return answer;
    }
    guarded(call, |call| {
        let source = call.ports.resolve_created_source(call.headers(), body.clone())?;
        let task = call.ports.svc_create(object([
            ("projectId", Some(json!(project_id))),
            ("text", Some(json!(text))),
            ("description", Some(json!(str_of(&body, "description")))),
            ("priority", body.get("priority").filter(|v| v.is_number()).cloned()),
            ("assignedTo", Some(json!(str_of(&body, "assignee")))),
            // A coordinator records work; a person decides when a card is runnable.
            ("status", Some(json!(if scheduled_wait(&body).is_some() { "todo" } else { "backlog" }))),
            ("idempotencyKey", Some(json!(str_of(&body, "idempotency_key")))),
            ("createdByTopicId", Some(json!(topic_id))),
            ("createdSource", Some(if source.is_null() { json!("coordinator") } else { source })),
            ("originTopicId", Some(json!(topic_id))),
            ("bar", Some(json!(str_of(&body, "bar")))),
            ("createdBy", Some(json!("agent:coordinator"))),
        ]))?;
        let shown = defer_new_card(call, &task, &body, "agent:coordinator")?;
        call.broadcast(created(&project_id, shown))?;
        confirm_origin(call, &task, &project_id, "agent:coordinator", session_key, topic_id)?;
        crate::intake::title_in_background(call, &task, &project_id);
        status(201, task)
    })
}

/// The 400 of an agent comment over the cap.
fn too_long(body: &Value) -> Option<Routed> {
    let len = str_of(body, "content").map(utf16_len).filter(|n| *n > AGENT_COMMENT_MAX_CHARS)?;
    Some(status(400, json!({
        "error": format!("comment too long ({len} chars, max {AGENT_COMMENT_MAX_CHARS}). Summarize: 1-2 short sentences, no logs or code dumps"),
        "code": "comment_too_long",
    })))
}

fn coordinator_comment(call: &mut Call, session_key: &str, task_id: &str, origin: &str) -> Routed {
    let session = match proven_global_orchestrator(call, session_key)? {
        Ok(session) => session,
        Err(refusal) => return Ok(Some(refusal)),
    };
    if let Some(gated) = fan_out_gate(call, task_id, "do NOT write in the shared thread")? {
        return Ok(Some(gated));
    }
    let body = call.body();
    if let Some(unexpected) = reject_unexpected_global_fields(&body, &["content", "options"]) {
        return Ok(Some(unexpected));
    }
    if let Some(refusal) = too_long(&body) {
        return refusal;
    }
    // The target's board is resolved here; no project id of the payload is used.
    let Some((_, project_id)) = resolve_global_task(call, task_id)? else { return task_not_found() };
    guarded(call, |call| {
        let comment = call.comment(object([
            ("taskId", Some(json!(task_id))),
            ("author", Some(json!(session.actor))),
            ("origin", Some(json!(origin))),
            ("content", Some(json!(str_of(&body, "content").unwrap_or("")))),
            ("projectId", Some(json!(project_id))),
            ("questionOptions", body.get("options").filter(|o| o.is_array()).map(|o| json!(strings(o)))),
        ]))?;
        let task = call.task(task_id, Some(&project_id))?.unwrap_or(Value::Null);
        call.task_updated(&project_id, task)?;
        status(201, comment)
    })
}

// ── Agent sessions ──

fn session_list(call: &mut Call, project_id: &str) -> Routed {
    let scope = if call.req.param("scope") == Some("all") { "all" } else { "project" };
    let raw = call.req.param("status").map(String::from);
    guarded(call, |call| {
        let wanted = as_task_status(call, raw.as_deref())?;
        // An AGENT's list carries the whole description.
        let tasks = call.ports.svc_list(object([
            ("scope", Some(json!(scope))),
            ("projectId", Some(json!(project_id))),
            ("status", Some(wanted).filter(|s| !s.is_null())),
            ("withDescription", Some(json!(true))),
        ]))?;
        ok(json!({ "tasks": tasks }))
    })
}

fn session_create(call: &mut Call, session_key: &str, project_id: &str, topic_id: Option<&str>) -> Routed {
    let body = call.body();
    if let Some(refusal) = reserved_key(call, &body)? {
        return status(400, refusal);
    }
    if auto_merge_intent(&body) == Some("yes") {
        return status(400, json!({ "error": "an agent cannot turn automatic merge on for a card: only a person can set it to yes (drawer or board). Use \"no\" or omit it.", "code": "auto_merge_yes_is_human" }));
    }
    let parent = str_of(&body, "parent_task_id").is_some_and(|p| !p.is_empty());
    let text = str_of(&body, "text").unwrap_or("").to_string();
    let blocked_by = str_of(&body, "blockedByTaskId").or_else(|| str_of(&body, "blocked_by_task_id")).map(String::from);
    // A node run's top-level card would be lost in the node's database.
    let (mut opened_on, mut fingerprint) = (project_id.to_string(), Value::Null);
    if !parent {
        let topic = match topic_id {
            Some(topic) => Some(topic.to_string()),
            None => resolve_session(call, session_key)?.and_then(|s| s.topic_id),
        };
        if truthy(&call.ports.topic_is_node_run(json!(topic))?) {
            return status(409, call.constant("NODE_RUN_CREATE_REFUSAL")?);
        }
        // A fault card goes where its cure is, one per fault.
        let cure = call.ports.place_cure_card(json!({
            "projectId": project_id, "text": text, "description": str_of(&body, "description"), "cureRepo": str_of(&body, "cure_repo"),
            "createdBy": "agent:session", "allowDuplicate": body.get("allow_duplicate") == Some(&json!(true)),
        }))?;
        if str_of(&cure, "kind") == Some("merged") {
            crate::shared::announce_moved(call, &cure["task"], str_of(&cure, "movedFrom"))?;
            return ok(spread(&cure["task"], json!({ "deduped": true })));
        }
        opened_on = str_of(&cure, "projectId").unwrap_or(project_id).to_string();
        fingerprint = cure.get("fingerprint").cloned().unwrap_or(Value::Null);
        // Search before opening: the answer names the card that already says it.
        let input = json!({
            "projectId": opened_on, "text": text, "description": str_of(&body, "description"),
            "idempotencyKey": str_of(&body, "idempotency_key"), "by": "agent:session", "rootsOnly": true, "blockedByTaskId": blocked_by,
        });
        if let Some(answer) = repeated_request(call, input, &body, "Read that one and comment on it with add_comment; if it really is another job, recreate with allow_duplicate: true.")? {
            return answer;
        }
    }
    let requires = call.ports.parse_requires(body.get("requires").cloned().unwrap_or(Value::Null))?;
    if !truthy(&requires["ok"]) {
        return status(400, object([("error", requires.get("error").cloned()), ("code", Some(json!("invalid_requires")))]));
    }
    guarded(call, |call| {
        let born = if parent {
            project_id.to_string()
        } else if opened_on != project_id || !fingerprint.is_null() {
            // A cure's board is final: the title does not send the card elsewhere.
            opened_on
        } else {
            crate::intake::resolve_board_id(call, project_id, body.get("text").unwrap_or(&Value::Null), &Value::Null, true)?
        };
        let source = call.ports.resolve_created_source(call.headers(), body.clone())?;
        let task = call.ports.svc_create(object([
            ("projectId", Some(json!(born))),
            ("text", Some(json!(text))),
            ("description", Some(json!(str_of(&body, "description")))),
            ("priority", body.get("priority").filter(|v| v.is_number()).cloned()),
            ("assignedTo", Some(json!(str_of(&body, "assignee")))),
            ("fingerprint", (!fingerprint.is_null()).then_some(fingerprint)),
            // Intake: dispatch only when a PERSON moves it; scheduled work starts waiting.
            ("status", Some(json!(if scheduled_wait(&body).is_some() { "todo" } else { "backlog" }))),
            ("idempotencyKey", Some(json!(str_of(&body, "idempotency_key")))),
            ("parentTaskId", Some(json!(str_of(&body, "parent_task_id")))),
            // Provenance comes from the topic resolved here, never from the body.
            ("createdByTopicId", Some(json!(topic_id))),
            ("createdBy", Some(json!("agent:session"))),
            ("createdSource", Some(if source.is_null() { json!(format!("session:{session_key}")) } else { source })),
            ("originTopicId", Some(json!(topic_id))),
            ("bar", Some(json!(str_of(&body, "bar")))),
            ("autoMergeIntent", (auto_merge_intent(&body) == Some("no")).then(|| json!("no"))),
            ("blockedByTaskId", Some(json!(blocked_by))),
            ("blockedByTaskIds", body.get("blockedByTaskIds").filter(|v| v.is_array()).cloned()),
            ("requires", requires.get("value").cloned()),
        ]))?;
        let shown = defer_new_card(call, &task, &body, "agent:session")?;
        call.broadcast(created(&born, shown))?;
        // The chat's request became a card: the chat is told.
        if let Some(topic) = topic_id.filter(|t| !t.is_empty()) {
            confirm_origin(call, &task, &born, "agent:session", session_key, topic)?;
        }
        crate::intake::title_in_background(call, &task, &born);
        status(201, task)
    })
}

fn session_comment(call: &mut Call, session_key: &str, task_id: &str, origin: &str) -> Routed {
    let session = match proven_session(call, session_key)? {
        Ok(session) => session,
        Err(refusal) => return Ok(Some(refusal)),
    };
    if let Some(gated) = fan_out_gate(call, task_id, "do NOT write in the shared thread")? {
        return Ok(Some(gated));
    }
    let body = call.body();
    if let Some(refusal) = too_long(&body) {
        return refusal;
    }
    // A dropped attachment FAILS LOUDLY for an agent.
    let requested = body.get("media").map(|m| strings(m).len()).unwrap_or(0);
    let media = filter_media(call, body.get("media").unwrap_or(&Value::Null));
    if requested > 0 && media.as_ref().map_or(0, Vec::len) < requested {
        return status(400, json!({ "error": "some attachments are outside the allowed dirs. Copy the file(s) into ~/.topics/media/ (or the workspace) and re-attach from there", "code": "media_path_not_allowed" }));
    }
    guarded(call, |call| {
        let message_id = call.ports.streaming_message_id(json!(session_key))?;
        let comment = call.comment(object([
            ("taskId", Some(json!(task_id))),
            ("author", Some(json!(session.actor))),
            ("origin", Some(json!(origin))),
            ("content", body.get("content").cloned()),
            ("mentions", body.get("mentions").filter(|m| m.is_array()).cloned()),
            ("media", media.map(|m| json!(m))),
            ("projectId", Some(json!(session.project_id))),
            ("questionOptions", body.get("options").filter(|o| o.is_array()).map(|o| json!(strings(o)))),
            // The assistant row being streamed right now.
            ("messageId", Some(message_id)),
            // A note between agents unless a person must read it.
            ("agentNote", Some(json!(body.get("forPerson") != Some(&json!(true))))),
        ]))?;
        let task = call.task(task_id, Some(&session.project_id))?;
        call.task_updated(&session.project_id, task.clone().unwrap_or(Value::Null))?;
        status(201, spread(&comment, object([("taskTitle", task.and_then(|t| t.get("text").cloned()))])))
    })
}

/// `typeof v === "string" ? v : ""`.
fn text_of(body: &Value, key: &str) -> String {
    str_of(body, key).unwrap_or("").to_string()
}

/// `expires_at`, else now plus `expires_in_minutes`, else empty.
fn expires_at(body: &Value) -> String {
    let sent = text_of(body, "expires_at");
    match body.get("expires_in_minutes").and_then(Value::as_f64) {
        Some(minutes) if sent.is_empty() => js::iso_time((js::now_ms() as f64 + minutes * 60_000.0) as i64),
        _ => sent,
    }
}

/// One mail wait per card: a second one takes the card over and the first mail wakes nothing.
fn second_mail_wait(call: &mut Call, task_id: &str) -> Result<Option<Reply>, PortError> {
    let Some(task) = call.task(task_id, None)? else { return Ok(None) };
    let Some(wait_id) = str_of(&task, "waitReason").and_then(|reason| reason.strip_prefix("mail-wait:")) else { return Ok(None) };
    let wait = call.ports.mail_waits_get(json!(wait_id))?;
    if str_of(&wait, "status") != Some("open") && str_of(&wait, "wakeState") != Some("pending") {
        return Ok(None);
    }
    let message = format!(
        "the card already waits for a mail from {} on {} (wait {wait_id}, until {}): one mail wait per card. Ask for the next one when this one wakes the card, or cancel it first.",
        field(&wait, "fromMatch"), field(&wait, "mailbox"), field(&wait, "expiresAt")
    );
    refuse(409, &message, "already_waiting")
}

fn mail_wait_create(call: &mut Call, session_key: &str, project_id: &str) -> Routed {
    if !call.has("mailWaits")? {
        return refuse(503, "the mail waits are not running", "unavailable");
    }
    let body = call.body();
    let task_id = js_trim(&text_of(&body, "task_id")).to_string();
    if !task_id.is_empty() {
        // Ahead of the fan-out gate: a parked card is unbound, so its own running attempt reads there as a sibling.
        if let Some(refused) = second_mail_wait(call, &task_id)? {
            return Ok(Some(refused));
        }
        if let Some(gated) = fan_out_gate(call, &task_id, "do NOT park the shared task")? {
            return Ok(Some(gated));
        }
        if call.task(&task_id, Some(project_id))?.is_none() {
            return task_not_found();
        }
    }
    let or_null = |key: &str| Some(text_of(&body, key)).filter(|t| !t.is_empty());
    let card = !task_id.is_empty();
    let made = call.ports.mail_waits_create(json!({
        "ownerKind": if card { "card" } else { "chat" }, "ownerId": if card { task_id.as_str() } else { session_key },
        "mailbox": text_of(&body, "mailbox"), "from": text_of(&body, "from"),
        "subjectContains": or_null("subject_contains"), "threadId": or_null("thread_id"), "inReplyTo": or_null("in_reply_to"),
        "since": or_null("since"), "expiresAt": expires_at(&body),
    }));
    let made = match made {
        Ok(made) => made,
        Err(error) if error.name == "WaitRefused" => return refuse(400, &error.message, "wait_refused"),
        Err(error) => return Ok(Some(fail_in(call, &error))),
    };
    let wait = &made["wait"];
    let matched = |wait: &Value| ok(object([("waitId", wait.get("id").cloned()), ("status", Some(json!("matched"))), ("matchedMessageId", wait.get("matchedMessageId").cloned())]));
    if truthy(&made["matched"]) {
        return matched(wait);
    }
    if card {
        let park = |call: &Call| -> Result<Value, PortError> {
            let reason = format!("mail from {} on {}", field(wait, "fromMatch"), field(wait, "mailbox"));
            Ok(if call.has("dispatcher")? {
                let deadline = json!({ "until": wait["expiresAt"], "waitId": wait["id"] });
                call.ports.dispatcher_defer_wait(json!(task_id), json!(reason), Value::Null, json!("agent"), deadline, Value::Null)?
            } else {
                let task = call.ports.svc_defer_for_wait(json!({ "taskId": task_id, "reason": reason, "by": "agent", "until": wait["expiresAt"], "mailWaitId": wait["id"] }))?;
                call.task_updated(project_id, task.clone())?;
                task
            })
        };
        let own = format!("mail-wait:{}", field(wait, "id"));
        match park(call) {
            Ok(task) if str_of(&task, "dispatchState") == Some("waiting") && str_of(&task, "waitReason") == Some(own.as_str()) => {}
            // The card was moved, or taken by a person: no turn of it waits for this mail.
            Ok(_) => {
                call.ports.mail_waits_cancel(wait["id"].clone())?;
                return ok(object([("waitId", wait.get("id").cloned()), ("status", Some(json!("cancelled"))), ("parked", Some(json!(false)))]));
            }
            Err(error) => {
                // The mail came while git answered: the card was not parked.
                if error.code.as_deref() == Some("wait_over") {
                    let now = call.ports.mail_waits_get(wait["id"].clone())?;
                    if str_of(&now, "status") == Some("matched") {
                        return matched(&now);
                    }
                }
                call.ports.mail_waits_cancel(wait["id"].clone())?;
                return Ok(Some(fail_in(call, &error)));
            }
        }
    }
    call.broadcast(object([("type", Some(json!("mail-wait:changed"))), ("waitId", wait.get("id").cloned())]))?;
    ok(object([("waitId", wait.get("id").cloned()), ("status", Some(json!("open"))), ("parked", Some(json!(card))), ("expiresAt", wait.get("expiresAt").cloned())]))
}

/// `String(value ?? "")`.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items.iter().map(|i| js_string(Some(i))).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => js::stringify(other),
    }
}

/// `Number(value)`; `Null` stands for NaN.
fn js_to_number(value: Option<&Value>) -> Value {
    let parsed = match value {
        None | Some(Value::Object(_)) => None,
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::Bool(b)) => Some(f64::from(u8::from(*b))),
        Some(other) => {
            let text = js_string(Some(other));
            let text = js_trim(&text);
            if text.is_empty() {
                Some(0.0)
            } else {
                crate::board_list::js_number(text)
            }
        }
    };
    parsed.and_then(serde_json::Number::from_f64).map(Value::Number).unwrap_or(Value::Null)
}

fn pr_wait_create(call: &mut Call, session_key: &str) -> Routed {
    if !call.has("prWaits")? {
        return refuse(503, "the pull request waits are not running", "unavailable");
    }
    let body = call.body();
    let made = call.ports.pr_waits_create(json!({
        "sessionKey": session_key, "repo": js_string(body.get("repo")), "prNumber": js_to_number(body.get("number")),
        "until": js_string(body.get("until")), "expiresAt": expires_at(&body),
    }));
    match made {
        Ok(wait) => ok(object([("waitId", wait.get("id").cloned()), ("status", Some(json!("open"))), ("expiresAt", wait.get("expiresAt").cloned())])),
        Err(error) if error.name == "PrWaitRefused" => refuse(400, &error.message, "wait_refused"),
        Err(error) => Ok(Some(fail_in(call, &error))),
    }
}

fn pr_wait_delete(call: &mut Call, session_key: &str, wait_id: &str) -> Routed {
    if !call.has("prWaits")? {
        return refuse(503, "the pull request waits are not running", "unavailable");
    }
    // A wait is withdrawn by its own chat.
    let wait = call.ports.pr_waits_get(json!(wait_id))?;
    if wait.is_null() || field(&wait, "sessionKey") != session_key {
        return not_found("wait not found");
    }
    let cancelled = call.ports.pr_waits_cancel(json!(wait_id))?;
    ok(object([("waitId", Some(json!(wait_id))), ("cancelled", Some(cancelled))]))
}

fn mail_wait_delete(call: &mut Call, session_key: &str, project_id: &str, wait_id: &str) -> Routed {
    if !call.has("mailWaits")? {
        return refuse(503, "the mail waits are not running", "unavailable");
    }
    let missing = || not_found("wait not found");
    let wait = call.ports.mail_waits_get(json!(wait_id))?;
    if wait.is_null() {
        return missing();
    }
    // A wait is withdrawn by its own chat, or from a card of this board.
    let owner = field(&wait, "ownerId");
    let mine = if str_of(&wait, "ownerKind") == Some("chat") { owner == session_key } else { call.task(&owner, Some(project_id))?.is_some() };
    if !mine {
        return missing();
    }
    let cancelled = call.ports.mail_waits_cancel(wait["id"].clone())?;
    if truthy(&cancelled) {
        call.broadcast(object([("type", Some(json!("mail-wait:changed"))), ("waitId", wait.get("id").cloned())]))?;
    }
    ok(object([("waitId", wait.get("id").cloned()), ("cancelled", Some(cancelled))]))
}

/// A response another module built: `{status, body}`, `Null` for no route.
fn forwarded(response: Value) -> Routed {
    if response.is_null() {
        return Ok(None);
    }
    Ok(Some(reply(&response["body"], response["status"].as_u64().unwrap_or(200) as u16)))
}

/// The agent declares an external wait: the card goes back to todo, parked.
fn defer(call: &mut Call, session_key: &str, task_id: &str) -> Routed {
    let session = match proven_session(call, session_key)? {
        Ok(session) => session,
        Err(refusal) => return Ok(Some(refusal)),
    };
    if let Some(gated) = fan_out_gate(call, task_id, "do NOT park the shared task")? {
        return Ok(Some(gated));
    }
    let body = call.body();
    let Some(reason) = str_of(&body, "reason").filter(|r| !js_trim(r).is_empty()) else { return invalid("'reason' (string) is required") };
    let owned = call.get(task_id, Some(&session.project_id))?;
    let Some(owned) = owned.filter(|o| !o["task"].is_null()) else { return task_not_found() };
    if let Some(archived) = refuse_archived(call, Some(&owned))? {
        return Ok(Some(archived));
    }
    let comments = owned.get("comments").filter(|c| !c.is_null()).cloned().unwrap_or_else(|| json!([]));
    if truthy(&call.ports.is_merge_wait_after_failed_land(comments, json!(reason))?) {
        return status(409, json!({ "error": call.constant("MERGE_WAIT_REFUSED")?, "code": "merge_wait_after_failed_land" }));
    }
    let minutes = body.get("minutes").filter(|m| m.is_number()).cloned();
    // Only the explicit field makes a block on another card.
    let until = str_of(&body, "until_task_id").map(js_trim).filter(|u| !u.is_empty()).map(String::from);
    guarded(call, |call| {
        if call.has("dispatcher")? {
            let task = call.ports.dispatcher_defer_wait(json!(task_id), json!(reason), json!(minutes), json!("agent"), Value::Null, json!(until))?;
            return ok(task);
        }
        let task = call.ports.svc_defer_for_wait(object([
            ("taskId", Some(json!(task_id))),
            ("reason", Some(json!(reason))),
            ("minutes", minutes),
            ("by", Some(json!("agent"))),
            ("untilTaskId", until.map(Value::from)),
        ]))?;
        call.task_updated(&session.project_id, task.clone())?;
        if task["dispatchState"] == call.constant("PARKED_WAITED_OUT")? {
            let edge = call.ports.parked_edge_event(task.clone())?;
            if truthy(&edge) {
                call.broadcast(edge)?;
            }
        }
        ok(task)
    })
}

/// The agent's `PATCH` on a card of its board.
fn session_patch(call: &mut Call, session_key: &str, task_id: &str, path: &str, origin: &str) -> Routed {
    let session = match proven_session(call, session_key)? {
        Ok(session) => session,
        Err(refusal) => return Ok(Some(refusal)),
    };
    let project = session.project_id.as_str();
    let got = call.get(task_id, Some(project))?;
    if let Some(archived) = refuse_archived(call, got.as_ref())? {
        return Ok(Some(archived));
    }
    if let Some(gated) = fan_out_gate(call, task_id, "do NOT change the task's status, title or assignee")? {
        return Ok(Some(gated));
    }
    let mut body = call.body();
    if let Some(refusal) = reject_delivery_patch(&body) {
        return Ok(Some(refusal));
    }
    // `legMs` is transport: off the body BEFORE the parser, which refuses unknown fields.
    let leg_ms = take_leg_ms(call, &mut body)?;
    let chat = Chat { session_key, topic_id: session.topic_id.as_deref() };
    if let Some(gated) = review_delivery_gate(call, task_id, project, &body, leg_ms, path, chat)? {
        return Ok(Some(gated));
    }
    let patch = match parse_patch(call, &body, Scope::Agent)? {
        Parsed::Patch(patch) => Value::Object(patch),
        Parsed::Refused(refusal) => return status(400, refusal),
    };
    guarded(call, |call| {
        let prev = call.task(task_id, Some(project))?;
        let prev_status = prev.as_ref().and_then(|p| str_of(p, "status")).map(String::from);
        // The same anchor as a comment: the row being streamed.
        let message_id = call.ports.streaming_message_id(json!(session_key))?;
        let task = call.ports.svc_update(json!({
            "taskId": task_id, "actor": "agent", "by": session.actor, "origin": origin, "projectId": project,
            "agentTopicId": session.topic_id, "patch": patch, "messageId": message_id,
        }))?;
        if prev_status.as_deref() != Some("done") && str_of(&task, "status") == Some("done") {
            crate::shared::stop_card_processes(call, task_id);
        }
        let timeout = json!(step_timeout(call)?);
        let task = crate::shared::capture_within_and_announce(call, project, prev_status.clone(), task, timeout)?;
        // After the capture: settling may slim the worktree it reads.
        crate::guards::entered_review(call, task_id, prev_status.as_deref(), str_of(&task, "status"))?;
        after_agent_update(call, project, task_id, &task, prev_status.as_deref())?;
        ok(task)
    })
}

/// `tasksRouter`.
pub(crate) fn tasks_router(call: &mut Call) -> Routed {
    let method = call.req.method.clone();
    let m = method.as_str();
    let mut path = call.req.path.clone();
    // An old board id is rewritten once, here.
    if path.starts_with("/api/boards/") {
        if let Some(current) = call.ports.resolve_board_path(json!(path))?.as_str() {
            path = current.to_string();
        }
    }
    let origin = if call.req.header("X-Topics-Action-Origin").as_deref() == Some("mcp") { "mcp" } else { "api" };
    // GUESTS are filtered HERE, before the dispatch, and only on the paths this router serves.
    let mine = ["/api/tasks/", "/api/all-boards/", "/api/boards/", "/api/orchestrator-sessions/"].iter().any(|p| path.starts_with(p))
        || matches!(path.as_str(), "/api/system/dispatch-capacity" | "/api/dispatch/memory-queue" | "/api/dispatch/brakes" | "/api/dispatch/brakes/lift");
    if let Some(identity) = call.req.identity.as_ref().filter(|i| i.role == "guest" && mine) {
        return guest(call, &path, identity.device_id.as_deref());
    }
    let is_board = path.starts_with("/api/boards/");
    let mail_waits = path == "/api/mail-waits" || path.starts_with("/api/mail-waits/");
    let served = mail_waits
        || path == "/api/local-waits"
        || path.starts_with("/api/local-waits/")
        || is_board
        || ["/api/sessions/", "/api/orchestrator-sessions/", "/api/all-boards/"].iter().any(|p| path.starts_with(p))
        || matches!(path.as_str(), "/api/system/dispatch-capacity" | "/api/dispatch/memory-queue" | "/api/dispatch/brakes" | "/api/dispatch/brakes/lift");
    if !served {
        return Ok(None);
    }
    // A card named by its short id is named in full.
    match crate::card_refs::resolve(call, &path)? {
        crate::card_refs::Resolved::Refused(conflict) => return Ok(Some(conflict)),
        crate::card_refs::Resolved::Path(named) => path = named,
    }
    let path = path.as_str();

    // Lifting Claude's early stop (HUBBR-20); a provider's hold is a wall and answers 409.
    if path == "/api/dispatch/brakes/lift" {
        if m != "POST" {
            return status(405, json!({ "error": "method not allowed" }));
        }
        if !truthy(&call.ports.lift_claude_early_stop()?) {
            return refuse(409, "no early stop to lift", "not_liftable");
        }
        return ok(brakes_body(call)?);
    }
    if path == "/api/dispatch/brakes" {
        if m != "GET" {
            return status(405, json!({ "error": "method not allowed" }));
        }
        return ok(brakes_body(call)?);
    }
    if path == "/api/dispatch/memory-queue" && m == "GET" {
        return guarded(call, |call| {
            let snapshot = if call.has("dispatcher")? { call.ports.dispatcher_memory_queue_snapshot()? } else { Value::Null };
            if snapshot.is_null() {
                return refuse(503, "dispatch memory queue unavailable", "dispatcher_unavailable");
            }
            ok(snapshot)
        });
    }
    // The global cross-project feed.
    if path == "/api/all-boards/tasks" && m == "GET" {
        return feed_query(call);
    }
    // From a chat topic back to its card. Always 200.
    if let Some(p) = match_route(path, "/api/all-boards/tasks/by-topic/:topicId")?.filter(|_| m == "GET") {
        let topic = param(&p, "topicId").to_string();
        return guarded(call, |call| {
            let id = call.ports.svc_task_id_of_topic(json!(topic))?;
            let task = match id.as_str().filter(|i| !i.is_empty()) {
                Some(id) => call.task(id, None)?,
                None => None,
            };
            ok(json!({ "task": task }))
        });
    }
    if let Some(p) = match_route(path, "/api/all-boards/tasks/:taskId/peek")?.filter(|_| m == "GET") {
        return peek(call, param(&p, "taskId"));
    }
    // The one door from an id to its card, at any depth. Always 200.
    if let Some(p) = match_route(path, "/api/all-boards/tasks/:taskId")?.filter(|_| m == "GET") {
        let reference = param(&p, "taskId").to_string();
        return guarded(call, |call| {
            let id = string(&call.ports.decode_memory_queue_ref(json!(reference))?);
            if id.is_empty() {
                return refuse(400, "invalid task reference", "invalid_reference");
            }
            ok(json!({ "task": call.task(&id, None)? }))
        });
    }
    if path == "/api/system/dispatch-capacity" && m == "GET" {
        return capacity(call);
    }
    if path == "/api/all-boards/chain-check" && m == "GET" {
        return ok(json!({ "broken": call.ports.svc_chain_check()? }));
    }
    if path == "/api/all-boards/publish-status" && m == "GET" {
        return publish_status(call);
    }
    // Ready pull requests no card carries, on the boards whose reconciler is not off.
    if path == "/api/all-boards/to-merge" && m == "GET" {
        return ok(json!({ "items": call.ports.reconciler_pulls()? }));
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/publish")?.filter(|_| m == "POST") {
        return publish(call, param(&p, "projectId"));
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/publish-diff")?.filter(|_| m == "GET") {
        return publish_diff(call, param(&p, "projectId"));
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/tasks/:taskId/diff")?.filter(|_| m == "GET") {
        return task_diff(call, param(&p, "projectId"), param(&p, "taskId"));
    }
    // The HUMAN door of the labels: the set the board wants to see.
    if let Some(p) = match_route(path, "/api/boards/:projectId/tasks/:taskId/labels")?.filter(|_| matches!(m, "PUT" | "POST")) {
        let (unknown, raw) = labels_of(call)?;
        if !unknown.is_empty() {
            return invalid(format!("unknown labels: {}. The vocabulary is closed (shared/task-labels.ts).", unknown.join(", ")));
        }
        return set_labels(call, param(&p, "projectId"), param(&p, "taskId"), "human", raw);
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/tasks/:taskId/attempts")?.filter(|_| m == "GET") {
        let (project, task) = (param(&p, "projectId"), param(&p, "taskId"));
        return guarded(call, |call| {
            if call.get(task, Some(project))?.is_none() {
                return task_not_found();
            }
            ok(json!({ "attempts": call.ports.attempts_list(json!(task))? }))
        });
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/tasks/:taskId/attempts/:attemptId/select")?.filter(|_| m == "POST") {
        return select_attempt(call, param(&p, "projectId"), param(&p, "taskId"), param(&p, "attemptId"));
    }
    // The GLOBAL auto-dispatch switch and the machine-wide caps.
    if path == "/api/all-boards/settings" {
        return match m {
            "GET" => get_global_settings(call),
            "PATCH" => patch_global_settings(call),
            _ => Ok(None),
        };
    }
    if path == "/api/all-boards/projects" {
        return projects_index(call, m);
    }
    // The human board API.
    if is_board {
        return crate::board::board_routes(call, path);
    }

    // The coordinator is a separate, registry-gated surface.
    if let Some(p) = match_route(path, "/api/orchestrator-sessions/:sessionKey/tasks")? {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        let session = match proven_global_orchestrator(call, &key)? {
            Ok(session) => session,
            Err(refusal) => return Ok(Some(refusal)),
        };
        return match m {
            "GET" => coordinator_list(call),
            "POST" => coordinator_create(call, &key, session.topic_id.as_deref().unwrap_or("")),
            _ => Ok(None),
        };
    }
    if let Some(p) = match_route(path, "/api/orchestrator-sessions/:sessionKey/tasks/:taskId/comments")?.filter(|_| m == "POST") {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        return coordinator_comment(call, &key, param(&p, "taskId"), origin);
    }
    if let Some(p) = match_route(path, "/api/orchestrator-sessions/:sessionKey/tasks/:taskId")? {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        let task_id = param(&p, "taskId");
        let session = match proven_global_orchestrator(call, &key)? {
            Ok(session) => session,
            Err(refusal) => return Ok(Some(refusal)),
        };
        if m == "GET" {
            return match resolve_global_task(call, task_id)? {
                Some((got, _)) => ok(got),
                None => task_not_found(),
            };
        }
        if m != "PATCH" {
            return Ok(None);
        }
        if let Some(gated) = fan_out_gate(call, task_id, "do NOT change the task's status, title or assignee")? {
            return Ok(Some(gated));
        }
        let body = call.body();
        let Some((_, project_id)) = resolve_global_task(call, task_id)? else { return task_not_found() };
        return patch_global_orchestrator_task(call, task_id, &project_id, &session, &key, body, path, origin);
    }

    // The Plan's big cards, on the session's own board.
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/big-cards")? {
        let session = match proven_session(call, &crate::call::decode_component(param(&p, "sessionKey"))?)? {
            Ok(session) => session,
            Err(refusal) => return Ok(Some(refusal)),
        };
        let body = if m == "PUT" { call.body() } else { Value::Null };
        let title = json!(call.req.param("title"));
        return forwarded(call.ports.session_big_cards(json!(session.project_id), json!(m), title, body)?);
    }
    // The agent surface: project and author come from the session key.
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/tasks")? {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        let session = match proven_session(call, &key)? {
            Ok(session) => session,
            Err(refusal) => return Ok(Some(refusal)),
        };
        return match m {
            "GET" => session_list(call, &session.project_id),
            "POST" => session_create(call, &key, &session.project_id, session.topic_id.as_deref()),
            _ => Ok(None),
        };
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/tasks/:taskId/comments")?.filter(|_| m == "POST") {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        return session_comment(call, &key, param(&p, "taskId"), origin);
    }
    // The agent's labels: raising a hand. The service refuses `invisibile`.
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/tasks/:taskId/labels")?.filter(|_| matches!(m, "PUT" | "POST")) {
        let session = match proven_session(call, &crate::call::decode_component(param(&p, "sessionKey"))?)? {
            Ok(session) => session,
            Err(refusal) => return Ok(Some(refusal)),
        };
        let (unknown, raw) = labels_of(call)?;
        if !unknown.is_empty() {
            return invalid(format!("unknown labels: {}. The labels an agent may write are visibile, decisione, bugfix, feature, chore, misura", unknown.join(", "))); // allow-italian: the label vocabulary IS the data
        }
        return set_labels(call, &session.project_id, param(&p, "taskId"), "agent", raw);
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/mail-waits")?.filter(|_| m == "POST") {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        return match proven_session(call, &key)? {
            Ok(session) => mail_wait_create(call, &key, &session.project_id),
            Err(refusal) => Ok(Some(refusal)),
        };
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/pr-waits")?.filter(|_| m == "POST") {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        return match proven_session(call, &key)? {
            Ok(_) => pr_wait_create(call, &key),
            Err(refusal) => Ok(Some(refusal)),
        };
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/pr-waits/:waitId")?.filter(|_| m == "DELETE") {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        return match proven_session(call, &key)? {
            Ok(_) => pr_wait_delete(call, &key, param(&p, "waitId")),
            Err(refusal) => Ok(Some(refusal)),
        };
    }
    // The waits for a file, a process or a launchd job: the agent's routes and the screens'.
    if path.contains("/local-waits") {
        if let Some(answer) = crate::local_waits::routes(call, m, path)? {
            return Ok(Some(answer));
        }
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/mail/:op")?.filter(|p| m == "POST" && matches!(param(p, "op"), "read" | "search")) {
        if let Err(refusal) = proven_session(call, &crate::call::decode_component(param(&p, "sessionKey"))?)? {
            return Ok(Some(refusal));
        }
        let body = call.body();
        return forwarded(call.ports.mail_read(json!(param(&p, "op")), body)?);
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/mail-waits/:waitId")?.filter(|_| m == "DELETE") {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        return match proven_session(call, &key)? {
            Ok(session) => mail_wait_delete(call, &key, &session.project_id, param(&p, "waitId")),
            Err(refusal) => Ok(Some(refusal)),
        };
    }
    // The screens' side of the waits for a mail.
    if mail_waits {
        return forwarded(call.ports.mail_wait_screen_routes(json!(m), json!(path), json!(call.req.query))?);
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/tasks/:taskId/defer")?.filter(|_| m == "POST") {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        return defer(call, &key, param(&p, "taskId"));
    }
    // "I'll do this one", typed by a person in the chat.
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/tasks/:taskId/person")?.filter(|_| m == "POST") {
        return match proven_session(call, &crate::call::decode_component(param(&p, "sessionKey"))?)? {
            Ok(session) => crate::owners::hand_card_to_person(call, &session.project_id, param(&p, "taskId")),
            Err(refusal) => Ok(Some(refusal)),
        };
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/tasks/:taskId")? {
        let key = crate::call::decode_component(param(&p, "sessionKey"))?;
        let task_id = param(&p, "taskId");
        return match m {
            "GET" => match proven_session(call, &key)? {
                Ok(session) => match call.get(task_id, Some(&session.project_id))? {
                    Some(got) => ok(got),
                    None => crate::other_board::answer_missing_card(call, task_id),
                },
                Err(refusal) => Ok(Some(refusal)),
            },
            "PATCH" => session_patch(call, &key, task_id, path, origin),
            _ => proven_session(call, &key).map(Result::err),
        };
    }
    Ok(None)
}
