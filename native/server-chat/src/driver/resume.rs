//! Parity operations of the `resume` modules. The fakes below stand for the
//! files other crates own, fed with what Bun's own functions answer.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, params, types::Value as SqlValue, Connection, OptionalExtension};

use crate::ports::*;
use crate::resume::*;

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(text).collect()).unwrap_or_default()
}

fn opt(v: &Value) -> Option<&Value> {
    (!v.is_null()).then_some(v)
}

fn has(list: &Value, what: Option<&str>) -> bool {
    what.is_some_and(|w| list.as_array().is_some_and(|l| l.iter().any(|x| x == w)))
}

struct Plain;

impl Blobs for Plain {
    fn decode_col(&self, value: &SqlValue) -> Option<String> {
        match value {
            SqlValue::Text(s) => Some(s.clone()),
            _ => None,
        }
    }
    fn encode_col(&self, text: &str) -> SqlValue {
        SqlValue::Text(text.to_string())
    }
}

/// The notices as tables Bun computed.
struct Table(Value);

impl Notices for Table {
    fn is_interruption_text(&self, t: &str) -> bool {
        has(&self.0["interruption"], Some(t))
    }
    fn is_restart_notice(&self, t: Option<&str>) -> bool {
        has(&self.0["restart"], t)
    }
    fn is_resumable_cause(&self, c: Option<&Value>) -> bool {
        has(&self.0["resumable"], c.and_then(Value::as_str))
    }
    fn is_outage(&self, c: Option<&Value>) -> bool {
        has(&self.0["outage"], c.and_then(Value::as_str))
    }
    fn is_outside_cause(&self, c: Option<&Value>) -> bool {
        has(&self.0["outside"], c.and_then(Value::as_str))
    }
    fn outage_cut_not_resent(&self, c: Option<&Value>, blocks: &[Value], direct: &dyn Fn() -> bool) -> bool {
        self.is_outage(c) && (blocks.iter().any(|b| b["kind"] == "woken" && b["source"] != "command") || !direct())
    }
    fn cancelled_notice(&self, end: &Value) -> Option<String> {
        self.0["cancelled"][end["cause"].as_str()?].as_str().map(str::to_string)
    }
    fn stop_log_titles(&self) -> (String, String) {
        (text(&self.0["logTitles"][0]), text(&self.0["logTitles"][1]))
    }
}

struct Host {
    args: Value,
    path: PathBuf,
    log: RefCell<Vec<Value>>,
}

impl Host {
    fn note(&self, entry: Value) {
        self.log.borrow_mut().push(entry);
    }
    fn listed(&self, key: &str, session: &str) -> bool {
        has(&self.args[key], Some(session))
    }
}

fn attempt_of(b: &Value) -> i64 {
    if b["kind"] != "ripreso" {
        return 0;
    }
    b["attempt"].as_i64().filter(|a| *a > 0).unwrap_or(1)
}

fn blocks_of(value: SqlValue) -> Vec<Value> {
    match Plain.decode_col(&value).and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        Some(Value::Array(a)) => a,
        _ => Vec::new(),
    }
}

