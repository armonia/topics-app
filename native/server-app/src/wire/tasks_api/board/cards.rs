//! The services around a card: duplicate gate, chat origin, titles, probes,
//! intake, board actions, routed questions and scheduled cards.

use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use serde_json::{json, Value};
use topics_server_agents_around::api::{HeadProbe, UrlProbeCache, UrlProbeStatus};
use topics_server_attention::api::{record_subject_notice, AttentionStore};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_metering::schedule::cards::CardsService;
use topics_server_metering::schedule::jobs::JobsError;
use topics_server_metering::schedule::ports::ScheduleHost;
use topics_server_providers::registry::Registry;
use topics_server_tasks::pure::board_base::project_id_for_path;
use topics_server_tasks::pure::{board_parking, js_text};
use topics_server_tasks::side::cards::{origin_notice, task_id_prefix};
use topics_server_tasks::side::misc::{board_actions, dedupe};
use topics_server_tasks::side::runs::ask_routing::RoutedAsks;
use topics_server_tasks::side::misc::cure;
use topics_server_tasks::side::runs::{intake, title};
use topics_server_tasks_api::{Answer, PortError};

use super::{
    app_setting, arg, card, empty_object, failed, filled, first, given, missing, not_wired, object, read, review, task_error, text, with_service, write,
    Env,
};

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    Some(match name {
        "confirm_card_origin" => confirm_card_origin(env, arg(args, 0)),
        "absorb_repeated_request" => absorb(env, arg(args, 0), arg(args, 1)),
        "gate_automation_card" => gate_automation(env, arg(args, 0)),
        "place_cure_card" => place_cure(env, arg(args, 0)),
        "record_fault_reporter" => record_reporter(env, arg(args, 0)),
        "settle_cure_card" => settle_cure(env, first(args)),
        "fault_card_target" => fault_target(env, first(args)),
        "has_several_reporters" => several_reporters(env, first(args)),
        "hold_automated_close" => hold_close(env, arg(args, 0)),
        "is_automation_creator" => Ok(json!(dedupe::is_automation_creator(args.first().and_then(Value::as_str)))),
        "note_and_wire_blocker" => note_and_wire(env, arg(args, 0)),
        "topic_is_node_run" => topic_is_node_run(env, first(args)),
        "resolve_reserved_ask_classes" => reserved_ask_classes(env),
        "title_better" => title_better(env, arg(args, 0)),
        "invalidate_probe_cache" => {
            probe_cache(env).invalidate(first(args));
            Ok(Value::Null)
        }
        "probe_url" => probe_url(env, first(args)),
        "decide_post_land_reap" => decide_reap(arg(args, 0)),
        "set_closed_topic" => set_closed_topic(env, first(args)),
        "record_retirement" => record_retirement(env, first(args), text(arg(args, 1))),
        "parked_edge_event" => Ok(parked_edge_event(arg(args, 0))),
        "record_path_event" => record_path_event(env, first(args), text(arg(args, 1))),
        "resolve_task_id_ref" => resolve_task_id(env, first(args), filled(arg(args, 1))),
        "project_name_of_board" => project_name_of_board(env, first(args)),
        "is_merge_wait_after_failed_land" => Ok(json!(is_merge_wait(arg(args, 0), text(arg(args, 1))))),
        "delegated_sight_approvals" => delegated_approvals(env, first(args)),
        "scheduled_cards_list" => {
            let project = first(args).to_string();
            scheduled(env, move |svc, c| svc.list(c, &project))
        }
        "scheduled_cards_create" => {
            let card = arg(args, 0).clone();
            scheduled(env, move |svc, c| svc.create(c, &card))
        }
        "scheduled_cards_set_enabled" => {
            let (id, project, on) = (first(args).to_string(), text(arg(args, 1)).to_string(), arg(args, 2) == &json!(true));
            scheduled(env, move |svc, c| svc.set_enabled(c, &id, &project, on))
        }
        "scheduled_cards_update" => {
            let (id, project, card) = (first(args).to_string(), text(arg(args, 1)).to_string(), arg(args, 2).clone());
            scheduled(env, move |svc, c| svc.update(c, &id, &project, &card))
        }
        "scheduled_cards_remove" => {
            let (id, project) = (first(args).to_string(), text(arg(args, 1)).to_string());
            scheduled(env, move |svc, c| svc.remove(c, &id, &project).map(|()| Value::Null))
        }
        "record_scheduled_notice" => record_scheduled_notice(env, arg(args, 0)),
        "propose_link" => serde_json::from_value::<intake::ProposeLinkInput>(given(arg(args, 0))).map_err(failed).and_then(|i| value!(intake::propose_link(&i))),
        "link_notes" => {
            let i = arg(args, 0);
            value!(intake::link_notes(text(&i["kind"]), text(&i["newTaskText"]), text(&i["targetText"]), text(&i["reason"])))
        }
        "intercept_board_action" => intercept(env, arg(args, 0)),
        "pending_routed_ask" => match env.app.services.find::<RoutedAsks>() {
            Some(asks) => value!(asks.pending(first(args))),
            // Without the store nothing can have routed a question: none is open.
            None => Ok(Value::Null),
        },
        "answers_are_given" => Ok(json!(topics_server_core::card_questions::read_given_answers(arg(args, 0)).is_some())),
        "routed_ask_is_confirmation" => Ok(json!(env.app.services.find::<RoutedAsks>().is_some_and(|a| a.is_confirmation(first(args))))),
        "answer_routed_ask" => match env.app.services.find::<RoutedAsks>() {
            Some(asks) => {
                let board = env.board();
                value!(asks.answer(&*board, first(args), text(arg(args, 1)), filled(arg(args, 2))))
            }
            None => missing("server-tasks::RoutedAsks"),
        },
        _ => return None,
    })
}

