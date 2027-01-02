//! The cases of the Bun tests, on small stand-ins for the rules of other slices.
//! The real rules are asked over the parity driver (`parity-overflow.test.ts`).

use std::future::Future;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::Connection;

use super::board_machine::{check_dispatch_machine, DispatchMachineRefusal};
use super::card_rules::{effective_requires, requires_without_pictures, OverflowBoard, OverflowCard, RepoPlace};
use super::machines::*;
use super::pick::{cloud_runs_model, github_origin_from, is_model_unavailable, OverflowChoice, WakeChoice};
use super::queue_cards::read_queue_cards;
use super::queue_reason::*;
use super::queue_reason_text::queue_reason_text;
use super::topic_identity::*;
use super::{notes, Overflow};
use crate::ports::*;

const NOW: f64 = 1_800_000_000_000.0;
const GIB: f64 = 1024.0;

struct Fake;

impl NodeCapabilities for Fake {
    fn missing(&self, caps: Option<&MachineCapabilities>, requires: &[String]) -> Vec<String> {
        let has = |token: &String| {
            caps.is_some_and(|c| match token.split_once(':') {
                Some(("os", os)) => c.os.as_deref() == Some(os),
                Some(("tool", tool)) => c.tools.iter().any(|t| t == tool),
                Some((_, secret)) => c.secrets.iter().any(|s| s == secret),
                None => false,
            })
        };
        requires.iter().filter(|token| !has(token)).cloned().collect()
    }
    fn os_of_platform(&self, platform: Option<&str>) -> Option<String> {
        Some(match platform? {
            "darwin" => "macos",
            "win32" => "windows",
            "linux" => "linux",
            _ => return None,
        }
        .to_string())
    }
}

impl CitedAttachments for Fake {
    fn cited_card_attachments(&self, text: &str) -> Option<String> {
        ["attached to dc2c9a57", "allegati a dc2c9a57"].into_iter().find(|cite| text.contains(cite)).map(str::to_string) // allow-italian: the words a card is written with
    }
}

impl TaskModels for Fake {
    fn selection(&self, value: Option<&str>) -> ModelSelection {
        let some = |s: &str| Some(s.to_string());
        match value {
            None | Some("" | "auto") => ModelSelection::default(),
            Some(p @ ("codex" | "muse")) => ModelSelection { provider: some(p), model: None },
            Some(v) => match v.split_once(':') {
                Some((p, m)) => ModelSelection { provider: some(p), model: some(m).filter(|m| m != "auto") },
                None => ModelSelection { provider: v.starts_with("gpt-").then(|| "codex".into()), model: some(v) },
            },
        }
    }
    fn is_claude_provider(&self, provider: &str) -> bool {
        ["topics", "claude-code", "jcode"].contains(&provider)
    }
}

/// `(engine is ready, default provider)`.
type Snapshot = (bool, &'static str);
const FLEET: Snapshot = (true, "claude-code");

impl TopicRoutes for Fake {
    type Snapshot = Snapshot;
    fn effective_routing(&self, stored: Option<bool>, value: Option<&str>, scope: RouteScope, created_at: Option<&str>) -> bool {
        let legacy = value.is_some_and(|v| v.starts_with("claude-code:")) && created_at.is_some_and(|at| at < "2026-09-22");
        stored.unwrap_or(scope == RouteScope::Task && !legacy)
    }
    fn route(&self, q: RouteQuestion<'_>, snapshot: Option<&Snapshot>) -> TopicsRoute {
        if q.stored != Some(true) || q.provider.is_some_and(|p| !self.is_claude_provider(p)) {
            return TopicsRoute::Direct;
        }
        match (snapshot.is_some_and(|s| s.0), q.scope) {
            (true, _) => TopicsRoute::Topics,
            (false, RouteScope::Task) => TopicsRoute::Pending,
            (false, RouteScope::TaskSession) => TopicsRoute::Direct,
        }
    }
    fn provider_for_model(&self, value: Option<&str>, snapshot: Option<&Snapshot>, routing: bool) -> Result<String, TaskModelError> {
        let target = self.selection(value).provider.unwrap_or_else(|| snapshot.map_or("", |s| s.1).to_string());
        Ok(if routing && self.is_claude_provider(&target) { "topics".into() } else { target })
    }
    fn automatic_provider(&self, provider: &str, model: Option<&str>, _: Option<&Snapshot>) -> Result<String, TaskModelError> {
        match model {
            Some(_) => Ok(provider.to_string()),
            None => Err(TaskModelError { message: format!("no model for {provider}"), code: None, provider: None }),
        }
    }
    fn pending(&self, provider: &str) -> TaskModelError {
        TaskModelError { message: format!("Waiting for {provider} provider discovery."), code: Some("task_provider_pending".into()), provider: Some(provider.into()) }
    }
}

impl CardWords for Fake {
    fn is_agent_working(&self, state: Option<&str>) -> bool {
        matches!(state, Some("queued" | "starting" | "working"))
    }
    fn weight(&self, raw: Option<&str>) -> Option<String> {
        raw.filter(|w| ["light", "heavy"].contains(w)).map(str::to_string)
    }
}

fn rules() -> Overflow<'static> {
    Overflow { models: &Fake, nodes: &Fake, attachments: &Fake, disk_floor_gb: 12.0 }
}

fn machine(value: Value) -> OverflowMachine {
    serde_json::from_value(value).unwrap()
}

fn card(value: Value) -> OverflowCard {
    serde_json::from_value(value).unwrap()
}

/// `{ ...base, ...over }`; a null removes the field.
fn with(mut base: Value, over: Value) -> Value {
    for (key, value) in over.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn free(_: &str) -> f64 {
    0.0
}

fn choice<'a>() -> OverflowChoice<'a> {
    OverflowChoice {
        cloud_credit: true,
        cloud_paced: false,
        cloud_first: false,
        github_origin: true,
        model: None,
        load: &free,
        wake_blocked: None,
        requires: None,
        card_mb: None,
        now: NOW,
    }
}

fn picked(machines: &[OverflowMachine], card: &OverflowChoice<'_>) -> Option<String> {
    rules().pick(machines, card).map(|m| m.id.clone())
}

fn inputs(is_cloud: &dyn Fn(&str) -> bool) -> MachineInputs<'_> {
    MachineInputs { is_cloud, cloud_enabled: true, environment_ok: Some(true), wakeable: false, cloud_slots: None }
}

