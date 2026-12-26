//! Parity operations of the `checks` modules. Every fake here answers from the
//! arguments of the operation and records what was asked of it.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use indexmap::IndexMap;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::server_jobs::{EndedJob, JobOwner, ServerJob};

use crate::checks::consumption_tree::{QueuedCardRow, QueuedCommand};
use crate::checks::consumption_tree_service::{ConsumptionTreeDeps, ConsumptionTreeService, TreeRow, TreeTable};
use crate::checks::session_attribution::*;
use crate::checks::session_consumption::*;
use crate::checks::shared_session_defaults::SessionDefaults;
use crate::checks::topics_check::*;
use crate::checks::topics_check_cures::*;
use crate::checks::topics_check_daily::*;
use crate::checks::topics_check_perf::*;
use crate::checks::*;
use crate::ports::*;

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}
fn os(v: &Value) -> Option<&str> {
    v.as_str()
}
fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(s).collect()).unwrap_or_default()
}
fn parse<T: DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(v.clone()).map_err(|e| e.to_string())
}
fn out<T: Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}
fn open(v: &Value) -> Result<Connection, String> {
    Connection::open(s(v)).map_err(|e| e.to_string())
}

/// One fake for every port: the answers are fields of `args`.
struct Fake {
    args: Value,
    log: Mutex<Vec<Value>>,
}

impl Fake {
    fn new(args: &Value) -> Self {
        Fake { args: args.clone(), log: Mutex::new(Vec::new()) }
    }
    fn say(&self, entry: Value) {
        if let Ok(mut log) = self.log.lock() {
            log.push(entry);
        }
    }
    fn calls(&self) -> Value {
        Value::Array(self.log.lock().map(|l| l.clone()).unwrap_or_default())
    }
    fn flag(&self, key: &str) -> bool {
        self.args[key].as_bool().unwrap_or(false)
    }
}

impl ParkableTracker for Fake {
    fn claude_session_id(&self, key: &str) -> Result<Option<String>, String> {
        if self.flag("fail") {
            return Err("broken".into());
        }
        Ok(os(&self.args["sessions"][key]).map(str::to_string))
    }
    fn note_dormant(&self, id: &str) -> Result<(), String> {
        self.say(json!(id));
        Ok(())
    }
}

impl FreeModeHost for Fake {
    fn permission_mode_asks(&self, level: &str) -> bool {
        self.args["asks"][level].as_bool().unwrap_or(false)
    }
    fn has_permission_policies(&self) -> bool {
        false
    }
    fn topic_by_session_key(&self, _key: &str) -> Option<Value> {
        self.args["topic"].is_object().then(|| self.args["topic"].clone())
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        self.say(json!(["save", topic]));
        Ok(())
    }
    fn broadcast(&self, frame: Value) {
        self.say(json!(["broadcast", frame]));
    }
}

impl DefaultsHost for Fake {
    fn effort_tiers(&self) -> Vec<String> {
        strings(&self.args["effortTiers"])
    }
    fn subagent_models(&self) -> Vec<String> {
        strings(&self.args["subagentModels"])
    }
    fn task_subagent_model(&self) -> Option<String> {
        os(&self.args["taskSubagentModel"]).map(str::to_string)
    }
    fn write_project_defaults(&self, id: &str, d: &SessionDefaults) -> Result<(), String> {
        self.say(json!([id, d]));
        Ok(())
    }
}

impl SessionControlHost for Fake {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.args["topics"].as_array()?.iter().find(|t| t["id"] == id).cloned()
    }
    fn count_topics(&self) -> i64 {
        self.args["topics"].as_array().map_or(0, |a| a.len() as i64)
    }
    fn child_policy_pin(&self, _parent_policy: Option<&str>, _parent_project: Option<&str>, _child_project: Option<&str>) -> Option<&'static str> {
        None
    }
    fn live_topics(&self) -> Vec<Value> {
        self.args["topics"].as_array().map(|a| a.iter().filter(|t| t["archived"] != true).cloned().collect()).unwrap_or_default()
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        self.say(json!(["save", topic]));
        Ok(())
    }
    fn slugify(&self, name: &str) -> String {
        name.to_lowercase().replace(' ', "-")
    }
    fn broadcast(&self, frame: Value) {
        self.say(json!(["broadcast", frame]));
    }
    fn new_id(&self) -> String {
        s(&self.args["newId"])
    }
    fn now_iso(&self) -> String {
        s(&self.args["nowIso"])
    }
}

struct Orchestrator<'a>(&'a Fake);

