use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_core::rusqlite::Connection;

use crate::api::Env;
use crate::ports::*;
use crate::server::{
    agent_profiles as profiles, agent_workspace as workspace, atomic_write, boot_timer_delay, canonical_project_path as canonical,
    child_env, claude_bin, client_project_path as client_path, data_dir, device_time_zone as zones, file_tail, instance_files as instance,
    low_priority as priority, native_parity as native, project_identity as identity, quiet_mode, resend_count as resend,
    sqlite_busy as busy, warn_throttled,
};
use crate::services::{app_settings as settings, channels_db_path, daemon_state as daemon, image_shape, lifecycle_hooks as hooks};
use crate::utils::path_env;

/// `None`: not a function of this group.
pub fn call(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let (module, function) = name.split_once('.')?;
    let a = Args(args);
    Some(match module {
        "data_dir" => data(function, &a),
        "atomic_write" => atomic(function, &a),
        "paths" => path_rules(function, &a),
        "project_identity" => project(function, &a),
        "app_settings" => app(function, &a),
        "small" => small(function, &a),
        "agent_profiles" => agent_profiles(function, &a),
        "agent_workspace" => agent_workspace(function, &a),
        "resend_count" => resends(function, &a),
        "instance_files" => instances(function, &a),
        "file_tail" => tails(function, &a),
        "low_priority" => low(function, &a),
        "device_time_zone" => time(function, &a),
        "image_shape" => images(function, &a),
        "path_env" => shell_paths(function, &a),
        "native_parity" => parity(function, &a),
        "daemon_state" => daemon_calls(function, &a),
        "lifecycle_hooks" => lifecycle(function, &a),
        _ => return None,
    })
}

type Answer = Result<Value, String>;

struct Args<'a>(&'a [Value]);

impl Args<'_> {
    fn value(&self, at: usize) -> &Value {
        self.0.get(at).unwrap_or(&Value::Null)
    }
    fn text(&self, at: usize) -> &str {
        self.value(at).as_str().unwrap_or_default()
    }
    fn maybe(&self, at: usize) -> Option<&str> {
        self.value(at).as_str()
    }
    fn number(&self, at: usize) -> f64 {
        self.value(at).as_f64().unwrap_or(f64::NAN)
    }
    fn int(&self, at: usize) -> i64 {
        self.value(at).as_f64().unwrap_or(0.0) as i64
    }
    fn flag(&self, at: usize) -> bool {
        self.value(at).as_bool().unwrap_or(false)
    }
    fn get<T: DeserializeOwned>(&self, at: usize) -> Result<T, String> {
        serde_json::from_value(self.value(at).clone()).map_err(|e| e.to_string())
    }
    fn env(&self, at: usize) -> Result<Env, String> {
        self.get(at)
    }
    fn strings(&self, at: usize) -> Vec<String> {
        self.get(at).unwrap_or_default()
    }
}

