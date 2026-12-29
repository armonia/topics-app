//! The placement rules of the overflow (`dispatch-overflow.ts`) and the
//! breakers beside it. A machine this build cannot read is never chosen.

use serde_json::Value;
use topics_server_capacity::api::{
    machine_forbidden, machine_mute, overflow_note_immediate, pin_bound_note, predict_card_mb, reassign_note, text_hold_note,
    verdict_hold_note, CardWorkKind, CloudRefusal, NodeWaking, Overflow, OverflowBoard, OverflowCard, OverflowChoice,
    OverflowMachine, RepoPlace, WakeChoice,
};
use topics_server_capacity::ports::{CitedAttachments, MachineCapabilities, ModelSelection, NodeCapabilities, TaskModels};
use topics_server_core::js;
use topics_server_dispatcher::ports_overflow::{Choice, Eligibility, OverflowPorts};
use topics_server_fleet::machine::capabilities;
use topics_server_tasks::pure::task_coding_models::{task_model_selection, CLAUDE_CODING_PROVIDERS};

use super::{lock, DispatcherHost};

/// `DEFAULT_WORKTREE_DISK_FLOOR_GB`.
const DISK_FLOOR_GB: f64 = 12.0;

struct Models;

impl TaskModels for Models {
    fn selection(&self, value: Option<&str>) -> ModelSelection {
        let selection = task_model_selection(value);
        ModelSelection { provider: selection.provider, model: selection.model }
    }
    fn is_claude_provider(&self, provider: &str) -> bool {
        CLAUDE_CODING_PROVIDERS.contains(&provider)
    }
}

struct Nodes;

impl NodeCapabilities for Nodes {
    fn missing(&self, caps: Option<&MachineCapabilities>, requires: &[String]) -> Vec<String> {
        let caps: Option<capabilities::MachineCapabilities> =
            caps.and_then(|c| serde_json::to_value(c).ok()).and_then(|v| serde_json::from_value(v).ok());
        capabilities::missing_capabilities(caps.as_ref(), requires)
    }
    fn os_of_platform(&self, platform: Option<&str>) -> Option<String> {
        capabilities::os_of_platform(platform).map(str::to_string)
    }
}

struct Attachments;

impl CitedAttachments for Attachments {
    fn cited_card_attachments(&self, text: &str) -> Option<String> {
        topics_server_agents_around::api::cited_card_attachments(text)
    }
}

const RULES: Overflow<'static> =
    Overflow { models: &Models, nodes: &Nodes, attachments: &Attachments, disk_floor_gb: DISK_FLOOR_GB };

fn machine(value: &Value) -> Option<OverflowMachine> {
    serde_json::from_value(value.clone()).ok()
}

fn machines(values: &[Value]) -> Vec<OverflowMachine> {
    values.iter().filter_map(machine).collect()
}

/// The machine as the dispatcher handed it, not as it reads back.
fn original(values: &[Value], chosen: Option<&OverflowMachine>) -> Option<Value> {
    let id = &chosen?.id;
    values.iter().find(|v| v.get("id").and_then(Value::as_str) == Some(id)).cloned()
}

fn card(value: &Value) -> Option<OverflowCard> {
    serde_json::from_value(value.clone()).ok()
}

fn now() -> f64 {
    js::now_ms() as f64
}

impl DispatcherHost {
    fn choose(&self, list: &[Value], choice: &Choice, pinned: Option<&str>) -> Option<Value> {
        let parsed = machines(list);
        let blocked = choice.wake_blocked;
        let load = choice.load;
        let ask = OverflowChoice {
            cloud_credit: choice.cloud_credit,
            cloud_paced: choice.cloud_paced,
            cloud_first: choice.cloud_first,
            github_origin: choice.github_origin,
            model: choice.model,
            load,
            wake_blocked: Some(blocked),
            requires: choice.requires.as_deref(),
            card_mb: choice.card_mb,
            now: now(),
        };
        let chosen = match pinned {
            Some(pinned) => RULES.pick_reassign_target(&parsed, pinned, &ask),
            None => RULES.pick(&parsed, &ask),
        };
        original(list, chosen)
    }
}

