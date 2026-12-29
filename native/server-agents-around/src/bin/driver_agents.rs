//! Drives the agents area from the parity test: one `{"op":..,"a":{..}}` per
//! line on stdin, one JSON answer per line on stdout. It listens on nothing.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use base64::Engine;
use serde_json::{json, Value};
use topics_server_agents_around::agents::*;
use topics_server_agents_around::ports::*;

struct Rows(usize);
impl SubagentRows for Rows {
    fn count_local_children_born_since(&self, _: &str, _: &str) -> usize {
        self.0
    }
}

/// UTC wall clock: the test runs both sides in UTC.
struct Utc;
impl WallClock for Utc {
    fn next_wall_clock_after(&self, after_ms: f64, minutes: u32) -> f64 {
        let day = 86_400_000.0;
        let today = (after_ms / day).floor() * day + f64::from(minutes) * 60_000.0;
        if today > after_ms { today } else { today + day }
    }
}

struct Settings(Option<String>, Option<String>);
impl Reasoning for Settings {
    fn output_language(&self) -> Option<String> {
        self.0.clone()
    }
    fn ui_state(&self, _: &str) -> Option<String> {
        self.1.clone()
    }
}

/// Real git, with the small helpers of `branch-on-origin.ts` as a stand-in.
struct Git;
impl BundleGit for Git {
    fn run(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> GitOutput {
        let out = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
            .args(args)
            .current_dir(cwd)
            .envs(env.iter().copied())
            .output();
        match out {
            Ok(o) => GitOutput {
                code: o.status.code().unwrap_or(1),
                stdout: String::from_utf8_lossy(&o.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&o.stderr).into_owned(),
            },
            Err(e) => GitOutput { code: 127, stdout: String::new(), stderr: e.to_string() },
        }
    }
    fn is_own_git_root(&self, path: &str) -> bool {
        Path::new(path).join(".git").exists()
    }
    fn is_plain_branch_name(&self, name: &str) -> bool {
        !name.is_empty()
            && !name.starts_with(['-', '/'])
            && !name.contains("..")
            && name.chars().all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c))
    }
    fn carried_ref(&self, branch: &str) -> String {
        format!("refs/topics/carried/{branch}")
    }
    fn bundle_branch(&self, repo: &str, branch: &str, _: u32) -> Option<Vec<u8>> {
        let out = Command::new("git").args(["bundle", "create", "-", branch]).current_dir(repo).output().ok()?;
        out.status.success().then_some(out.stdout)
    }
}

struct State {
    clock: Arc<AtomicU64>,
    beat: Arc<AtomicU64>,
    hooks: hook_order::HookOrder,
    bash: background_bash_record::BashRecords,
    births: subagent_births::ChildBirths,
    tracker: delegation_policy::DelegationTracker,
    breakers: wake_breaker::NodeBreakers,
    folder: ndjson_lines::LineFolder,
}

impl State {
    fn new() -> Self {
        let clock = Arc::new(AtomicU64::new(0));
        let beat = Arc::new(AtomicU64::new(0));
        let c = clock.clone();
        Self {
            clock,
            beat,
            hooks: Default::default(),
            bash: Default::default(),
            births: Default::default(),
            tracker: delegation_policy::DelegationTracker::new(delegation_policy::DELEGATION_NUDGE, None),
            breakers: wake_breaker::NodeBreakers::new(Arc::new(move || c.load(Ordering::SeqCst) as f64)),
            folder: ndjson_lines::LineFolder::new(0),
        }
    }
}

