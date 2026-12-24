//! Parity entry points of group g6. Stateless per call: a module with state or
//! a database takes a list of operations and answers with what each one did.
//! What belongs to other cards is faked from the arguments.

use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{types::ValueRef, Connection};

use crate::ports::*;
use crate::routes::terminal_shared as term;
use crate::server::{
    abort_cause as abort, ask_user_bridge as ask, autonomy_mode as autonomy, background_notice as notice,
    cancelled_notice as cancelled, delegated_agent_start as delegated, human_hold, human_hold_events as events,
    provider_hold as holds, subagent_result as result, subagent_store as store, subagent_tool_policy as policy,
    swap_freeze_hold as freeze, wake_adoption as wake,
};
use crate::services::agent_census as census;
use crate::shared::{background_shell_registry as shells, background_work as work, live_work, provider_hold as wire, waits_on_person as waits};

type Answer = Result<Value, String>;
type Log = Arc<Mutex<Vec<Value>>>;

pub fn call(name: &str, args: &[Value]) -> Option<Answer> {
    Some(match name {
        "g6.pure" => Ok(Value::Array(list(args, 0).iter().map(pure_one).collect())),
        "g6.ask" => Ok(ask_scenario(list(args, 0))),
        "g6.holds" => Ok(hold_scenario(args.first().unwrap_or(&Value::Null))),
        "g6.notices" => Ok(notice_scenario(list(args, 0))),
        "g6.freeze" => Ok(freeze_scenario(list(args, 0))),
        "g6.db" => db_script(arg(args, 0).as_str().unwrap_or(""), list(args, 1)),
        _ => return None,
    })
}

fn arg(args: &[Value], at: usize) -> &Value {
    args.get(at).unwrap_or(&Value::Null)
}
fn list(args: &[Value], at: usize) -> &[Value] {
    arg(args, at).as_array().map_or(&[], Vec::as_slice)
}
fn s(args: &[Value], at: usize) -> &str {
    arg(args, at).as_str().unwrap_or("")
}
fn opt(args: &[Value], at: usize) -> Option<&str> {
    arg(args, at).as_str()
}
fn int(args: &[Value], at: usize) -> i64 {
    arg(args, at).as_i64().unwrap_or(0)
}
fn float(args: &[Value], at: usize) -> f64 {
    arg(args, at).as_f64().unwrap_or(f64::NAN)
}
fn parse<T: DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(v.clone()).map_err(|e| e.to_string())
}
fn to<T: serde::Serialize>(v: T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}
fn strings(v: &Value) -> Option<Vec<String>> {
    v.as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect())
}
fn push(log: &Log, v: Value) {
    log.lock().unwrap_or_else(|p| p.into_inner()).push(v);
}
fn drain(log: &Log) -> Vec<Value> {
    std::mem::take(&mut *log.lock().unwrap_or_else(|p| p.into_inner()))
}
fn operation(op: &Value) -> (&str, &[Value]) {
    let parts = op.as_array().map_or(&[][..], Vec::as_slice);
    (s(parts, 0), parts.get(1..).unwrap_or(&[]))
}

// ── fakes ────────────────────────────────────────────────────────────────

#[derive(Default)]
struct FakeClock(AtomicI64);
impl Clock for FakeClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

struct Now;
impl BusyWrites for Now {
    fn write_when_free(&self, _label: &str, mut write: Box<dyn FnMut() -> Result<(), String> + Send>) {
        let _ = write();
    }
}

/// A zone at a fixed offset in minutes.
struct Offset(i64);
impl ZonedClock for Offset {
    fn zoned_parts(&self, ms: f64) -> WallTime {
        let iso = topics_server_core::js::iso_time(ms as i64 + self.0 * 60_000);
        let n = |from: usize, len: usize| iso.get(from..from + len).and_then(|p| p.parse::<u32>().ok()).unwrap_or(0);
        WallTime { year: i64::from(n(0, 4)), month: n(5, 2), day: n(8, 2), hour: n(11, 2), minute: n(14, 2) }
    }
}

#[derive(Default)]
struct Permissions {
    opened: Mutex<Vec<(String, i64)>>,
}
impl PermissionBridge for Permissions {
    fn pending_permission_age_ms(&self, key: &str, now: i64) -> Option<i64> {
        self.opened.lock().ok()?.iter().find(|(k, _)| k == key).map(|(_, at)| now - at)
    }
    fn cancel_permissions_for_session(&self, key: &str, _reason: &str) {
        if let Ok(mut o) = self.opened.lock() {
            o.retain(|(k, _)| k != key);
        }
    }
    fn permission_ttl_ms(&self) -> i64 {
        7_200_000
    }
}

#[derive(Default)]
struct Quota(Arc<Mutex<Option<FiveHourReading>>>);
impl QuotaReadings for Quota {
    fn current_five_hour(&self, _now: f64, rotating: bool) -> Option<FiveHourReading> {
        let reading = (*self.0.lock().ok()?)?;
        Some(FiveHourReading { utilization: reading.utilization - f64::from(u8::from(rotating)), ..reading })
    }
}
struct BaseUrl(String);
impl AnthropicBaseUrl for BaseUrl {
    fn anthropic_base_url(&self) -> String {
        self.0.clone()
    }
}