fn said(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn open(path: &str) -> Result<Connection, String> {
    Connection::open(path).map_err(said)
}

fn to<T: serde::Serialize>(value: T) -> Answer {
    serde_json::to_value(value).map_err(said)
}

fn unknown(function: &str) -> Answer {
    Err(format!("unknown function {function}"))
}

fn data(function: &str, a: &Args) -> Answer {
    match function {
        "all" => {
            // (fallback, repoRoot, home, env, main)
            let (fallback, repo, home, env, main) = (a.text(0), a.text(1), a.text(2), a.env(3)?, a.text(4));
            let state = data_dir::state_dir_target(fallback, &env, main);
            Ok(json!({
                "topicsHome": data_dir::topics_home(&env, home),
                "isTest": data_dir::is_test_process(&env, main),
                "stateTarget": state,
                "live": data_dir::assert_not_live_state_under_test(&state, repo, &env, main).err(),
                "data": data_dir::resolve_data_dir(&state, &env),
                "secrets": data_dir::resolve_secrets_dir(&state, &env, main),
                "envData": data_dir::env_data_dir(&env),
                "appData": data_dir::resolve_app_data_dir(&env, home),
                "roots": data_dir::app_data_roots(&env, home),
                "liveName": data_dir::LIVE_DB_NAME,
                "retiredName": data_dir::RETIRED_DB_NAME,
            }))
        }
        "resolve_state_dir" => data_dir::resolve_state_dir(a.text(0), a.text(1), a.text(2), &a.env(3)?, a.text(4)).map(Value::from),
        _ => unknown(function),
    }
}

fn atomic(function: &str, a: &Args) -> Answer {
    match function {
        "write" => {
            let mode = a.value(2).as_u64().map(|m| m as u32);
            atomic_write::write_file_atomic(Path::new(a.text(0)), a.text(1).as_bytes(), mode).map(|()| Value::Null).map_err(said)
        }
        "temp" => Ok(atomic_write::atomic_temp_path(Path::new(a.text(0))).to_string_lossy().into_owned().into()),
        _ => unknown(function),
    }
}

fn path_rules(function: &str, a: &Args) -> Answer {
    match function {
        "canonical" => Ok(canonical::canonical_project_path(a.text(0), a.text(1)).into()),
        "channels_db" => Ok(channels_db_path::channels_db_path(&a.env(0)?, a.text(1)).into()),
        _ => unknown(function),
    }
}

/// Board ids as the test computed them with Bun's function.
struct Ids(Map<String, Value>);

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        self.0.get(path).and_then(Value::as_str).unwrap_or_default().to_string()
    }
}

fn project(function: &str, a: &Args) -> Answer {
    let db = open(a.text(0))?;
    let ids = Ids(a.get(1)?);
    match function {
        // Several lookups through one resolver, as a request does.
        "resolve" => {
            let mut resolver = identity::ProjectIdentityResolver::new(&db, &ids);
            to(a.strings(2).iter().map(|id| resolver.resolve(id)).collect::<Vec<_>>())
        }
        "path_of" => {
            let store: Map<String, Value> = a.get(3)?;
            to(identity::project_path_of_any_id(&db, &ids, |id| store.get(id).and_then(Value::as_str).map(str::to_string), a.text(2)))
        }
        "placeholders" => Ok(identity::project_alias_placeholders(&identity::canonical_project_identity(&db, &ids, a.text(2))).into()),
        _ => unknown(function),
    }
}

/// The settings rules, answered with what the test took from Bun.
struct Rules {
    said: Value,
    warned: Mutex<Vec<String>>,
}

impl Rules {
    fn list(&self, key: &str) -> Vec<String> {
        self.said[key].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
    }
}

impl SettingsRules for Rules {
    fn choices(&self, choice: Choice) -> Vec<String> {
        self.list(&format!("{choice:?}"))
    }
    fn default_choice(&self, choice: Choice) -> String {
        self.said["defaults"][format!("{choice:?}")].as_str().unwrap_or_default().to_string()
    }
    fn clamp_dial(&self, dial: Dial, n: Option<f64>) -> f64 {
        let d = &self.said["dials"][format!("{dial:?}")];
        let at = |k: &str| d[k].as_f64().unwrap_or(f64::NAN);
        match n {
            Some(n) if n.is_finite() => (n + 0.5).floor().clamp(at("min"), at("max")),
            _ => at("default"),
        }
    }
    fn normalize_worktree_root(&self, raw: &str) -> Option<String> {
        self.said["roots"][raw].as_str().map(str::to_string)
    }
    fn normalize_pre_job_awake_minutes(&self, raw: Option<f64>) -> f64 {
        match raw {
            Some(n) if n.is_finite() && n > 0.0 => n.floor().min(30.0),
            _ => 0.0,
        }
    }
    fn parse_owner_names(&self, raw: Option<&str>) -> Vec<String> {
        vec![format!("owners:{}", raw.unwrap_or("null"))]
    }
    fn parse_reserved_ask_classes(&self, raw: Option<&str>) -> Vec<String> {
        vec![format!("classes:{}", raw.unwrap_or("null"))]
    }
    fn warn_deprecated_env(&self, old: &str, new: &str) {
        self.warned.lock().unwrap_or_else(|e| e.into_inner()).push(format!("{old}>{new}"));
    }
}