impl OrchestratorHost for Orchestrator<'_> {
    fn topic_by_id(&self, db: &Connection, id: &str) -> Option<Value> {
        let r = util::row(db, "SELECT id, session_key AS sessionKey, project_path AS projectPath, worktree_id AS worktreeId, parent_id AS parentId, provider FROM topics WHERE id = ?", [id]).ok()??;
        Some(Value::Object(r.as_object()?.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), v.clone())).collect()))
    }
    fn save_topic(&self, db: &Connection, t: &Value) -> Result<(), String> {
        let get = |k: &str| t[k].as_str();
        db.execute(
            "INSERT INTO topics (id, session_key, project_path, worktree_id, parent_id, provider, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'x', 'x', 'x', 'x') ON CONFLICT(id) DO UPDATE SET provider = excluded.provider",
            [get("id"), get("sessionKey"), get("projectPath"), get("worktreeId"), get("parentId"), get("provider")],
        )
        .map(drop)
        .map_err(|e| e.to_string())
    }
    fn create_topic(&self) -> Result<Value, String> {
        Ok(self.0.args["factory"].clone())
    }
    fn now_iso(&self) -> String {
        s(&self.0.args["nowIso"])
    }
}

struct Deps<'a> {
    args: &'a Value,
    now: RefCell<i64>,
}

impl Deps<'_> {
    fn list<T: DeserializeOwned>(&self, key: &str) -> Vec<T> {
        parse(&self.args[key]).unwrap_or_default()
    }
}

impl ConsumptionDeps for Deps<'_> {
    fn now(&self) -> i64 {
        *self.now.borrow()
    }
    fn table(&self) -> Option<ConsumptionTable> {
        parse(&self.args["table"]).ok()
    }
    fn responsible_of(&self, pid: i64) -> Option<i64> {
        self.args["responsible"][pid.to_string()].as_i64()
    }
    fn subagents(&self) -> Vec<SubagentLink> {
        self.list("subagents")
    }
    fn server_jobs(&self) -> Vec<ServerJob> {
        self.args["jobs"].as_array().into_iter().flatten().map(|j| ServerJob { pid: j["pid"].as_i64().unwrap_or(0), owner: owner(&j["owner"]) }).collect()
    }
    fn card_by_id(&self, id: &str) -> Option<ConsumptionTask> {
        parse(&self.args["cards"][id]).ok()
    }
    fn tasks(&self) -> Vec<ConsumptionTask> {
        self.list("tasks")
    }
    fn terminals(&self) -> Vec<TerminalOwner> {
        self.list("terminals")
    }
    fn cli_pids(&self) -> Vec<OwnedPid> {
        self.list("cliPids")
    }
    fn native_commands(&self) -> Vec<OwnedPid> {
        self.list("nativeCommands")
    }
    fn script_owners(&self) -> Vec<OwnedPid> {
        self.list("scriptOwners")
    }
    fn unowned_scripts(&self) -> Vec<i64> {
        self.list("unownedScripts")
    }
    fn usage_of(&self, key: &str) -> Option<UsageReading> {
        let mut u: UsageReading = parse(&self.args["usage"][key]).ok()?;
        // The counter may grow between reads.
        let grown = self.args["growth"].as_f64().unwrap_or(0.0) * (self.now() as f64 - self.args["now"].as_f64().unwrap_or(0.0)) / 1000.0;
        u.output_tokens += grown;
        Some(u)
    }
    fn turn_started_at(&self, key: &str) -> Option<i64> {
        self.args["turnStarted"][key].as_i64()
    }
    fn topics_by_session_key(&self, keys: &[String]) -> IndexMap<String, ConsumptionTopic> {
        keys.iter().filter_map(|k| Some((k.clone(), parse(&self.args["topics"][k]).ok()?))).collect()
    }
    fn project_name(&self, board: Option<&str>, path: Option<&str>) -> Option<String> {
        match board {
            Some(b) => os(&self.args["boardNames"][b]).map(str::to_string),
            None => path.and_then(|p| p.rsplit('/').next()).map(str::to_string),
        }
    }
    fn remote_machine_name(&self, id: Option<&str>) -> Option<String> {
        id.filter(|i| !i.is_empty()).map(|i| format!("machine {i}"))
    }
    fn topic_session_key(&self, id: &str) -> String {
        format!("topic:{}", id.chars().take(8).collect::<String>())
    }
    fn project_id_for_path(&self, path: &str) -> String {
        format!("board:{}", path.rsplit('/').next().unwrap_or(path))
    }
}