struct Blobs;
impl MessageBlob for Blobs {
    fn decode_col(&self, value: ValueRef<'_>) -> Result<Option<String>, String> {
        match value {
            ValueRef::Null => Ok(None),
            ValueRef::Text(t) => Ok(Some(String::from_utf8_lossy(t).into_owned())),
            _ => Err("not text".into()),
        }
    }
}

struct Notices {
    streaming: Mutex<Vec<String>>,
    log: Log,
    rows: AtomicI64,
}
impl NoticeContext for Notices {
    fn has_active_stream(&self, key: &str) -> bool {
        self.streaming.lock().is_ok_and(|s| s.iter().any(|k| k == key))
    }
    fn append_local_message(&self, key: &str, role: &str, content: &str, blocks: &[Value]) -> Result<String, String> {
        push(&self.log, json!({ "append": [key, role, content, blocks] }));
        Ok(format!("m{}", self.rows.fetch_add(1, Ordering::SeqCst) + 1))
    }
    fn broadcast_to_all(&self, frame: Value) {
        push(&self.log, json!({ "broadcast": frame }));
    }
}

/// `chat_tool_limits` read as `readChatTools` reads it.
struct Chats<'a>(&'a Connection);
impl ChatTools for Chats<'_> {
    fn read_chat_tools(&self, key: &str) -> Result<Option<Vec<String>>, String> {
        let row = self.0.query_row("SELECT tools FROM chat_tool_limits WHERE session_key = ?", [key], |r| r.get::<_, String>(0));
        match row {
            Ok(text) => Ok(Some(serde_json::from_str::<Value>(&text).ok().as_ref().and_then(strings).unwrap_or_default())),
            Err(topics_server_core::rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
}

struct Wait(Log);
impl SubagentWaitEvents for Wait {
    fn note_subagent_wait_changed(&self, parent: Option<&str>) {
        if let Some(parent) = parent.filter(|p| !p.is_empty()) {
            push(&self.0, parent.into());
        }
    }
}

struct PathIds;
impl BoardIds for PathIds {
    fn project_id_for_path(&self, path: &str) -> String {
        format!("board:{path}")
    }
}

struct Counter(AtomicI64);
impl IdSource for Counter {
    fn new_id(&self) -> String {
        format!("cap-{}", self.0.fetch_add(1, Ordering::SeqCst) + 1)
    }
}

/// The answers of other cards, computed by Bun and handed in.
struct Given<'a>(&'a Value);
impl BoardQuestions for Given<'_> {
    fn pending_question_comment(&self, _comments: &[Value]) -> Option<String> {
        self.0.get("comment").and_then(Value::as_str).map(str::to_string)
    }
    fn parse_question_block(&self, _text: &str) -> Option<String> {
        self.0.get("question").and_then(Value::as_str).map(str::to_string)
    }
}
impl WaitAskClasses for Given<'_> {
    fn has_ask_class(&self, _raw: Option<&str>) -> bool {
        self.0.get("askClass") == Some(&Value::Bool(true))
    }
    fn read_list(&self, _raw: &str) -> Vec<Value> {
        self.0.get("list").and_then(Value::as_array).cloned().unwrap_or_default()
    }
}
impl Workflow for Given<'_> {
    fn awaits_human(&self, _task: &Value) -> bool {
        self.0.get("awaitsHuman") == Some(&Value::Bool(true))
    }
}

struct Roster<'a>(&'a Value);
impl TerminalRoster for Roster<'_> {
    fn sessions(&self) -> Vec<Value> {
        self.0.get("sessions").and_then(Value::as_array).cloned().unwrap_or_default()
    }
    fn socket_count(&self, id: &str) -> usize {
        self.0.get("sockets").and_then(|m| m.get(id)).and_then(Value::as_u64).unwrap_or(0) as usize
    }
    fn busy(&self, id: &str) -> Option<bool> {
        self.0.get("busy").and_then(|m| m.get(id)).and_then(Value::as_bool)
    }
    fn child_phase(&self, id: &str) -> Option<Value> {
        self.0.get("phases").and_then(|m| m.get(id)).cloned()
    }
}

// ── pure functions ───────────────────────────────────────────────────────

fn pure_one(op: &Value) -> Value {
    let (name, a) = operation(op);
    match pure(name, a) {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "error": e }),
    }
}

fn info(v: &Value) -> Result<cancelled::TurnEndInfo, String> {
    parse(v)
}

fn lines(v: &Value) -> Option<Vec<String>> {
    strings(v)
}

fn address(v: &Value) -> Result<work::ListenAddress, String> {
    parse(v)
}