fn app(function: &str, a: &Args) -> Answer {
    match function {
        "read" => to(settings::read_app_settings(&open(a.text(0))?).map_err(said)?),
        "get" => to(settings::get_app_settings(&open(a.text(0))?)),
        "update" => to(settings::update_app_settings(&open(a.text(0))?, &a.get(1)?)?),
        "resolve" => {
            let s: settings::AppSettings = a.get(0)?;
            let env = a.env(1)?;
            let r = Rules { said: a.value(2).clone(), warned: Mutex::default() };
            let owners = settings::resolve_owner_names(&s, &r);
            let classes = settings::resolve_reserved_ask_classes(&s, &r);
            Ok(json!({
                "aiProvider": settings::resolve_ai_provider(&s, &env),
                "claudeModel": settings::resolve_claude_model(&s, &env),
                "claudeCodeModel": settings::resolve_claude_code_model(&s, &env, &r),
                "claudeMaxTokens": settings::resolve_claude_max_tokens(&s, &env),
                "openaiModel": settings::resolve_openai_model(&s, &env),
                "openaiMaxTokens": settings::resolve_openai_max_tokens(&s, &env),
                "codexModel": settings::resolve_codex_model(&s, &env),
                "museModel": settings::resolve_muse_model(&s, &env),
                "permissionMode": settings::resolve_claude_code_permission_mode(&s, &env),
                "museApproval": settings::resolve_muse_approval_mode(&env),
                "codexApproval": settings::resolve_codex_approval_mode(&s, &env),
                "claudeCodeEnabled": settings::resolve_claude_code_enabled(&s, &env),
                "claudeEffort": settings::setting_claude_effort(&s),
                "codexEffort": settings::setting_codex_reasoning_effort(&s),
                "outputLanguage": settings::resolve_output_language(&s, &r),
                "discordEnabled": settings::resolve_discord_presence_enabled(&s),
                "discordDetail": settings::resolve_discord_detail_level(&s, &r),
                "agentRuntime": settings::resolve_agent_runtime(&s, &env, &r),
                "checkpoints": settings::resolve_turn_checkpoints_enabled(&s),
                "keepAwake": settings::resolve_keep_awake_enabled(&s),
                "preJob": settings::resolve_pre_job_awake_minutes(&s, &r),
                "scheduleWake": settings::resolve_schedule_wake_enabled(&s),
                "taskSubagentModel": settings::resolve_task_subagent_model(&s, &r),
                "worktreeRoot": settings::resolve_worktree_root_setting(&s, &r),
                "maxPerProject": settings::resolve_worktree_max_per_project(&s, &r),
                "diskFloor": settings::resolve_worktree_disk_floor_gb(&s, &r),
                "memGate": settings::resolve_mac_memory_gate_thresholds(&s, &r),
                "cargo": settings::resolve_cargo_target_mode(&s, &r),
                "gcForeign": settings::resolve_gc_foreign(&s, &r),
                "commandMax": settings::resolve_command_max_minutes(&s),
                "quarantine": settings::resolve_worktree_quarantine_days(&s, &r),
                "abandon": settings::resolve_worktree_abandon_days(&s, &env, &r),
                "hooks": settings::resolve_claude_worktree_hooks(&s, &r),
                "owners": owners,
                "classes": classes,
                "warned": r.warned.into_inner().unwrap_or_default(),
            }))
        }
        _ => unknown(function),
    }
}

struct Bins;

