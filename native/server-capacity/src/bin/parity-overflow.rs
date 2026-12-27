//! Drives `overflow` from `parity-overflow.test.ts`: one JSON question per line
//! on stdin, one JSON answer per line on stdout. A rule of another slice is
//! asked back to the test, which answers with the real Bun function.

use std::collections::HashMap;
use std::future::Future;
use std::io::{BufRead, Write};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_capacity::api::*;
use topics_server_capacity::ports::*;
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::Connection;

type Fault = Box<dyn std::error::Error>;

fn say(value: &Value) -> std::io::Result<()> {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{}", stringify(value))?;
    out.flush()
}

fn hear() -> std::io::Result<Option<Value>> {
    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line)? == 0 {
        return Ok(None);
    }
    Ok(Some(serde_json::from_str(&line)?))
}

/// Without an answer there is nothing to compare: the driver stops.
fn ask(name: &str, args: Value) -> Value {
    match say(&json!({ "ask": name, "args": args })).and_then(|()| hear()) {
        Ok(Some(answer)) => answer,
        _ => std::process::exit(3),
    }
}

fn asked<T: DeserializeOwned>(name: &str, args: Value) -> T {
    serde_json::from_value(ask(name, args)).unwrap_or_else(|error| {
        eprintln!("{name}: {error}");
        std::process::exit(4)
    })
}

fn result(name: &str, args: Value) -> Result<String, TaskModelError> {
    let answer = ask(name, args);
    match answer["throw"].as_object() {
        Some(_) => Err(serde_json::from_value(answer["throw"].clone()).unwrap_or(TaskModelError { message: "unreadable".into(), code: None, provider: None })),
        None => Ok(answer["value"].as_str().unwrap_or_default().to_string()),
    }
}

struct Bun;

impl NodeCapabilities for Bun {
    fn missing(&self, capabilities: Option<&MachineCapabilities>, requires: &[String]) -> Vec<String> {
        asked("missing", json!([capabilities, requires]))
    }
    fn os_of_platform(&self, platform: Option<&str>) -> Option<String> {
        asked("osOfPlatform", json!([platform]))
    }
}

impl CitedAttachments for Bun {
    fn cited_card_attachments(&self, text: &str) -> Option<String> {
        asked("citedCardAttachments", json!([text]))
    }
}

impl TaskModels for Bun {
    fn selection(&self, value: Option<&str>) -> ModelSelection {
        asked("selection", json!([value]))
    }
    fn is_claude_provider(&self, provider: &str) -> bool {
        asked("isClaudeProvider", json!([provider]))
    }
}

fn scope_name(scope: RouteScope) -> &'static str {
    match scope {
        RouteScope::Task => "task",
        RouteScope::TaskSession => "taskSession",
    }
}

impl TopicRoutes for Bun {
    type Snapshot = Value;
    fn effective_routing(&self, stored: Option<bool>, value: Option<&str>, scope: RouteScope, created_at: Option<&str>) -> bool {
        asked("effectiveRouting", json!([stored, value, scope_name(scope), created_at]))
    }
    fn route(&self, q: RouteQuestion<'_>, snapshot: Option<&Value>) -> TopicsRoute {
        let target = json!({ "provider": q.provider, "model": q.model });
        let via: String = asked("route", json!([q.stored, target, snapshot, scope_name(q.scope), q.model_value, q.task_created_at]));
        match via.as_str() {
            "topics" => TopicsRoute::Topics,
            "pending" => TopicsRoute::Pending,
            _ => TopicsRoute::Direct,
        }
    }
    fn provider_for_model(&self, value: Option<&str>, snapshot: Option<&Value>, routing: bool) -> Result<String, TaskModelError> {
        result("providerForModel", json!([value, snapshot, routing]))
    }
    fn automatic_provider(&self, provider: &str, model: Option<&str>, snapshot: Option<&Value>) -> Result<String, TaskModelError> {
        result("automaticProvider", json!([provider, model, snapshot]))
    }
    fn pending(&self, provider: &str) -> TaskModelError {
        asked("pending", json!([provider]))
    }
}

impl CardWords for Bun {
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        asked("isAgentWorking", json!([dispatch_state]))
    }
    fn weight(&self, raw: Option<&str>) -> Option<String> {
        asked("weight", json!([raw]))
    }
}

struct Machines(Value);

impl BoardMachines for Machines {
    fn get(&self, id: &str) -> Result<Option<BoardMachine>, String> {
        serde_json::from_value(self.0["rows"][id].clone()).map_err(|e| e.to_string())
    }
    fn upsert_local(&self) -> Result<String, String> {
        Ok("mac".into())
    }
    fn query(&self, argv: &[&str]) -> impl Future<Output = Result<(i32, Vec<u8>), String>> + Send {
        let run = std::process::Command::new(argv[0]).args(&argv[1..]).stderr(std::process::Stdio::null()).output();
        async move { run.map(|out| (out.status.code().unwrap_or(-1), out.stdout)).map_err(|e| e.to_string()) }
    }
}