fn pure(name: &str, a: &[Value]) -> Answer {
    let first = arg(a, 0);
    Ok(match name {
        "isMachineStop" => abort::is_machine_stop(first).into(),
        "isWantedStop" => abort::is_wanted_stop(first).into(),
        "machineStopToolError" => to(abort::machine_stop_tool_error(s(a, 0))),
        "stopCauseOf" => abort::stop_cause_of(first == &json!(true), arg(a, 1)).into(),
        "stopReachesSubagents" => abort::stop_reaches_subagents(first == &json!(true), arg(a, 1)).into(),
        "internalAbortRequest" => {
            let r = abort::internal_abort_request(s(a, 0), s(a, 1));
            json!({ "method": r.method, "url": r.url, "type": r.headers[0].1, "body": r.body })
        }
        "permissionModeForAutonomy" => autonomy::permission_mode_for_autonomy(opt(a, 0)).into(),
        "autonomyForPermissionMode" => to(autonomy::autonomy_for_permission_mode(opt(a, 0))),
        "permissionModeAsks" => autonomy::permission_mode_asks(opt(a, 0)).into(),
        "planModeFor" => autonomy::plan_mode_for(first.as_bool(), opt(a, 1)).into(),
        "cancelledNotice" => to(cancelled::cancelled_notice(&info(first)?)),
        "abortLogTitle" => cancelled::abort_log_title(&info(first)?).into(),
        "avvisoPerTurno" => to(cancelled::avviso_per_turno(&info(first)?, arg(a, 1) == &json!(true), arg(a, 2) == &json!(true), &Offset(int(a, 3)))),
        "eCartelloDiInterruzione" => cancelled::e_cartello_di_interruzione(opt(a, 0)).into(),
        "isRestartNotice" => cancelled::is_restart_notice(opt(a, 0)).into(),
        "noticePromisesResume" => cancelled::notice_promises_resume(s(a, 0)).into(),
        "rateLimitNotice" => cancelled::rate_limit_notice(opt(a, 0), &Offset(int(a, 1))).into(),
        "isResumableCause" => cancelled::is_resumable_cause(first).into(),
        "isOutsideCause" => cancelled::is_outside_cause(first).into(),
        "isOutage" => cancelled::is_outage(first).into(),
        "outageCutNotResent" => cancelled::outage_cut_not_resent(first, arg(a, 1).as_array().map(Vec::as_slice), || arg(a, 2) == &json!(true)).into(),
        "resumesByItself" => cancelled::resumes_by_itself(first, arg(a, 1).as_array().map(Vec::as_slice), || arg(a, 2) == &json!(true)).into(),
        "autonomyChangeOwed" => notice::autonomy_change_owed(opt(a, 0), opt(a, 1)).into(),
        "owedChangesOf" => {
            let owed = notice::owed_changes_of(first, arg(a, 1), arg(a, 2) == &json!(true));
            Value::Object(owed.into_iter().map(|(k, v)| (k, v.into())).collect::<Map<_, _>>())
        }
        "backgroundNoticeText" => notice::background_notice_text(first)?.into(),
        "isBackgroundNoticeRow" => notice::is_background_notice_row(Some(first)).into(),
        "pendingAskVerdict" => ask::pending_ask_verdict(first.as_i64(), arg(a, 1).as_bool()).into(),
        "bufferedAnswerFits" => ask::buffered_answer_fits(&identity(first), &identity(arg(a, 1))).into(),
        "providerHoldKey" => to(wire::provider_hold_key(s(a, 0))),
        "providerHoldLabel" => wire::provider_hold_label(s(a, 0)).into(),
        "isPlanWaitReason" => wire::is_plan_wait_reason(opt(a, 0)).into(),
        "readDeclaredReset" => to(wire::read_declared_reset(opt(a, 0))),
        "dateParse" => to(wire::js_date_parse(s(a, 0))),
        "holdFromDeclaredReset" => to(holds::hold_from_declared_reset(opt(a, 0), float(a, 1))),
        "holdAsksAPerson" => holds::hold_asks_a_person(float(a, 0), float(a, 1)).into(),
        "parseEvent" => to(result::parse_event(s(a, 0))),
        "contentText" => result::content_text(Some(first)).into(),
        "promptText" => to(result::prompt_text(Some(first))),
        "promptCount" => result::prompt_count(&lines(first).unwrap_or_default()).into(),
        "childModel" => to(result::child_model(&lines(first).unwrap_or_default())),
        "turnDurationMs" => to(result::turn_duration_ms(&lines(first).unwrap_or_default(), int(a, 1))),
        "classifyChildTurn" => to(result::classify_child_turn(lines(first).as_deref(), int(a, 1), arg(a, 2).get("ending").and_then(Value::as_str), arg(a, 2).get("exitCode").and_then(Value::as_number))),
        "endingChildTurn" => to(result::ending_child_turn(lines(first).as_deref(), &parse(arg(a, 1))?)),
        "tally" => {
            // Lines in chunks, as the watch feeds them, forgetting reported turns.
            let mut t = result::empty_tally();
            let mut seen = Vec::new();
            for chunk in list(a, 0) {
                result::tally_lines(&mut t, &lines(chunk).unwrap_or_default());
                let pending = result::pending_tally_turns(&t, parse(arg(a, 1))?);
                seen.push(json!({ "prompts": t.prompts, "model": t.model, "awaits": result::tally_awaits_background(&t), "pending": pending,
                    "duration": result::tally_turn_duration_ms(&t, t.prompts) }));
                result::forget_turns(&mut t, int(a, 2));
            }
            seen.into()
        }
        "resultKey" => result::result_key(s(a, 0), int(a, 1), s(a, 2)).into(),
        "engineToolsOfProfile" => to(policy::engine_tools_of_profile(strings(first).as_deref())?),
        "toolAllowedByPolicy" => {
            let p = first.as_object().map(|p| policy::SubagentToolPolicy {
                allowed: p.get("allowed").and_then(strings),
                no_delegation: p.get("noDelegation") == Some(&json!(true)),
            });
            policy::tool_allowed_by_policy(p.as_ref(), s(a, 1)).into()
        }
        "resumeVerdict" => to(store::resume_verdict(
            first.get("state").and_then(Value::as_str).unwrap_or(""),
            first.get("runtime").and_then(Value::as_str).unwrap_or(""),
            first.get("claudeSessionId").and_then(Value::as_str),
            first.get("endedAt").and_then(Value::as_str),
            int(a, 1),
        )),
        "normalizeRepositoryKey" => to(delegated::normalize_repository_key(opt(a, 0))),
        "topicSessionKey" => census::topic_session_key(s(a, 0)).into(),
        "shellProcessKey" => shells::shell_process_key(s(a, 0), s(a, 1)).into(),
        "backgroundShellBanner" => shells::background_shell_banner(s(a, 0)).into(),
        "stripBackgroundShellBanner" => shells::strip_background_shell_banner(s(a, 0), s(a, 1)).into(),
        "listenLabel" => work::listen_label(&address(first)?).into(),
        "listenUrl" => work::listen_url(&address(first)?).into(),
        "reachableFromNetwork" => work::reachable_from_network(&address(first)?).into(),
        "bindNotes" => json!([work::BIND_LOOPBACK_NOTE, work::run_script_bind_note(s(a, 0))]),
        "agentsAtWorkBreakdown" => {
            let agents: Vec<live_work::ChildAgentRow> = parse(first)?;
            to(live_work::agents_at_work_breakdown(&agents, s(a, 1)))
        }
        "parseOwnerNames" => to(waits::parse_owner_names(first, &Given(arg(a, 1)))),
        "waitsLine" => to(waits::waits_line(opt(a, 0), &strings(arg(a, 1)).unwrap_or_default())),
        "waitsLineAsk" => to(waits::waits_line_ask(opt(a, 0), &strings(arg(a, 1)).unwrap_or_default())),
        "waitOnPerson" => {
            let given = Given(arg(a, 3));
            let deps = waits::WaitDeps { questions: &given, classes: &given, workflow: &given };
            to(waits::wait_on_person(first, &[], &strings(arg(a, 1)).unwrap_or_default(), int(a, 2), &deps))
        }
        "terminalFrame" => {
            let out: Arc<Mutex<Vec<Value>>> = Arc::default();
            let sink = out.clone();
            let mut shared = term::TerminalShared::default();
            shared.set_roster_reconciled(arg(a, 1) == &json!(true));
            shared.set_terminal_broadcast(Arc::new(move |v| push(&sink, v)));
            shared.broadcast_terminal_sessions(&Roster(first));
            drain(&out).pop().unwrap_or(Value::Null)
        }
        other => return Err(format!("unknown pure function {other}")),
    })
}