fn confirm_card_origin(env: &Env, raw: &Value) -> Answer {
    let origin: origin_notice::CardOriginInput = serde_json::from_value(given(raw)).map_err(failed)?;
    let written = with_service(env, move |c, _, board| Ok(origin_notice::confirm_card_origin(c, board, &origin)))?;
    Ok(json!(written))
}

fn absorb(env: &Env, raw: &Value, opts: &Value) -> Answer {
    let request: dedupe::RepeatedRequest = serde_json::from_value(given(raw)).map_err(failed)?;
    let allow = opts["allowDuplicate"] == json!(true);
    value!(with_service(env, move |_, svc, _| dedupe::absorb_repeated_request(svc, &request, allow))?)
}

fn gate_automation(env: &Env, raw: &Value) -> Answer {
    let request: dedupe::AutomationCardRequest = serde_json::from_value(given(raw)).map_err(failed)?;
    let gate = dedupe::GateEnv::from_env();
    value!(with_service(env, move |_, svc, _| dedupe::gate_automation_card(svc, &request, now_ms(), &gate))?)
}

fn place_cure(env: &Env, raw: &Value) -> Answer {
    let request: cure::CureRequest = serde_json::from_value(given(raw)).map_err(failed)?;
    let gate = dedupe::GateEnv::from_env();
    value!(with_service(env, move |_, svc, _| cure::place_cure_card(svc, &request, &gate))?)
}

fn record_reporter(env: &Env, raw: &Value) -> Answer {
    let (id, fingerprint) = (text(&raw["taskId"]).to_string(), raw["fingerprint"].as_str().map(str::to_string));
    value!(with_service(env, move |_, svc, _| cure::record_reporter(svc, &id, &id, fingerprint.as_deref()))?)
}

fn settle_cure(env: &Env, task_id: &str) -> Answer {
    let (id, gate) = (task_id.to_string(), dedupe::GateEnv::from_env());
    value!(with_service(env, move |_, svc, _| cure::settle_cure_card(svc, &id, &gate, now_ms()))?)
}

fn fault_target(env: &Env, task_id: &str) -> Answer {
    let id = task_id.to_string();
    value!(with_service(env, move |_, svc, _| cure::fault_card_target(svc, &id))?)
}

fn several_reporters(env: &Env, task_id: &str) -> Answer {
    let id = task_id.to_string();
    value!(with_service(env, move |_, svc, _| cure::has_several_reporters(svc, &id))?)
}

fn hold_close(env: &Env, raw: &Value) -> Answer {
    let [id, project, born] = ["taskId", "projectId", "bornId"].map(|k| text(&raw[k]).to_string());
    value!(with_service(env, move |_, svc, _| cure::hold_automated_close(svc, &id, &project, &born))?)
}

fn note_and_wire(env: &Env, raw: &Value) -> Answer {
    let [blocked, blocker, project, by] = ["blockedId", "blockerId", "projectId", "by"].map(|k| text(&raw[k]).to_string());
    value!(with_service(env, move |_, svc, _| dedupe::note_and_wire_blocker(svc, &blocked, &blocker, &project, &by))?)
}