fn cloud_url(url: &str) -> bool {
    url.starts_with("claude-cloud:")
}

/// The first machine out of one row of a paired node.
fn from_row(over: Value) -> OverflowMachine {
    let row = with(json!({ "id": "n1", "name": "Node", "baseUrl": "https://node.local", "status": "online", "slots": 6 }), over);
    rules().machines_from(&[serde_json::from_value(row).unwrap()], &inputs(&cloud_url)).remove(0)
}

fn slots(m: &OverflowMachine, running: f64) -> f64 {
    rules().effective_slots(m, running, NOW, None)
}

// --- seats ---

#[test]
fn legacy_nodes_keep_the_seats_they_had() {
    assert_eq!(slots(&from_row(json!({ "freeMemoryMb": 4096 + 300 })), 0.0), 2.0);
    assert!(slots(&from_row(json!({ "slots": 3, "freeMemoryMb": 9 * 1024 })), 0.0) > 3.0);
    let silent = from_row(json!({}));
    assert!(silent.free_memory_mb.is_none() && silent.ram_unreported && silent.daemon_outdated);
    assert_eq!(slots(&silent, 0.0), 6.0);
    let tight = from_row(json!({ "freeMemoryMb": 4096 + 150 }));
    assert_eq!([0.0, 1.0, 2.0].map(|n| slots(&tight, n)), [1.0, 2.0, 3.0]);
    assert_eq!(slots(&from_row(json!({ "freeMemoryMb": 100 })), 3.0), 3.0);
    for (declared, mb, expected) in [(6, 12, 50.0), (6, 8, 27.0), (6, 3, 0.0), (2, 30, 50.0), (0, 30, 0.0)] {
        assert_eq!(slots(&from_row(json!({ "slots": declared, "freeMemoryMb": mb * 1024 })), 0.0), expected);
    }
}

#[test]
fn a_full_disk_closes_a_node_and_says_why() {
    let full = from_row(json!({ "freeDiskGb": 5, "freeMemoryMb": 64 * 1024 }));
    assert_eq!(slots(&full, 0.0), 0.0);
    assert_eq!(full.disk_under_floor, Some(DiskUnderFloor { free_gb: 5.0, floor_gb: 12.0 }));
    for fine in [json!({ "freeDiskGb": 200 }), json!({ "freeDiskGb": 12 }), json!({})] {
        let node = from_row(fine);
        assert!(node.disk_under_floor.is_none());
        assert_eq!(slots(&node, 0.0), 6.0);
    }
}

fn pc(over: Value) -> OverflowMachine {
    let base = json!({ "id": "pc", "name": "PC Windows", "kind": "node", "online": true, "slots": 4, "resourceReport": true,
        "freeMemoryMb": 64.0 * GIB, "cpuBusyPercent": 20, "cpuClosed": false, "resourcesAtMs": NOW });
    machine(with(base, over))
}

/// @covers MACHINE-35
#[test]
fn a_node_grows_by_a_step_on_a_fresh_reading_and_fails_closed() {
    for (over, running, expected) in [
        (json!({ "cpuBusyPercent": null, "cpuClosed": null }), 0.0, 0.0),
        (json!({ "freeMemoryMb": null }), 0.0, 0.0),
        (json!({ "resourcesAtMs": null }), 1.0, 1.0),
        (json!({ "cpuClosed": null }), 0.0, 0.0),
        (json!({ "resourcesAtMs": NOW - NODE_READING_MAX_AGE_MS - 1.0 }), 2.0, 2.0),
        (json!({ "resourcesAtMs": NOW - NODE_READING_MAX_AGE_MS }), 2.0, 4.0),
        (json!({ "cpuBusyPercent": 74, "cpuClosed": true }), 3.0, 3.0),
        (json!({}), 0.0, 2.0),
        (json!({}), 5.0, 7.0),
        (json!({ "sentSinceReading": 1 }), 5.0, 6.0),
        (json!({ "sentSinceReading": 2 }), 5.0, 5.0),
        (json!({ "freeMemoryMb": 4096.0 + NODE_CARD_PRICE_MB }), 0.0, 1.0),
        (json!({ "freeMemoryMb": 4096.0 + NODE_CARD_PRICE_MB - 1.0 }), 3.0, 3.0),
        (json!({ "slots": 80 }), 49.0, 50.0),
        (json!({ "slots": 80 }), 80.0, 50.0),
        (json!({ "slots": 0 }), 2.0, 0.0),
    ] {
        assert_eq!(slots(&pc(over.clone()), running), expected, "{over} running {running}");
    }
    let node = pc(json!({ "freeMemoryMb": 4096 + 4096 + 300 }));
    let at = |mb: f64| rules().effective_slots(&node, 0.0, NOW, Some(mb));
    assert_eq!([4096.0, 150.0, 9000.0, 0.0].map(at), [1.0, 2.0, 0.0, 2.0]);
}

#[test]
fn the_cpu_gate_closes_at_sixty_and_reopens_under_fifty() {
    let seen = [(61.0, false), (59.0, true), (50.0, true), (49.0, true), (59.0, false), (60.0, false)].map(|(busy, was)| cpu_gate_closed(busy, was));
    assert_eq!(seen, [true, true, true, false, false, true]);
}

#[test]
fn two_rounds_on_one_reading_share_one_step() {
    let mut ledger = SentLedger::default();
    let mut running = 0.0;
    for _ in 0..2 {
        loop {
            let m = ledger.with_sent(&pc(json!({})));
            if running >= slots(&m, running) {
                break;
            }
            ledger.note_sent(&m);
            running += 1.0;
        }
    }
    assert_eq!(running, NODE_STEP_PER_READING);
    let next = ledger.with_sent(&pc(json!({ "resourcesAtMs": NOW + 30_000.0 })));
    assert_eq!(rules().effective_slots(&next, running, NOW + 30_000.0, None), 4.0);
    let cloud = machine(json!({ "id": "c", "name": "c", "kind": "cloud", "online": true }));
    assert_eq!(ledger.with_sent(&cloud).sent_since_reading, None);
}

// --- wiring ---