impl HookScriptHost for Fake {
    fn claude_worktree_hooks(&self) -> String {
        s(&self.args["worktreeHooks"])
    }
    fn write_file_atomic(&self, path: &Path, content: &str, mode: u32) -> Result<(), String> {
        std::fs::write(path, content).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

impl PromptHost for Fake {
    fn env(&self, name: &str) -> Option<String> {
        os(&self.args["env"][name]).map(str::to_string)
    }
    fn home_dir(&self) -> PathBuf {
        PathBuf::from(s(&self.args["home"]))
    }
    fn warn_deprecated_env(&self, old: &str, _new: &str) {
        self.say(json!(old));
    }
    fn setting_claude_effort(&self) -> Option<String> {
        os(&self.args["claudeSetting"]).map(str::to_string)
    }
    fn setting_codex_effort(&self) -> Option<String> {
        os(&self.args["codexSetting"]).map(str::to_string)
    }
    fn effort_tiers(&self) -> Vec<String> {
        strings(&self.args["effortTiers"])
    }
    fn codex_efforts(&self) -> Vec<String> {
        strings(&self.args["codexEfforts"])
    }
    fn muse_efforts(&self) -> Vec<String> {
        strings(&self.args["museEfforts"])
    }
    fn bind_loopback_note(&self) -> String {
        s(&self.args["bindNote"])
    }
    fn run_script_bind_note(&self, how: &str) -> String {
        s(&self.args["scriptNotes"][how])
    }
    fn delegation_policy(&self) -> String {
        s(&self.args["delegationPolicy"])
    }
    fn has_command_shell(&self, platform: &str) -> bool {
        platform != "win32"
    }
}

impl ProofRunner for Fake {
    fn run_bounded(&self, argv: &[String], _timeout_ms: i64) -> ProofRun {
        let r = &self.args["proofs"][argv.last().map(String::as_str).unwrap_or("")];
        ProofRun { code: r["code"].as_i64().unwrap_or(0), timed_out: r["timedOut"] == true, missing: r["missing"] == true }
    }
}

fn constants(v: &Value) -> BoardConstants {
    BoardConstants {
        node_unreachable_error: s(&v["nodeUnreachableError"]),
        waiting_memory_reason: s(&v["waitingMemoryReason"]),
        plan_spent_note: s(&v["planSpentNote"]),
        empty_run_pin_ms: v["emptyRunPinMs"].as_i64().unwrap_or(0),
    }
}

fn enters(args: &Value, content: &str, status: &str) -> bool {
    args["enters"].as_array().is_some_and(|a| a.iter().any(|p| p[0] == content && p[1] == status))
}

impl CheckHost for Fake {
    fn board(&self) -> BoardConstants {
        constants(&self.args["board"])
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        enters(&self.args, content, status)
    }
    fn owner_names(&self) -> Vec<String> {
        strings(&self.args["ownerNames"])
    }
    fn wait_on_person(&self, row: &Value, _owners: &[String]) -> Option<String> {
        os(&self.args["waits"][s(&row["id"])]).map(str::to_string)
    }
    fn agent_is_working(&self, state: Option<&str>) -> bool {
        state.is_some_and(|state| strings(&self.args["workingStates"]).iter().any(|s| s == state))
    }
    fn asks_only_approval(&self, text: &str) -> bool {
        strings(&self.args["approvalOnly"]).iter().any(|a| a == text)
    }
    fn agent_asks_in_thread(&self, comments: &[Value]) -> bool {
        let asking = strings(&self.args["askingComments"]);
        comments.iter().any(|c| asking.iter().any(|a| Some(a.as_str()) == os(&c["content"])))
    }
    fn queue_reasons(&self, _db: &Connection, rows: &[Value], _now: &str) -> Result<BoardBatch, String> {
        let mut batch = BoardBatch::default();
        for row in rows {
            let id = s(&row["id"]);
            let r = &self.args["reasons"][&id];
            if r.is_object() {
                batch.reasons.insert(id, QueueReason { kind: s(&r["kind"]), tone: s(&r["tone"]) });
            }
        }
        for (id, status) in self.args["parentStatus"].as_object().into_iter().flatten() {
            batch.parent_status.insert(id.clone(), s(status));
        }
        Ok(batch)
    }
    fn local_hostname(&self) -> String {
        s(&self.args["localHost"])
    }
    fn paused_board_notes(&self, _db: &Connection, _at: i64) -> Vec<String> {
        strings(&self.args["pausedNotes"])
    }
    fn ping(&self, url: &str) -> Result<(), String> {
        self.say(json!(["ping", url]));
        Ok(())
    }
}

/// The task service of the cures: an in-memory map that records every call.
struct Cured<'a> {
    fake: &'a Fake,
    tasks: Mutex<HashMap<String, Value>>,
}

impl Cured<'_> {
    fn new(fake: &Fake) -> Cured<'_> {
        let tasks = fake.args["tasks"].as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default();
        Cured { fake, tasks: Mutex::new(tasks) }
    }
    fn find(&self, id: &str) -> Option<Value> {
        self.tasks.lock().ok()?.get(id).cloned()
    }
}