impl ResumeHost for Host {
    fn topic_by_session_key(&self, session: &str) -> Option<TopicRef> {
        let t = self.args["topics"].get(session)?;
        Some(TopicRef { id: t["id"].as_str().map(str::to_string), archived: t["archived"] == true, provider: t["provider"].as_str().map(str::to_string), json: t.clone() })
    }
    fn default_provider(&self) -> Option<String> {
        None
    }
    fn is_streaming(&self, s: &str) -> bool {
        self.listed("streaming", s)
    }
    fn turn_open(&self, s: &str) -> bool {
        self.listed("turnOpen", s)
    }
    fn provider_busy(&self, s: &str) -> bool {
        self.listed("busy", s)
    }
    fn last_turn_end(&self, s: &str) -> Option<RecordedEnd> {
        let e = self.args["ends"].get(s)?;
        Some(RecordedEnd { info: e["info"].clone(), at_ms: e["atMs"].as_f64()? })
    }
    fn booted_at_ms(&self) -> f64 {
        self.args["bootedAtMs"].as_f64().unwrap_or(0.0)
    }
    fn broadcast(&self, frame: Value) {
        self.note(json!({ "broadcast": frame }));
    }
    fn decided(&self, resuming: &[String]) {
        self.note(json!({ "decided": resuming }));
    }
    fn resend_started(&self, s: &str) {
        self.note(json!({ "started": s }));
    }
    fn background_commands(&self, s: &str) -> Vec<BackgroundCommand> {
        self.args["commands"][s]
            .as_array()
            .map(|l| l.iter().map(|c| BackgroundCommand { description: text(&c["description"]), process_id: text(&c["processId"]) }).collect())
            .unwrap_or_default()
    }
    fn abandon_cut(&self, s: &str, failure: Option<&str>) {
        self.note(json!({ "abandon": s, "failure": failure }));
    }
    fn rate_limit_free(&self) -> Option<bool> {
        self.args["rateLimitFree"].as_bool()
    }
    fn may_resume(&self) -> Option<resume_gate::ResumeRefusal> {
        match self.args["refusal"].as_str() {
            Some("quiet") => Some(resume_gate::ResumeRefusal::Quiet),
            Some("not_primary") => Some(resume_gate::ResumeRefusal::NotPrimary),
            _ => None,
        }
    }
    fn send(&self, s: &str, body: String) -> Receiver<RouteHead> {
        self.note(json!({ "send": body }));
        let (tx, rx) = channel();
        let route = &self.args["routes"][s];
        let status = route["status"].as_u64().unwrap_or(200) as u16;
        if route["reply"] == true {
            if let Ok(db) = Connection::open(&self.path) {
                let _ = db.execute(
                    "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES (?, ?, 'assistant', 'resumed', '2999-01-01T00:00:00.000Z', 999)",
                    params![format!("reply-{s}"), s],
                );
            }
        }
        let _ = tx.send(if route["throw"] == true {
            RouteHead::Failed("boom".into())
        } else if status < 300 {
            RouteHead::Accepted { status, drained: None }
        } else {
            RouteHead::Refused { status, error: route["error"].as_str().map(str::to_string), code: route["code"].as_str().map(str::to_string) }
        });
        rx
    }
    fn provider_hold_key(&self, provider: &str) -> Option<String> {
        self.args["holdKeys"][provider].as_str().map(str::to_string)
    }
    fn provider_hold(&self, _now: f64, key: &str) -> Option<ProviderHoldNow> {
        let h = self.args["holds"].get(key)?;
        Some(ProviderHoldNow { window: text(&h["window"]), reason: text(&h["reason"]) })
    }
    fn last_api_answer_ms(&self) -> f64 {
        self.args["lastApiAnswerMs"].as_f64().unwrap_or(0.0)
    }
    fn has_waiting_ask(&self, calls: Option<&str>, blocks: Option<&str>) -> bool {
        [calls, blocks].iter().flatten().any(|t| t.contains("\"waiting_for_input\""))
    }
    fn last_conversation_row(&self, db: &Connection, session: &str, below: Option<i64>) -> rusqlite::Result<Option<ConversationRow>> {
        let mut statement = db.prepare("SELECT id, role, blocks, timestamp FROM messages WHERE session_key = ? AND rowid < ? ORDER BY rowid DESC")?;
        let mut rows = statement.query(params![session, below.unwrap_or(i64::MAX)])?;
        while let Some(r) = rows.next()? {
            let row = ConversationRow { id: r.get(0)?, role: r.get(1)?, blocks: r.get(2)?, timestamp: r.get(3)? };
            let blocks = blocks_of(row.blocks.clone());
            if blocks.is_empty() || !blocks.iter().all(|b| b["kind"] == "background-notice") {
                return Ok(Some(row));
            }
        }
        Ok(None)
    }
    fn not_steered_row(&self) -> String {
        text(&self.args["notSteeredSql"])
    }
    fn machine_row_sql(&self) -> String {
        text(&self.args["machineSql"])
    }
    fn orphan_error_texts(&self) -> Vec<String> {
        strings(&self.args["orphanTexts"])
    }
    fn subagent_cut_not_owed(&self, _db: &Connection, s: &str) -> bool {
        self.listed("notOwed", s)
    }
    fn hold_if_paused(&self, _db: &Connection, _topic: Option<&str>, s: &str) -> bool {
        self.listed("paused", s)
    }
    fn resend_chain_of(&self, db: &Connection, session: &str, message: &str) -> rusqlite::Result<Option<ResendChain>> {
        let row: Option<(String, i64, i64, Option<String>)> = db
            .query_row(
                "SELECT message_id, attempts, free_probes, last_copy_id FROM resend_counts WHERE session_key = ?1 AND (message_id = ?2 OR last_copy_id = ?2) ORDER BY message_id = ?2 DESC LIMIT 1",
                [session, message],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        Ok(row.map(|(message_id, attempts, free_probes, _)| ResendChain { message_id, attempts, free_probes }))
    }
    fn chat_has_counts(&self, db: &Connection, session: &str) -> rusqlite::Result<bool> {
        Ok(db.query_row("SELECT 1 FROM resend_counts WHERE session_key = ? LIMIT 1", [session], |_| Ok(())).optional()?.is_some())
    }
    fn attempts_on_row(&self, blocks: &[Value]) -> i64 {
        blocks.iter().map(attempt_of).max().unwrap_or(0)
    }
    fn attempts_in_chain(&self, db: &Connection, session: &str, row: &str) -> rusqlite::Result<i64> {
        let mut max = 0;
        let mut id = Some(row.to_string());
        for hop in 0..64 {
            let Some(current) = id else { break };
            let found: Option<(String, SqlValue, Option<String>)> = db
                .query_row("SELECT role, blocks, parent_id FROM messages WHERE id = ? AND session_key = ?", [current.as_str(), session], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()?;
            let Some((role, blocks, parent)) = found else { break };
            if role == "assistant" {
                let n = self.attempts_on_row(&blocks_of(blocks));
                if n == 0 && hop > 0 {
                    break;
                }
                max = max.max(n);
            }
            id = parent;
        }
        Ok(max)
    }
    fn record_resend(&self, db: &Connection, session: &str, c: &ResendChain) -> rusqlite::Result<()> {
        db.execute(
            "INSERT INTO resend_counts (message_id, session_key, attempts, free_probes, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(message_id) DO UPDATE SET attempts = excluded.attempts, free_probes = excluded.free_probes, updated_at = excluded.updated_at",
            params![c.message_id, session, c.attempts, c.free_probes, "2000-01-01T00:00:00.000Z"],
        )?;
        Ok(())
    }
}

/// The stale sweep's server: a picture of it, and the log of what was asked.
struct Stale {
    args: Value,
    order: Vec<String>,
    streams: HashMap<String, StreamInfo>,
    log: Vec<Value>,
}

impl Stale {
    fn flag(&self, key: &str, session: &str) -> Option<bool> {
        self.args[key][session].as_bool()
    }
}

impl StaleHost for Stale {
    fn now_ms(&self) -> f64 {
        self.args["now"].as_f64().unwrap_or(0.0)
    }
    fn timeout_ms(&self) -> f64 {
        self.args["timeoutMs"].as_f64().unwrap_or(0.0)
    }
    fn sessions(&self) -> Vec<String> {
        self.order.clone()
    }
    fn stream(&self, s: &str) -> Option<StreamInfo> {
        self.streams.get(s).cloned()
    }
    fn drop_stream(&mut self, s: &str) {
        self.streams.remove(s);
        self.log.push(json!(["drop", s]));
    }
    fn message_by_id(&self, id: &str) -> Option<Value> {
        opt(&self.args["messages"][id]).cloned()
    }
    fn human_hold_age_ms(&self, s: &str) -> Option<f64> {
        self.args["askAge"][s].as_f64()
    }
    fn child_alive(&self, s: &str) -> Option<bool> {
        self.flag("alive", s)
    }
    fn waiting_on_our_checks(&self, s: &str) -> bool {
        self.flag("checks", s) == Some(true)
    }
    fn frozen_ms_since(&self, s: &str, _since: f64) -> f64 {
        self.args["frozen"][s].as_f64().unwrap_or(0.0)
    }
    fn resync_stream(&mut self, s: &str) {
        self.log.push(json!(["resync", s]));
    }
    fn cancel_ask(&mut self, s: &str, reason: &str) {
        self.log.push(json!(["cancelAsk", s, reason]));
    }
    fn update_stream_activity(&mut self, s: &str) {
        let now = self.now_ms() + 5.0;
        if let Some(stream) = self.streams.get_mut(s) {
            stream.last_activity_ms = now;
        }
        self.log.push(json!(["activity", s]));
    }
    fn topic_id(&self, s: &str) -> Option<String> {
        self.args["topicIds"][s].as_str().map(str::to_string)
    }
    fn abort_provider(&mut self, s: &str) -> Result<(), String> {
        self.log.push(json!(["abortProvider", s]));
        Ok(())
    }
    fn end_stream(&mut self, s: &str) -> Vec<InterruptedTool> {
        self.log.push(json!(["endStream", s]));
        self.streams.remove(s);
        self.args["interrupted"][s]
            .as_array()
            .map(|l| l.iter().map(|t| InterruptedTool { id: text(&t["id"]), error: t["error"].as_str().map(str::to_string), ended_at: opt(&t["endedAt"]).cloned() }).collect())
            .unwrap_or_default()
    }
    fn broadcast(&mut self, frame: Value) {
        self.log.push(json!(["broadcast", frame]));
    }
    fn finalize_message(&mut self, id: &str, marker: Option<&str>, interruption: Value) {
        self.log.push(json!(["finalize", id, marker, interruption["text"], interruption["cause"]]));
    }
    fn record_turn_end(&mut self, s: &str) {
        self.log.push(json!(["turnEnd", s]));
    }
    fn abort_stream(&mut self, s: &str) -> Result<(), String> {
        self.log.push(json!(["abortStream", s]));
        Ok(())
    }
    fn warn(&mut self, m: String) {
        self.log.push(json!(["warn", m]));
    }
    fn info(&mut self, m: String) {
        self.log.push(json!(["info", m]));
    }
    fn pending_ask_defers(&self, _age: f64, alive: Option<bool>) -> bool {
        alive != Some(false)
    }
    fn stale_verdict(&self, i: &StaleInputs) -> String {
        let step = if i.already_resynced { "extend" } else { "rescue" };
        if i.silent_ms <= i.timeout_ms {
            "ok"
        } else if i.child_alive != Some(true) {
            "finalize"
        } else if i.tool_running {
            if i.waiting_on_our_checks || i.tool_running_ms.unwrap_or(0.0) < 1_800_000.0 { step } else { "hung" }
        } else if i.true_silence_ms >= 600_000.0 {
            "frozen"
        } else {
            step
        }
        .to_string()
    }
    fn announce_turn_ended(&mut self, s: &str) {
        self.log.push(json!(["turnEnded", s]));
    }
    fn attention_turn_ended(&mut self, _topic: &str) {}
}

struct Hold(std::sync::Mutex<Vec<Value>>);

impl HumanHold for Hold {
    fn changed(&self, c: HoldChange) {
        let mut entry = Map::new();
        entry.insert("sessionKey".into(), c.session_key.into());
        entry.insert("phase".into(), if c.held { "held" } else { "released" }.into());
        entry.insert("source".into(), c.source.into());
        if let Some(id) = c.id {
            entry.insert("id".into(), id.into());
            entry.insert("text".into(), c.text.into());
        }
        if let Ok(mut log) = self.0.lock() {
            log.push(Value::Object(entry));
        }
    }
}

/// Replays a list of calls on the permission bridge.
fn permission_script(steps: &Value) -> Value {
    use permission_bridge::*;
    let hold = Arc::new(Hold(Default::default()));
    let bridge = PermissionBridge::new(hold.clone());
    let mut legs = HashMap::new();
    let mut out = Vec::new();
    for step in steps.as_array().map(Vec::as_slice).unwrap_or_default() {
        let a = |i: usize| text(&step[i]);
        let now = |i: usize| step[i].as_i64().unwrap_or(0);
        out.push(match a(0).as_str() {
            "begin" => json!(bridge.begin(&a(1), &a(2), now(3), now(4), step[5].as_str())),
            "wait" => {
                legs.insert(a(3), bridge.begin_wait(&a(1), &a(2), now_ms()));
                Value::Null
            }
            "result" => match legs.remove(&a(1)).map(|leg| leg.wait(std::time::Duration::from_millis(20))) {
                Some(Ok(decision)) => json!({ "ok": decision }),
                Some(Err(e)) => json!({ "code": match e.code { WaitFailure::Timeout => "timeout", WaitFailure::Cancelled => "cancelled", WaitFailure::Superseded => "superseded" }, "message": e.message }),
                None => Value::Null,
            },
            "deliver" => json!(bridge.deliver(&a(1), &a(2), &a(3), now_ms(), DEFAULT_BUFFER_TTL_MS)),
            "taken" => json!(bridge.take_buffered(&a(1), &a(2), now_ms())),
            "has" => json!(bridge.has_pending(&a(1), &a(2))),
            "alias" => {
                bridge.alias(&a(1), &a(2), &a(3));
                Value::Null
            }
            "resolve" => json!(bridge.resolve(&a(1), &a(2))),
            "allowAll" => Value::Array(bridge.allow_pending(&a(1), now_ms()).into_iter().map(|(t, rows)| json!({ "toolUseId": t, "rowIds": rows })).collect()),
            "sessionHas" => json!(bridge.session_has_pending(&a(1))),
            "age" => json!(bridge.age_ms(&a(1), &a(2), now(3))),
            "oldest" => json!(bridge.pending_age_ms(&a(1), now(2))),
            "cancel" => {
                bridge.cancel(&a(1), &a(2), &a(3));
                Value::Null
            }
            "cancelAll" => {
                bridge.cancel_session(&a(1), &a(2));
                Value::Null
            }
            "end" => {
                bridge.end(&a(1), &a(2));
                Value::Null
            }
            _ => Value::Null,
        });
    }
    let holds = hold.0.lock().map(|h| h.clone()).unwrap_or_default();
    json!({ "out": out, "holds": holds })
}

fn now_ms() -> i64 {
    topics_server_core::js::now_ms()
}

struct Side {
    args: Value,
    log: RefCell<Vec<Value>>,
}

impl SideHost for Side {
    fn prefix(&self) -> String {
        text(&self.args["prefix"])
    }
    fn is_streaming(&self, s: &str) -> bool {
        has(&self.args["streaming"], Some(s))
    }
    fn discard_session(&self, s: &str) -> Result<(), String> {
        if has(&self.args["undiscardable"], Some(s)) {
            return Err("Claude provider cannot discard ephemeral sessions".into());
        }
        self.log.borrow_mut().push(json!(["discard", s]));
        Ok(())
    }
    fn stop_processes(&self, id: &str) {
        self.log.borrow_mut().push(json!(["stop", id]));
    }
    fn topic(&self, db: &Connection, id: &str) -> Option<SideTopic> {
        db.query_row("SELECT id, session_key, created_at FROM topics WHERE id = ?", [id], |r| Ok(SideTopic { id: r.get(0)?, session_key: r.get(1)?, created_at: r.get(2)? })).ok()
    }
    fn now_ms(&self) -> f64 {
        self.args["now"].as_f64().unwrap_or(0.0)
    }
}

/// Real git over a folder of checkouts.
struct Git(PathBuf);

impl Checkouts for Git {
    fn salvage(&self, _: &Path, _: &Path) -> Option<String> {
        None
    }
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOut {
        match std::process::Command::new("git").args(args).current_dir(cwd).output() {
            Ok(o) => GitOut { code: o.status.code().unwrap_or(-1), stdout: String::from_utf8_lossy(&o.stdout).into_owned() },
            Err(_) => GitOut { code: -1, stdout: String::new() },
        }
    }
    fn scratch_dir(&self) -> PathBuf {
        self.0.clone()
    }
    fn scratch_id(&self, key: &str) -> String {
        key.to_string()
    }
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        let file = std::fs::read_to_string(path.join(".git")).ok()?;
        let admin = PathBuf::from(file.strip_prefix("gitdir:")?.trim());
        let common = admin.parent().filter(|p| p.ends_with("worktrees"))?.parent()?;
        if common.ends_with(".git") { common.parent().map(Path::to_path_buf) } else { Some(common.to_path_buf()) }
    }
}

struct Pictures;

impl AskImages for Pictures {
    fn clean_image_ref(&self, v: Option<&Value>) -> Option<String> {
        v?.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
    }
    fn clean_image_refs(&self, v: Option<&Value>) -> Vec<String> {
        v.and_then(Value::as_array).map(|l| l.iter().filter_map(|i| self.clean_image_ref(Some(i))).take(8).collect()).unwrap_or_default()
    }
    fn question_image_count(&self, images: &[String], options: &Value) -> usize {
        images.len() + options.as_array().map_or(0, |o| o.iter().filter(|o| o["image"].is_string()).count())
    }
}

fn ask_rows(v: &Value) -> Vec<question_outlives_asker::AskRow> {
    let column = |v: &Value| v.as_str().map(str::to_string);
    v.as_array()
        .map(|l| l.iter().map(|r| question_outlives_asker::AskRow { id: text(&r["id"]), tool_calls: column(&r["tool_calls"]), blocks: column(&r["blocks"]) }).collect())
        .unwrap_or_default()
}

fn row_to_judge(v: &Value) -> ripresa_boot::RowToJudge {
    let flag = |k: &str| v[k] == true;
    ripresa_boot::RowToJudge {
        session_key: text(&v["sessionKey"]),
        role: text(&v["ruolo"]),
        blocks: v["blocks"].as_array().cloned(),
        timestamp_ms: v["timestampMs"].as_f64().unwrap_or(f64::NAN),
        attempts: v["attempts"].as_i64().unwrap_or(0),
        streaming: flag("streaming"),
        provider_busy: flag("providerBusy"),
        last_turn_end: v["lastTurnEnd"].get("info").map(|info| RecordedEnd { info: info.clone(), at_ms: v["lastTurnEnd"]["atMs"].as_f64().unwrap_or(0.0) }),
        bound_to_card: flag("boundToCard"),
        card_landed: flag("cardLanded"),
        card_in_progress: flag("cardInProgress"),
        answers_message: flag("answersMessage"),
        compacted: flag("compacted"),
        open_question: flag("openQuestion"),
    }
}

fn verdict_name(v: crate::api::ResumeVerdict) -> &'static str {
    use crate::api::ResumeVerdict::*;
    match v {
        Resend => "resend",
        Capped => "capped",
        No => "no",
        Unanswered => "unanswered",
    }
}