#[test]
fn only_rows_with_an_address_become_machines() {
    let rows: Vec<OverflowMachineRow> = serde_json::from_value(json!([
        { "id": "local", "name": "This Mac", "baseUrl": null, "status": "online" },
        { "id": "cloud", "name": "Cloud", "baseUrl": "claude-cloud://", "status": "online" },
        { "id": "pc", "name": "PC", "baseUrl": "https://pc.local", "status": "offline", "lastHeartbeatAt": "2026-08-12T10:00:00Z" },
    ]))
    .unwrap();
    let list = |input: &MachineInputs<'_>| rules().machines_from(&rows, input);
    let base = inputs(&cloud_url);
    let seen = list(&MachineInputs { wakeable: true, ..base });
    assert_eq!(
        serde_json::to_value(&seen).unwrap(),
        json!([
            { "id": "cloud", "name": "Cloud", "kind": "cloud", "online": true, "capabilities": { "os": "linux", "tools": [], "secrets": [] } },
            { "id": "pc", "name": "PC", "kind": "node", "online": false, "wakeable": true, "daemonOutdated": true, "ramUnreported": true,
              "capabilities": { "os": null, "tools": [], "secrets": [] }, "lastHeartbeatMs": 1786528800000.0 },
        ])
    );
    let refused = list(&MachineInputs { environment_ok: Some(false), ..inputs(&cloud_url) });
    assert!(!refused[0].online && refused[0].refused && refused[1].wakeable == Some(false));
    assert!(list(&MachineInputs { environment_ok: None, ..inputs(&cloud_url) })[0].online);
    assert!(!list(&MachineInputs { cloud_enabled: false, ..inputs(&cloud_url) })[0].online);
    // The declared seats cap the measured ones; 0 is a drain.
    let cloud = |declared: Value, measured| {
        let row = serde_json::from_value(json!({ "id": "c", "name": "c", "baseUrl": "claude-cloud://", "status": "online", "slots": declared })).unwrap();
        rules().machines_from(&[row], &MachineInputs { cloud_slots: measured, ..inputs(&cloud_url) })[0].slots
    };
    assert_eq!(cloud(json!(6), Some(20.0)), Some(6.0));
    assert_eq!(cloud(json!(6), Some(4.0)), Some(4.0));
    assert_eq!(cloud(json!(6), None), Some(6.0));
    assert_eq!(cloud(json!(0), Some(20.0)), Some(0.0));
    assert_eq!(cloud(json!(6), Some(0.0)), Some(0.0));
    assert_eq!(cloud(json!(null), None), None);
}

#[tokio::test]
async fn a_github_origin_needs_a_slug() {
    let slug = |answer: Result<Option<&'static str>, ()>| move |_: String| async move { answer.map(|s| s.map(str::to_string)) };
    assert!(github_origin_from(Some("git@github.com:acme/alpha.git"), slug(Ok(Some("acme/alpha")))).await);
    assert!(!github_origin_from(None, slug(Ok(Some("acme/alpha")))).await);
    assert!(!github_origin_from(Some(""), slug(Ok(Some("acme/alpha")))).await);
    assert!(!github_origin_from(Some("https://gitlab.com/acme/alpha.git"), slug(Ok(None))).await);
    assert!(!github_origin_from(Some("git@github.com:acme/alpha.git"), slug(Err(()))).await);
}

// --- choosing ---

fn node_1() -> OverflowMachine {
    machine(json!({ "id": "node-1", "name": "node-1", "kind": "node", "online": true, "slots": 50 }))
}

fn cloud_8() -> OverflowMachine {
    machine(json!({ "id": "cloud", "name": "cloud", "kind": "cloud", "online": true, "slots": 8 }))
}

/// @covers MACHINE-33
#[test]
fn a_free_node_comes_before_the_cloud_unless_the_cloud_is_first() {
    let both = [cloud_8(), node_1()];
    let id = |found: Option<String>| found.unwrap_or_default();
    let node_full = |id: &str| if id == "node-1" { 50.0 } else { 0.0 };
    let cloud_full = |id: &str| if id == "cloud" { 8.0 } else { 0.0 };
    assert_eq!(id(picked(&both, &choice())), "node-1");
    assert_eq!(id(picked(&both, &OverflowChoice { load: &node_full, ..choice() })), "cloud");
    assert_eq!(id(picked(&[cloud_8(), OverflowMachine { online: false, ..node_1() }], &choice())), "cloud");
    let first = OverflowChoice { cloud_first: true, ..choice() };
    assert_eq!(id(picked(&both, &first)), "cloud");
    assert_eq!(id(picked(&both, &OverflowChoice { load: &cloud_full, ..first })), "node-1");
    for closed in [
        OverflowChoice { cloud_credit: false, ..first },
        OverflowChoice { cloud_paced: true, ..first },
        OverflowChoice { github_origin: false, ..first },
    ] {
        assert_eq!(id(picked(&both, &closed)), "node-1");
        assert_eq!(picked(&[cloud_8()], &closed), None);
    }
    let codex_node = OverflowMachine { runtimes: Some(vec!["codex".into()]), ..node_1() };
    assert_eq!(id(picked(&[cloud_8(), codex_node], &OverflowChoice { model: Some("codex:gpt-5"), ..first })), "node-1");
}

#[test]
fn linux_nodes_come_first_then_free_seats_then_the_id() {
    let on = |id: &str, os: &str, slots: f64| machine(json!({ "id": id, "name": id, "kind": "node", "online": true, "slots": slots, "capabilities": { "os": os } }));
    let list = [on("aa-pc", "windows", 50.0), on("zz-linux", "linux", 50.0)];
    let busy = |id: &str| if id == "zz-linux" { 49.0 } else { 0.0 };
    let full = |id: &str| if id == "zz-linux" { 50.0 } else { 0.0 };
    assert_eq!(picked(&list, &OverflowChoice { load: &busy, ..choice() }).unwrap(), "zz-linux");
    assert_eq!(picked(&list, &OverflowChoice { load: &full, ..choice() }).unwrap(), "aa-pc");
    assert_eq!(picked(&[on("b", "linux", 3.0), on("a", "linux", 3.0), on("c", "linux", 2.0)], &choice()).unwrap(), "a");
    assert_eq!(picked(&[on("a", "linux", 3.0), on("c", "linux", 4.0)], &choice()).unwrap(), "c");
}