fn identity(v: &Value) -> ask::AskIdentity {
    ask::AskIdentity {
        tool_call_id: v.get("toolCallId").and_then(Value::as_str).map(str::to_string),
        questions: v.get("questions").and_then(strings),
    }
}

// ── the ask rendez-vous ──────────────────────────────────────────────────

fn ask_scenario(ops: &[Value]) -> Value {
    let clock = Arc::new(FakeClock::default());
    clock.0.store(1_000_000, Ordering::SeqCst);
    let holds_events = Arc::new(events::HumanHoldEvents::new(clock.clone()));
    let bridge = ask::AskUserBridge::new(clock.clone(), holds_events.clone(), Arc::new(Now));
    let permissions = Permissions::default();
    let log: Log = Arc::default();
    let sink = log.clone();
    holds_events.on_human_hold_change(move |c| push(&sink, json!({ "hold": c })));
    let mut out = Vec::new();
    let options = |v: &Value, log: &Log| {
        let sink = log.clone();
        let tag = v.get("tag").cloned();
        ask::AskUserBridgeOptions {
            timeout_ms: v.get("timeoutMs").and_then(Value::as_i64),
            buffer_ttl_ms: v.get("bufferTtlMs").and_then(Value::as_i64),
            tool_call_id: v.get("toolCallId").and_then(Value::as_str).map(str::to_string),
            questions: v.get("questions").and_then(strings),
            on_unclaimed: tag.map(|tag| -> ask::OnUnclaimed {
                Arc::new(move |answers| {
                    push(&sink, json!({ "unclaimed": tag, "answers": answers }));
                    Ok(())
                })
            }),
        }
    };
    for op in ops {
        let (name, a) = operation(op);
        let key = s(a, 0);
        let now = clock.now_ms();
        let value = match name {
            "begin" => {
                bridge.begin_ask(key, arg(a, 1).as_i64(), opt(a, 2));
                Value::Null
            }
            "end" => {
                bridge.end_ask(key);
                Value::Null
            }
            "wait" => {
                let sink = log.clone();
                let leg = arg(a, 2).clone();
                bridge.wait_for_answer(key, options(arg(a, 1), &log), move |r| {
                    push(&sink, match r {
                        Ok(answers) => json!({ "leg": leg, "answers": answers }),
                        Err(e) => json!({ "leg": leg, "error": e }),
                    })
                });
                Value::Null
            }
            "deliver" => bridge.deliver_answer(key, arg(a, 1).clone(), options(arg(a, 2), &log)).into(),
            "forget" => {
                bridge.forget_buffered_answer(key, &identity(arg(a, 1)));
                Value::Null
            }
            "cancel" => {
                bridge.cancel_ask(key, opt(a, 1));
                Value::Null
            }
            "advance" => {
                // Timers fire at their own instant, one deadline after another.
                let end = now + int(a, 0);
                while let Some(due) = bridge.next_deadline().filter(|d| *d <= end) {
                    clock.0.store(due.max(clock.now_ms()), Ordering::SeqCst);
                    bridge.run_due();
                }
                clock.0.store(end, Ordering::SeqCst);
                Value::Null
            }
            "state" => json!({
                "pending": bridge.has_pending_ask(key),
                "identity": bridge.open_ask_identity(key),
                "age": bridge.pending_ask_age_ms(key, None),
                "polled": bridge.ask_still_polled(key, None),
                "keys": bridge.pending_ask_keys(),
                "isHold": human_hold::is_human_hold(&bridge, &permissions, key, now),
                "holdAge": human_hold::human_hold_age_ms(&bridge, &permissions, key, now),
                "released": holds_events.human_hold_released_at(key),
            }),
            "permission" => {
                if let Ok(mut o) = permissions.opened.lock() {
                    o.push((key.to_string(), now - int(a, 1)));
                }
                Value::Null
            }
            "release" => {
                human_hold::release_human_hold(&bridge, &permissions, key, s(a, 1));
                Value::Null
            }
            _ => json!("unknown"),
        };
        out.push(json!({ "value": value, "events": drain(&log) }));
    }
    out.into()
}