impl CliBin for Bins {
    fn home(&self) -> String {
        "/fake/home".into()
    }
    fn windows_npm_dir(&self) -> String {
        "/fake/npm".into()
    }
    fn resolve(&self, spec: &BinSpec) -> Option<String> {
        spec.posix_paths.first().cloned()
    }
}

struct Gate {
    device: bool,
    agent: bool,
    accepted: String,
}

impl ClientPathGate for Gate {
    fn from_device(&self) -> bool {
        self.device
    }
    fn agent_auth_ok(&self) -> bool {
        self.agent
    }
    fn is_client_project_path_accepted(&self, path: &str) -> bool {
        path == self.accepted
    }
}

fn small(function: &str, a: &Args) -> Answer {
    match function {
        "boot_timer_delay" => Ok(json!(boot_timer_delay::boot_timer_delay(a.number(0), &a.env(1)?))),
        "without_gateway_token" => to(child_env::without_gateway_token(&a.env(0)?)),
        "claude_bin_spec" => to(claude_bin::claude_bin_spec(a.text(0), a.text(1))),
        "resolve_claude_bin" => to(claude_bin::resolve_claude_bin(&Bins)),
        "client_path_refused" => {
            let gate = Gate { device: a.flag(0), agent: a.flag(1), accepted: a.text(2).into() };
            Ok(client_path::client_project_path_refused(&gate, a.text(3)).into())
        }
        "client_path_error" => Ok(client_path::CLIENT_PROJECT_PATH_ERROR.into()),
        "is_quiet" => Ok(quiet_mode::is_quiet_mode(&a.env(0)?).into()),
        "quiet_skip" => Ok(quiet_mode::quiet_skip(a.text(0), &a.env(1)?).into()),
        "resume_refusal" => {
            let primary = a.flag(2);
            to(quiet_mode::resume_refusal(a.flag(0), a.flag(1), || primary))
        }
        "warn_due" => Ok(json!([warn_throttled::warn_due(a.text(0), a.int(1)), warn_throttled::warn_throttled_size()])),
        "busy" => Ok(busy::is_sqlite_busy(a.text(0), a.text(1)).into()),
        "busy_delays" => to(busy::BUSY_RETRY_DELAYS_MS),
        "write_when_free" => {
            // (failures before success, the failure's text)
            let left = Arc::new(Mutex::new((a.int(0), a.text(1).to_string())));
            let writes = left.clone();
            let warnings = Arc::new(Mutex::new(Vec::new()));
            let heard = warnings.clone();
            let first = busy::write_when_free(
                "label".into(),
                move || {
                    let mut left = writes.lock().unwrap_or_else(|e| e.into_inner());
                    left.0 -= 1;
                    if left.0 >= 0 {
                        Err(left.1.clone())
                    } else {
                        Ok(7)
                    }
                },
                |e: &String| busy::is_sqlite_busy("", e),
                &[1, 1],
                move |message, _| heard.lock().unwrap_or_else(|e| e.into_inner()).push(message),
            );
            std::thread::sleep(std::time::Duration::from_millis(60));
            let warnings = warnings.lock().unwrap_or_else(|e| e.into_inner()).clone();
            match first {
                Ok(value) => Ok(json!({ "value": value, "warnings": warnings })),
                Err(error) => Err(error),
            }
        }
        _ => unknown(function),
    }
}

fn agent_profiles(function: &str, a: &Args) -> Answer {
    match function {
        "parse" => Ok(profiles::parse_front_matter(a.text(0))
            .map_or(Value::Null, |fm| Value::Object(fm.into_iter().map(|(k, v)| (k, v.into())).collect()))),
        "read" => to(profiles::read_agent_profiles(a.text(0), a.maybe(1))),
        "instructions" => to(profiles::profile_instructions(a.text(0))),
        "summary" => Ok(profiles::profile_summary(a.text(0)).into()),
        "describe" => Ok(profiles::agent_type_description(&a.get::<Vec<profiles::AgentProfile>>(0)?).into()),
        _ => unknown(function),
    }
}