/// `topicIsNodeRun`: is the topic bound to a node mirror card?
fn topic_is_node_run(env: &Env, topic: &str) -> Answer {
    if topic.is_empty() {
        return Ok(json!(false));
    }
    let topic = topic.to_string();
    let pattern = format!("{}%", topics_server_dispatcher::api::MIRROR_KEY_PREFIX);
    let found = read(env, move |c| {
        c.query_row(
            "SELECT 1 FROM tasks WHERE assigned_topic_id = ?1 AND claude_task_id LIKE ?2 AND COALESCE(archived, 0) = 0 LIMIT 1",
            params![topic, pattern],
            |_| Ok(()),
        )
        .optional()
    })?;
    Ok(json!(found.is_some()))
}

const ASK_CLASSES: [&str; 8] = ["visual", "money", "public", "people", "irreversible", "decision", "technical", "system"];

/// `parseReservedAskClasses`: a JSON list or words separated by commas.
fn reserved_ask_classes(env: &Env) -> Answer {
    let raw = app_setting(env, "reserved_ask_classes_json")?.unwrap_or_default();
    let raw = js_text::trim(&raw);
    let list: Vec<String> = if raw.starts_with('[') {
        let parsed: Vec<Value> = serde_json::from_str(raw).unwrap_or_default();
        parsed.iter().filter_map(Value::as_str).map(String::from).collect()
    } else {
        raw.split(',').map(String::from).collect()
    };
    let mut out: Vec<String> = Vec::new();
    for item in list {
        let class = js_text::trim(&item).to_lowercase();
        if ASK_CLASSES.contains(&class.as_str()) && !out.contains(&class) {
            out.push(class);
        }
    }
    Ok(json!(out))
}

/// `betterTitle` with the default provider: `null` leaves the title as it is.
fn title_better(env: &Env, card: &Value) -> Answer {
    let Some(providers) = env.app.services.find::<Registry>() else { return missing("server-providers::registry::Registry (card title)") };
    let Some(provider) = providers.default_name().filter(|name| providers.try_get(Some(name)).is_some()) else { return Ok(Value::Null) };
    Ok(json!(title::better_title(&*env.board(), &provider, text(&card["text"]), card["description"].as_str())))
}

/// Fire-and-forget inside an archive: the retirement after it must still be written.
fn set_closed_topic(env: &Env, topic_id: &str) -> Answer {
    match env.app.services.find::<Mutex<AttentionStore>>() {
        Some(store) if !topic_id.is_empty() => {
            let subject = topics_server_attention::api::topic_subject(topic_id);
            store.lock().unwrap_or_else(PoisonError::into_inner).set_closed(&subject, Some(true), None, None);
        }
        Some(_) => {}
        None => {
            let _ = not_wired("server-attention::AttentionStore::set_closed");
        }
    }
    Ok(Value::Null)
}

fn probe_cache(env: &Env) -> Arc<UrlProbeCache> {
    static OWN: OnceLock<Arc<UrlProbeCache>> = OnceLock::new();
    env.app.services.find::<UrlProbeCache>().unwrap_or_else(|| OWN.get_or_init(Default::default).clone())
}

fn probe_url(env: &Env, url: &str) -> Answer {
    let result = probe_cache(env).probe_url(url, u64::try_from(now_ms()).unwrap_or(0), &HeadProbe).map_err(PortError::new)?;
    let status = match result.status {
        UrlProbeStatus::Live => "live",
        UrlProbeStatus::Dead => "dead",
    };
    Ok(json!({ "status": status, "checkedAt": iso_time(i64::try_from(result.checked_at_ms).unwrap_or(0)) }))
}

fn decide_reap(raw: &Value) -> Answer {
    let facts: topics_server_worktrees::cleanup::PostLandInput = serde_json::from_value(given(raw)).map_err(failed)?;
    value!(topics_server_worktrees::cleanup::decide_post_land_reap(&facts))
}

fn record_retirement(env: &Env, topic_id: &str, at: &str) -> Answer {
    if !topic_id.is_empty() {
        let (topic, at) = (topic_id.to_string(), if at.is_empty() { iso_time(now_ms()) } else { at.to_string() });
        write(env, move |c| c.execute("INSERT OR IGNORE INTO retirements (kind, ref_id, retired_at, reason) VALUES ('topic', ?1, ?2, 'attempt-reap')", params![topic, at]))?;
    }
    Ok(Value::Null)
}