// ── provider holds ───────────────────────────────────────────────────────

fn hold_scenario(setup: &Value) -> Value {
    let field = |k: &str| setup.get(k).unwrap_or(&Value::Null);
    let reading: Arc<Mutex<Option<FiveHourReading>>> = Arc::default();
    let log: Log = Arc::default();
    let fresh = || {
        let memo = holds::ProviderHolds::new(
            Arc::new(FakeClock::default()),
            holds::ProviderHoldDeps {
                zone: Arc::new(Offset(field("offset").as_i64().unwrap_or(0))),
                quota: Arc::new(Quota(reading.clone())),
                base_url: Arc::new(BaseUrl(field("baseUrl").as_str().unwrap_or("").to_string())),
            },
        );
        let sink = log.clone();
        memo.on_provider_hold(move |h| push(&sink, json!({ "claude": h })));
        let sink = log.clone();
        memo.on_plan_usage(move |u| push(&sink, json!({ "usage": u })));
        memo
    };
    let memo = fresh();
    let path = field("path").as_str().unwrap_or("").to_string();
    let mut out = Vec::new();
    for op in field("ops").as_array().map_or(&[][..], Vec::as_slice) {
        let (name, a) = operation(op);
        let value = match name {
            "configure" => to(memo.configure_provider_hold_store(Path::new(&path), float(a, 0))),
            "write" => {
                let _ = std::fs::write(&path, s(a, 0));
                Value::Null
            }
            "file" => to(std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok())),
            "get" => to(memo.provider_hold(float(a, 0), opt(a, 1))),
            "held" => memo.is_provider_held(s(a, 0), float(a, 1)).into(),
            "set" => {
                let h = arg(a, 0);
                let request = holds::HoldRequest {
                    until_ms: h.get("untilMs").and_then(Value::as_f64).unwrap_or(0.0),
                    window: h.get("window").and_then(Value::as_str).unwrap_or(""),
                    reason: h.get("reason").and_then(Value::as_str).unwrap_or(""),
                    provider: h.get("provider").and_then(Value::as_str),
                };
                to(memo.set_provider_hold(request, float(a, 1)))
            }
            "billing" => to(memo.hold_for_billing_failure(s(a, 0), float(a, 1))),
            "clearRuntime" => {
                memo.clear_runtime_hold(s(a, 0));
                Value::Null
            }
            "clear" => {
                memo.clear_provider_hold(opt(a, 0));
                Value::Null
            }
            "apiDown" => to(memo.hold_for_api_down(float(a, 0))),
            "liftApiDown" => {
                memo.lift_api_down_hold(float(a, 0));
                Value::Null
            }
            "lastAnswer" => to(memo.last_api_answer_ms()),
            "label" => memo.hold_until_label(float(a, 0), float(a, 1)).into(),
            "record" => {
                let five = parse(arg(a, 0).get("fiveHour").unwrap_or(&Value::Null)).ok();
                let seven = parse(arg(a, 0).get("sevenDay").unwrap_or(&Value::Null)).ok();
                to(memo.record_plan_usage(five, seven, float(a, 1)))
            }
            "quota" => {
                let r = arg(a, 0);
                let number = |k: &str| r.get(k).and_then(Value::as_f64);
                if let Ok(mut slot) = reading.lock() {
                    *slot = number("utilization").map(|utilization| FiveHourReading {
                        utilization,
                        resets_at_ms: number("resetsAtMs"),
                        observed_at_ms: number("observedAtMs").unwrap_or(0.0),
                    });
                }
                Value::Null
            }
            "usage" => to(memo.plan_usage(float(a, 0))),
            "clearUsage" => {
                memo.clear_plan_usage();
                Value::Null
            }
            "earlyStop" => to(memo.claude_early_stop(float(a, 0), arg(a, 1).as_f64())),
            "lift" => memo.lift_claude_early_stop(float(a, 0)).into(),
            "brakes" => to(memo.dispatch_brakes(float(a, 0))),
            _ => json!("unknown"),
        };
        out.push(json!({ "value": value, "events": drain(&log) }));
    }
    out.into()
}

// ── background notices ───────────────────────────────────────────────────

