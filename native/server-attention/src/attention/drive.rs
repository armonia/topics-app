//! Parity driver of this area: one operation on JSON input, on stand-in ports.

use std::path::PathBuf;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection};

use super::background::{self, TaskChange};
use super::boot::DbBootReader;
use super::card_sync;
use super::compose::{self, Card, Hold, Inputs, ProcessEnd};
use super::external;
use super::fake::{Fake, FakeMonitors, FakeSources};
use super::needs_you;
use super::store::{AttentionStore, Focus, TurnEnd};
use super::tracker::{self, TranscriptEnds};
use super::waiting::{self, CardLookup, WaitingStore};
use super::wire;

/// The clock a script starts from.
const START: i64 = 1_767_225_600_000;

fn map(v: &Value) -> serde_json::Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn compose_one(i: &Value) -> Value {
    let holds: Vec<Hold> = i["holds"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(_, h)| Hold { kind: s(h, "kind").into(), id: s(h, "id").into(), text: h["text"].as_str().map(str::to_string), since: s(h, "since").into() })
        .collect();
    let card = i["card"].as_object().map(|_| Card { status: s(&i["card"], "status").into(), since: s(&i["card"], "since").into(), detail: i["card"]["detail"].as_str().map(str::to_string) });
    let flag = |k: &str| i[k] == true;
    let c = compose::compose_attention(&Inputs {
        archived: flag("archived"),
        deleted: flag("deleted"),
        closed: flag("closed"),
        dispatched: flag("dispatched"),
        holds: holds.iter().collect(),
        card: card.as_ref(),
        turn_open: flag("turnOpen"),
        last_turn: i["lastTurn"].as_object(),
        seen_at: i["seenAt"].as_str(),
        background: i["background"].as_object(),
        background_grace: flag("backgroundGrace"),
        quiet: flag("quiet"),
    });
    json!({ "state": c.state, "reason": c.reason, "outcome": c.outcome, "detail": c.detail, "cause": c.cause })
}

fn pure(op: &str, input: &Value) -> Result<Value, String> {
    let out = match op {
        "compose" => compose_one(input),
        "aged" => Value::Array(compose::aged_finished(list(&input["rows"]), input["now"].as_i64().unwrap_or(0), input["hours"].as_f64().unwrap_or(0.0))),
        "processEnd" => {
            let end = ProcessEnd::from_value(&input["end"]);
            let background = map(&input["background"]);
            let survivors = compose::survivors_of_process_end(&background, &end);
            json!({ "lost": compose::lost_with_process(&background, &survivors, &end), "survivors": survivors })
        }
        "hook" => Value::Array(background::task_changes_of_hook(&input["hook"], s(input, "at")).iter().map(TaskChange::to_value).collect()),
        "transcript" => {
            let line = s(input, "line");
            let of = |tasks: Vec<background::FinishedTask>| tasks.iter().map(background::FinishedTask::to_value).collect::<Vec<_>>();
            json!({ "finished": of(background::finished_tasks_of_transcript_line(line, &FakeMonitors)), "queued": of(background::queued_tasks_of_transcript_line(line, &FakeMonitors)) })
        }
        "fold" => {
            let tasks = map(&input["tasks"]);
            json!([background::with_command_task(&tasks, s(input, "owed"), s(input, "at")).to_value(), background::with_subagent_task(&tasks, s(input, "owed"), s(input, "at")).to_value()])
        }
        "externalPure" => {
            let now = input["now"].as_i64().unwrap_or(0);
            json!({
                "card": external::card_wait_task(&input["card"]),
                "job": external::scheduled_job_task(&input["job"], now),
                "fold": external::with_external_waits(&map(&input["tasks"]), &map(&input["external"])),
                "same": external::same_external_waits(input["tasks"].as_object(), input["external"].as_object()),
            })
        }
        "needsYou" => {
            let names = map(&input["names"]);
            Value::Array(needs_you::collect_needs_you(list(&input["cards"]), list(&input["entries"]), list(&input["snapshots"]), list(&input["questions"]), &|subject| {
                names.get(subject).and_then(Value::as_str).map(str::to_string)
            }))
        }
        _ => return Err(format!("unknown operation {op}")),
    };
    Ok(out)
}