fn agent_workspace(function: &str, a: &Args) -> Answer {
    let db = open(a.text(0))?;
    match function {
        "topic" => to(workspace::get_topic_workspace_for_session(&db, a.text(1), &a.env(2)?)),
        "session" => Ok(workspace::agent_workspace_for_session(&db, a.text(1), a.maybe(3), &a.env(2)?).into()),
        _ => unknown(function),
    }
}

/// Text columns only: the tests write no compressed rows.
struct TextBlobs;

impl MessageBlob for TextBlobs {
    fn decode_col(&self, value: ValueRef<'_>) -> Result<Option<String>, String> {
        match value {
            ValueRef::Null => Ok(None),
            ValueRef::Text(t) => Ok(Some(String::from_utf8_lossy(t).into_owned())),
            _ => Err("not text".into()),
        }
    }
}

fn resends(function: &str, a: &Args) -> Answer {
    if function == "on_row" {
        return Ok(json!(resend::attempts_on_row(a.value(0))));
    }
    let db = open(a.text(0))?;
    let session = a.text(1);
    match function {
        "chain_of" => to(resend::resend_chain_of(&db, session, a.text(2)).map_err(said)?),
        "has_counts" => resend::chat_has_counts(&db, session).map(Value::from).map_err(said),
        "in_chain" => resend::attempts_in_chain(&db, &TextBlobs, session, a.text(2)).map(|n| json!(n)).map_err(said),
        "record" => resend::record_resend(&db, session, &a.get(2)?).map(|()| Value::Null).map_err(said),
        "note_copy" => resend::note_resend_copy(&db, session, a.text(2), a.text(3)).map(|()| Value::Null).map_err(said),
        _ => unknown(function),
    }
}

fn instances(function: &str, a: &Args) -> Answer {
    match function {
        "entries" => to(instance::INSTANCE_ENTRIES),
        "constants" => Ok(json!([instance::ID_SEGMENT, instance::FILE_SEGMENT])),
        "paths" => {
            let d: Map<String, Value> = a.get(0)?;
            let get = |k: &str| d.get(k).and_then(Value::as_str).map(str::to_string);
            let dirs = instance::InstanceDirs {
                state_dir: get("stateDir"),
                secrets_dir: get("secretsDir"),
                app_data_dir: get("appDataDir"),
                data_dir: get("dataDir"),
            };
            let one = |r: Result<String, String>| r.map_or_else(|error| json!({ "error": error }), |ok| json!({ "ok": ok }));
            Ok(instance::INSTANCE_ENTRIES
                .iter()
                .map(|e| json!([one(instance::instance_base_dir(e, &dirs)), one(instance::instance_entry_path(e, &dirs))]))
                .collect())
        }
        _ => unknown(function),
    }
}

static TAILS: Mutex<Vec<file_tail::FileTail>> = Mutex::new(Vec::new());

fn tails(function: &str, a: &Args) -> Answer {
    let mut tails = TAILS.lock().unwrap_or_else(|e| e.into_inner());
    let at = a.int(0) as usize;
    match function {
        "open" => {
            tails.push(file_tail::open_tail(a.text(0), a.int(1) as u64));
            Ok((tails.len() - 1).into())
        }
        "read" => {
            let tail = tails.get_mut(at).ok_or("no tail")?;
            let max = a.value(1).as_u64().unwrap_or(file_tail::TAIL_MAX_BYTES);
            let read = file_tail::read_tail(tail, max).map_err(said)?;
            Ok(json!({ "text": read.text, "skipped": read.skipped, "offset": tail.offset }))
        }
        "shrink" => {
            let tail = tails.get_mut(at).ok_or("no tail")?;
            file_tail::shrink_log(tail, a.int(1) as u64).map_err(said)?;
            Ok(tail.offset.into())
        }
        "end" => to(file_tail::read_file_end(a.text(0), a.int(1) as u64).map_err(said)?),
        _ => unknown(function),
    }
}