fn notice_scenario(ops: &[Value]) -> Value {
    let clock = Arc::new(FakeClock::default());
    let log: Log = Arc::default();
    let ctx = Arc::new(Notices { streaming: Mutex::default(), log: log.clone(), rows: AtomicI64::new(0) });
    let notices = notice::BackgroundNotices::new(clock.clone(), ctx.clone());
    let target = |key: &str| notice::NoticeTarget { session_key: key.to_string(), topic_id: format!("t-{key}") };
    let mut out = Vec::new();
    for op in ops {
        let (name, a) = operation(op);
        let value: Value = match name {
            "streaming" => {
                if let Ok(mut s) = ctx.streaming.lock() {
                    *s = strings(arg(a, 0)).unwrap_or_default();
                }
                Value::Null
            }
            "post" => to(notices.post_background_notice(&target(s(a, 0)), arg(a, 1)).is_ok()),
            "take" => to(notices.take_closed_notices(s(a, 0))),
            "refresh" => {
                let owed: Vec<(String, bool)> =
                    arg(a, 1).as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v == &json!(true))).collect()).unwrap_or_default();
                let outcome = arg(a, 2).as_str().map(str::to_string);
                let refresh = |_: &str, changes: &[String]| {
                    push(&log, json!({ "owed": changes }));
                    if outcome.as_deref() == Some("throw") {
                        Err("boom".to_string())
                    } else {
                        Ok(outcome.clone())
                    }
                };
                notices.refresh_and_say(refresh, &target(s(a, 0)), &owed).map_or_else(|e| e.into(), to)
            }
            "advance" => {
                let end = clock.now_ms() + int(a, 0);
                while let Some(due) = notices.next_deadline().filter(|d| *d <= end) {
                    clock.0.store(due.max(clock.now_ms()), Ordering::SeqCst);
                    notices.run_due();
                }
                clock.0.store(end, Ordering::SeqCst);
                Value::Null
            }
            _ => json!("unknown"),
        };
        out.push(json!({ "value": value, "events": drain(&log) }));
    }
    out.into()
}

// ── swap freeze ──────────────────────────────────────────────────────────

struct Freezer {
    spec: Value,
    log: Log,
}
impl Freezer {
    fn field(&self, k: &str) -> Result<&Value, String> {
        match self.spec.get(k) {
            Some(v) => Ok(v),
            None => Err(format!("{k} threw")),
        }
    }
}
impl freeze::FreezerFacade for Freezer {
    fn views(&self) -> Result<Vec<Value>, String> {
        Ok(self.field("views")?.as_array().cloned().unwrap_or_default())
    }
    fn frozen_count(&self) -> Result<f64, String> {
        Ok(self.field("count")?.as_f64().unwrap_or(0.0))
    }
    fn is_hold(&self, _key: &str) -> Result<bool, String> {
        Ok(self.field("hold")?.as_bool().unwrap_or(false))
    }
    fn frozen_ms_since(&self, _key: &str, _since: f64) -> Result<f64, String> {
        Ok(self.field("ms")?.as_f64().unwrap_or(0.0))
    }
    fn release(&self, key: &str) -> Result<(), String> {
        push(&self.log, json!({ "release": key }));
        self.field("release").map(|_| ())
    }
}

fn freeze_scenario(ops: &[Value]) -> Value {
    let hold = freeze::SwapFreezeHold::default();
    let log: Log = Arc::default();
    let mut out = Vec::new();
    for op in ops {
        let (name, a) = operation(op);
        let value: Value = match name {
            "set" => {
                let freezer = arg(a, 0).is_object().then(|| -> Arc<dyn freeze::FreezerFacade> {
                    Arc::new(Freezer { spec: arg(a, 0).clone(), log: log.clone() })
                });
                hold.set_active_swap_freezer(freezer);
                Value::Null
            }
            "broadcast" => {
                let sink = log.clone();
                hold.set_swap_freeze_broadcast(Some(Arc::new(move |views| {
                    push(&sink, json!({ "views": views }));
                    Err("socket".into())
                })));
                Value::Null
            }
            "count" => to(hold.swap_frozen_count()),
            "isHold" => hold.is_swap_freeze_hold(s(a, 0)).into(),
            "ms" => to(hold.swap_frozen_ms_since(s(a, 0), float(a, 1))),
            "release" => {
                hold.release_swap_freeze(s(a, 0));
                Value::Null
            }
            "views" => to(hold.swap_freeze_views()),
            "inject" => {
                hold.set_injected_swap_freeze_views(list(a, 0).to_vec());
                Value::Null
            }
            "announce" => {
                hold.announce_swap_freeze();
                Value::Null
            }
            _ => json!("unknown"),
        };
        out.push(json!({ "value": value, "events": drain(&log) }));
    }
    out.into()
}

// ── the database ─────────────────────────────────────────────────────────

fn db_script(path: &str, ops: &[Value]) -> Answer {
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA foreign_keys = OFF").map_err(|e| e.to_string())?;
    let notes: Log = Arc::default();
    let wait = Wait(notes.clone());
    let ids = Counter(AtomicI64::new(0));
    let out: Vec<Value> = ops
        .iter()
        .map(|op| {
            let (name, a) = operation(op);
            let value = match db_op(&db, &wait, &ids, name, a) {
                Ok(v) => json!({ "ok": v }),
                Err(e) => json!({ "error": e }),
            };
            json!({ "value": value, "notes": drain(&notes) })
        })
        .collect();
    Ok(out.into())
}