#[test]
fn a_blocked_or_sleeping_machine_is_never_chosen() {
    let blocked = |id: &str| id == "node-1";
    assert_eq!(picked(&[cloud_8(), node_1()], &OverflowChoice { wake_blocked: Some(&blocked), ..choice() }).unwrap(), "cloud");
    assert_eq!(picked(&[node_1()], &OverflowChoice { wake_blocked: Some(&blocked), ..choice() }), None);
    let sleeping = [OverflowMachine { online: false, wakeable: Some(true), ..node_1() }];
    assert_eq!(picked(&sleeping, &choice()), None);
    let wake = |model, due: &dyn Fn(&str) -> bool| rules().pick_node_to_wake(&sleeping, &WakeChoice { model, load: &free, due, now: NOW }).is_some();
    assert!(wake(None, &|_| true));
    assert!(!wake(None, &|_| false));
    assert!(!wake(Some("codex"), &|_| true));
}

#[test]
fn a_forbidden_machine_is_left_for_the_best_allowed_one() {
    let base = |over| machine(with(json!({ "id": "x", "name": "x", "kind": "node", "online": false }), over));
    let yes: &dyn Fn(&str) -> bool = &|_| true;
    assert!(machine_forbidden(&base(json!({ "online": true, "slots": 0 })), None));
    assert!(machine_forbidden(&base(json!({})), None));
    assert!(!machine_forbidden(&base(json!({ "wakeable": true })), None));
    assert!(machine_forbidden(&base(json!({ "wakeable": true })), Some(yes)));
    assert!(machine_forbidden(&base(json!({ "online": true })), Some(yes)));
    assert!(!machine_forbidden(&base(json!({ "kind": "cloud" })), Some(yes)));
    assert!(machine_forbidden(&base(json!({ "kind": "cloud", "refused": true })), None));

    let list = [base(json!({ "online": true, "slots": 0 })), node_1(), cloud_8()];
    let target = |card: &OverflowChoice<'_>| rules().pick_reassign_target(&list, "x", card).map(|m| m.id.clone());
    assert_eq!(target(&choice()).unwrap(), "node-1");
    let needs = ["os:linux".to_string()];
    assert_eq!(target(&OverflowChoice { requires: Some(&needs), ..choice() }), None);

    let mute = |over| machine_mute(&base(over), NOW);
    assert!(mute(json!({ "lastHeartbeatMs": NOW - MACHINE_MUTE_MS - 1.0 })));
    assert!(!mute(json!({ "lastHeartbeatMs": NOW - MACHINE_MUTE_MS })));
    assert!(!mute(json!({})));
    assert!(!mute(json!({ "kind": "cloud", "lastHeartbeatMs": 0 })));
}

/// @covers MACHINE-45
#[test]
fn a_node_is_skipped_for_a_model_or_a_runtime_it_lacks() {
    let lacks = |over: Value, model: Option<&str>| rules().machine_lacks_model(&machine(with(json!({ "id": "n1", "name": "n1", "kind": "node", "online": true }), over)), model);
    let opus = || json!({ "models": ["claude-opus-5"] });
    assert!(!lacks(json!({}), Some("claude-sonnet-5-5")));
    assert!(!lacks(opus(), Some("sonnet")));
    assert!(!lacks(opus(), None));
    assert!(lacks(opus(), Some(" Claude-Code:claude-sonnet-5-5 ")));
    let ready = || json!({ "models": ["Claude-Sonnet-5-5"], "runtimes": ["claude-code", "Codex", "muse"] });
    for fine in ["claude-code:claude-sonnet-5-5", "codex:gpt-5", "muse:whatever", "gpt-5.1-codex", "codex"] {
        assert!(!lacks(ready(), Some(fine)), "{fine}");
    }
    assert!(lacks(ready(), Some("claude-opus-5-5")));
    assert!(lacks(json!({ "runtimes": ["claude-code"] }), Some("jcode:claude-sonnet-5")));
    assert!(!lacks(json!({ "runtimes": ["jcode"] }), Some("jcode:claude-sonnet-5")));
    assert!(lacks(json!({}), Some("gpt-5.1-codex")));
    assert!(!lacks(json!({ "kind": "cloud" }), Some("codex")));

    for yes in [None, Some(""), Some("opus"), Some("claude-code:sonnet"), Some("claude-opus-5-5"), Some("claude-code"), Some(" Claude-Code : auto ")] {
        assert!(cloud_runs_model(yes), "{yes:?}");
    }
    for no in ["codex", "codex:gpt-5.5", "gpt-5.5", "openai:o5", "gemini-3"] {
        assert!(!cloud_runs_model(Some(no)), "{no}");
    }
    assert!(is_model_unavailable(Some("Reason: no coding agent is available for model \"x\".")));
    assert!(is_model_unavailable(Some("The selected coding runtime Claude Code cannot run model \"x\".")));
    assert!(is_model_unavailable(Some("Codex is unavailable. Connect it in Settings before starting the task.")));
    assert!(!is_model_unavailable(Some("selected coding runtime\ncannot run model")));
    assert!(!is_model_unavailable(Some("git worktree failed")));
    assert!(!is_model_unavailable(None));
}

// --- the words of a card ---

fn bridge(value: Value) -> bool {
    rules().needs_mac_bridge(&card(value), RepoPlace::default())
}

#[test]
fn a_visual_proof_is_read_from_the_words_near_it() {
    for bar in [
        "schermate prima/dopo", "prima e dopo, con foto", "before/after screenshots", "visual before and after", "immagini del prima e dopo", // allow-italian: the words a card is written with
        "affianca prima e dopo", "catture prima/dopo", "video prima e dopo", "side by side before and after", "Prima/dopo a 375 e 1440", // allow-italian: the words a card is written with
        "at 1440 and then at 375", "ScreenShot", "visual-proof.json", "foto prima", // allow-italian: the words a card is written with
    ] {
        assert!(bridge(json!({ "text": "Header", "bar": bar })), "{bar}");
        assert!(bridge(json!({ "text": "Header", "bar": bar, "requires": ["os:linux"] })), "{bar}");
        assert!(!bridge(json!({ "text": "Header", "bar": bar, "requires": ["tool:browser"] })), "{bar}");
    }
    for bar in ["misura prima/dopo", "tempo prima e dopo la cura", "report the timing before/after", "rename a helper", "ok"] { // allow-italian: the words a card is written with
        assert!(!bridge(json!({ "text": "Speed up boot", "bar": bar })), "{bar}");
    }
    // Forty units between the two, where an astral character counts two.
    let apart = |filler: &str, n: usize| bridge(json!({ "text": format!("photo{}before/after", filler.repeat(n)) }));
    // Twenty astral characters are the forty units that still match, as `needsMacBridge` in Bun answers.
    assert!(apart(" ", 40) && !apart(" ", 41) && !apart("\u{1f600}", 21) && apart("\u{1f600}", 20));
    assert!(bridge(json!({ "text": format!("photo {} before/after", "\u{1f600}".repeat(19)) })));
}