fn low(function: &str, a: &Args) -> Answer {
    match function {
        "argv" => to(priority::low_priority_argv(&a.strings(0), a.text(1), a.get(2)?)),
        "set_background" => {
            let mut ran = Vec::new();
            priority::set_background_with(a.int(0), a.flag(1), a.text(2), a.get(3)?, &mut |cmd, args| ran.push(json!([cmd, args])));
            Ok(ran.into())
        }
        "tree" => {
            let children: Map<String, Value> = a.get(2)?;
            let list = |pid: i64| children.get(&pid.to_string()).and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default();
            to(priority::set_background_tree_with(a.int(0), a.flag(1), &list, &mut |_, _| {}))
        }
        "browser" => {
            let owners: Vec<priority::BrowserContextOwner> = a.get(0)?;
            let (dispatched, cwds) = (a.strings(1), a.strings(2));
            Ok(priority::browser_should_be_background(&owners, |k| dispatched.iter().any(|d| d == k), |w| cwds.iter().any(|c| c == w)).into())
        }
        "agent_workspace" => Ok(priority::is_agent_workspace(a.text(0), a.maybe(1), a.text(2)).into()),
        "pgrep" => to(priority::pgrep_children(a.int(0))),
        _ => unknown(function),
    }
}

fn time(function: &str, a: &Args) -> Answer {
    match function {
        "valid" => Ok(json!(a.strings(0).iter().map(|n| zones::is_valid_time_zone(n)).collect::<Vec<_>>())),
        "normalize" => to(a.strings(0).iter().map(|n| zones::normalize_time_zone(n)).collect::<Vec<_>>()),
        "system" => Ok(zones::system_time_zone(&a.env(0)?).into()),
        "device" => Ok(zones::device_time_zone(&a.get(0)?, &a.env(1)?).into()),
        // ([instant], zone): parts, clock, day, start of day, next 10:00 and 02:30.
        "instants" => {
            let zone = a.text(1);
            let mut out = VecDeque::new();
            for ms in a.get::<Vec<i64>>(0)? {
                out.push_back(json!([
                    zones::zoned_parts(ms, zone)?,
                    zones::clock_hm(ms, zone)?,
                    zones::day_of(ms, zone)?,
                    zones::start_of_day_ms(ms, 0, zone)?,
                    zones::start_of_day_ms(ms, 3, zone)?,
                    zones::next_wall_clock_after(ms, 600, zone)?,
                    zones::next_wall_clock_after(ms, 150, zone)?,
                ]));
            }
            to(out)
        }
        "walls" => {
            let zone = a.text(1);
            let found: Result<Vec<i64>, String> = a.get::<Vec<zones::Wall>>(0)?.into_iter().map(|w| zones::zoned_wall_to_ms(w, zone)).collect();
            to(found?)
        }
        _ => unknown(function),
    }
}

fn images(function: &str, a: &Args) -> Answer {
    match function {
        "shape" => to(image_shape::image_shape(a.text(0))),
        "buffer" => to(image_shape::image_shape_from_buffer(&a.get::<Vec<u8>>(0)?)),
        "blank" => Ok(image_shape::is_blank_like_image(a.number(0), a.number(1), a.number(2), a.flag(3)).into()),
        _ => unknown(function),
    }
}

fn shell_paths(function: &str, a: &Args) -> Answer {
    match function {
        "strip_ansi" => Ok(path_env::strip_ansi(a.text(0)).into()),
        "wrap_pty" => to(path_env::wrap_pty(&a.strings(0), a.text(1))),
        "real_home" => Ok(path_env::real_home().into()),
        "extra" => to(path_env::extra_paths(a.text(0), a.text(1))),
        "join" => Ok(path_env::join_paths(a.text(0), &a.strings(1), a.text(2), a.text(3)).into()),
        "login" => Ok(path_env::ask_login_shell(&a.env(0)?).into()),
        "augment_env" => to(path_env::augment_env(&a.env(0)?, &a.env(1)?)),
        _ => unknown(function),
    }
}