struct CanWake<'a>(&'a Value);
impl wake::CanWakeDeps for CanWake<'_> {
    fn topic_by_session_key(&self, _key: &str) -> Option<wake::WakeTopic> {
        parse(self.0.get("topic")?).ok()
    }
    fn is_provider_held(&self, provider: &str) -> bool {
        self.0.get("held").and_then(Value::as_str) == Some(provider)
    }
    fn default_provider(&self) -> Option<String> {
        self.0.get("default").and_then(Value::as_str).map(str::to_string)
    }
}

fn db_op(db: &Connection, wait: &Wait, ids: &Counter, name: &str, a: &[Value]) -> Answer {
    let said = |e: topics_server_core::rusqlite::Error| e.to_string();
    let id = s(a, 0);
    let unit = Value::Null;
    Ok(match name {
        "sql" => {
            db.execute_batch(id).map_err(said)?;
            unit
        }
        "select" => {
            let mut statement = db.prepare(id).map_err(said)?;
            let names: Vec<String> = statement.column_names().iter().map(|n| n.to_string()).collect();
            let rows = statement
                .query_map([], |r| {
                    let mut row = Map::new();
                    for (i, n) in names.iter().enumerate() {
                        let value = match r.get_ref(i)? {
                            ValueRef::Null => Value::Null,
                            ValueRef::Integer(v) => v.into(),
                            ValueRef::Real(v) => v.into(),
                            ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned().into(),
                            ValueRef::Blob(b) => b.len().into(),
                        };
                        row.insert(n.clone(), value);
                    }
                    Ok(Value::Object(row))
                })
                .map_err(said)?;
            Value::Array(rows.collect::<Result<_, _>>().map_err(said)?)
        }
        "rowsBack" => to(notice::rows_back(db, &Blobs, id, arg(a, 1).as_i64()).collect::<Result<Vec<_>, _>>().map_err(said)?),

        "insertSubagent" => {
            store::insert_subagent(db, wait, &parse(arg(a, 0))?, s(a, 1));
            unit
        }
        "subagentRuntimeReason" => to(store::subagent_runtime_reason(db, id)),
        "moveSubagentToEngine" => {
            let to_ = arg(a, 1);
            let tools = to_.get("tools").and_then(strings);
            store::move_subagent_to_engine(db, id, to_.get("sessionKey").and_then(Value::as_str).unwrap_or(""), tools.as_deref(), to_.get("model").and_then(Value::as_str));
            unit
        }
        "markSubagentEngaged" => {
            store::mark_subagent_engaged(db, id, s(a, 1));
            unit
        }
        "isSubagentEngaged" => store::is_subagent_engaged(db, id).into(),
        "markSubagentRemote" => {
            let r = arg(a, 1);
            let field = |k: &str| r.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            store::mark_subagent_remote(db, id, &field("machineId"), &field("runId"));
            unit
        }
        "countRunningLocalChildren" => store::count_running_local_children(db).into(),
        "countLocalChildrenBornSince" => store::count_local_children_born_since(db, id, s(a, 1)).into(),
        "countRunningRemoteChildren" => store::count_running_remote_children(db, id).into(),
        "getSubagentBySessionKey" => to(store::get_subagent_by_session_key(db, id)),
        "getSubagent" => to(store::get_subagent(db, id)),
        "subagentDepth" => store::subagent_depth(db, id).into(),
        "rootSessionKeyOf" => store::root_session_key_of(db, id).into(),
        "setSubagentState" => {
            store::set_subagent_state(db, wait, id, s(a, 1), s(a, 2));
            unit
        }
        "setSubagentSessionId" => {
            store::set_subagent_session_id(db, id, s(a, 1));
            unit
        }
        "markTurnReported" => {
            store::mark_turn_reported(db, id, int(a, 1), s(a, 2));
            unit
        }
        "claimTurnReport" => store::claim_turn_report(db, id, s(a, 1), s(a, 2), s(a, 3)).into(),
        "recordTurnStarted" => {
            store::record_turn_started(db, id, s(a, 1), s(a, 2));
            unit
        }
        "lastUnreportedTurn" => to(store::last_unreported_turn(db, id)),
        "turnWasReported" => store::turn_was_reported(db, id, s(a, 1)).into(),
        "lastReportedTurnStatus" => to(store::last_reported_turn_status(db, id)),
        "subagentBranchesOf" => to(store::subagent_branches_of(db, id)),
        "runningSubagents" => to(store::running_subagents(db, opt(a, 0))),
        "endedNativeChildren" => to(store::ended_native_children(db)),
        "endedSubagents" => to(store::ended_subagents(db, id, int(a, 1))),
        "addPendingResult" => {
            store::add_pending_result(db, wait, id, arg(a, 1));
            unit
        }
        "markPendingResultRowWritten" => {
            store::mark_pending_result_row_written(db, id, int(a, 1), s(a, 2));
            unit
        }
        "clearPendingResult" => {
            store::clear_pending_result(db, wait, id, int(a, 1), s(a, 2));
            unit
        }
        "pendingResultsOf" => to(store::pending_results_of(db, id)),
        "parentHasPendingResults" => store::parent_has_pending_results(db, id).into(),
        "allPendingResults" => to(store::all_pending_results(db)),
        "isAdoptedSubagent" => store::is_adopted_subagent(db, id).into(),
        "adoptChat" => store::adopt_chat(db, wait, &parse(arg(a, 0))?, s(a, 1)).into(),
        "reparentSubagent" => {
            store::reparent_subagent(db, wait, id, s(a, 1));
            unit
        }
        "releaseSubagentRow" => {
            store::release_subagent_row(db, wait, id);
            unit
        }

        "nativeSubagentToolPolicy" => to(policy::native_subagent_tool_policy(Some(db), &Chats(db), id)
            .map(|p| json!({ "allowed": p.allowed, "noDelegation": p.no_delegation }))),
        "spawnedChildOf" => to(policy::spawned_child_of(db, id)),
        "isSpawnedChildSession" => policy::is_spawned_child_session(Some(db), id).into(),

        "stoppedSubagentChat" => wake::stopped_subagent_chat(db, id).into(),
        "runningTaskOwnsTopic" => wake::running_task_owns_topic(db, id).into(),
        "markSystemChat" => {
            wake::mark_system_chat(db, id, s(a, 1), &topics_server_core::js::iso_time(1000));
            unit
        }
        "isSystemChat" => wake::is_system_chat(db, id).into(),
        "launchedSinceRetired" => {
            let launch: Option<wake::WakeLaunch> = parse(arg(a, 2))?;
            wake::launched_since_retired(db, id, s(a, 1), launch.as_ref()).into()
        }
        "wakeVerdict" => {
            let topic: Option<wake::WakeTopic> = parse(arg(a, 0))?;
            let flags = arg(a, 1);
            let is = |k: &str| flags.get(k) == Some(&json!(true));
            let since = |_: &str| is("since");
            let since: Option<&dyn Fn(&str) -> bool> = if flags.get("since").is_some() { Some(&since) } else { None };
            wake::wake_verdict(topic.as_ref(), |_| is("owned"), |_| is("stopped"), since).into()
        }
        "launchingChatCanWake" => {
            let launch: Option<wake::WakeLaunch> = parse(arg(a, 2))?;
            wake::launching_chat_can_wake(db, &CanWake(arg(a, 0)), s(a, 1), launch.as_ref()).into()
        }

        "listAgentStartCapabilities" => to(delegated::list_agent_start_capabilities(db, id).map_err(said)?),
        "putAgentStartCapability" => to(delegated::put_agent_start_capability(db, ids, &parse(arg(a, 0))?).map_err(said)?),
        "revokeAgentStartCapability" => {
            let i = arg(a, 0);
            let field = |k: &str| i.get(k).and_then(Value::as_str).unwrap_or("");
            delegated::revoke_agent_start_capability(db, field("capabilityId"), field("projectId"), field("revokedByPersonId"), i.get("now").and_then(Value::as_i64).unwrap_or(0))
                .map_err(said)?
                .into()
        }
        "liveAgentStartCapability" => {
            let i = arg(a, 0);
            let principals: Vec<delegated::Principal> = parse(i.get("principals").unwrap_or(&Value::Null))?;
            let project = i.get("projectId").and_then(Value::as_str).unwrap_or("");
            let machine = i.get("canonicalLocalMachineId").and_then(Value::as_str);
            to(delegated::live_agent_start_capability(db, &PathIds, &principals, project, i.get("now").and_then(Value::as_i64).unwrap_or(0), machine, None).map_err(said)?)
        }
        "delegatedPolicyForTask" => to(delegated::delegated_policy_for_task(db, &PathIds, id, int(a, 1), opt(a, 2)).map_err(said)?),
        "queueDelegatedRun" => {
            let i = arg(a, 0);
            let field = |k: &str| i.get(k).and_then(Value::as_str);
            let capability: delegated::AgentStartCapability = parse(i.get("capability").unwrap_or(&Value::Null))?;
            delegated::queue_delegated_run(db, &PathIds, field("taskId").unwrap_or(""), &capability, field("initiatorPersonId"), field("initiatorDeviceId").unwrap_or(""), i.get("now").and_then(Value::as_i64).unwrap_or(0))
                .map_err(|e| e.to_string())?;
            unit
        }
        "appendDelegatedRunAudit" => {
            let machine = arg(a, 1).get("canonicalLocalMachineId").and_then(Value::as_str);
            to(delegated::append_delegated_run_audit(db, &PathIds, &parse(arg(a, 0))?, machine).map_err(said)?)
        }

        "dispatchedTaskCount" => census::dispatched_task_count(db, opt(a, 0)).map_err(said)?.into(),
        "boardChildCount" => census::board_child_count(db, opt(a, 0)).map_err(said)?.into(),
        "liveAgentCount" => census::live_agent_count(db, opt(a, 0)).map_err(said)?.into(),
        "boardTaskForSession" => to(census::board_task_for_session(db, id).map_err(said)?),
        "orphanBoardChildSessions" => to(census::orphan_board_child_sessions(db).map_err(said)?),
        "orphanChatChildSessions" => to(census::orphan_chat_child_sessions(db).map_err(said)?),
        "orphanChildSessions" => to(census::orphan_child_sessions(db).map_err(said)?),
        "boardSpawnRefusal" => {
            let i = arg(a, 0);
            let admission: Option<Option<census::Admission>> = match i.get("resources") {
                Some(r) => Some(parse(r.get("admission").unwrap_or(&Value::Null))?),
                None => None,
            };
            let cap = i.get("cap").and_then(Value::as_f64).unwrap_or(f64::NAN);
            let parent = i.get("parentSessionKey").and_then(Value::as_str).unwrap_or("");
            to(census::board_spawn_refusal(db, parent, cap, admission.as_ref().map(Option::as_ref)).map_err(said)?)
        }
        other => return Err(format!("unknown operation {other}")),
    })
}