#[test]
fn what_a_card_needs_is_declared_or_read() {
    let needs = |value: Value| effective_requires(&card(value)).map(|r| r.join(","));
    assert_eq!(needs(json!({ "requires": [], "bar": "Prima/dopo a 375 e 1440" })).unwrap(), "tool:browser"); // allow-italian: the words a card is written with
    assert_eq!(needs(json!({ "requires": ["tool:browser"], "bar": "screenshot" })).unwrap(), "tool:browser");
    assert_eq!(needs(json!({ "requires": [], "text": "gh run list" })).unwrap(), "");
    assert_eq!(needs(json!({ "text": "use GH pr view", "bar": "screenshot" })).unwrap(), "tool:gh,tool:browser");
    assert_eq!(needs(json!({ "text": "high run" })), None);
    assert_eq!(needs(json!({ "text": "x-gh run" })), None);
    assert_eq!(needs(json!({ "text": "x" })), None);
}

/// @covers MACHINE-52
#[test]
fn a_card_that_names_this_mac_stays_here() {
    let found = |text: &str| rules().mac_only_match(&card(json!({ "description": text })), RepoPlace::default());
    for text in ["Giro su Mac della card", "serve macOS per il simulatore", "This needs a Mac", "Solo su Mac: prova la firma", "macOS-only step", "Round on the Mac", "run xcodebuild"] { // allow-italian: the words a card is written with
        assert!(found(text).is_some(), "{text}");
    }
    for text in ["works on Linux and Windows too", "how macOS and Linux differ", "Add a mac address field", "see card dc2c9a57 for context", "server/services/tasks.ts", "needs a Machine"] {
        assert_eq!(found(text), None, "{text}");
    }
    assert_eq!(found("touch ~/.config/tool), then"), Some("~/.config/tool".into()));
    assert_eq!(found("a plist in LaunchAgents/x.plist now"), Some("LaunchAgents/x.plist".into()));
    assert_eq!(found("the patch attached to dc2c9a57."), Some("attached to dc2c9a57".into()));
    // A path wins over a declaration, wherever each stands.
    assert_eq!(found("needs a Mac, see `~/notes`"), Some("~/notes".into()));

    let repo = RepoPlace { root: Some("/Users/x/Projects/alpha/"), home: Some("/Users/x") };
    let inside = |text: &str| rules().mac_only_match(&card(json!({ "text": text })), repo);
    assert_eq!(inside("fix /Users/x/Projects/alpha/src/a.ts and ~/Projects/alpha."), None);
    assert_eq!(inside("fix /Users/x/Projects/alphabet/a.ts"), Some("/Users/x/Projects/alphabet/a.ts".into()));
}

#[test]
fn who_may_leave_this_machine() {
    let may = |task: Value, board: Value| rules().eligible(&card(task), serde_json::from_value::<OverflowBoard>(board).unwrap(), Some("mac"), RepoPlace::default(), None);
    for task in [json!({}), json!({ "machineId": "mac" }), json!({ "claudeTaskId": "other" }), json!({ "deliveryUncommittedFiles": 0 }), json!({ "description": "attached to dc2c9a57", "requires": [] }), json!({ "agentId": "" })] {
        assert!(may(task.clone(), json!({})), "{task}");
    }
    for task in [
        json!({ "machineId": "pc" }), json!({ "stayLocal": true }), json!({ "delegated": true }), json!({ "planFirst": true }), json!({ "agentId": "reporter", "requires": [] }),
        json!({ "claudeTaskId": "node-run:o-1" }), json!({ "deliveryUncommittedFiles": 3 }), json!({ "priorUncommittedFiles": 1 }), json!({ "description": "attached to dc2c9a57" }),
        json!({ "text": "Screenshot", "requires": [] }), json!({ "text": "plist in LaunchAgents" }),
    ] {
        assert!(!may(task.clone(), json!({ "dispatchOverflow": true })), "{task}");
    }
    assert!(!may(json!({}), json!({ "dispatchOverflow": false })));
    assert!(!may(json!({}), json!({ "dispatchStayLocal": true })));
    let mac_file = card(json!({ "text": "read ~/notes" }));
    let covered = |answer: bool| rules().eligible(&mac_file, OverflowBoard::default(), None, RepoPlace::default(), Some(&|_| answer));
    assert!(covered(true) && !covered(false));
}

#[test]
fn a_pin_is_kept_for_a_mark_a_need_or_a_name() {
    let linux = [OverflowMachine { capabilities: Some(MachineCapabilities { os: Some("linux".into()), ..Default::default() }), ..node_1() }];
    let why = |task: Value, name: &str| rules().pin_bound_reason(&card(task), name, &linux);
    assert!(why(json!({ "stayLocal": true }), "PC").is_some());
    assert_eq!(why(json!({ "requires": ["os:windows", "tool:git"] }), "PC").unwrap(), "chiede os:windows, tool:git e solo quella macchina lo ha"); // allow-italian: text a person reads
    assert_eq!(why(json!({ "requires": ["os:linux"] }), "PC"), None);
    assert_eq!(why(json!({ "description": "measure on the pc windows box" }), " PC Windows ").unwrap(), "il suo testo nomina  PC Windows "); // allow-italian: text a person reads
    assert_eq!(why(json!({ "text": "on the PC" }), "PC"), None);
    assert!(notes::reassign_note("A", None, Some(15.0)).contains("da 15 minuti")); // allow-italian: text a person reads
    assert!(notes::reassign_note("A", Some("B"), None).starts_with("Spostata da A a B: quella macchina")); // allow-italian: text a person reads
}

// --- where a board points ---