fn waiting_script(input: &Value) -> Value {
    let kinds: Vec<&str> = list(&input["kinds"]).iter().filter_map(Value::as_str).collect();
    let clock = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(START));
    let read = clock.clone();
    let cards = input["cards"].clone();
    let lookup = move |id: &str| cards.get(id).map(|c| CardLookup { status: s(c, "status").into(), waits: c["waits"] == true });
    let file = input["file"].as_str().map(PathBuf::from);
    let mut store = WaitingStore::new(file.clone(), Box::new(move || read.load(std::sync::atomic::Ordering::SeqCst)), Some(Box::new(lookup)), &kinds);
    let mut next = 0u32;
    store.new_id = Box::new(move || {
        next += 1;
        format!("id{next}")
    });
    let mut out = Vec::new();
    for step in list(&input["steps"]) {
        if let Some(advance) = step["advance"].as_i64() {
            clock.fetch_add(advance, std::sync::atomic::Ordering::SeqCst);
        }
        out.push(match s(step, "op") {
            "validate" => json!(waiting::validate_waiting_open(&step["input"], &kinds)),
            "open" => store.open(&step["input"], step["hubId"].as_str(), step["at"].as_f64()),
            "close" => json!(store.close(s(step, "id"), step.get("until"))),
            "list" => Value::Array(store.list()),
            "hubIds" => json!(store.hub_ids_of(s(step, "id"))),
            "sync" => json!(store.sync_cards(None)),
            "ingest" => json!(store.ingest_hub_items(list(&step["items"]))),
            _ => Value::Null,
        });
    }
    let saved = file.and_then(|f| std::fs::read_to_string(f).ok());
    json!({ "results": out, "file": saved })
}

fn table(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut statement = db.prepare("SELECT * FROM subject_attention ORDER BY subject")?;
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let rows = statement
        .query_map([], |r| {
            let mut out = serde_json::Map::new();
            for (i, name) in names.iter().enumerate() {
                let v = match r.get::<_, rusqlite::types::Value>(i)? {
                    rusqlite::types::Value::Integer(n) => json!(n),
                    rusqlite::types::Value::Text(t) => json!(t),
                    _ => Value::Null,
                };
                out.insert(name.clone(), v);
            }
            Ok(Value::Object(out))
        })?
        .collect();
    rows
}

struct Script {
    fake: Fake,
    store: AttentionStore,
    sources: FakeSources,
    ends: TranscriptEnds,
    holds: wire::HumanHolds,
    notices: wire::SystemNotices,
    external: external::ExternalWaits,
}

fn new_store(fake: &Fake) -> AttentionStore {
    let mut store = AttentionStore::new(Box::new(fake.clone()));
    store.grace_ms = 40;
    store.engage_dwell_ms = 40;
    store
}