impl CureHost for Cured<'_> {
    fn now(&self) -> i64 {
        self.fake.args["now"].as_i64().unwrap_or(0)
    }
    fn board(&self) -> BoardConstants {
        constants(&self.fake.args["board"])
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        enters(&self.fake.args, content, status)
    }
    fn is_agent_working(&self, state: Option<&str>) -> bool {
        state.is_some_and(|x| strings(&self.fake.args["workingStates"]).iter().any(|w| w == x))
    }
    fn parked_stopped(&self) -> String {
        s(&self.fake.args["parkedStopped"])
    }
    fn get(&self, id: &str) -> Option<Value> {
        self.find(id)
    }
    fn update(&self, input: Value) -> Result<Value, String> {
        self.fake.say(json!(["update", input]));
        let id = s(&input["taskId"]);
        let mut task = self.find(&id).ok_or("gone")?;
        if let (Some(t), Some(patch)) = (task.as_object_mut(), input["patch"].as_object()) {
            t.extend(patch.clone());
        }
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.insert(id, task.clone());
        }
        Ok(task)
    }
    fn release(&self, input: Value) -> Result<Value, String> {
        self.fake.say(json!(["release", input]));
        self.find(&s(&input["taskId"])).ok_or_else(|| "gone".into())
    }
    fn create(&self, input: Value) -> Result<Value, String> {
        self.fake.say(json!(["create", input]));
        Ok(json!({ "id": "new-card" }))
    }
    fn add_comment(&self, input: Value) -> Result<(), String> {
        self.fake.say(json!(["comment", input]));
        Ok(())
    }
    fn close_node_run(&self, id: &str) -> Result<(), String> {
        self.fake.say(json!(["closeRun", id]));
        Ok(())
    }
    fn gate_automation_card(&self, _input: Value) -> Result<Option<Value>, String> {
        Ok(os(&self.fake.args["merged"]).map(|id| json!({ "id": id })))
    }
    fn reassign(&self, task: &Value) -> bool {
        self.fake.say(json!(["reassign", task["id"]]));
        true
    }
    fn emit_task(&self, task: &Value) {
        self.fake.say(json!(["emit", task["id"]]));
    }
    fn breaker_failure(&self, machine: &str) {
        self.fake.say(json!(["failure", machine]));
    }
    fn breaker_is_open(&self, machine: &str) -> bool {
        strings(&self.fake.args["openBreakers"]).iter().any(|m| m == machine)
    }
    fn wake_fail_threshold(&self) -> u32 {
        self.fake.args["wakeFailThreshold"].as_u64().unwrap_or(0) as u32
    }
    fn resource_floor_active(&self) -> bool {
        self.fake.args["floorActive"] != false
    }
    fn run_silent_node_cure(&self, _sample: &Sample) -> Result<Vec<CureReport>, String> {
        parse(&self.fake.args["silentReports"]).or_else(|_| Ok(Vec::new()))
    }
}

impl DailyHost for Fake {
    fn now(&self) -> i64 {
        self.args["now"].as_i64().unwrap_or(0)
    }
    fn topics_check_setting(&self) -> Option<String> {
        os(&self.args["setting"]).map(str::to_string)
    }
    fn output_language(&self) -> Option<String> {
        os(&self.args["language"]).map(str::to_string)
    }
    fn zoned_hour_day(&self, _ms: i64) -> (u32, String) {
        (self.args["hour"].as_u64().unwrap_or(0) as u32, s(&self.args["day"]))
    }
    fn provider(&self) -> Option<String> {
        os(&self.args["provider"]).map(str::to_string)
    }
    fn complete(&self, prompt: &str, model: Option<&str>, _timeout: i64) -> Result<String, String> {
        self.say(json!(["ask", prompt, model]));
        match os(&self.args["answer"]) {
            Some(a) => Ok(a.to_string()),
            None => Err(s(&self.args["askError"])),
        }
    }
    fn topics_home(&self) -> PathBuf {
        PathBuf::from(s(&self.args["home"]))
    }
    fn github_get(&self, path: &str) -> Result<String, String> {
        os(&self.args["github"][path]).map(str::to_string).ok_or_else(|| "github 404".into())
    }
}

struct Cards<'a>(&'a Fake);

impl DailyCards for Cards<'_> {
    fn open_daily(&self, _inv: &InvestigationSettings, title: &str, body: &str) -> Result<Opened, String> {
        self.0.say(json!(["daily", title, body]));
        Ok(Opened { outcome: "capped", card_id: None })
    }
    fn open_perf(&self, _inv: &InvestigationSettings, f: &PerfCard) -> Result<Opened, String> {
        self.0.say(json!(["perf", f.key, f.title, f.body]));
        Ok(Opened { outcome: "opened", card_id: Some("c1".into()) })
    }
}