struct Rows {
    base_url: Option<&'static str>,
    git: Result<(i32, &'static str), &'static str>,
}

impl BoardMachines for Rows {
    fn get(&self, id: &str) -> Result<Option<BoardMachine>, String> {
        Ok((id != "gone").then(|| BoardMachine { id: id.into(), name: "PC".into(), base_url: self.base_url.map(str::to_string) }))
    }
    fn upsert_local(&self) -> Result<String, String> {
        Ok("mac".into())
    }
    fn query(&self, argv: &[&str]) -> impl Future<Output = Result<(i32, Vec<u8>), String>> + Send {
        assert_eq!(argv, ["git", "-C", "/repo", "remote", "get-url", "origin"]);
        let answer = self.git.map(|(code, out)| (code, out.as_bytes().to_vec())).map_err(str::to_string);
        async move { answer }
    }
}

#[tokio::test]
async fn a_board_points_at_this_machine_or_at_a_node_that_finds_the_repo() {
    let code = |base_url, git, id: &'static str, path| async move { check_dispatch_machine(&Rows { base_url, git }, id, path).await.map(|c| (c.ok, c.code)) };
    let url = Some("http://pc");
    let origin = Ok((0, "git@example.com:a/b.git\n"));
    let refused = |code| Ok((false, Some(code)));
    assert_eq!(code(url, origin, "pc", Some("/repo")).await, Ok((true, None)));
    assert_eq!(code(None, origin, "mac", None).await, Ok((true, None)));
    assert_eq!(code(url, origin, "gone", None).await, refused(DispatchMachineRefusal::UnknownMachine));
    assert_eq!(code(None, origin, "pc", Some("/repo")).await, refused(DispatchMachineRefusal::NotANode));
    assert_eq!(code(Some(""), origin, "pc", Some("/repo")).await, refused(DispatchMachineRefusal::NotANode));
    for (git, path) in [(origin, None), (origin, Some("")), (Ok((2, "text")), Some("/repo")), (Ok((0, " \n")), Some("/repo"))] {
        assert_eq!(code(url, git, "pc", path).await, refused(DispatchMachineRefusal::NoGitOrigin));
    }
    assert_eq!(code(url, Err("no git"), "pc", Some("/repo")).await, Err("no git".into()));
}

// --- the topic of a dispatched card ---

fn identity(value: Value, snapshot: &Snapshot) -> Result<Value, TaskModelError> {
    let request: TopicRequest = serde_json::from_value(value).unwrap();
    resolve_dispatch_topic_identity(&Fake, &request, Some(snapshot)).map(|id| serde_json::to_value(id).unwrap())
}

#[test]
fn the_switch_is_a_route_and_not_an_identity() {
    let named = json!({ "provider": "claude-code", "model": "claude-code:claude-opus-5", "topicsRouting": true });
    let written = json!({ "provider": "claude-code", "model": "claude-opus-5", "topicsRouting": true, "executor": "topics" });
    assert_eq!(identity(named.clone(), &FLEET).unwrap(), written);
    // Written back as it was read, nothing changes.
    assert_eq!(identity(written.clone(), &FLEET).unwrap(), written);
    assert_eq!(identity(with(named.clone(), json!({ "topicsRouting": false })), &FLEET).unwrap()["executor"], "claude-code");
    assert_eq!(identity(json!({ "topicsRouting": true }), &FLEET).unwrap(), json!({ "topicsRouting": true, "executor": "topics" }));
    assert_eq!(identity(json!({ "model": "topics:claude-opus-5" }), &FLEET).unwrap(), json!({ "model": "claude-opus-5", "topicsRouting": true, "executor": "topics" }));
    assert_eq!(identity(json!({ "model": "codex:gpt-6.1-sol", "topicsRouting": true }), &FLEET).unwrap(), json!({ "provider": "codex", "model": "gpt-6.1-sol", "topicsRouting": true, "executor": "codex" }));
    let old = json!({ "model": "claude-code:claude-opus-5", "createdAt": "2026-09-15T00:00:00Z" });
    assert_eq!(identity(old, &FLEET).unwrap()["topicsRouting"], false);
    // An engine still being discovered makes the card wait.
    let waiting = identity(named, &(false, "claude-code")).unwrap_err();
    assert_eq!((waiting.code.as_deref(), waiting.provider.as_deref()), (Some("task_provider_pending"), Some("topics")));
    assert_eq!(identity(json!({ "provider": "claude-code" }), &FLEET).unwrap_err().message, "no model for claude-code");
}

#[test]
fn a_binding_follows_the_pin_the_route_or_the_default() {
    let provider = |topic: Value, default| dispatch_topic_binding(&Fake, &serde_json::from_value(topic).unwrap(), default, Some(&FLEET)).provider;
    assert_eq!(provider(json!({ "model": "claude-opus-5" }), Some("claude-code")).as_deref(), Some("claude-code"));
    assert_eq!(provider(json!({ "model": "claude-opus-5", "topicsRouting": true }), Some("codex")).as_deref(), Some("topics"));
    assert_eq!(provider(json!({ "model": "gpt-5", "topicsRouting": true }), Some("codex")).as_deref(), Some("codex"));
    assert_eq!(provider(json!({ "provider": "codex", "topicsRouting": true }), Some("claude-code")).as_deref(), Some("codex"));
    assert_eq!(provider(json!({ "provider": "", "topicsRouting": true }), Some("claude-code")).as_deref(), Some(""));
    assert_eq!(provider(json!({}), None), None);
    assert_eq!([None, Some(true), Some(false)].map(dispatch_topic_is_live), [false, false, true]);
}

// --- the queue ---

#[test]
fn the_narrow_read_says_what_can_be_queued() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE tasks (id TEXT, project_id TEXT, text TEXT, status TEXT, priority INTEGER, created_at TEXT, model TEXT, topics_routing INTEGER,
           assigned_topic_id TEXT, dispatch_state TEXT, dispatch_error TEXT, dispatch_attempts INTEGER, dispatch_deferred_until TEXT, dispatch_weight TEXT,
           blocked_by_task_id TEXT, reuse_blocker_context INTEGER, parent_task_id TEXT, archived INTEGER, updated_at TEXT);
         INSERT INTO tasks (id, project_id, text, status, priority, created_at, updated_at) VALUES ('a', 'p', 'A', 'todo', 2, 't', '1'), ('b', 'p', 'B', 'todo', 2, 't', '3');
         INSERT INTO tasks (id, project_id, text, status, priority, created_at, updated_at, parent_task_id, dispatch_weight, topics_routing) VALUES ('c', 'p', 'C', 'todo', 2, 't', '2', 'a', 'huge', 0);
         INSERT INTO tasks (id, project_id, text, status, priority, created_at, updated_at, archived, dispatch_weight) VALUES ('d', 'p', 'D', 'todo', 2, 't', '0', 1, 'heavy');",
    )
    .unwrap();
    let read = |ids: &[&str]| read_queue_cards(&db, &ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(), &Fake).unwrap();
    let seen: Vec<_> = read(&["a", "b", "c", "d", "gone"]).into_iter().map(|c| (c.id, c.queueable, c.dispatch_weight, c.topics_routing)).collect();
    let row = |id: &str, queueable, weight: Option<&str>, routing| (id.to_string(), queueable, weight.map(str::to_string), routing);
    assert_eq!(seen, [row("b", true, None, None), row("c", false, None, Some(false)), row("a", true, None, None), row("d", false, Some("heavy"), None)]);
    assert!(read(&[]).is_empty());
    db.execute_batch("DROP TABLE tasks").unwrap();
    assert!(read_queue_cards(&db, &["a".into()], &Fake).is_err());
}