impl OverflowPorts for DispatcherHost {
    fn home_dir(&self) -> String {
        topics_server_core::dirs::home().to_string_lossy().into_owned()
    }
    fn overflow_eligible(&self, ask: &Eligibility) -> bool {
        let Some(parsed) = card(ask.card) else { return false };
        let Ok(board) = serde_json::from_value::<OverflowBoard>(ask.settings.clone()) else { return false };
        let repo = RepoPlace { root: ask.root, home: Some(ask.home) };
        match ask.bridge {
            Some(covers) => {
                let covered = |_: &OverflowCard| covers(ask.card);
                RULES.eligible(&parsed, board, ask.local_id, repo, Some(&covered))
            }
            None => RULES.eligible(&parsed, board, ask.local_id, repo, None),
        }
    }
    fn mac_only_match(&self, value: &Value, root: Option<&str>, home: &str) -> Option<String> {
        RULES.mac_only_match(&card(value)?, RepoPlace { root, home: Some(home) })
    }
    fn needs_mac_bridge(&self, value: &Value, root: Option<&str>, home: &str) -> bool {
        // An unreadable card stays on this machine.
        card(value).is_none_or(|c| RULES.needs_mac_bridge(&c, RepoPlace { root, home: Some(home) }))
    }
    fn effective_requires(&self, value: &Value) -> Option<Vec<String>> {
        topics_server_capacity::api::effective_requires(&card(value)?)
    }
    fn requires_without_pictures(&self, value: &Value) -> Option<Vec<String>> {
        topics_server_capacity::api::requires_without_pictures(&card(value)?)
    }
    fn pictureless_rounds(&self, comments: &[Value]) -> i64 {
        crate::wire::dispatcher::remote::delivery::pictureless_rounds(&self.app, comments)
    }
    fn machine_fits_requires(&self, value: &Value, requires: Option<&[String]>) -> bool {
        machine(value).is_some_and(|m| RULES.fits_requires(&m, requires))
    }
    fn machine_slots(&self, value: &Value, running: f64, now_ms: i64, card_mb: Option<f64>) -> f64 {
        machine(value).map_or(0.0, |m| RULES.effective_slots(&m, running, now_ms as f64, card_mb))
    }
    fn machine_forbidden(&self, value: &Value, wake_blocked: &dyn Fn(&str) -> bool) -> bool {
        machine(value).is_none_or(|m| machine_forbidden(&m, Some(wake_blocked)))
    }
    fn machine_lacks_model(&self, value: &Value, model: Option<&str>) -> bool {
        machine(value).is_none_or(|m| RULES.machine_lacks_model(&m, model))
    }
    fn machine_mute(&self, value: &Value, now_ms: i64) -> bool {
        // Not "mute" when unreadable: a mute machine has its cards moved.
        machine(value).is_some_and(|m| machine_mute(&m, now_ms as f64))
    }
    fn pin_bound_reason(&self, value: &Value, pinned: &Value, others: &[Value]) -> Option<String> {
        let name = pinned.get("name").and_then(Value::as_str).unwrap_or_default();
        match card(value) {
            Some(card) => RULES.pin_bound_reason(&card, name, &machines(others)),
            // Unreadable: it stays where the person put it.
            None => Some("unreadable card".into()),
        }
    }
    fn pick_overflow_machine(&self, list: &[Value], choice: &Choice) -> Option<Value> {
        self.choose(list, choice, None)
    }
    fn pick_reassign_target(&self, list: &[Value], pinned_id: &str, choice: &Choice) -> Option<Value> {
        self.choose(list, choice, Some(pinned_id))
    }
    fn pick_node_to_wake(&self, list: &[Value], model: Option<&str>, load: &dyn Fn(&str) -> f64, due: &dyn Fn(&str) -> bool) -> Option<Value> {
        let parsed = machines(list);
        original(list, RULES.pick_node_to_wake(&parsed, &WakeChoice { model, load, due, now: now() }))
    }
    fn with_sent(&self, value: &Value) -> Value {
        machine(value)
            .and_then(|m| serde_json::to_value(lock(&self.state().sent).with_sent(&m)).ok())
            .unwrap_or_else(|| value.clone())
    }
    fn note_sent(&self, value: &Value) {
        if let Some(m) = machine(value) {
            lock(&self.state().sent).note_sent(&m);
        }
    }
    fn pin_bound_note(&self, machine_name: &str, reason: &str) -> String {
        pin_bound_note(machine_name, reason)
    }
    fn reassign_note(&self, from: &str, to: Option<&str>, mute_minutes: Option<i64>) -> String {
        reassign_note(from, to, mute_minutes.map(|m| m as f64))
    }
    fn text_hold_note(&self, matched: &str) -> String {
        text_hold_note(matched)
    }
    fn verdict_hold_note(&self) -> String {
        verdict_hold_note()
    }
    fn overflow_note(&self, machine_name: &str) -> String {
        overflow_note_immediate(machine_name)
    }
    fn missing_capabilities(&self, caps: &Value, requires: &[String]) -> Vec<String> {
        let caps: Option<capabilities::MachineCapabilities> = serde_json::from_value(caps.clone()).ok();
        capabilities::missing_capabilities(caps.as_ref(), requires)
    }
    fn capability_wait_reason(&self, missing: &[String], holder: Option<&str>) -> String {
        capabilities::capability_wait_reason(missing, holder)
    }
    fn picture_wait_reason(&self, missing: &[String]) -> String {
        let what = capabilities::describe_missing(missing);
        format!("serve {what} e un browser, perché il testo o la barra chiede una foto: nessuna macchina ha entrambi. Per sbloccarla: dichiara il browser (TOPICS_DECLARED_TOOLS=browser) su una macchina che ha {what}, oppure togli il requisito") // allow-italian: text a person reads
    }
    fn carried_branch(&self, task: &Value, phantom: &[String]) -> Option<String> {
        let field = |key: &str| task.get(key).and_then(Value::as_str);
        let skip = phantom.iter().cloned().collect();
        topics_server_worktrees::branches::carried_branch(field("deliveryBranch"), field("priorBranch"), &skip).map(str::to_string)
    }
    fn predict_card_mb(&self, kind: &str, measured_peak_mb: Option<f64>) -> f64 {
        let kind = match kind {
            "native" => CardWorkKind::Native,
            "cli" => CardWorkKind::Cli,
            _ => CardWorkKind::Heavy,
        };
        predict_card_mb(kind, measured_peak_mb)
    }
    fn node_blocked(&self, machine_id: &str) -> bool {
        let state = self.state();
        let wake = lock(&state.wake_breaker).is_open(machine_id);
        wake || lock(&state.hang_breaker).is_open(machine_id)
    }
    fn wake_has_failed(&self, machine_id: &str) -> bool {
        lock(&self.state().wake_breaker).has_failed(machine_id)
    }
    fn wake_failed(&self, machine_id: &str) {
        lock(&self.state().wake_breaker).failure(machine_id);
    }
    fn wake_probe_due(&self, machine_id: &str) -> bool {
        lock(&self.state().wake_probe).due(machine_id)
    }
    fn wake_probe_begin(&self, machine_id: &str) {
        lock(&self.state().wake_probe).begin(machine_id);
    }
    fn wake_probe_settle(&self, machine_id: &str) {
        lock(&self.state().wake_probe).settle(machine_id);
    }
    fn wake_probe_next_at(&self, machine_id: &str) -> Option<i64> {
        lock(&self.state().wake_probe).next_at(machine_id).map(|at| at as i64)
    }
    fn publish_blocked(&self, machine_id: &str, project_id: &str, now_ms: i64) -> bool {
        lock(&self.state().publish_blocks).is_blocked(machine_id, project_id, now_ms)
    }
    fn set_node_waking(&self, task_id: &str, note: Option<Value>) {
        let note: Option<NodeWaking> = note.and_then(|n| serde_json::from_value(n).ok());
        self.signal().set_node_waking(task_id, note);
    }
    fn set_cloud_pace_hold(&self, task_id: &str, reason: Option<String>) {
        self.signal().set_cloud_pace_hold(task_id, reason.as_deref());
    }
    fn set_cloud_refusal_hold(&self, task_id: &str, hold: Option<Value>) {
        let hold: Option<CloudRefusal> = hold.and_then(|h| serde_json::from_value(h).ok());
        self.signal().set_cloud_refusal(task_id, hold);
    }
}