fn run(op: &str, a: &Value) -> Result<Value, String> {
    let fake = Fake::new(a);
    Ok(match op {
        "browser_ws" => match shared_browser_ws_messages::parse_browser_ws_message(&a["value"]) {
            Ok(data) => json!({ "ok": true, "data": data }),
            Err(error) => json!({ "ok": false, "error": error }),
        },
        "exit_reason" => json!({
            "encoded": shared_terminal_messages::encode_exit_reason(&s(&a["word"]), a["code"].as_f64()),
            "decoded": shared_terminal_messages::decode_exit_reason(os(&a["reason"])),
        }),
        "resolve_defaults" => {
            let layers: Vec<Option<SessionDefaults>> = parse(&a["layers"])?;
            out(shared_session_defaults::resolve_session_defaults(&layers.iter().map(Option::as_ref).collect::<Vec<_>>()))?
        }
        "secret_path" => json!(topics_secret_path::is_topics_secret_path(&s(&a["path"]))),
        "hooks" => json!({
            "settings": topics_hooks::topics_hooks_settings(&s(&a["script"])),
            "worktree": topics_hooks::topics_worktree_hooks_settings(&s(&a["script"])),
            "merged": topics_hooks::merge_hooks(a.get("a").filter(|v| !v.is_null()), a.get("b").filter(|v| !v.is_null())),
        }),
        "hook_script" => {
            let home = PathBuf::from(s(&a["home"]));
            let written = topics_hook_script::write_hook_script(&topics_hook_script::hook_script_path(&home), topics_hook_script::POST_HOOK_SCRIPT, &fake)?;
            json!({
                "written": written,
                "paths": [topics_hook_script::hook_script_path(&home), topics_hook_script::worktree_hook_path(&home), topics_hook_script::delegation_hook_path(&home)],
                "session": topics_hook_script::session_worktree_hook_path(&home, &fake),
                "settings": topics_hook_script::claude_pane_settings(&home, &fake),
                "worktreeScript": topics_hook_script::WORKTREE_HOOK_SCRIPT,
            })
        }
        "system_prompt" => json!(topics_agent_prompt::topics_agent_system_prompt(
            &topics_agent_prompt::PromptFor {
                lang: &s(&a["lang"]),
                platform: &s(&a["platform"]),
                board_agent: a["boardAgent"] == true,
                headless: a["headless"] == true,
                delegate: a["delegate"] != false,
            },
            &fake
        )),
        "language" => json!([topics_agent_prompt::language_directive(&s(&a["lang"])), topics_agent_prompt::language_reminder(&s(&a["lang"]))]),
        "efforts" => {
            let topic = os(&a["override"]);
            let config = os(&a["configPath"]).map(PathBuf::from);
            json!({
                "claude": topics_agent_prompt::resolve_claude_effort(topic, &fake),
                "codex": topics_agent_prompt::resolve_codex_reasoning_effort(config.as_deref(), topic, &fake),
                "muse": topics_agent_prompt::resolve_muse_reasoning_effort(topic, &fake),
                "mcp": topics_agent_prompt::resolve_mcp_output_tokens(&fake),
            })
        }
        "topic_effort" => json!(topics_agent_prompt::topic_effort_for(&open(&a["db"])?, os(&a["id"]))),
        "free_mode" => {
            let level = os(&a["level"]);
            let free = session_free_mode::session_is_free(level, &fake);
            let change = session_free_mode::switch_session_to_free(&fake, "k", &s(&a["nowIso"]))?;
            json!({ "free": free, "change": change.map(|c| json!({ "topic": c.topic, "previous": c.previous, "changed": c.changed })), "calls": fake.calls() })
        }
        "park" => {
            session_parking::park_topic_session(Some(&fake), os(&a["key"]));
            fake.calls()
        }
        "rate" => {
            let mut tracker = session_rate::RateTracker::default();
            let mut seen = Vec::new();
            for e in a["events"].as_array().into_iter().flatten() {
                let key = s(&e[1]);
                let n = |i: usize| e[i].as_i64().unwrap_or(0);
                match e[0].as_str().unwrap_or("") {
                    "observe" => tracker.observe(&key, e[2].as_f64().unwrap_or(0.0), n(3)),
                    "rate" => seen.push(json!([tracker.rate(&key, n(2)), tracker.first_seen(&key), tracker.grew_within(&key, n(2), n(3))])),
                    _ => tracker.prune(n(2)),
                }
            }
            Value::Array(seen)
        }
        "attribution" => {
            let rows: Vec<AttrRow> = parse(&a["rows"])?;
            let roots: Vec<AttrRoot> = parse(&a["roots"])?;
            let heads: Vec<AttrHead> = parse(&a["heads"])?;
            let unowned: Vec<i64> = parse(&a["unowned"])?;
            let units: Vec<String> = parse(&a["units"])?;
            let responsible = |pid: i64| a["responsible"][pid.to_string()].as_i64();
            let r = attribute_processes(&AttributionInput { rows: &rows, roots: &roots, heads: &heads, unowned: &unowned, units: &units, responsible_of: &responsible });
            json!({
                "units": r.units.values().collect::<Vec<_>>(), "unattributed": r.unattributed, "billedKB": r.billed_kb, "scannedKB": r.scanned_kb,
                "programs": rows.iter().map(|x| program_of(&x.command)).collect::<Vec<_>>(),
            })
        }
        "jobs" => {
            let sessions: Vec<JobOwnerCandidate> = parse(&a["sessions"])?;
            let jobs: Vec<RemoteJob> = parse(&a["jobs"])?;
            let load: RemoteLoad = parse(&a["load"])?;
            let board = |p: &str| format!("board:{p}");
            let (by, unmatched) = attach_remote_jobs(&jobs, load, &job_owners(&sessions, &board));
            json!({ "bySession": by.iter().collect::<Vec<_>>(), "unmatched": unmatched })
        }
        "consumption" => {
            let deps = Deps { args: a, now: RefCell::new(a["now"].as_i64().unwrap_or(0)) };
            let service = SessionConsumptionService::default();
            let remote: Option<RemoteReport> = parse(&a["remote"]).ok();
            let mut answers = Vec::new();
            for at in a["reads"].as_array().into_iter().flatten() {
                *deps.now.borrow_mut() = at.as_i64().unwrap_or(0);
                answers.push(json!([service.read(&deps, remote.as_ref()), service.card_loads()]));
            }
            Value::Array(answers)
        }
        "consumption_tree" => {
            let service = ConsumptionTreeService::default();
            let tree = Tree { args: a, flat: SessionConsumptionService::default(), reads: Cell::new(0) };
            let asked = a["reads"].as_array().into_iter().flatten();
            out(asked.map(|session| service.read(&tree, session.as_str())).collect::<Vec<_>>())?
        }
        "wiring" => {
            let db = open(&a["db"])?;
            let keys = strings(&a["keys"]);
            json!({
                "turns": keys.iter().map(|k| session_consumption_wiring::turn_started_at(&db, k)).collect::<Vec<_>>(),
                "topics": session_consumption_wiring::topics_by_session_key(&db, &keys)
                    .iter()
                    .map(|(k, t)| json!([k, { "id": t.id, "name": t.name, "projectPath": t.project_path, "model": t.model }]))
                    .collect::<Vec<_>>(),
            })
        }
        "project_map" => {
            let db = open(&a["db"])?;
            out(session_project_map::resolve_session_projects(&db, &strings(&a["keys"])).iter().collect::<Vec<_>>())?
        }
        "defaults" => {
            let db = open(&a["db"])?;
            let project = session_defaults::project_session_defaults(&db, &s(&a["id"]));
            let app: SessionDefaults = parse(&a["app"])?;
            let patch = session_defaults::parse_session_defaults_patch(&a["body"], &strings(&a["providers"]), &fake);
            let written = match &patch {
                Ok(p) => Some(session_defaults::write_project_session_defaults(&db, &fake, &s(&a["id"]), p)?),
                Err(_) => None,
            };
            let choice: session_defaults::NewTopicChoice = parse(&a["choice"])?;
            json!({
                "project": project,
                "byPath": session_defaults::project_session_defaults_for_path(&db, os(&a["path"])),
                "view": session_defaults::session_defaults_view(project.clone(), app.clone()),
                "patch": match &patch { Ok(p) => json!({ "ok": true, "patch": p }), Err(e) => json!({ "ok": false, "error": e }) },
                "written": written,
                "writes": fake.calls(),
                "born": session_defaults::apply_session_defaults_to_new_topic(&choice, &app, &fake),
                "subagent": session_defaults::resolve_subagent_model_for(&db, &fake, os(&a["id"])),
            })
        }
        "switch_topic" => {
            let result = match session_control_core::switch_topic_core(&a["current"], &s(&a["ref"]), &fake) {
                session_control_core::SwitchTopicResult::Ok { to_topic_id } => json!({ "ok": true, "toTopicId": to_topic_id }),
                session_control_core::SwitchTopicResult::Err { code, message } => json!({ "ok": false, "code": code, "message": message }),
            };
            json!({ "result": result, "calls": fake.calls() })
        }
        "create_topic" => {
            let topic = session_control_core::create_topic_core(&a["current"], &s(&a["title"]), &fake)?;
            json!({ "topic": topic, "calls": fake.calls() })
        }
        "detached_topic" => {
            let topic = session_control_core::create_detached_topic(&parse(&a["opts"])?, &fake)?;
            json!({ "topic": topic, "calls": fake.calls() })
        }
        "orchestrator" => {
            use global_orchestrator_session as g;
            let db = open(&a["db"])?;
            let ensured = a["ensure"] == true;
            let result = ensured.then(|| match g::ensure_global_orchestrator_session(&db, &Orchestrator(&fake)) {
                Ok((topic, created)) => json!({ "topic": topic, "created": created }),
                Err(e) => json!({ "error": e.to_string() }),
            });
            let id = s(&a["topicId"]);
            let key = s(&a["sessionKey"]);
            json!({
                "ensure": result,
                "byId": g::session_by_topic_id(&db, &id),
                "byKey": g::session_by_session_key(&db, &key),
                "eligible": g::eligible_session_by_session_key(&db, &key),
                "flags": [g::is_global_orchestrator_topic(&db, &id), g::is_global_orchestrator_session(&db, &key), g::is_eligible_global_orchestrator_session(&db, &key)],
                "ids": g::list_global_orchestrator_topic_ids(&db),
                "presented": g::present_global_orchestrator_topic(&db, a["present"].clone()),
            })
        }
        "check_settings" => out(parse_settings(os(&a["raw"])))?,
        "move_target" => json!(move_target(&s(&a["content"]))),
        "sample" => {
            let db = open(&a["db"])?;
            let t = parse_settings(os(&a["setting"])).thresholds;
            let mut probe = 0;
            let sample = sample_topics(&db, a["now"].as_i64().unwrap_or(0), &t, &fake, Some(&mut probe))?;
            json!({ "sample": sample, "reasons": probe })
        }
        "voices" => {
            let samples: Vec<Sample> = parse(&a["samples"])?;
            let settings = parse_settings(os(&a["setting"]));
            let reports: Vec<CureReport> = parse(&a["reports"]).unwrap_or_default();
            let (state, age) = round_state(a["lastAt"].as_i64(), a["now"].as_i64().unwrap_or(0));
            json!({ "voices": voices(&samples, &settings), "state": { "state": state, "ageMin": age }, "cures": summarize_cures(&reports) })
        }
        "tick" => {
            let db = open(&a["db"])?;
            let now = a["now"].as_i64().unwrap_or(0);
            let settings = parse_settings(os(&a["setting"]));
            let reports: Vec<CureReport> = parse(&a["reports"]).unwrap_or_default();
            let mut cure = move |_: &Sample, _: &TopicsCheckSettings| Ok(reports.clone());
            let ticked = tick(&db, now, &settings, &fake, Some(&mut cure))?;
            let stored = util::rows(&db, "SELECT at, sample_json FROM topics_check_samples ORDER BY at", [])?;
            json!({ "voices": ticked, "current": current(&db, now, &settings, &fake)?, "stored": stored, "calls": fake.calls() })
        }
        "cures" => {
            let db = open(&a["db"])?;
            let cured = Cured::new(&fake);
            let settings = parse_settings(os(&a["setting"]));
            let mut cures = Cures::default();
            let mut rounds = Vec::new();
            for sample in a["samples"].as_array().into_iter().flatten() {
                rounds.push(out(cures.run(&db, &cured, &parse(sample)?, &settings.thresholds, &settings.investigation)?)?);
            }
            let inv = &settings.investigation;
            let daily = open_daily(&db, &cured, inv, "title", "body")?;
            let perf = open_perf(&db, &cured, inv, &PerfCard { key: "lag:x", title: "t", body: "b" })?;
            let shape = |o: Opened| json!({ "outcome": o.outcome, "cardId": o.card_id });
            json!({ "rounds": rounds, "daily": shape(daily), "perf": shape(perf), "calls": fake.calls() })
        }
        "floor" => json!(resource_floor_active(&FloorReading {
            disk_gb: a["disk"].as_f64(),
            mem_gb: a["mem"].as_f64(),
            disk_floor_gb: a["floor"].as_f64().unwrap_or(0.0),
            runtime: &s(&a["runtime"]),
            mem_floor_cli_gb: a["cli"].as_f64().unwrap_or(0.0),
            mem_floor_native_gb: a["native"].as_f64().unwrap_or(0.0),
        })),
        "daily_settings" => out(parse_daily_settings(os(&a["raw"])))?,
        "signature" => json!(error_signature(&s(&a["category"]), &s(&a["title"]), os(&a["detail"]))),
        "verdict" => json!(parse_verdict(&s(&a["answer"])).map(|(color, line)| json!({ "color": color, "line": line }))),
        "daily_reads" => {
            let db = open(&a["db"])?;
            json!({
                "errors": new_error_signatures(&db, a["now"].as_i64().unwrap_or(0))?,
                "jobs": jobs_without_proof(&db, &strings(&a["proofNames"]))?,
                "latest": read_latest_verdict(&db)?,
            })
        }
        "run_daily" => {
            let db = open(&a["db"])?;
            let cards = Cards(&fake);
            let verdict = run_daily(&db, &fake, (a["cards"] == true).then_some(&cards as &dyn DailyCards))?;
            json!({ "verdict": verdict, "stored": read_latest_verdict(&db)?, "calls": fake.calls() })
        }
        "perf" => {
            let input = PerfInput { server_log: s(&a["serverLog"]), memory_log: s(&a["memoryLog"]), now: a["now"].as_i64().unwrap_or(0) };
            out(perf_findings(&input, &PERF_THRESHOLDS))?
        }
        "profile_key" => json!(profile_key(&s(&a["profile"]))),
        "log_tail" => json!(read_log_tail(Path::new(&s(&a["path"])), a["now"].as_i64().unwrap_or(0), 24 * 3_600_000)),
        "ci" => out(ci_abstentions(&s(&a["repo"]), &|path| fake.github_get(path)))?,
        _ => return Err(format!("unknown operation {op}")),
    })
}