fn reason(task: Value, ctx: Value) -> Option<Value> {
    let task: QueueTask = serde_json::from_value(with(json!({ "status": "todo" }), task)).unwrap();
    let ctx: QueueContext = serde_json::from_value(with(json!({ "now": "2026-08-12T10:00:00.000Z", "autoDispatch": true, "retryCap": 2 }), ctx)).unwrap();
    derive_queue_reason(&task, &ctx, &Fake, Some(&|_| "06:40".into())).map(|r| {
        serde_json::from_str(&topics_server_core::js::stringify(&serde_json::to_value(r).unwrap())).unwrap()
    })
}

fn told(kind: &str, tone: &str, key: &str, params: Value) -> Option<Value> {
    let mut out = json!({ "kind": kind, "tone": tone, "key": format!("board.queue.{key}") });
    if !params.is_null() {
        out["params"] = params;
    }
    Some(out)
}

#[test]
fn a_card_outside_todo_says_only_what_its_column_does_not() {
    let promise = json!({ "status": "review", "dispatchState": "waiting", "dispatchError": "UAT" });
    assert_eq!(reason(promise, json!({})), told("parked", "stalled", "parked.reviewBecause", json!({ "reason": "UAT" })));
    assert_eq!(reason(json!({ "status": "review" }), json!({ "openSubtasks": 2 })), told("checklist_frozen", "stalled", "checklistFrozen.many", json!({ "n": 2 })));
    let asking = |by: Value| reason(json!({ "status": "review", "dispatchState": "needs_input", "deliveredReason": by }), json!({ "openSubtasks": 1 }));
    assert_eq!(asking(json!(null)), None);
    assert_eq!(asking(json!("parked_children")), told("children_parked", "stalled", "childrenParked.one", json!({ "n": 1 })));
    assert_eq!(reason(json!({ "status": "backlog", "dispatchDeferredUntil": "2026-08-01T10:00:00.000Z" }), json!({})), told("parked", "stalled", "parked.backlog", json!(null)));
    for silent in [
        json!({ "status": "review" }), json!({ "status": "done", "dispatchState": "waiting" }), json!({ "status": "backlog" }), json!({ "status": "archived" }), json!({ "dispatchState": "starting" }),
        json!({ "status": "in_progress", "assignedTo": "me" }), json!({ "status": "in_progress", "dispatchState": "queued" }), json!({ "status": "backlog", "parentTaskId": "p", "dispatchState": "waiting" }), json!({ "scheduledBy": "cron" }),
    ] {
        assert_eq!(reason(silent.clone(), json!({})), None, "{silent}");
    }
    let still = |at: &str| reason(json!({ "status": "in_progress", "updatedAt": at }), json!({}));
    assert_eq!(still("2026-08-12T09:48:00.000Z"), told("no_agent", "stalled", "noAgent.minutes", json!({ "n": 12 })));
    assert_eq!(still("2026-08-12T09:59:59.000Z"), told("no_agent", "stalled", "noAgent.minutes", json!({ "n": 1 })));
    assert_eq!(still("2026-08-12T06:55:00.000Z"), told("no_agent", "stalled", "noAgent.hours", json!({ "n": 3 })));
    for unknown in ["2026-08-12T10:00:01.000Z", "yesterday", ""] {
        assert_eq!(still(unknown), told("no_agent", "stalled", "noAgent", json!(null)));
    }
    let away = json!({ "elsewhere": { "where": "pr", "label": "#465" } });
    assert_eq!(reason(json!({ "status": "in_progress" }), away), told("no_agent", "waiting", "noAgent.pr", json!({ "where": "#465" })));
}