impl Script {
    fn step(&mut self, step: &Value) -> Result<Value, String> {
        let now = self.fake.world().now;
        let subject = s(step, "subject");
        let flag = |v: &Value| v.as_bool();
        let text = |v: &Value| v.as_str().map(str::to_string);
        let store = &mut self.store;
        let out = match s(step, "op") {
            "turnStarted" => store.turn_started(subject, flag(&step["dispatched"]), flag(&step["archived"])),
            "turnEnded" => store.turn_ended(subject, TurnEnd::from_value(&step["end"])),
            "background" => store.set_background_tasks(subject, &map(&step["tasks"])),
            "finish" => {
                let ids: Vec<String> = list(&step["ids"]).iter().filter_map(text).collect();
                json!(store.finish_background_tasks(subject, &ids, step["late"] == true))
            }
            "changes" => {
                let changes: Vec<TaskChange> = list(&step["changes"]).iter().filter_map(TaskChange::from_value).collect();
                json!(store.apply_task_changes(subject, &changes))
            }
            "hook" => {
                tracker::hook_tasks(store, step["subject"].as_str(), &step["payload"], now);
                Value::Null
            }
            "openHold" => {
                let h = &step["hold"];
                store.open_hold(subject, s(step, "source"), s(h, "kind"), s(h, "id"), h["text"].as_str(), h["since"].as_str())
            }
            "closeHold" => json!(store.close_hold(subject, s(step, "source"))),
            "setCard" => store.set_card(subject, step.get("card").filter(|c| !c.is_null())),
            "setClosed" => {
                let f = &step["flags"];
                store.set_closed(subject, flag(&f["archived"]), flag(&f["deleted"]), flag(&f["closed"]))
            }
            "processEnded" => store.process_ended(subject, &ProcessEnd::from_value(&step["end"])),
            "seen" => Value::Array(store.mark_seen(list(&step["items"]), step["guest"] == true)),
            "unread" => {
                store.note_unread_changed(s(step, "topicId"));
                Value::Null
            }
            "setUnread" => {
                let topic = s(step, "topicId").to_string();
                let mut world = self.fake.world();
                world.unread.retain(|(t, _)| *t != topic);
                world.unread.push((topic, step["n"].as_i64().unwrap_or(0)));
                Value::Null
            }
            "focus" => {
                let f = step["focus"].as_object().map(|_| Focus { subject: text(&step["focus"]["subject"]), awake: step["focus"]["awake"] == true, chosen: step["focus"]["chosen"] == true });
                store.set_socket_focus(s(step, "socket"), f, step["guest"] == true);
                Value::Null
            }
            "forget" => {
                store.forget_socket(s(step, "socket"));
                Value::Null
            }
            "age" => json!(store.age_finished_subjects(step["hours"].as_f64().unwrap_or(0.0), now)),
            "get" => store.get_attention(subject),
            "init" => store.init_frame(),
            "lit" => json!([store.lit_subject_count(false), store.push_badge_count()]),
            "list" => Value::Array(store.list_snapshots()),
            "externalSubjects" => json!(store.subjects_with_external_waits()),
            "counting" => json!(store.counting_tasks(subject)),
            "history" => json!(store.record_history_row(&step["input"])),
            "subjectNotice" => {
                wire::record_subject_notice(store, subject, s(step, "title"), step["body"].as_str(), s(step, "dedupeKey"), step["lights"] != false);
                Value::Null
            }
            "systemNotice" => {
                json!(self.notices.record(store, &self.fake, s(step, "key"), s(step, "cycle"), s(step, "title"), step["body"].as_str()))
            }
            "openCycle" => {
                self.notices.open_cycle(store, &self.fake, s(step, "key"), s(step, "title"), step["body"].as_str(), now);
                Value::Null
            }
            "closeCycle" => {
                self.notices.close_cycle(store, &self.fake, s(step, "key"), s(step, "title"), step["body"].as_str(), now);
                Value::Null
            }
            "humanHold" => {
                self.holds.on_change(store, &self.sources, &step["event"]);
                Value::Null
            }
            "plan" => {
                wire::plan_approval_opened(store, &self.sources, s(step, "sessionKey"), s(step, "toolCallId"), step["text"].as_str());
                Value::Null
            }
            "chatBackground" => {
                wire::chat_background_changed(store, &self.sources, s(step, "sessionKey"), &map(&step["tasks"]));
                Value::Null
            }
            "syncCards" => {
                if let Some(db) = side_db(&self.fake)? {
                    for id in list(&step["ids"]).iter().filter_map(Value::as_str) {
                        // A card that cannot be read stops that card only, as in the live sync.
                        let _ = card_sync::sync_card(store, &db, &self.sources, id);
                    }
                }
                Value::Null
            }
            "pane" => {
                wire::pane_tombstoned(store, s(step, "paneId"));
                Value::Null
            }
            "terminalClosed" => {
                wire::terminal_closed(store, s(step, "id"));
                Value::Null
            }
            "terminalActivity" => {
                let hooked = step["lastHookAt"].as_i64();
                wire::terminal_activity(store, s(step, "id"), &step["session"], step["busy"] == true, &|_| hooked);
                Value::Null
            }
            "terminalExited" => {
                wire::terminal_exited(store, s(step, "id"), step["byPerson"] == true);
                Value::Null
            }
            "sync" => {
                tracker::sync_attention(store, step["subject"].as_str(), &step["prev"], &step["next"], step["event"].as_str(), step["terminal"] == true, now);
                Value::Null
            }
            "transcriptTurn" => {
                tracker::transcript_turn_started(store, subject, &step["prev"]);
                Value::Null
            }
            "read" => {
                self.ends.read(store, &FakeMonitors, subject, s(step, "line"), now + step["ago"].as_i64().unwrap_or(0), step["late"] == true);
                Value::Null
            }
            "expire" => {
                self.ends.expire(store, subject, &step["state"], now);
                Value::Null
            }
            "emptied" => {
                self.ends.emptied(subject, now);
                Value::Null
            }
            "woke" => {
                self.ends.woke(subject);
                Value::Null
            }
            "parked" => {
                self.ends.parked(subject);
                Value::Null
            }
            "drained" => json!(self.ends.drained(subject, now)),
            "tick" => {
                store.run_timers(i64::MAX);
                Value::Null
            }
            "externalRead" => match side_db(&self.fake)? {
                Some(db) => external::read_external_waits(&db, now, &|id| list(&self.sources.0["checking"]).iter().any(|v| v == id)).to_value(),
                None => Value::Null,
            },
            "externalFrame" => {
                self.external.note_frame(&step["message"], now);
                json!(self.external.due(now + external::COALESCE_MS))
            }
            op @ ("restart" | "reconcile") => {
                if op == "restart" {
                    self.store = new_store(&self.fake);
                }
                let db = side_db(&self.fake)?.ok_or("a restart needs a database")?;
                let reader = DbBootReader { db: &db, sources: &self.sources };
                self.store.recompose_on_boot(&reader)?;
                Value::Null
            }
            "sources" => {
                self.sources = FakeSources(step["sources"].clone());
                Value::Null
            }
            other => return Err(format!("unknown step {other}")),
        };
        Ok(out)
    }

}