fn read<T: DeserializeOwned>(value: &Value) -> Result<T, Fault> {
    Ok(serde_json::from_value(value.clone())?)
}

fn choose(rules: &Overflow<'_>, call: &str, a: &Value) -> Result<Value, Fault> {
    let machines: Vec<OverflowMachine> = read(&a["machines"])?;
    let loads: HashMap<String, f64> = read(&a["load"])?;
    let blocked: Option<Vec<String>> = read(&a["wakeBlocked"])?;
    let due: Vec<String> = read(&a["due"])?;
    let requires: Option<Vec<String>> = read(&a["requires"])?;
    let load = |id: &str| loads.get(id).copied().unwrap_or(0.0);
    let is_blocked = |id: &str| blocked.iter().flatten().any(|b| b == id);
    let is_due = |id: &str| due.iter().any(|d| d == id);
    let wake_blocked: Option<&dyn Fn(&str) -> bool> = if blocked.is_some() { Some(&is_blocked) } else { None };
    let (model, now) = (a["model"].as_str(), a["now"].as_f64().unwrap_or(0.0));
    let flag = |name: &str| a[name].as_bool().unwrap_or(false);
    let choice = OverflowChoice {
        cloud_credit: flag("cloudCredit"),
        cloud_paced: flag("cloudPaced"),
        cloud_first: flag("cloudFirst"),
        github_origin: flag("githubOrigin"),
        model,
        load: &load,
        wake_blocked,
        requires: requires.as_deref(),
        card_mb: a["cardMb"].as_f64(),
        now,
    };
    let id = |m: Option<&OverflowMachine>| json!(m.map(|m| &m.id));
    Ok(match call {
        "pick" => id(rules.pick(&machines, &choice)),
        "wake" => id(rules.pick_node_to_wake(&machines, &WakeChoice { model, load: &load, due: &is_due, now })),
        "reassign" => id(rules.pick_reassign_target(&machines, a["pinned"].as_str().unwrap_or(""), &choice)),
        _ => json!(machines
            .iter()
            .map(|m| json!([
                rules.effective_slots(m, load(&m.id), now, choice.card_mb),
                machine_forbidden(m, wake_blocked),
                machine_mute(m, now),
                rules.machine_lacks_model(m, model),
                rules.fits_requires(m, requires.as_deref()),
            ]))
            .collect::<Vec<_>>()),
    })
}

/// Every question the rules answer about the words of one card.
fn read_card(rules: &Overflow<'_>, a: &Value) -> Result<Value, Fault> {
    let card: OverflowCard = read(&a["card"])?;
    let others: Vec<OverflowMachine> = read(&a["others"])?;
    let repo = RepoPlace { root: a["root"].as_str(), home: a["home"].as_str() };
    let covers = |_: &OverflowCard| a["covers"].as_bool().unwrap_or(false);
    let bridge: Option<BridgeCovers<'_>> = if a["covers"].is_null() { None } else { Some(&covers) };
    let matched = rules.mac_only_match(&card, repo);
    Ok(json!({
        "note": matched.as_deref().map(text_hold_note),
        "matched": matched,
        "names": rules.names_mac_only_paths(&card, repo),
        "requires": effective_requires(&card),
        "bridge": rules.needs_mac_bridge(&card, repo),
        "eligible": rules.eligible(&card, read(&a["board"])?, a["local"].as_str(), repo, bridge),
        "pin": rules.pin_bound_reason(&card, a["pinned"].as_str().unwrap_or(""), &others),
    }))
}

fn wire(rules: &Overflow<'_>, a: &Value) -> Result<Value, Fault> {
    let rows: Vec<OverflowMachineRow> = read(&a["rows"])?;
    let is_cloud = |url: &str| url.starts_with("claude-cloud:");
    let input = MachineInputs {
        is_cloud: &is_cloud,
        cloud_enabled: a["cloudEnabled"] == true,
        environment_ok: a["environmentOk"].as_bool(),
        wakeable: a["wakeable"] == true,
        cloud_slots: a["cloudSlots"].as_f64(),
    };
    Ok(json!(rules.machines_from(&rows, &input)))
}

fn ledger(rules: &Overflow<'_>, a: &Value) -> Result<Value, Fault> {
    let mut ledger = SentLedger::default();
    let mut out = Vec::new();
    for machine in read::<Vec<OverflowMachine>>(&a["machines"])? {
        let seen = ledger.with_sent(&machine);
        out.push(json!([seen, rules.effective_slots(&seen, 0.0, a["now"].as_f64().unwrap_or(0.0), None)]));
        ledger.note_sent(&machine);
    }
    Ok(json!(out))
}