/// `parkedEdgeEvent` with `requeue: false` and the waited-out park, the one case the routes send.
fn parked_edge_event(task: &Value) -> Value {
    let title = filled(&task["text"]).unwrap_or("Task");
    json!({ "type": "task:parked", "projectId": task["projectId"], "taskId": task["id"], "taskTitle": title, "state": "waited_out" })
}

/// `recordPathEvent`: best effort, the measure never breaks what it watches.
fn record_path_event(env: &Env, task_id: &str, event: &str) -> Answer {
    let (task, event) = (task_id.to_string(), event.to_string());
    let id = topics_server_db::Env::new_id(&topics_server_db::SystemEnv).map_err(failed)?;
    let written = write(env, move |c| {
        c.execute(
            "INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) VALUES (?1, ?2, 'landing-path', 'info', ?3, 'task', ?4)",
            params![id, iso_time(now_ms()), event, task],
        )
    });
    if let Err(error) = written {
        eprintln!("[landing-path] mark not written: {error}");
    }
    Ok(Value::Null)
}

fn resolve_task_id(env: &Env, reference: &str, scope: Option<&str>) -> Answer {
    let (reference, scope) = (reference.to_string(), scope.map(String::from));
    let found = read(env, move |c| Ok(task_id_prefix::resolve_task_id_ref(c, &reference, scope.as_deref())))?.map_err(task_error)?;
    value!(found)
}

/// A board id is not `projects.id`: it is derived from the folder.
fn project_name_of_board(env: &Env, board_id: &str) -> Answer {
    let board = board_id.to_string();
    let name = read(env, move |c| {
        let mut rows = c.prepare("SELECT name, path FROM projects")?;
        let rows = rows.query_map([], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))?;
        for row in rows {
            let (name, path) = row?;
            if path.is_some_and(|p| !p.is_empty() && project_id_for_path(&p) == board) {
                return Ok(name);
            }
        }
        Ok(None)
    })?;
    Ok(json!(name))
}

/// `isMergeWaitAfterFailedLand` of `lib/wait-after-failed-land.ts`.
fn is_merge_wait(comments: &Value, reason: &str) -> bool {
    // `/\b(merge|land|queue)\b|\bcoda\b|\bmerg/i`
    let lower = reason.to_ascii_lowercase();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let lands = lower.split(|c: char| !word(c)).any(|w| matches!(w, "land" | "queue" | "coda") || w.starts_with("merg"));
    if !lands {
        return false;
    }
    for comment in comments.as_array().into_iter().flatten().rev() {
        let content = text(&comment["content"]);
        let system = comment["author"] == json!("system");
        if system && content.contains("Land NON riuscito") {
            return true;
        }
        let delivered = comment["kind"] == json!("status")
            && ["→", "->"].iter().any(|arrow| {
                content.match_indices(arrow).any(|(at, _)| {
                    content[at + arrow.len()..].trim_start().strip_prefix("review").is_some_and(|rest| !rest.starts_with(word))
                })
            });
        if (system && content.contains("Land accodato")) || delivered {
            return false;
        }
    }
    false
}

fn delegated_approvals(env: &Env, project: &str) -> Answer {
    let project = project.to_string();
    let rows = read(env, move |c| topics_server_agents_around::services::sight_ok_delegation::list_delegated_sight_approvals(c, &project))?;
    Ok(Value::Array(rows.into_iter().map(|r| json!({ "taskId": r.task_id, "text": r.text, "note": r.note, "at": r.at })).collect()))
}

struct Zone(String);

impl ScheduleHost for Zone {
    fn device_zone(&self) -> String {
        self.0.clone()
    }
}

/// `deviceTimeZone()`: the setting, else `$TZ`, else the system link, else UTC.
fn device_zone(env: &Env) -> Result<String, PortError> {
    if let Some(chosen) = app_setting(env, "time_zone")?.filter(|z| !z.trim().is_empty()) {
        return Ok(chosen.trim().to_string());
    }
    let from_env = std::env::var("TZ").ok().map(|z| z.trim().trim_start_matches(':').to_string()).filter(|z| !z.is_empty());
    let from_link = || {
        let target = std::fs::read_link("/etc/localtime").ok()?;
        target.to_str()?.rsplit_once("zoneinfo/").map(|(_, name)| name.to_string())
    };
    Ok(from_env.or_else(from_link).unwrap_or_else(|| "UTC".into()))
}