fn s(v: &Value) -> Option<&str> {
    v.as_str()
}
fn st(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn f(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}
fn path(v: &Value) -> PathBuf {
    PathBuf::from(st(v))
}
fn bytes(v: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(st(v)).unwrap_or_default()
}

fn call(state: &mut State, op: &str, a: &Value) -> Value {
    use subagent_exit::ReportLanguage;
    match op {
        "launch" => {
            let parent = &a["parent"];
            let profiles = a["profiles"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|p| {
                    let name = st(&p["name"]).to_string();
                    let profile = subagent_launch::AgentProfile {
                        name: name.clone(),
                        model: s(&p["model"]).map(Into::into),
                        effort: s(&p["effort"]).map(Into::into),
                        source: st(&p["source"]).into(),
                    };
                    (name, profile)
                })
                .collect();
            let input = subagent_launch::LaunchInput {
                prompt: s(&a["prompt"]),
                call_model: a["call"].get("model"),
                call_agent_type: a["call"].get("agentType"),
                call_effort: a["call"].get("effort"),
                profiles,
                parent_model: s(&parent["model"]),
                parent_effort: s(&parent["effort"]),
                belongs_to_task: parent["belongsToTask"] == json!(true),
                task_subagent_model: s(&a["taskSubagentModel"]),
            };
            match subagent_launch::resolve_subagent_launch(&input, st(&a["newestSonnet"])) {
                Ok(l) => json!({"ok": true, "launch": l}),
                Err(e) => json!({"ok": false, "error": e}),
            }
        }
        "launch_helpers" => json!([
            subagent_launch::is_taste_work(s(&a["text"]), false),
            subagent_launch::is_taste_work(s(&a["text"]), true),
            subagent_launch::is_claude_model(s(&a["text"])),
            subagent_launch::is_mechanical_agent_type(s(&a["text"])),
            subagent_launch::with_direct_work_preamble("p", s(&a["text"])),
        ]),
        "policy" => json!([
            delegation_policy::delegation_policy(),
            delegation_policy::delegation_hook_script(delegation_policy::DELEGATION_NUDGE),
        ]),
        "observe" => {
            let names: Vec<&str> = a["tools"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            let text = state.tracker.observe(&names, a["context"].as_u64().unwrap_or(0));
            json!([text, state.tracker.state()])
        }
        "hook_time" => json!(hook_order::hook_event_time(&a["firedAt"], f(&a["arrivedAt"]))),
        "hook_key" => json!(hook_order::hook_dedup_key(st(&a["sid"]), st(&a["event"]), s(&a["id"]))),
        "hook_admit" => json!(state.hooks.admit(st(&a["sid"]), st(&a["event"]), s(&a["id"]), f(&a["at"])).as_str()),
        "hook_opened" => json!(state.hooks.opened(st(&a["sid"]), f(&a["at"]))),
        "bash_note" => {
            state.bash.note(st(&a["sid"]), s(&a["tool"]), &a["input"], f(&a["now"]), s(&a["id"]));
            Value::Null
        }
        "bash_end" => {
            state.bash.end(st(&a["sid"]), s(&a["tool"]), &a["input"], s(&a["id"]), f(&a["now"]));
            Value::Null
        }
        "bash_forget" => {
            state.bash.forget(st(&a["sid"]));
            Value::Null
        }
        "bash_read" => json!([state.bash.background_for(st(&a["sid"])), state.bash.foreground_for(st(&a["sid"]))]),
        "births_admit" => {
            let r = &a["room"];
            let room = r.is_object().then(|| subagent_births::ChildRoom {
                admit: r["admit"] == json!(true),
                reason: st(&r["reason"]).into(),
                memory_unknown: r["memoryUnknown"] == json!(true),
                need_gb: r["needGB"].as_f64(),
                free_gb: r["freeGB"].as_f64(),
            });
            let rows = Rows(a["written"].as_u64().unwrap_or(0) as usize);
            json!(state.births.admit(&rows, st(&a["parent"]), a["live"].as_u64().unwrap_or(0) as usize, room.as_ref(), f(&a["now"])))
        }
        "seed" => {
            let screen = st(&a["screen"]);
            let prompt = st(&a["prompt"]);
            json!([
                subagent_seed::strip_for_echo(screen),
                subagent_seed::composer_holds_prompt(screen, prompt),
                subagent_seed::prompt_as_paste(prompt),
                subagent_seed::trust_dialog_showing(screen),
                subagent_seed::trust_cursor_on_yes(screen),
                subagent_seed::trust_dialog_step(screen).as_str(),
            ])
        }
        "wake" => {
            let entries: Vec<_> = a["entries"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|e| wake_window::WakeEntry { at: f(&e["at"]), urgent: e["urgent"] == json!(true) })
                .collect();
            let w = wake_window::WakeWindows { urgent_ms: f(&a["w"]["urgentMs"]), quiet_ms: f(&a["w"]["quietMs"]), max_ms: f(&a["w"]["maxMs"]) };
            json!(wake_window::wake_deadline(&entries, &w))
        }
        "thinking" => json!(thinking_generation::thinking_generation_of(st(&a["model"])).as_str()),
        "rank" => json!(agent_guard_rank::claude_mode_loosens(st(&a["was"]), st(&a["now"]))),
        "dead" => json!([dead_run_note::should_announce_resume(s(&a["status"])), dead_run_note::DEAD_SESSION_NOTE]),
        "engine" => {
            let settings = agent_engine_settings::read_agent_engine_settings(&path(&a["path"]));
            json!([settings, agent_engine_settings::compact_at_tokens_for(s(&a["agent"]), &settings)])
        }
        "tools_read" => json!(agent_tools_settings::read_agent_tools_settings(&path(&a["dir"]))),
        "tools_write" => {
            let out = agent_tools_settings::write_agent_tools_settings(&path(&a["dir"]), &a["next"]);
            json!(out.ok())
        }
        "tools_filter" => {
            let out = agent_tools_settings::write_agent_tool_filter(&path(&a["dir"]), st(&a["agent"]), &a["filter"]);
            json!(out.ok())
        }
        "exit" => {
            let language = ReportLanguage::from_code(st(&a["language"]));
            json!([
                subagent_exit::format_sub_agent_exit_message(&a["info"], language),
                subagent_exit::sub_agent_result_of(&a["info"]),
            ])
        }
        "lessons" => json!(kickoff_lessons::lessons_block(&path(&a["dir"]))),
        "nudge" => {
            let c = &a["claim"];
            let claim = c.is_object().then(|| nudge_gate::NudgeClaim {
                at: s(&c["at"]).map(Into::into),
                fingerprint: s(&c["fingerprint"]).map(Into::into),
                repeats: f(&c["repeats"]),
            });
            let now = match &a["now"] {
                Value::Number(n) => nudge_gate::Now::Ms(n.as_f64().unwrap_or(0.0)),
                other => nudge_gate::Now::Iso(st(other)),
            };
            let v = nudge_gate::gate_nudge(st(&a["text"]), claim.as_ref(), now, a["windowMs"].as_f64(), s(&a["taskId"]));
            json!(v)
        }
        "night" => {
            let input = night_mode::NightModeState {
                enabled: a["enabled"] == json!(true),
                until_hhmm: s(&a["untilHHMM"]),
                now_ms: f(&a["now"]),
                load1: f(&a["load1"]),
                cores: f(&a["cores"]),
                busy_sessions: f(&a["busySessions"]),
                max_load_per_core: a["maxLoadPerCore"].as_f64(),
                started_at_ms: a["startedAt"].as_f64(),
            };
            let (action, reason) = match night_mode::decide_night(&Utc, &input) {
                night_mode::NightDecision::Off => ("off", None),
                night_mode::NightDecision::Dispatch => ("dispatch", None),
                night_mode::NightDecision::Wait(r) => ("wait", Some(r)),
                night_mode::NightDecision::Expire(r) => ("expire", Some(r)),
            };
            json!([action, reason, night_mode::parse_hhmm(s(&a["untilHHMM"]))])
        }
        "reasoning" => {
            let port = Settings(s(&a["output"]).map(Into::into), s(&a["ui"]).map(Into::into));
            json!(reasoning_default::resolve_reasoning_target(&port))
        }
        "clock" => {
            state.clock.store(a["now"].as_u64().unwrap_or(0), Ordering::SeqCst);
            Value::Null
        }
        "breaker_setup" => {
            let c = state.clock.clone();
            state.breakers = wake_breaker::NodeBreakers::new(Arc::new(move || c.load(Ordering::SeqCst) as f64));
            state.beat.store(0, Ordering::SeqCst);
            let b = state.beat.clone();
            let live: wake_breaker::Liveness = Arc::new(move |_| Some(b.load(Ordering::SeqCst)).filter(|v| *v > 0).map(|v| v as f64));
            state.breakers.wake.use_liveness(Some(live.clone()));
            state.breakers.probe.use_liveness(Some(live));
            state.breakers.persist_to(&path(&a["path"]));
            Value::Null
        }
        "breaker" => {
            state.beat.store(a["beat"].as_u64().unwrap_or(0), Ordering::SeqCst);
            let m = st(&a["machine"]);
            let b = &mut state.breakers;
            match st(&a["do"]) {
                "failure" => b.wake.failure(m),
                "hang" => b.hang.failure(m),
                "success" => b.wake.success(m),
                "begin" => b.probe.begin(m),
                "settle" => b.probe.settle(m),
                _ => {}
            }
            json!([
                b.wake.is_open(m),
                b.wake.open_until(m),
                b.wake.has_failed(m),
                b.wake.alive(m),
                b.blocked(m),
                b.probe.due(m),
                b.probe.next_at(m),
                b.probe.last_at(m),
            ])
        }
        "own_beat" => json!(wake_breaker::node_own_beat(s(&a["baseUrl"]), s(&a["at"]), |u| u.contains("cloud"))),
        "tail" => {
            let Ok(mut file) = std::fs::File::open(path(&a["path"])) else { return Value::Null };
            let size = a["size"].as_u64().unwrap_or(0);
            match jsonl_tail_window::read_tail_window(&mut file, a["from"].as_u64().unwrap_or(0), size, a["window"].as_u64(), a["cap"].as_u64()) {
                Ok(w) => json!({"lines": w.lines, "consumedBytes": w.consumed_bytes, "heldBytes": w.held_bytes, "skipped": w.skipped_bytes}),
                Err(_) => Value::Null,
            }
        }
        "fold_new" => {
            state.folder = ndjson_lines::LineFolder::new(a["at"].as_u64().unwrap_or(0));
            Value::Null
        }
        "fold_reset" => {
            state.folder.reset(a["at"].as_u64().unwrap_or(0));
            Value::Null
        }
        "fold" => {
            let mut lines = Vec::new();
            state.folder.fold(&bytes(&a["chunk"]), |l, end, start| lines.push(json!([l, end, start])));
            Value::Array(lines)
        }
        "find_transcript" => json!(subagent_migration::find_cli_transcript(st(&a["id"]), &path(&a["dir"]))),
        "summary" => match subagent_migration::cli_transcript_summary(st(&a["jsonl"])) {
            Some(x) => json!({"task": x.task, "lastReport": x.last_report}),
            None => json!("threw"),
        },
        "migrated" => {
            let row = subagent_migration::ChildRow {
                name: st(&a["name"]),
                claude_session_id: s(&a["claudeSessionId"]),
                prompt_snippet: s(&a["promptSnippet"]),
            };
            json!(subagent_migration::migrated_child_prompt_for(&row, st(&a["newInput"]), &path(&a["dir"])))
        }
        "snapshot" => {
            let bundle = subagent_bundle::snapshot_parent_as_bundle(&Git, st(&a["repo"]), st(&a["branch"]), 0, None);
            json!(bundle.map(|b| base64::engine::general_purpose::STANDARD.encode(b)))
        }
        "adopt" => match subagent_bundle::adopt_carried_branch(&Git, st(&a["repo"]), st(&a["branch"])) {
            Ok(()) => json!({"ok": true}),
            Err(reason) => json!({"ok": false, "reason": reason}),
        },
        other => json!({"unknownOp": other}),
    }
}

fn main() {
    let mut state = State::new();
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let message: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let answer = call(&mut state, st(&message["op"]), &message["a"]);
        let mut out = stdout.lock();
        if writeln!(out, "{answer}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