fn owner(o: &Value) -> JobOwner {
    match o["kind"].as_str() {
        Some("chat") => JobOwner::Chat { session_key: s(&o["sessionKey"]) },
        Some("card") => JobOwner::Card { task_id: s(&o["taskId"]) },
        _ => JobOwner::Automation { name: s(&o["name"]) },
    }
}

/// The consumption tree on tables and sources given as arguments.
struct Tree<'a> {
    args: &'a Value,
    flat: SessionConsumptionService,
    reads: Cell<usize>,
}

impl ConsumptionTreeDeps for Tree<'_> {
    fn table(&self) -> Option<TreeTable> {
        let tables = self.args["tables"].as_array()?;
        let t = tables.get(self.reads.replace(self.reads.get() + 1).min(tables.len().checked_sub(1)?))?;
        let number = |v: &Value| v.as_f64().unwrap_or(0.0);
        let id = |v: &Value| v.as_i64().unwrap_or(0);
        Some(TreeTable {
            at: id(&t["at"]),
            rows: t["rows"]
                .as_array()?
                .iter()
                .map(|r| TreeRow { pid: id(&r["pid"]), ppid: id(&r["ppid"]), mem_kb: number(&r["memKB"]), cpu_seconds: number(&r["cpuSeconds"]), command: s(&r["command"]) })
                .collect(),
            ticks: t["ticks"]["busy"].as_f64().zip(t["ticks"]["total"].as_f64()),
            child_seconds: t["childSeconds"].as_array().map(|c| c.iter().map(|p| (id(&p[0]), number(&p[1]))).collect()),
            roots: parse(&t["roots"]).unwrap_or_default(),
            cores: number(&t["cores"]),
        })
    }
    fn compute(&self, table: &ConsumptionTable, ran_keys: &[String]) -> ConsumptionReading {
        let deps = Deps { args: self.args, now: RefCell::new(self.args["now"].as_i64().unwrap_or(0)) };
        self.flat.compute(&deps, Some(table), ran_keys)
    }
    fn memory_used_mb(&self) -> Option<f64> {
        self.args["memoryMB"].as_f64()
    }
    fn started_at(&self, pid: i64) -> Option<i64> {
        self.args["startedAt"][pid.to_string()].as_i64()
    }
    fn responsible_of(&self, pid: i64) -> Option<i64> {
        self.args["responsible"][pid.to_string()].as_i64()
    }
    fn quota(&self) -> HashMap<String, f64> {
        parse(&self.args["quota"]).unwrap_or_default()
    }
    fn queued_commands(&self) -> Vec<QueuedCommand> {
        let list = self.args["queuedCommands"].as_array().into_iter().flatten();
        list.map(|q| QueuedCommand { pid: q["pid"].as_i64().unwrap_or(0), position: q["position"].as_u64().unwrap_or(0) as usize }).collect()
    }
    fn queued_cards(&self) -> Vec<QueuedCardRow> {
        let list = self.args["queuedCards"].as_array().into_iter().flatten();
        list.map(|c| QueuedCardRow {
            id: s(&c["id"]),
            title: s(&c["title"]),
            project: os(&c["project"]).map(str::to_string),
            board_id: s(&c["boardId"]),
            position: c["position"].as_u64().unwrap_or(0) as usize,
            code: if c["code"] == "memory" { "memory" } else { "node" },
        })
        .collect()
    }
    fn is_cloud(&self, machine: &str) -> bool {
        self.args["cloud"].as_array().is_some_and(|c| c.iter().any(|m| m == machine))
    }
    fn ended_jobs(&self) -> Vec<EndedJob> {
        let id = |v: &Value| v.as_i64().unwrap_or(0);
        let list = self.args["ended"].as_array().into_iter().flatten();
        list.map(|e| EndedJob { pid: id(&e["pid"]), owner: owner(&e["owner"]), reaper: id(&e["reaper"]), cpu_seconds: e["cpuSeconds"].as_f64(), started_at: id(&e["startedAt"]), at: id(&e["at"]) }).collect()
    }
    fn project_of_pid(&self, pid: i64) -> Option<String> {
        os(&self.args["projectOf"][pid.to_string()]).map(str::to_string)
    }
    fn supervised_pids(&self) -> HashSet<i64> {
        parse(&self.args["supervised"]).unwrap_or_default()
    }
}

const OPS: &[&str] = &[
    "browser_ws", "exit_reason", "resolve_defaults", "secret_path", "hooks", "hook_script", "system_prompt", "language", "efforts",
    "topic_effort", "free_mode", "park", "rate", "attribution", "jobs", "consumption", "consumption_tree", "wiring", "project_map", "defaults",
    "switch_topic", "create_topic", "detached_topic", "orchestrator", "check_settings", "move_target", "sample", "voices", "tick",
    "cures", "floor", "daily_settings", "signature", "verdict", "daily_reads", "run_daily", "perf", "profile_key", "log_tail", "ci",
];

/// `None`: not an operation of this group.
pub fn dispatch(op: &str, args: &Value) -> Option<Result<Value, String>> {
    OPS.contains(&op).then(|| run(op, args))
}