/// A second connection, for the reads the store's own connection does not do.
fn side_db(fake: &Fake) -> Result<Option<Connection>, String> {
    let path = fake.world().db.as_ref().and_then(|d| d.path().map(str::to_string));
    path.map(Connection::open).transpose().map_err(|e| e.to_string())
}

/// `{db?, seed?, sources?, steps}`: every step with its answer and its effects, then the table.
fn store_script(input: &Value) -> Result<Value, String> {
    let fake = Fake::default();
    {
        let mut world = fake.world();
        world.now = START;
        if let Some(path) = input["db"].as_str() {
            world.db = Some(Connection::open(path).map_err(|e| e.to_string())?);
        }
        let seed = &input["seed"];
        world.subagents = list(&seed["subagents"]).iter().filter_map(Value::as_str).map(str::to_string).collect();
        world.servers = list(&seed["servers"]).iter().map(|p| (p[0].as_str().unwrap_or("").to_string(), p[1].as_str().unwrap_or("").to_string())).collect();
        world.described = map(&seed["described"]).into_iter().collect();
    }
    let mut script = Script {
        store: new_store(&fake),
        fake: fake.clone(),
        sources: FakeSources(input["sources"].clone()),
        ends: TranscriptEnds::default(),
        holds: wire::HumanHolds::default(),
        notices: wire::SystemNotices::default(),
        external: external::ExternalWaits::default(),
    };
    let mut trace = Vec::new();
    for step in list(&input["steps"]) {
        fake.world().now += step["advance"].as_i64().unwrap_or(1000);
        let result = script.step(step)?;
        let effects = std::mem::take(&mut fake.world().log);
        trace.push(json!({ "result": result, "effects": effects }));
    }
    let rows = match &fake.world().db {
        Some(db) => table(db).map_err(|e| e.to_string())?,
        None => Vec::new(),
    };
    Ok(json!({ "trace": trace, "table": rows }))
}

/// Parity driver: one operation of this area, on JSON input.
pub fn drive(op: &str, input: &Value) -> Result<Value, String> {
    match op {
        "store" => store_script(input),
        "waiting" => Ok(waiting_script(input)),
        _ => pure(op, input),
    }
}