fn scheduled(
    env: &Env,
    f: impl FnOnce(&CardsService, &topics_server_core::rusqlite::Connection) -> Result<Value, JobsError> + Send + 'static,
) -> Answer {
    let service = CardsService { host: Arc::new(Zone(device_zone(env)?)) };
    write(env, move |c| Ok(f(&service, c)))?.map_err(|error| {
        let mut out = PortError::new(error.message);
        out.name = "ScheduledCardsError".into();
        out.status = Some(error.status);
        out
    })
}

/// `recordSubjectNotice` with the light on: the store writes the row and tells.
fn light_subject(env: &Env, notice: &Value) -> Answer {
    let Some(store) = env.app.services.find::<Mutex<AttentionStore>>() else {
        return missing("server-attention::record_subject_notice (lighting a subject)");
    };
    let subject = topics_server_attention::api::job_subject(text(&notice["cardId"]));
    let mut store = store.lock().unwrap_or_else(PoisonError::into_inner);
    record_subject_notice(&mut store, &subject, text(&notice["title"]), notice["body"].as_str(), text(&notice["dedupeKey"]), true);
    Ok(empty_object())
}

/// `recordSubjectNotice` with `lights: false`: a row of the history and its frame.
fn record_scheduled_notice(env: &Env, notice: &Value) -> Answer {
    if notice["lights"] != json!(false) {
        return light_subject(env, notice);
    }
    let row = topics_server_db::notification_log::RecordInput {
        kind: "other".into(),
        title: text(&notice["title"]).to_string(),
        body: Some(text(&notice["body"]).to_string()),
        dedupe_key: text(&notice["dedupeKey"]).to_string(),
        group_key: Some(topics_server_attention::api::job_subject(text(&notice["cardId"]))),
        source: Some("push".into()),
        ..Default::default()
    };
    let written = write(env, move |c| Ok(topics_server_db::notification_log::record_notification(c, &topics_server_db::SystemEnv, &row, now_ms())))?;
    if let Some(n) = written {
        let column = |v: &topics_server_core::rusqlite::types::Value| match v {
            topics_server_core::rusqlite::types::Value::Text(s) => json!(s),
            topics_server_core::rusqlite::types::Value::Integer(i) => json!(i),
            topics_server_core::rusqlite::types::Value::Real(f) => json!(f),
            _ => Value::Null,
        };
        let row = object([
            ("id", column(&n.id)),
            ("createdAt", column(&n.created_at)),
            ("kind", json!(n.kind)),
            ("title", column(&n.title)),
            ("body", column(&n.body)),
            ("targetKind", json!(n.target_kind)),
            ("targetId", column(&n.target_id)),
            ("targetUrl", column(&n.target_url)),
            ("source", json!(n.source)),
            ("groupKey", column(&n.group_key)),
            ("seenAt", column(&n.seen_at)),
        ]);
        env.app.ctx.events.publish(json!({ "type": "attention:history", "row": row }));
    }
    Ok(empty_object())
}

/// `interceptBoardAction`: `{status, body}`, or `null` when the reply is not a board action.
fn intercept(env: &Env, raw: &Value) -> Answer {
    let project = text(&raw["projectId"]).to_string();
    let task = text(&raw["taskId"]).to_string();
    let comment = raw["comment"].as_str().map(String::from);
    let by = text(&raw["by"]).to_string();
    if board_parking::is_land_action_label(comment.as_deref()) {
        // The land goes through the real gates and queue, never through a stand-in that answers 202.
        let gated = review::gate_then_load(env, &project, &task, &raw["force"], raw["queueGate"] != json!(false))?;
        if !gated["response"].is_null() {
            return Ok(json!({ "status": gated["response"]["status"], "body": gated["response"]["body"] }));
        }
        let opts = json!({ "force": gated["force"] == json!(true), "signer": by });
        let ticket = super::super::call(env, "enqueue_land", vec![json!(project), json!(task), opts])?;
        let mut queued = card(env, &task, Some(&project))?;
        if queued.is_null() {
            queued = gated["task"].clone();
        }
        if let Some(map) = queued.as_object_mut() {
            map.insert("landing".into(), ticket);
            if filled(&gated["warning"]).is_some() {
                map.insert("approvalWarning".into(), gated["warning"].clone());
            }
        }
        return Ok(json!({ "status": 202, "body": queued }));
    }
    let force = raw["force"].clone();
    let reply = with_service(env, move |c, svc, board| {
        board_actions::intercept_board_action(svc, c, board, &by, &project, &task, comment.as_deref(), &force)
    })?;
    Ok(match reply {
        Some(reply) => json!({ "status": reply.status, "body": reply.body }),
        None => Value::Null,
    })
}