fn chip(a: &Value) -> Result<Value, Fault> {
    let task: QueueTask = read(&a["task"])?;
    let ctx: QueueContext = read(&a["ctx"])?;
    let words: HashMap<String, String> = read(&a["words"])?;
    let reason = derive_queue_reason(&task, &ctx, &Bun, None);
    let text = reason.as_ref().map(|r| {
        queue_reason_text(r, &|key, params| {
            // `interpolate` of the client, on the words the test sent.
            let mut said = words.get(key).cloned().unwrap_or_default();
            for (name, value) in params.into_iter().flatten() {
                let value = value.as_str().map_or_else(|| stringify(value), str::to_string);
                said = said.replace(&format!("{{{name}}}"), &value);
            }
            said
        })
    });
    Ok(json!({ "reason": reason, "text": text }))
}

fn answer(rules: &Overflow<'_>, runtime: &tokio::runtime::Runtime, call: &str, a: &Value) -> Result<Value, Fault> {
    Ok(match call {
        "pick" | "wake" | "reassign" | "seats" => choose(rules, call, a)?,
        "card" => read_card(rules, a)?,
        "wire" => wire(rules, a)?,
        "ledger" => ledger(rules, a)?,
        "chip" => chip(a)?,
        "clock" => json!(format_clock(a.as_str().unwrap_or(""))),
        "cloudRuns" => json!(cloud_runs_model(a.as_str())),
        "unavailable" => json!(is_model_unavailable(a.as_str())),
        "cpuGate" => json!(cpu_gate_closed(a[0].as_f64().unwrap_or(0.0), a[1] == true)),
        "live" => json!(dispatch_topic_is_live(a.as_bool())),
        "notes" => {
            let s = |i: usize| a[i].as_str();
            let (from, to) = (s(0).unwrap_or(""), s(1));
            json!([pin_bound_note(from, to.unwrap_or("")), overflow_note_immediate(from), reassign_note(from, to, None), reassign_note(from, to, a[2].as_f64()), verdict_hold_note()])
        }
        "constants" => {
            let kinds = [MachineKind::Cloud, MachineKind::Node].map(default_slots);
            let nodes = [NODE_CARD_PRICE_MB, NODE_CPU_CLOSE_PERCENT, NODE_CPU_REOPEN_PERCENT, NODE_STEP_PER_READING, NODE_READING_MAX_AGE_MS, NODE_SAFETY_CEILING];
            json!([kinds, OVERFLOW_MAX_PER_ROUND, nodes, MODEL_SKIP_MS, MACHINE_MUTE_MS, NODE_UNREACHABLE_ERROR, WAITING_MEMORY_REASON, project_paused_reason(), queue_reason_unknown()])
        }
        "messageKeys" => {
            use QueueReasonKind::*;
            let kinds = [
                CloudPace, CloudRefused, NodeWaking, Slot, Blocked, Deferred, Attempts, DispatchOff, NoProject, ParentTurn, ParentIdle, HeavyHold, HeavyBusy,
                ResourceFloor, ResourcePressure, SpendCap, NodeUnreachable, ProjectPaused, PlanWindow, ChecklistFrozen, ChildrenParked, Parked, NoAgent, Unknown,
            ];
            json!(kinds.map(|kind| json!([kind, queue_reason_message_keys(kind)])))
        }
        "github" => {
            let slug = a["slug"].as_str().map(str::to_string);
            let failed = a["fails"] == true;
            json!(runtime.block_on(github_origin_from(a["origin"].as_str(), |_| async move { if failed { Err(()) } else { Ok(slug) } })))
        }
        "board" => json!(runtime.block_on(check_dispatch_machine(&Machines(a.clone()), a["id"].as_str().unwrap_or(""), a["path"].as_str()))?),
        "identity" => {
            let snapshot = Some(&a["snapshot"]).filter(|s| !s.is_null());
            match resolve_dispatch_topic_identity(&Bun, &read(&a["request"])?, snapshot) {
                Ok(identity) => json!(identity),
                Err(error) => json!({ "throw": error }),
            }
        }
        "binding" => {
            let snapshot = Some(&a["snapshot"]).filter(|s| !s.is_null());
            json!(dispatch_topic_binding(&Bun, &read(&a["topic"])?, a["default"].as_str(), snapshot))
        }
        "queueCards" => {
            let db = Connection::open(a["db"].as_str().unwrap_or(""))?;
            json!(read_queue_cards(&db, &read::<Vec<String>>(&a["ids"])?, &Bun)?)
        }
        _ => return Err(format!("unknown call {call}").into()),
    })
}

fn main() -> Result<(), Fault> {
    let runtime = tokio::runtime::Builder::new_current_thread().build()?;
    let Some(first) = hear()? else { return Ok(()) };
    let rules = Overflow { models: &Bun, nodes: &Bun, attachments: &Bun, disk_floor_gb: first["diskFloorGb"].as_f64().unwrap_or(0.0) };
    while let Some(line) = hear()? {
        let reply = match answer(&rules, &runtime, line["call"].as_str().unwrap_or(""), &line["args"]) {
            Ok(value) => json!({ "answer": value }),
            Err(error) => json!({ "error": error.to_string() }),
        };
        say(&reply)?;
    }
    Ok(())
}