fn run(op: &str, args: &Value) -> Result<Value, String> {
    let said = |e: rusqlite::Error| e.to_string();
    let open = || Connection::open(Path::new(args["db"].as_str().unwrap_or(""))).map_err(said);
    let a = &args;
    Ok(match op {
        "verdict" => {
            let notices = Table(a["notices"].clone());
            let now = a["now"].as_f64().unwrap_or(0.0);
            Value::Array(a["rows"].as_array().map(Vec::as_slice).unwrap_or_default().iter().map(|r| verdict_name(ripresa_boot::resume_verdict(&notices, &row_to_judge(r), now)).into()).collect())
        }
        "attemptOf" => Value::Array(a["bodies"].as_array().map(Vec::as_slice).unwrap_or_default().iter().map(|b| json!(ripresa_boot::resume_attempt_of(b))).collect()),
        "note" => {
            let commands: Vec<BackgroundCommand> = a["commands"]
                .as_array()
                .map(|l| l.iter().map(|c| BackgroundCommand { description: text(&c["description"]), process_id: text(&c["processId"]) }).collect())
                .unwrap_or_default();
            ripresa_boot::restart_continuation_note(&commands, a["cutBy"] == "error").into()
        }
        "notices" => {
            let notices = Table(a["notices"].clone());
            let restarted = a["restarted"] == true;
            json!([
                resume_notices::unanswered_notice(&notices, restarted, opt(&a["end"])),
                resume_notices::cap_notice(4, resume_notices::cap_last_cut(restarted, opt(&a["cause"]))),
            ])
        }
        "sweep" => {
            let db = open()?;
            let host = Host { args: (*a).clone(), path: PathBuf::from(text(&a["db"])), log: Default::default() };
            let notices = Table(a["notices"].clone());
            let sweeper = ripresa_boot::ResumeSweeper::default();
            let sweep = ripresa_boot::Sweep { db: &db, host: &host, blobs: &Plain, notices: &notices };
            ripresa_boot::resume_interrupted_turns(&sweeper, &sweep, ripresa_boot::Ceilings::default(), a["only"].as_str());
            Value::Array(host.log.into_inner())
        }
        "partialSweep" => {
            let db = open()?;
            let kept = boot_partial_sweep::KeptPartials::default();
            let live = strings(&a["live"]).into_iter().collect();
            let result = kept.run_boot_partial_sweep(&db, a["confirmed"] == true, &live).map_err(said)?;
            let closed: Vec<usize> = strings(&a["close"]).iter().map(|s| kept.close_kept_partials(&db, s)).collect::<rusqlite::Result<_>>().map_err(said)?;
            json!({ "cleared": result.cleared, "kept": result.kept, "closed": closed })
        }
        "frames" => json!([
            boot_partial_sweep::restart_notification_frame("t", "s", "i", &text(&a["text"]), None),
            boot_partial_sweep::thread_changed_frame(&json!({ "id": "t" }), "s"),
        ]),
        "stale" => {
            let order = strings(&a["order"]);
            let streams = order
                .iter()
                .map(|s| {
                    let v = &a["streams"][s];
                    (s.clone(), StreamInfo { session_key: s.clone(), last_activity_ms: v["lastActivityMs"].as_f64().unwrap_or(f64::NAN), message_id: text(&v["messageId"]) })
                })
                .collect();
            let mut host = Stale { args: (*a).clone(), order, streams, log: Vec::new() };
            let mut state = stale_stream_sweep::SweepState::default();
            let mut ticks = Vec::new();
            for now in a["ticks"].as_array().map(Vec::as_slice).unwrap_or_default() {
                host.args["now"] = now.clone();
                let outcomes = stale_stream_sweep::sweep_stale_streams(&mut host, &mut state);
                ticks.push(json!({
                    "outcomes": outcomes.iter().map(|(s, o)| json!([s, format!("{o:?}").to_lowercase()])).collect::<Vec<_>>(),
                    "log": std::mem::take(&mut host.log),
                }));
            }
            Value::Array(ticks)
        }
        "foreground" => Value::Array(
            a["cases"].as_array().map(Vec::as_slice).unwrap_or_default().iter()
                .map(|c| stale_stream_sweep::foreground_tool_hold(opt(c), a["now"].as_f64().unwrap_or(0.0), stale_stream_sweep::FOREGROUND_TOOL_HOLD_MS).into())
                .collect(),
        ),
        "paint" => {
            let row = opt(&a["row"]).map(|r| permission_paint::PaintRow { tool_calls: r["tool_calls"].as_str().map(str::to_string), blocks: r["blocks"].as_str().map(str::to_string) });
            let (id, name) = (text(&a["id"]), text(&a["name"]));
            let d = permission_paint::decide_permission_paint(row.as_ref(), &id, &name);
            json!([{ "targetId": d.target_id, "aliasTo": d.alias_to, "alreadyPainted": d.already_painted }, permission_paint::tool_name_on_row(row.as_ref(), &id)])
        }
        "permission" => permission_script(&a["steps"]),
        "decision" => Value::Array(
            a["values"].as_array().map(Vec::as_slice).unwrap_or_default().iter()
                .map(|v| {
                    let s = v.as_str().unwrap_or("");
                    json!([shared_permission_decision::is_permission_decision(v), shared_permission_decision::cli_decision_for(s), shared_permission_decision::decision_frees_session(s)])
                })
                .collect(),
        ),
        "plan" => {
            let words = PlanWords { approve_label: text(&a["words"][0]), reject_label: text(&a["words"][1]), question: text(&a["words"][2]) };
            let found = plan_approval::find_plan_awaiting_approval(a["blocks"].as_array().map(Vec::as_slice).unwrap_or_default());
            let ask = plan_approval::should_ask_plan_approval(&text(&a["reason"]), &text(&a["mode"]), found.is_some());
            json!([plan_approval::plan_approval_schema(&words), found.map(|(id, t)| json!({ "toolCallId": id, "text": t })), ask, plan_approval::is_plan_approval_answer(&words, &a["response"])])
        }
        "question" => {
            use question_outlives_asker as q;
            let rows = ask_rows(&a["rows"]);
            let id = text(&a["id"]);
            let leg: Option<Vec<String>> = a["legQuestions"].as_array().map(|_| strings(&a["legQuestions"]));
            let stored = q::stored_tool_call(&rows, &id);
            let open = opt(&a["open"]).map(|o| q::OpenAsk { tool_call_id: o["toolCallId"].as_str().map(str::to_string), questions: o["questions"].as_array().map(|_| strings(&o["questions"])) });
            let route = match q::route_answer(&id, stored.as_ref(), open.as_ref(), a["legCallId"].as_str()) {
                q::AnswerRoute::Asker => "asker",
                q::AnswerRoute::Message => "message",
                q::AnswerRoute::NotCurrent => "not-current",
            };
            let empty = Map::new();
            json!({
                "stored": stored,
                "there": q::asker_still_there(a["pending"] == true, stored.as_ref()),
                "route": route,
                "live": q::live_question_call_id(&rows, leg.as_deref()),
                "texts": q::question_texts(stored.as_ref()),
                "message": q::answer_as_next_message(&leg.clone().unwrap_or_default(), a["answers"].as_object().unwrap_or(&empty)),
                "recorded": q::answer_recorded_on_row(&rows, &a["legRaw"]),
                "open": q::open_questions_on_rows(&rows).into_iter().map(|(row, call)| json!({ "rowId": row, "call": call })).collect::<Vec<_>>(),
                "waiting": q::tool_call_waiting_on_rows(&rows, &id),
                "has": q::session_has_open_question(&rows),
            })
        }
        "openQuestions" => {
            use open_questions as o;
            let db = open()?;
            let mut out = Vec::new();
            for step in a["steps"].as_array().map(Vec::as_slice).unwrap_or_default() {
                let s = |i: usize| text(&step[i]);
                out.push(match s(0).as_str() {
                    "ask" => {
                        let class = topics_server_shared::shared::ask_class::parse_person_ask_class(&step[5]);
                        let body = o::QuestionBody { class, images: strings(&step[3]), options: step[4].clone(), ..Default::default() };
                        o::ask_open_question(&db, &Pictures, &s(1), &s(2), &body).map_err(said)?
                    }
                    "list" => Value::Array(o::list_open_questions(&db, &Pictures, &s(1)).map_err(said)?),
                    "all" => Value::Array(o::list_all_open_questions(&db, &Pictures).map_err(said)?),
                    "close" => json!(o::close_open_question(&db, &Pictures, &s(1), &s(2), &s(3)).map_err(said)?),
                    "answered" => json!(o::close_questions_answered_by(&db, &Pictures, &s(1), &s(2)).map_err(said)?),
                    "normalize" => Value::Array(o::normalize_options(&Pictures, &step[1])),
                    _ => Value::Null,
                });
            }
            Value::Array(out)
        }
        "answers" => Value::Array(
            a["texts"].as_array().map(Vec::as_slice).unwrap_or_default().iter()
                .map(|t| {
                    use shared_open_questions::*;
                    let t = t.as_str().unwrap_or("");
                    let parts: Vec<Value> = split_open_question_answers(t)
                        .into_iter()
                        .map(|p| match p {
                            OpenQuestionPart::Text(text) => json!({ "kind": "text", "text": text }),
                            OpenQuestionPart::Answer { lead, question, answer } => json!({ "kind": "answer", "lead": lead, "question": question, "answer": answer }),
                        })
                        .collect();
                    json!([parts, readable_answers(t), answers_open_question(t, "0123456789", "Which one?")])
                })
                .collect(),
        ),
        "nativeBoot" => {
            use boot_native_turns::*;
            let sessions: Vec<NativeBrokerSession> = a["sessions"].as_array().map(|l| {
                l.iter().map(|s| NativeBrokerSession { id: text(&s["id"]), session_key: text(&s["sessionKey"]), alive: s["alive"] == true, end_offset: s["endOffset"].as_f64().unwrap_or(0.0), created_at: s["createdAt"].as_f64() }).collect()
            }).unwrap_or_default();
            let r = classify_native_boot_sessions(&sessions, a["detached"] == true, |sk| a["since"][sk].as_f64());
            let claims: Vec<TurnOwnerClaim> = a["claims"].as_array().map(|l| l.iter().map(|c| TurnOwnerClaim { name: text(&c["name"]), claims: c["claims"] == true, alive: c["alive"] == true }).collect()).unwrap_or_default();
            json!([{ "alive": r.alive, "endedWhileDown": r.ended_while_down, "kill": r.kill }, pick_turn_owner(&claims)])
        }
        "queries" => {
            let db = open()?;
            let host = Host { args: (*a).clone(), path: PathBuf::from(text(&a["db"])), log: Default::default() };
            let notices = Table(a["notices"].clone());
            let sweep = ripresa_boot::Sweep { db: &db, host: &host, blobs: &Plain, notices: &notices };
            let now = a["now"].as_f64().unwrap_or(0.0);
            let mut out = Vec::new();
            for q in a["rows"].as_array().map(Vec::as_slice).unwrap_or_default() {
                let (sk, row, topic) = (text(&q["sk"]), text(&q["row"]), text(&q["topic"]));
                let hold = ripresa_boot::card_hold(&db, &topic);
                out.push(json!([
                    sweep.answers_persons_message(&sk, &row).map_err(said)?,
                    sweep.direct_answer_now(&sk, &row).map_err(said)?,
                    sweep.is_chats_last_word(&sk, &row).map_err(said)?,
                    sweep.outage_cut_picked_up(&sk, &row, Some(&topic)).map_err(said)?,
                    sweep.outage_resend_owed(&sk, &topic, false, now).map_err(said)?,
                    sweep.cut_turn_resumable(&sk, now).map_err(said)?,
                    { "bound": hold.bound, "landed": hold.landed, "inProgress": hold.in_progress },
                ]));
            }
            for q in a["wakes"].as_array().map(Vec::as_slice).unwrap_or_default() {
                let next = sweep
                    .outage_resend_attempt(&text(&q["sk"]), &text(&q["id"]), &text(&q["wakeId"]), q["blocks"].as_array().map(Vec::as_slice), q["timestampMs"].as_f64().unwrap_or(0.0))
                    .map_err(said)?;
                out.push(json!(next.map(|c| json!({ "messageId": c.message_id, "attempts": c.attempts, "freeProbes": c.free_probes }))));
            }
            Value::Array(out)
        }
        "side" => {
            let db = open()?;
            let host = Side { args: (*a).clone(), log: Default::default() };
            let removed = side_question::cleanup_stale_side_questions(&db, &host).map_err(said)?;
            let mut errors = Vec::new();
            for id in strings(&a["delete"]) {
                if let Some(topic) = host.topic(&db, &id) {
                    errors.push(side_question::delete_side_question(&db, &host, &topic).err());
                }
            }
            json!({ "removed": removed, "errors": errors, "log": host.log.into_inner() })
        }
        "nativeSweep" => {
            let checkouts = Git(PathBuf::from(text(&a["dir"])));
            let locks = native_chat_lock::NativeChatLocks::default();
            let live = strings(&a["live"]);
            let options = native_chat_sweep::SweepOptions {
                now_ms: a["now"].as_f64(),
                max_per_run: a["max"].as_u64().map_or(native_chat_sweep::NATIVE_CHAT_SWEEP_MAX, |m| m as usize),
                list_only: std::sync::Arc::new({
                    let listing = a["listOnly"] == true;
                    move || listing
                }),
                ..Default::default()
            };
            let report = native_chat_sweep::sweep_native_chat_checkouts(&checkouts, &locks, &|| live.clone(), options);
            let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            json!({
                "removed": report.removed.iter().map(|p| name(p)).collect::<Vec<_>>(),
                "kept": report.kept.iter().map(|(p, why)| json!([name(p), why])).collect::<Vec<_>>(),
            })
        }
        "personKey" => {
            let approvals = person_key_approval::PersonKeyApprovals::default();
            Value::Array(
                a["steps"].as_array().map(Vec::as_slice).unwrap_or_default().iter()
                    .map(|step| {
                        let (kind, fingerprint, now) = (text(&step[0]), text(&step[1]), step[2].as_i64().unwrap_or(0));
                        match kind.as_str() {
                            "approve" => {
                                approvals.approve(&fingerprint, now);
                                Value::Null
                            }
                            "consume" => approvals.consume(&fingerprint, now).into(),
                            _ => approvals.may_announce(now).into(),
                        }
                    })
                    .collect(),
            )
        }
        "prose" => Value::Array(
            a["cases"].as_array().map(Vec::as_slice).unwrap_or_default().iter()
                .map(|c| {
                    let parsed = c["parsed"].get("question").map(|q| (text(q), strings(&c["parsed"]["options"])));
                    shared_question_prose::question_to_prose(&text(&c["content"]), |_| parsed.clone()).into()
                })
                .collect(),
        ),
        "rescue" => {
            struct Owner(Value);
            impl stale_stream_sweep::RescueOwner for Owner {
                fn name(&self) -> String {
                    self.0["name"].as_str().unwrap_or("?").to_string()
                }
                fn resync_stream(&self, _s: &str) -> Option<Result<bool, String>> {
                    match &self.0["resync"] {
                        Value::Bool(b) => Some(Ok(*b)),
                        Value::String(e) => Some(Err(e.clone())),
                        _ => None,
                    }
                }
            }
            let mut log = Vec::new();
            let owner = opt(&a["owner"]).map(|o| Owner(o.clone()));
            let ok = stale_stream_sweep::rescue_by_owner("s", owner.as_ref().map(|o| o as &dyn stale_stream_sweep::RescueOwner), |m| log.push(m));
            json!([ok, log])
        }
        _ => return Err("unhandled".into()),
    })
}

/// `None`: not an operation of this group.
pub fn dispatch(op: &str, args: &Value) -> Option<Result<Value, String>> {
    let op = op.strip_prefix("resume.")?;
    Some(run(op, args))
}