/// `skill_dirs` and `disabled_skill_names` as Bun answered them.
struct Skills {
    dirs: Vec<String>,
    off: Vec<String>,
}

impl SkillSources for Skills {
    fn skill_dirs(&self, _home: &str) -> Vec<String> {
        self.dirs.clone()
    }
    fn disabled_skill_names(&self, _home: &str, _cwd: &str) -> HashSet<String> {
        self.off.iter().cloned().collect()
    }
}

struct Generation(String);

impl ThinkingGenerations for Generation {
    fn thinking_generation_of(&self, _model: &str) -> String {
        self.0.clone()
    }
}

struct Recall(Option<i32>, String);

impl BoundedRun for Recall {
    fn run_bounded(&self, argv: &[&str], stdin: Option<&str>, _timeout_ms: u64, _grace_ms: Option<u64>) -> Result<BoundedResult, String> {
        let stdout = self.1.replace("$ARGV", &argv.join(" ")).replace("$STDIN", &stdin.unwrap_or("").replace('"', "'"));
        Ok(BoundedResult { exit_code: self.0, stdout })
    }
}

fn parity(function: &str, a: &Args) -> Answer {
    match function {
        "rules" => to(native::read_user_rules_source(a.text(0))),
        "working_dir" => Ok(native::native_working_dir(a.maybe(0), &a.env(1)?, a.text(2)).into()),
        "memory_dir" => Ok(native::claude_memory_dir(a.text(0), a.text(1)).into()),
        "memory_index" => to(native::read_claude_memory_index(a.text(0), a.text(1), &a.env(2)?)),
        "recall" => {
            let run = Recall(a.value(4).as_i64().map(|c| c as i32), a.text(5).into());
            to(native::recall_memory_context(&run, a.text(0), a.text(1), a.text(2), &a.env(3)?))
        }
        "description" => Ok(native::description_from_front_matter(a.text(0)).into()),
        "skills" => to(native::list_skills(&Skills { dirs: a.strings(2), off: a.strings(3) }, a.text(0), a.text(1))),
        "skills_block" => Ok(native::skills_block(&Skills { dirs: a.strings(1), off: a.strings(2) }, a.text(0)).into()),
        "budget" => Ok(native::thinking_budget_for(a.maybe(0)).into()),
        "thinking" => to(native::thinking_config_for(&Generation(a.text(2).into()), a.text(0), a.maybe(1))),
        "max_output" => to(a.strings(0).iter().map(|m| native::model_max_output_tokens(m)).collect::<Vec<_>>()),
        "clamp" => Ok(native::clamp_max_tokens(a.value(0).as_f64()).into()),
        _ => unknown(function),
    }
}

struct Probe(PortVerdict);

impl PortProbe for Probe {
    fn probe_port(&self, _port: u16) -> PortVerdict {
        self.0.clone()
    }
}