#[test]
fn a_card_in_todo_names_what_the_dispatcher_stops_at_first() {
    assert_eq!(reason(json!({}), json!({ "ahead": 3 })), told("slot", "queued", "slot.ahead", json!({ "ahead": 3 })));
    assert_eq!(reason(json!({ "dispatchState": "queued" }), json!({})), told("slot", "queued", "slot.first", json!({ "ahead": 0 })));
    assert_eq!(reason(json!({ "parentTaskId": "p", "blockedByTaskId": "b" }), json!({ "parentStatus": "in_progress" })), told("parent_turn", "waiting", "parentTurn", json!(null)));
    assert_eq!(reason(json!({ "parentTaskId": "p" }), json!({ "parentStatus": "review" })), told("parent_idle", "stalled", "parentIdle", json!(null)));
    assert_eq!(reason(json!({ "dispatchAttempts": 9 }), json!({ "projectless": true })), told("no_project", "stalled", "noProject", json!(null)));
    let node = json!({ "machineId": "pc-1", "dispatchError": "node_unreachable", "dispatchDeferredUntil": "2026-08-12T10:12:00.000Z" });
    assert_eq!(reason(node.clone(), json!({})), told("node_unreachable", "stalled", "nodeUnreachable", json!({ "node": "pc-1" })));
    assert_eq!(reason(node, json!({ "nodeName": "PC" })), told("node_unreachable", "stalled", "nodeUnreachable", json!({ "node": "PC" })));

    let until = |at: &str, error: Value| reason(json!({ "dispatchDeferredUntil": at, "dispatchError": error }), json!({}));
    assert_eq!(until("2026-08-12T10:12:00.000Z", json!(null)), told("deferred", "waiting", "deferred.soon", json!({ "min": 12 })));
    assert_eq!(until("2026-08-12T11:30:29.000Z", json!("UAT")), told("deferred", "waiting", "deferred.soonBecause", json!({ "min": 90, "reason": "UAT" })));
    assert_eq!(until("2026-08-12T11:30:30.000Z", json!(null)), told("deferred", "waiting", "deferred.later", json!({ "clock": "06:40" })));
    assert_eq!(until("2026-08-12T09:00:00.000Z", json!(null)).unwrap()["kind"], "slot");

    let blocked = |by: Value| reason(json!({ "blockedByTaskId": "0123456789", "blockedBy": by }), json!({}));
    assert_eq!(blocked(json!(null)), told("blocked", "waiting", "blocked.anon", json!({ "id": "01234567" })));
    assert_eq!(blocked(json!({ "text": "Photos", "status": "todo" })), told("blocked", "waiting", "blocked.named", json!({ "id": "01234567", "who": "Photos" })));
    for over in [json!({ "status": "done" }), json!({ "status": "todo", "archived": true })] {
        assert_eq!(blocked(over).unwrap()["kind"], "slot");
    }
    assert_eq!(reason(json!({ "dispatchAttempts": 2 }), json!({ "autoDispatch": false, "projectPaused": true })), told("attempts", "stalled", "attempts", json!({ "attempts": 2, "cap": 2 })));
    assert_eq!(reason(json!({}), json!({ "autoDispatch": false, "projectPaused": true })), told("dispatch_off", "stalled", "dispatchOff", json!(null)));
    assert_eq!(reason(json!({}), json!({ "projectPaused": true, "heavyHeld": true })), told("project-paused", "waiting", "projectPaused", json!(null)));
    assert_eq!(reason(json!({}), json!({ "heavyHeld": true, "behind": 7 })), told("heavy_hold", "waiting", "heavyHold.blocking", json!({ "behind": 7 })));
    assert_eq!(reason(json!({}), json!({ "heavyHeld": true })), told("heavy_hold", "waiting", "heavyHold.alone", json!({ "behind": 0 })));
    assert_eq!(reason(json!({}), json!({ "heavyInFlight": true, "ahead": 3 })), told("heavy_busy", "waiting", "heavyBusy", json!(null)));
    let refused = json!({ "cloudRefusal": { "repo": "a/b", "until": "x" }, "cloudPaceHold": "pace" });
    assert_eq!(reason(json!({}), refused), told("cloud_refused", "waiting", "cloudRefused", json!({ "repo": "a/b", "clock": "06:40" })));
    assert_eq!(reason(json!({}), json!({ "cloudPaceHold": "pace" })), told("cloud_pace", "waiting", "cloudPace", json!({ "why": "pace" })));
    let waking = json!({ "nodeWaking": { "node": "PC", "nextAt": "x" }, "cloudPaceHold": "pace" });
    assert_eq!(reason(json!({}), waking), told("node_waking", "waiting", "nodeWaking", json!({ "node": "PC", "clock": "06:40" })));
}

#[test]
fn a_block_of_the_whole_machine_reads_the_same_in_both_columns() {
    let held = |kind: &str, why: &str, memory: Value| {
        let ctx = json!({ "dispatchBlock": { "kind": kind, "reason": why }, "memoryWait": memory });
        let todo = reason(json!({ "dispatchState": "queued" }), ctx.clone());
        assert_eq!(reason(json!({ "status": "in_progress", "dispatchState": "queued" }), ctx), todo);
        todo
    };
    let none = || json!(null);
    assert_eq!(held("resources", "Disk", none()), told("resource_floor", "stalled", "resourceFloor", json!({ "reason": "Disk" })));
    assert_eq!(held("spend", "Cap", none()), told("spend_cap", "stalled", "spendCap", json!({ "reason": "Cap" })));
    assert_eq!(held("pressure", "Load", none()), told("resource_pressure", "waiting", "resourcePressure", json!({ "reason": "Load" })));
    assert_eq!(held("plan", "5h", none()), told("plan_window", "waiting", "planWindow", json!({ "reason": "5h" })));
    assert_eq!(held("paused", "x", none()), told("project-paused", "waiting", "projectPaused", none()));
    let hot = json!({ "dispatchBlock": { "kind": "pressure", "reason": "Hot", "heat": true } });
    assert_eq!(reason(json!({ "dispatchState": "queued" }), hot), told("resource_pressure", "waiting", "heat", none()));
    let numbers = json!({ "needGB": 4, "freeGB": 1.43 });
    assert_eq!(held("resources", "waiting-memory", numbers), told("resource_floor", "waiting", "memory.measured", json!({ "need": 4, "free": 1.4, "missing": 2.6 })));
    for silent in [none(), json!({ "needGB": 4, "freeGB": null })] {
        assert_eq!(held("resources", "waiting-memory", silent), told("resource_floor", "waiting", "memory.measuring", none()));
    }
    let step = json!({ "status": "in_progress", "dispatchState": "queued", "parentTaskId": "p" });
    assert_eq!(reason(step, json!({ "dispatchBlock": { "kind": "resources", "reason": "Disk" } })), None);
}

#[test]
fn the_sentences_take_the_separator_of_the_reader() {
    let mut said = queue_reason_unknown();
    said.params = json!({ "need": 4.0, "free": 1.4, "who": "1.4" }).as_object().cloned();
    let render = |separator: &'static str| {
        queue_reason_text(&said, &move |key: &str, params: Option<&Map<String, Value>>| match key {
            "board.queue.decimalSeparator" => separator.to_string(),
            _ => format!("{key} {}", params.map_or(String::new(), |p| topics_server_core::js::stringify(&Value::Object(p.clone())))),
        })
    };
    assert_eq!(render(",").head, r#"board.queue.unknown.head {"need":4,"free":"1,4","who":"1.4"}"#);
    // A missing catalogue entry comes back as its key: the number stays a number.
    assert_eq!(render("key").detail, r#"board.queue.unknown.detail {"need":4,"free":1.4,"who":"1.4"}"#);
    said.params = None;
    assert_eq!(queue_reason_text(&said, &|key, _| key.to_string()).title, "board.queue.unknown.title");
    assert!(queue_reason_message_keys(QueueReasonKind::ProjectPaused).contains(&project_paused_reason().key.as_str()));
}

#[test]
fn a_comparison_asked_in_the_bar_adds_the_browser_and_the_cloud_rule_leaves_it_out() {
    let asked = card(json!({ "text": "Header", "bar": "immagini di confronto", "requires": ["os:linux"] }));
    assert_eq!(effective_requires(&asked).map(|r| r.join(",")).as_deref(), Some("os:linux,tool:browser"));
    assert_eq!(requires_without_pictures(&asked).map(|r| r.join(",")).as_deref(), Some("os:linux"));
}