fn daemon_calls(function: &str, a: &Args) -> Answer {
    let home = a.text(0);
    match function {
        "isolation_home" => to(daemon::worktree_isolation_home(a.text(0), a.text(1), a.flag(2))),
        "isolation_env" => Ok(Value::Object(
            daemon::worktree_isolation_env(&a.env(0)?, a.text(1)).into_iter().map(|(k, v)| (k.to_string(), json!(v))).collect(),
        )),
        "state_file" => Ok(daemon::daemon_state_file(home).into()),
        "acquire" => to(daemon::acquire_lock(home).map_err(said)?),
        // (home, mode, competitor pid): the seams of the lock tests.
        "acquire_seams" => {
            let (mode, competitor) = (a.text(1).to_string(), a.int(2));
            let lock = format!("{home}/daemon-process.lock");
            let take = || {
                let body = format!("{{\"pid\":{competitor},\"acquiredAt\":\"{}\"}}", topics_server_core::js::iso_time(topics_server_core::js::now_ms()));
                let _ = std::fs::write(&lock, body);
            };
            let link = |from: &str, to: &str| match mode.as_str() {
                "no-links" => Err(std::io::Error::from_raw_os_error(1)),
                _ => std::fs::hard_link(from, to),
            };
            let seams = daemon::LockSeams {
                link: &link,
                before_stale_removal: (mode == "race").then_some(&take as &dyn Fn()),
                pid_alive: &daemon::pid_alive,
            };
            to(daemon::acquire_lock_with(home, &seams).map_err(said)?)
        }
        "write_state" => to(daemon::write_state(home, a.int(1) as u16).map_err(said)?),
        "read_state" => to(daemon::read_state(home)),
        "release" => {
            daemon::release_lock(home);
            Ok(Value::Null)
        }
        "uptime_since" => Ok(json!(daemon::uptime_ms_since(a.text(0)))),
        "date_parse" => Ok(json!(a.strings(0).iter().map(|t| daemon::date_parse(t)).collect::<Vec<_>>())),
        "address_in_use" => Ok(daemon::is_address_in_use(a.maybe(0), a.text(1)).into()),
        "port_message" => Ok(daemon::port_taken_message(a.int(0) as u16, &a.get(1)?).into()),
        // (configured, ports that are taken, verdict)
        "listen" => {
            let taken: Vec<u16> = a.get(1)?;
            let bind = |port: u16| if taken.contains(&port) { Err("in use") } else { Ok(port) };
            match daemon::listen_with_squatter_fallback(a.int(0) as u16, bind, |_| true, &Probe(a.get(2)?)) {
                Ok(done) => Ok(json!({ "listener": done.listener, "movedToEphemeral": done.moved_to_ephemeral, "probed": done.probed })),
                Err(daemon::ListenError::Taken(error)) => Err(error.message),
                Err(daemon::ListenError::Bind(error)) => Err(error.into()),
            }
        }
        _ => unknown(function),
    }
}

/// Kills the leader alone: enough for a hook that has no children.
struct KillLeader;

impl ProcessTree for KillLeader {
    fn kill_process_tree(&self, pid: u32) {
        let _ = std::process::Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
}

fn lifecycle(function: &str, a: &Args) -> Answer {
    match function {
        "parse" => {
            let (found, warnings) = hooks::parse_hooks_config(a.maybe(0));
            Ok(json!({ "hooks": found, "warnings": warnings }))
        }
        "stdout" => {
            let out = a.text(0);
            Ok(json!({
                "continueWith": hooks::continuation_from_stdout(out),
                "updatedInput": hooks::updated_input_from_stdout(out),
                "additionalContext": hooks::additional_context_from_stdout(out),
            }))
        }
        // (file, [[event, payload]]): one runner for all the events.
        "run" => {
            let file = a.text(0).to_string();
            let logs: Arc<Mutex<Vec<String>>> = Arc::default();
            let heard = logs.clone();
            let log: hooks::Log = Arc::new(move |m| heard.lock().unwrap_or_else(|e| e.into_inner()).push(m));
            let runner = hooks::create_lifecycle_hooks(move || file.clone(), Arc::new(KillLeader), log, Arc::new(|_| {}));
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(said)?;
            let events: Vec<(String, Map<String, Value>)> = a.get(1)?;
            let outcomes: Vec<Value> = events
                .iter()
                .map(|(event, payload)| Ok(json!([to(runtime.block_on(runner.run(event, payload)))?, runner.declares(event)])))
                .collect::<Result<_, String>>()?;
            runtime.shutdown_background();
            let logs = logs.lock().unwrap_or_else(|e| e.into_inner()).clone();
            Ok(json!({ "outcomes": outcomes, "logs": logs }))
        }
        _ => unknown(function),
    }
}
