//! The other half of `parity_integrations.test.ts`: one JSON request per line
//! on stdin, one answer per line. The ports are scripted fakes.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{types::Value as Sql, Connection};
use topics_server_system_around::integrations::ports::*;
use topics_server_system_around::integrations::*;

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(s).collect()).unwrap_or_default()
}

fn env(v: &Value) -> jsx::Env {
    v.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), s(v))).collect()).unwrap_or_default()
}

/// Every fake: the script is the input, the calls are recorded.
struct Fake {
    input: Value,
    calls: RefCell<Vec<Value>>,
    clock: RefCell<i64>,
    counts: RefCell<HashMap<String, usize>>,
}

impl Fake {
    fn new(input: &Value) -> Self {
        Fake { input: input.clone(), calls: RefCell::default(), clock: RefCell::new(input["now"].as_i64().unwrap_or(0)), counts: RefCell::default() }
    }
    fn call(&self, entry: Value) {
        self.calls.borrow_mut().push(entry);
    }
    /// The next of a scripted list, the last one repeating.
    fn next(&self, key: &str) -> Value {
        let mut counts = self.counts.borrow_mut();
        let at = counts.entry(key.into()).or_insert(0);
        let list = self.input[key].as_array();
        let out = list.and_then(|l| l.get(*at).or_else(|| l.last())).cloned().unwrap_or(Value::Null);
        *at += 1;
        out
    }
    fn scripted(&self, argv: &str) -> GitOut {
        for rule in self.input["script"].as_array().into_iter().flatten() {
            if argv.contains(&s(&rule[0])) {
                return GitOut { code: rule[1]["code"].as_i64().unwrap_or(0) as i32, stdout: s(&rule[1]["stdout"]), stderr: s(&rule[1]["stderr"]) };
            }
        }
        GitOut::default()
    }
    fn done(&self, result: Value) -> Value {
        json!({ "result": result, "calls": *self.calls.borrow() })
    }
}

impl Git for Fake {
    fn git(&self, _cwd: &str, args: &[&str], _env: &[(&str, &str)]) -> Result<GitOut, String> {
        if self.input["realGit"] == true {
            return Real.git(_cwd, args, _env);
        }
        let line = args.join(" ");
        self.call(json!(format!("git {line}")));
        Ok(self.scripted(&line))
    }
}

impl ReleaseHost for Fake {
    fn run(&self, argv: &[&str], _cwd: &str, _cap: Option<u64>) -> Result<GitOut, String> {
        let line = argv.join(" ");
        self.call(json!(line));
        if line.starts_with("bun run scripts/build-client.ts") && self.input["index"] == true {
            let out = Path::new(argv[argv.len() - 1]);
            let _ = std::fs::create_dir_all(out);
            let _ = std::fs::write(out.join("index.html"), "x");
        }
        Ok(self.scripted(&line))
    }
    fn touches_server(&self, files: Option<&[String]>) -> bool {
        files.is_none_or(|f| f.iter().any(|f| f.starts_with("server/") || f == "server.ts" || f.starts_with("shared/")))
    }
    fn reading(&self) -> Result<production_release::WindowReading, String> {
        serde_json::from_value(self.next("readings")).map_err(|e| e.to_string())
    }
    fn request_restart(&self) {
        self.call(json!("restart"));
    }
    fn sleep_ms(&self, ms: i64) {
        *self.clock.borrow_mut() += ms;
    }
    fn now_ms(&self) -> i64 {
        *self.clock.borrow()
    }
    fn log(&self, line: &str) {
        self.call(json!(format!("log {line}")));
    }
    fn link_modules(&self, _: &str, _: &str) -> Result<(), String> {
        self.call(json!("link"));
        Ok(())
    }
    fn publish(&self, _: &str, _: &str) -> Option<String> {
        self.call(json!("publish"));
        self.input["broken"].as_str().map(str::to_string)
    }
}

impl IntegrationHost for Fake {
    fn integration_branch_prefix(&self) -> String {
        "topics/integrazione-".into()
    }
    fn scratch_root(&self) -> Result<PathBuf, String> {
        Ok(s(&self.input["scratch"]).into())
    }
    fn await_ci(&self, _cwd: &str, sha: &str, task: &str, _checks: &[Value]) -> Result<(Vec<Value>, Option<(String, String)>), String> {
        self.call(json!(format!("ci {sha} {task}")));
        let answer = self.next("ci");
        let fault = answer["fault"].as_array().map(|f| (s(&f[0]), s(&f[1])));
        Ok((answer["runs"].as_array().cloned().unwrap_or_default(), fault))
    }
    fn close_draft(&self, _cwd: &str, branch: &str, reason: &str) -> Result<(), String> {
        self.call(json!(format!("closeDraft {branch} {reason}")));
        Ok(())
    }
    fn rerun_failed(&self, _: &str, _: &str) -> Result<bool, String> {
        self.call(json!("rerun"));
        Ok(self.input["rerun"] == true)
    }
    fn describe_red(&self, runs: &[Value], commit: &str) -> String {
        format!("red {} {commit}", runs.len())
    }
    fn log(&self, line: &str) {
        self.call(json!(format!("log {line}")));
    }
}

impl PrReviewDeps for Fake {
    fn list_open_prs(&self, _: &str) -> Result<Vec<revisione_pr::OpenPr>, String> {
        serde_json::from_value(self.input["prs"].clone()).map_err(|e| e.to_string())
    }
    fn prepare_refs(&self, _: &str, _: &str, _: &revisione_pr::OpenPr) -> Result<(String, String), String> {
        Ok(("base".into(), "head".into()))
    }
    fn run_review(&self, prompt: &str, _: &str) -> Result<String, String> {
        self.call(json!(prompt));
        match self.next("reviews") {
            Value::String(text) => Ok(text),
            _ => Err("review failed".into()),
        }
    }
    fn has_board(&self, _: &str) -> Result<bool, String> {
        Ok(self.input["board"] != false)
    }
    fn open_card(&self, card: &revisione_pr::CardRequest) -> Result<(), String> {
        self.call(json!(card));
        Ok(())
    }
    fn log(&self, message: &str, _: Option<&str>) {
        self.call(json!(format!("log {message}")));
    }
}

impl CheckRunner for Fake {
    fn run(&self, check: &Value, _cwd: &str, timeout: u64) -> Result<Value, String> {
        self.call(json!([check["name"], check["cmd"], timeout]));
        match self.next("runs") {
            Value::String(error) => Err(error),
            run => Ok(run),
        }
    }
    fn aborted(&self) -> bool {
        self.input["aborted"] == true
    }
    fn local_gate(&self, name: &str) -> Result<Box<dyn std::any::Any>, String> {
        self.call(json!(format!("gate {name}")));
        Ok(Box::new(()))
    }
}

impl PauseChannels for Fake {
    fn name_of(&self, p: &str) -> String {
        format!("name-{p}")
    }
    fn limit_of(&self, _: &str, _: Option<f64>) -> Option<f64> {
        self.input["limit"].as_f64()
    }
    fn unit_of(&self, _: &str) -> String {
        self.input["unit"].as_str().unwrap_or("points").into()
    }
    fn points_per_usd(&self) -> Option<f64> {
        self.input["pointsPerUsd"].as_f64()
    }
    fn top_chats(&self, _: &str) -> Result<Vec<project_pause::TopChatEntry>, String> {
        if self.input["top"] == "throw" {
            return Err("no transcripts".into());
        }
        serde_json::from_value(self.input["top"].clone()).map_err(|e| e.to_string())
    }
    fn now_ms(&self) -> i64 {
        *self.clock.borrow()
    }
    fn record_notice(&self, key: &str, cycle: &str, title: &str, body: &str) -> Result<(), String> {
        self.call(json!({ "key": key, "cycle": cycle, "title": title, "body": body }));
        Ok(())
    }
    fn send_alert(&self, text: &str) -> Result<Option<bool>, String> {
        self.call(json!(["alert", text]));
        if self.input["alert"] == "throw" {
            return Err("spawn failed".into());
        }
        Ok(self.input["alert"].as_bool())
    }
    fn action_bundle(&self, p: &str) -> (Value, Value) {
        (json!([p]), json!({ "p": p }))
    }
    fn send_push(&self, payload: &Value) -> Result<Option<i64>, String> {
        self.call(json!(["push", payload]));
        Ok(self.input["delivered"].as_i64())
    }
    fn on_unreached(&self, text: &str) -> Result<(), String> {
        self.call(json!(["unreached", text]));
        Ok(())
    }
}

impl PauseDelivery for Fake {
    fn settings(&self) -> (Option<String>, Option<Value>) {
        (self.input["adapter"].as_str().map(str::to_string), self.input.get("owner").filter(|v| !v.is_null()).cloned())
    }
    fn now_ms(&self) -> i64 {
        *self.clock.borrow()
    }
    fn send(&self, request: &Value) -> Result<String, String> {
        self.call(request.clone());
        Ok(s(&self.input["state"]))
    }
}

impl GoalsStore for Fake {
    fn active_goal(&self, t: &str) -> Result<Value, String> {
        Ok(self.input["active"][t].clone())
    }
    fn goal(&self, id: &str) -> Result<Value, String> {
        Ok(self.input["goals"][id].clone())
    }
    fn list_goals(&self, t: &str) -> Result<Value, String> {
        Ok(json!([t]))
    }
    fn set_goal(&self, t: &str, c: &str, by: &str) -> Result<Value, String> {
        self.call(json!(["set", t, c, by]));
        Ok(json!({ "id": "new" }))
    }
    fn close_goal(&self, id: &str, status: &str) -> Result<Value, String> {
        self.call(json!(["close", id, status]));
        Ok(json!({ "id": id }))
    }
    fn reopen_goal(&self, id: &str) -> Result<Value, String> {
        self.call(json!(["reopen", id]));
        Ok(json!({ "id": id }))
    }
    fn promote_goal(&self, id: &str) -> Result<Value, String> {
        self.call(json!(["promote", id]));
        Ok(json!({ "id": id }))
    }
    fn set_goal_loop(&self, id: &str, patch: &Value) -> Result<Value, String> {
        self.call(json!(["loop", id, patch]));
        Ok(json!({ "id": id }))
    }
    fn replace_steps(&self, id: &str, steps: &[Value]) -> Result<(), String> {
        self.call(json!(["steps", id, steps]));
        Ok(())
    }
    fn all_open_questions(&self) -> Result<Value, String> {
        Ok(json!(["all"]))
    }
    fn open_questions(&self, t: &str) -> Result<Value, String> {
        Ok(json!([t]))
    }
    fn ask_open_question(&self, t: &str, q: &str, _: &str, _: Option<&Value>, _: Option<&Value>) -> Result<Value, String> {
        self.call(json!(["ask", t, q]));
        Ok(json!({ "q": q }))
    }
    fn close_open_question(&self, t: &str, id: &str, reason: &str) -> Result<bool, String> {
        self.call(json!(["closeQ", t, id, reason]));
        Ok(id == "q1")
    }
    fn is_coordinator_topic(&self, t: &str) -> Result<bool, String> {
        Ok(t == "boss")
    }
    fn is_coordinator_session(&self, k: &str) -> Result<bool, String> {
        Ok(k == "boss-session")
    }
    fn topic_of_session(&self, k: &str) -> Result<Option<String>, String> {
        Ok(self.input["sessions"][k].as_str().map(str::to_string))
    }
    fn broadcast(&self, frame: Value) {
        self.call(frame);
    }
}

fn day_hour(ms: i64) -> (String, i64) {
    let iso = topics_server_core::js::iso_time(ms);
    (iso[..10].to_string(), iso[11..13].parse().unwrap_or(0))
}

fn date_ms(date: &str) -> Option<i64> {
    let db = Connection::open_in_memory().ok()?;
    db.query_row("SELECT CAST(ROUND((julianday(?) - 2440587.5) * 86400000.0) AS INTEGER)", [date], |r| r.get(0)).ok()
}

impl Triage for Fake {
    fn now_ms(&self) -> i64 {
        *self.clock.borrow()
    }
    fn date_ms(&self, date: &str) -> Option<i64> {
        date_ms(date)
    }
    fn local_day_and_hour(&self, ms: i64) -> (String, i64) {
        day_hour(ms)
    }
    fn ask(&self, prompt: &str, tier: &str) -> Result<String, String> {
        self.call(json!(["ask", tier, prompt]));
        match self.next(tier) {
            Value::String(answer) => Ok(answer),
            _ => Err("no model connected".into()),
        }
    }
    fn commit_on_main(&self, _: &str, sha: &str) -> Result<bool, String> {
        match self.input["commits"].as_array() {
            Some(list) => Ok(list.iter().any(|c| c == sha)),
            None => Ok(sha == "abc1234"),
        }
    }
    fn has_second_model(&self) -> bool {
        self.input["second"] != false
    }
    fn update(&self, change: &Value) -> Result<(), String> {
        self.call(json!(["update", change]));
        Ok(())
    }
    fn add_comment(&self, comment: &Value) -> Result<(), String> {
        self.call(json!(["comment", comment]));
        Ok(())
    }
    fn archive(&self, id: &str) -> Result<(), String> {
        self.call(json!(["archive", id]));
        Ok(())
    }
    fn owner_asked(&self, id: &str) -> Result<bool, String> {
        Ok(self.input["ownerAsked"].as_array().is_some_and(|l| l.iter().any(|c| c == id)))
    }
}

impl FollowModels for Fake {
    /// The pattern of `shared/claude-model-id.ts`.
    fn parse_claude_id(&self, id: &str) -> Option<(String, i64)> {
        let mut bare = id.trim().to_lowercase();
        if bare.ends_with(']') {
            bare.truncate(bare.rfind('[')?);
        }
        let parts: Vec<&str> = bare.strip_prefix("claude-")?.split('-').collect();
        let number = |p: &str| (p.len() <= 2 && !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())).then(|| p.parse::<i64>().unwrap_or(0));
        let date = |p: &str| p.len() == 8 && p.bytes().all(|b| b.is_ascii_digit());
        if !["opus", "sonnet", "haiku", "fable", "mythos"].contains(parts.first()?) {
            return None;
        }
        let major = number(parts.get(1)?)?;
        let minor = match parts.get(2..)? {
            [] => 0,
            [d] if date(d) => 0,
            [m] => number(m)?,
            [m, d] if date(d) => number(m)?,
            _ => return None,
        };
        Some((parts[0].into(), major * 100 + minor))
    }
    fn date_ms(&self, date: &str) -> Option<i64> {
        date_ms(date)
    }
    fn now_ms(&self) -> i64 {
        *self.clock.borrow()
    }
    fn new_id(&self) -> String {
        format!("activity-{}", self.clock.borrow())
    }
    fn live_rows(&self) -> Result<Vec<model_follow::LiveRow>, String> {
        serde_json::from_value(self.input["live"].clone()).map_err(|e| e.to_string())
    }
    fn cli_models(&self, _: &[String]) -> Result<Vec<String>, String> {
        Ok(strings(&self.input["cli"]))
    }
    fn codex_models(&self) -> Vec<model_follow::CodexRow> {
        serde_json::from_value(self.input["codex"].clone()).unwrap_or_default()
    }
    fn in_flight_session_keys(&self) -> HashSet<String> {
        strings(&self.input["inFlight"]).into_iter().collect()
    }
    fn probe(&self, model: &str) -> Result<i64, String> {
        self.call(json!(["probe", model]));
        if let Some(sql) = self.input["probeSql"].as_str() {
            open(&self.input)?.execute_batch(sql).map_err(|e| e.to_string())?;
        }
        Ok(self.input["probe"][model].as_i64().unwrap_or(200))
    }
}

impl FollowWindows for Fake {
    fn resume_refused(&self) -> bool {
        false
    }
    fn topic(&self, id: &str) -> Result<Option<Value>, String> {
        Ok(Some(json!({ "id": id, "provider": null, "sessionKey": format!("s-{id}") })))
    }
    fn broadcast(&self, frame: Value) {
        self.call(frame);
    }
    fn refresh_model(&self, provider: Option<&str>, key: &str) -> Result<(), String> {
        self.call(json!(["refresh", provider, key]));
        Ok(())
    }
    fn announce_task(&self, id: &str) -> Result<(), String> {
        self.call(json!(["task", id]));
        Ok(())
    }
    fn announce_board(&self, id: &str) -> Result<(), String> {
        self.call(json!(["board", id]));
        Ok(())
    }
    fn invalidate_snapshot(&self, name: &str) {
        self.call(json!(["snapshot", name]));
    }
}

impl AnswerRows for Fake {
    fn owed_from_row(&self, call: &str, session: &str, row: &str, tool_calls: &Sql, _: &Sql) -> Result<Option<Value>, String> {
        // A blob stands for a corrupt compressed column; unparsable text owes nothing.
        let text = match tool_calls {
            Sql::Text(text) => text,
            Sql::Blob(_) => return Err("unreadable".into()),
            _ => return Ok(None),
        };
        let calls: Value = serde_json::from_str(text).unwrap_or(Value::Null);
        let queued = calls.as_array().is_some_and(|l| l.iter().any(|c| c["id"] == call && c["answerRelay"] == "queued"));
        Ok(queued.then(|| json!({ "toolCallId": call, "sessionKey": session, "rowId": row })))
    }
}

/// The fake row decoder: the column is plain JSON `{"at": ms | null}` when it waits.
impl AskDecoder for Fake {
    fn decode(&self, column: &Sql) -> Option<String> {
        *self.counts.borrow_mut().entry("decodes".into()).or_insert(0) += 1;
        match column {
            Sql::Text(t) => Some(t.clone()),
            _ => None,
        }
    }
    fn waiting_since(&self, tool_calls: Option<&str>, _: Option<&str>, fallback: i64) -> Option<i64> {
        let v: Value = serde_json::from_str(tool_calls?).ok()?;
        v.get("at").map(|at| at.as_i64().unwrap_or(fallback))
    }
    fn wall_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
}

impl Sentences for Fake {
    fn split(&self, text: &str) -> Vec<String> {
        text.split_inclusive('.').map(str::to_string).collect()
    }
    fn is_translatable(&self, sentence: &str) -> bool {
        !sentence.is_empty()
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The fake of `services/mac-bridge`: a token is `card:expiry:first byte of the secret`.
impl BridgeRules for Fake {
    fn now_ms(&self) -> i64 {
        *self.clock.borrow()
    }
    fn random_hex(&self, n: usize) -> Result<String, String> {
        let mut counts = self.counts.borrow_mut();
        let at = counts.entry("nonce".into()).or_insert(0);
        *at += 1;
        Ok(format!("{:02x}", *at % 256).repeat(n))
    }
    fn card_of_token(&self, token: &str) -> Option<String> {
        token.split_once(':').map(|(card, _)| card.to_string())
    }
    fn issue_card_token(&self, secret: &[u8], _ttl: i64, card: &str, _now: i64, expires: i64) -> String {
        format!("{card}:{expires}:{}", hex(secret))
    }
    fn verify_card_token(&self, secret: &[u8], _ttl: i64, token: &str, card: &str, now: i64) -> Result<(), (u16, String)> {
        let parts: Vec<&str> = token.split(':').collect();
        if parts.len() != 3 {
            return Err((401, "malformed token".into()));
        }
        if parts[2] != hex(secret) {
            return Err((401, "bad signature".into()));
        }
        if parts[1].parse::<i64>().unwrap_or(0) < now {
            return Err((401, "expired".into()));
        }
        if card == "done" {
            return Err((401, "card not in progress".into()));
        }
        Ok(())
    }
    fn check_path(&self, path: &str, _card: &str) -> Result<PathBuf, String> {
        if path.starts_with(&s(&self.input["root"])) && !path.contains("..") {
            if Path::new(path).exists() {
                Ok(path.into())
            } else {
                Err("not found".into())
            }
        } else {
            Err("outside the allowlist".into())
        }
    }
    fn audit(&self, a: AuditLine) {
        let mut line = json!({ "cardId": a.card_id, "action": a.action, "target": a.target, "bytes": a.bytes });
        if let Some(reason) = a.reason {
            line["reason"] = json!(reason);
        }
        self.call(line);
    }
}

struct Real;

impl Git for Real {
    fn git(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<GitOut, String> {
        let out = std::process::Command::new("git").args(args).current_dir(cwd).envs(env.iter().copied()).output().map_err(|e| e.to_string())?;
        Ok(GitOut { code: out.status.code().unwrap_or(-1), stdout: String::from_utf8_lossy(&out.stdout).into(), stderr: String::from_utf8_lossy(&out.stderr).into() })
    }
}

#[derive(Clone)]
struct Source(std::sync::Arc<std::sync::Mutex<(Value, Value, i64)>>);

impl discord_presence::PresenceSource for Source {
    fn snapshot(&self) -> discord_activity::PresenceSnapshot {
        serde_json::from_value(self.0.lock().unwrap().0.clone()).unwrap_or_default()
    }
    fn settings(&self) -> discord_presence::PresenceSettings {
        let v = self.0.lock().unwrap().1.clone();
        discord_presence::PresenceSettings { enabled: v["enabled"] == true, level: s(&v["level"]), language: s(&v["language"]) }
    }
    fn now_ms(&self) -> i64 {
        self.0.lock().unwrap().2
    }
}

#[derive(Default)]
struct Kept {
    presence: Option<(Source, discord_presence::Presence<Source>)>,
    #[cfg(unix)]
    webrtc: Option<webrtc_bridge::Bridge>,
    events: std::sync::Arc<std::sync::Mutex<Vec<Value>>>,
    main_release: release_deploy::MainRelease,
    parked: parked_asks::ParkedAsks,
}

fn open(input: &Value) -> Result<Connection, String> {
    Connection::open(s(&input["db"])).map_err(|e| e.to_string())
}

fn run(op: &str, i: &Value, kept: &mut Kept) -> Result<Value, String> {
    let fake = Fake::new(i);
    let num = |k: &str| i[k].as_i64().unwrap_or(0);
    let turn = || serde_json::from_value::<goal_loop::FinishedTurn>(i["turn"].clone()).map_err(|e| e.to_string());
    Ok(match op {
        "decide" => json!(decide_yourself::decide_yourself_question(&s(&i["text"]))),
        "hold" => provider_hold::provider_hold_frame(i.get("hold").filter(|h| !h.is_null())),
        "goalTurn" => {
            let t = turn()?;
            let goal = i["goal"].as_object().map(|g| (s(&g["status"]), s(&g["loopState"])));
            json!([
                goal_loop::turn_can_continue_goal(&t, goal.as_ref().map(|(a, b)| (a.as_str(), b.as_str()))),
                goal_loop::tool_budget_resume_step(&t, i["resumed"] == true),
            ])
        }
        "goalStep" => {
            let counters = serde_json::from_value(i["counters"].clone()).map_err(|e| e.to_string())?;
            goal_loop::goal_loop_step(i["verdict"].as_str(), &counters, i["usedTools"] == true)
        }
        "goalTexts" => {
            let steps: Vec<(String, String)> = i["steps"].as_array().into_iter().flatten().map(|x| (s(&x["content"]), s(&x["status"]))).collect();
            let goal = s(&i["goal"]);
            json!([
                goal_loop::goal_judge_prompt(&goal, &steps, &s(&i["last"])),
                goal_loop::parse_goal_verdict(&s(&i["last"])),
                goal_loop::goal_nudge_text(&goal, i["background"] == true),
                goal_loop::goal_stop_notice(&s(&i["kind"]), &goal),
                goal_loop::tool_budget_stop_notice(num("rounds")),
                goal_loop::goal_judge_model(&s(&i["provider"])),
            ])
        }
        "activity" => {
            let snapshot = serde_json::from_value(i["snapshot"].clone()).map_err(|e| e.to_string())?;
            json!(discord_activity::build_activity(&snapshot, &s(&i["level"]), &s(&i["lang"]), i["image"].as_str()))
        }
        "frames" => {
            let mut decoder = discord_ipc::Decoder::default();
            let frames: Vec<Value> = i["chunks"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|c| decoder.push(&c.as_array().into_iter().flatten().map(|b| b.as_u64().unwrap_or(0) as u8).collect::<Vec<_>>()))
                .map(|f| json!({ "op": f.op, "payload": f.payload, "raw": f.raw }))
                .collect();
            json!([frames, discord_ipc::encode_frame(num("op") as u32, &i["payload"])])
        }
        "candidates" => json!(discord_ipc::candidates("linux", &env(&i["env"]), &s(&i["tmp"]), None)),
        "presenceNew" => {
            let source = Source(std::sync::Arc::new(std::sync::Mutex::new((Value::Null, Value::Null, 0))));
            let config = discord_presence::PresenceConfig {
                client_id: s(&i["clientId"]),
                large_image: i["image"].as_str().map(str::to_string),
                candidates: Some(strings(&i["candidates"]).into_iter().map(PathBuf::from).collect()),
                refresh: Duration::from_secs(15),
                handshake_timeout: Duration::from_millis(500),
            };
            let presence = discord_presence::Presence::new(source.clone(), config, discord_ipc::net_connector());
            kept.presence = Some((source, presence));
            json!(null)
        }
        "presenceTick" => {
            let (source, presence) = kept.presence.as_mut().ok_or("no presence")?;
            *source.0.lock().unwrap() = (i["snapshot"].clone(), i["settings"].clone(), num("now"));
            presence.tick();
            presence.status()
        }
        "follow" => {
            let mut db = open(i)?;
            let mut result = model_follow::run_model_follow(&mut db, &fake)?;
            model_follow::announce(&fake, &result.applied);
            let counts = std::mem::take(&mut result.counts);
            fake.done(json!({ "counts": counts, "applied": result.applied, "refused": result.refused }))
        }
        "changeUndone" => {
            let (repo, base, tip, main) = (s(&i["repo"]), s(&i["base"]), s(&i["tip"]), s(&i["main"]));
            json!([
                change_undone::change_undone_on(&Real, &repo, &base, &tip, &main),
                change_undone::some_hunk_undone_on(&Real, &repo, &base, &tip, &main, &strings(&i["paths"])),
            ])
        }
        "hunks" => json!(change_undone::split_into_hunks(&s(&i["diff"]))),
        "measure" => {
            let cards: Vec<integration_measure::IntegrationCard> = serde_json::from_value(i["cards"].clone()).map_err(|e| e.to_string())?;
            let checks = i["checks"].as_array().cloned().unwrap_or_default();
            let result = integration_measure::measure_integration(&fake, &s(&i["repo"]), &cards, &checks)?;
            fake.done(json!(result))
        }
        "release" => {
            let work = PathBuf::from(s(&i["work"]));
            let options = production_release::ReleaseOptions {
                boot_commit: i["boot"].as_str().map(str::to_string),
                work_dir: work.clone(),
                window_cap_ms: i["cap"].as_i64(),
                poll_ms: i["poll"].as_i64(),
            };
            let commit = s(&i["commit"]);
            let input = production_release::ReleaseInput { checkout: i["checkout"].as_str(), commit: &commit };
            let result = production_release::release_to_production(&fake, &input, &options)?;
            let pending = std::fs::read_to_string(work.join("pending-release.json")).ok();
            json!({ "result": result, "calls": *fake.calls.borrow(), "pending": pending })
        }
        "finishRelease" => {
            let log = |line: &str| fake.call(json!(format!("log {line}")));
            let publish = |_: &str, _: &str| {
                fake.call(json!("publish"));
                i["broken"].as_str().map(str::to_string)
            };
            let result = production_release::finish_pending_release(Path::new(&s(&i["work"])), i["boot"].as_str(), &log, &publish);
            fake.done(result)
        }
        "mainRelease" => {
            let env = env(&i["env"]);
            let deploy = |_: &str, _: &jsx::Env, rev: &str| {
                fake.call(json!(["deploy", rev]));
                true
            };
            if i["fresh"] == true {
                kept.main_release = Default::default();
            }
            let result = kept.main_release.request(&fake, &env, Path::new(&s(&i["home"])), &s(&i["repo"]), i["commit"].as_str(), &deploy);
            json!({ "result": result, "calls": *fake.calls.borrow(), "argv": release_deploy::release_deploy_argv(&s(&i["repo"]), &env, "main") })
        }
        "prPure" => {
            let pr: revisione_pr::OpenPr = serde_json::from_value(i["pr"].clone()).map_err(|e| e.to_string())?;
            let defects = revisione_pr::parse_defects(&s(&i["raw"]));
            let card = revisione_pr::build_card("o/r", &pr, defects.as_deref().unwrap_or_default(), "/v.json");
            let config = revisione_pr::read_pr_review_config(&env(&i["env"]), Path::new("/data"));
            json!([defects, card, revisione_pr::repo_from_remote_url(&s(&i["url"])), config, revisione_pr::build_review_prompt("/w.js", "o/r", "b", "h", i["context"].as_str())])
        }
        "prTick" => {
            let cfg = revisione_pr::PrReviewConfig { repo: "o/r".into(), workflow_path: "/w.js".into(), data_dir: s(&i["dir"]).into(), interval_ms: 1.0 };
            let result = revisione_pr::tick_pr_review(&cfg, &fake)?;
            let state = std::fs::read_to_string(cfg.data_dir.join("reviewed.json")).ok();
            json!({ "result": result, "calls": *fake.calls.borrow(), "state": state })
        }
        "remote" => {
            let (template, probe) = (s(&i["template"]), s(&i["probe"]));
            let result = remote_check::run_with_fallback(&fake, &template, 30_000, &probe, &i["check"], &s(&i["cwd"]), 1000)?;
            fake.done(result)
        }
        "specCollision" => {
            struct Rules(Vec<String>);
            impl CollisionRules for Rules {
                fn req_id_collisions(&self, _: &[SpecDoc], _: &[SpecDoc]) -> Vec<String> {
                    self.0.clone()
                }
                fn migrations_dir(&self) -> String {
                    "server/db/migrations".into()
                }
                fn number_collisions(&self, mine: &[String], base: &[String]) -> Vec<(i64, Vec<String>)> {
                    match (mine.first(), base.first()) {
                        (Some(a), Some(b)) if a != b => vec![(1, vec![b.rsplit('/').next().unwrap_or_default().into(), a.rsplit('/').next().unwrap_or_default().into()])],
                        _ => Vec::new(),
                    }
                }
            }
            let rules = Rules(strings(&i["errors"]));
            let result = json!([
                realign_collisions::spec_id_collision(&fake, &rules, "/r", "HEAD", "main")?,
                realign_collisions::migration_number_collision(&fake, &rules, "/r", "branch", "main")?,
            ]);
            fake.done(result)
        }
        "pauseTexts" => {
            let top: Vec<project_pause::TopChatEntry> = serde_json::from_value(i["top"].clone()).map_err(|e| e.to_string())?;
            let unit = i["unit"].as_str().unwrap_or("points");
            json!([
                project_pause::parse_owner_alert_command(&env(&i["env"])),
                project_pause::top_chats_summary(&top),
                project_pause::measure_text(i["n"].as_f64(), unit, i["pointsPerUsd"].as_f64(), project_pause::Locale::It),
                project_pause::pause_alert_text(&project_pause::AlertText {
                    name: "P", points: i["n"].as_f64(), limit: i["limit"].as_f64(), unit,
                    points_per_usd: i["pointsPerUsd"].as_f64(), link: "http://x", top: &top,
                }),
            ])
        }
        "ownerAlert" => {
            let argv = i["argv"].as_array().map(|_| strings(&i["argv"]));
            json!(project_pause::send_owner_alert(argv.as_deref(), &s(&i["text"]), Path::new("/nonexistent"), false, Duration::from_secs(5)))
        }
        "announcePause" => {
            project_pause::announce_pause_opened(&fake, "http://base", &s(&i["project"]), i["points"].as_f64());
            fake.done(Value::Null)
        }
        "deliverPause" => {
            let result = project_pause::deliver_pause_to_owner(&fake, "p1", "T", "body");
            fake.done(json!(result))
        }
        "retry" => {
            let db = open(i)?;
            let columns = retry_ceiling::RetryColumns { commit: "rc_commit", tries: "rc_tries", at: "rc_at" };
            let id = s(&i["id"]);
            if let Some(set) = i["set"].as_object() {
                let record = retry_ceiling::RetryRecord { commit: s(&set["commit"]), at: set["at"].as_i64().unwrap_or(0), tries: set["tries"].as_i64().unwrap_or(0) };
                retry_ceiling::set(&db, &columns, &id, &record).map_err(|e| e.to_string())?;
            }
            let got = retry_ceiling::get(&db, &columns, &id).map_err(|e| e.to_string())?;
            got.map_or(Value::Null, |r| json!({ "commit": r.commit, "at": r.at, "tries": r.tries }))
        }
        "owed" => {
            let db = open(i)?;
            let err = |e: topics_server_core::rusqlite::Error| e.to_string();
            for m in i["mark"].as_array().into_iter().flatten() {
                owed_answers::mark_answer_owed(&db, &s(&m[0]), &s(&m[1]), &s(&m[2]), m[3].as_i64().unwrap_or(0)).map_err(err)?;
            }
            for m in i["unmark"].as_array().into_iter().flatten() {
                owed_answers::mark_answer_not_owed(&db, &s(&m[0]), &s(&m[1])).map_err(err)?;
            }
            json!(owed_answers::load_owed_answers(&db, &fake).map_err(err)?)
        }
        "parked" => {
            let db = open(i)?;
            if i["fresh"] == true {
                kept.parked = Default::default();
            }
            let mut parked = kept.parked.chats_parked_on_question(&db, &fake, num("now"), num("ttl"), &strings(&i["fast"]));
            parked.sort();
            match i["count"] == true {
                true => json!([parked, fake.counts.borrow().get("decodes").copied().unwrap_or(0)]),
                false => json!(parked),
            }
        }
        "goals" => match goals_routes::handle(&fake, &s(&i["method"]), &s(&i["path"]), &i["body"]) {
            Ok(Some((status, body))) => json!({ "result": [status, body], "calls": *fake.calls.borrow() }),
            Ok(None) => json!({ "result": null, "calls": *fake.calls.borrow() }),
            Err(error) => json!({ "result": { "thrown": error }, "calls": *fake.calls.borrow() }),
        },
        "triage" => {
            let db = open(i)?;
            let result: serde_json::Map<String, Value> = backlog_triage::run_backlog_triage(&db, &fake)?.into_iter().map(|(k, v)| (k, json!(v))).collect();
            fake.done(Value::Object(result))
        }
        "verdicts" => json!(backlog_triage::parse_verdicts(&s(&i["answer"]))),
        "translate" => {
            let db = open(i)?;
            let store = reasoning_translation::SqliteStore { db: &db };
            let helper = PathBuf::from(s(&i["helper"]));
            let mut apple = reasoning_translation::AppleTranslator::new(Path::new("/nonexistent"), Some(helper)).with_request_timeout(Duration::from_millis(1500));
            let mut service = reasoning_translation::TranslationService::default();
            let mut out = Vec::new();
            for text in strings(&i["texts"]) {
                out.push(service.translate_text(&mut apple, &store, &fake, &text, &s(&i["target"]))?);
            }
            json!(out)
        }
        "helperSource" => json!(reasoning_translation::APPLE_HELPER_SOURCE),
        "relay" => {
            let bridge = mac_bridge_relay::RelayBridge { enabled: i["enabled"] != false, secret: b"main-secret".to_vec(), max_file_bytes: i["maxFile"].as_u64().unwrap_or(1000) };
            let mut reader = mac_bridge_relay::RelayReader::new(bridge);
            reader.max_bytes = i["maxBytes"].as_u64().unwrap_or(reader.max_bytes);
            reader.max_requests = i["maxReqs"].as_u64().unwrap_or(reader.max_requests);
            let mut keys = serde_json::Map::new();
            for card in strings(&i["cards"]) {
                let ends = i["ends"][&card].as_i64().or(i["endsAt"].as_i64());
                keys.insert(card.clone(), json!(reader.issue_key(&fake, &card, ends)?));
            }
            let mut answers = Vec::new();
            for ask in i["asks"].as_array().into_iter().flatten() {
                let mut ask = ask.clone();
                if let Some(card) = ask["keyOf"].as_str() {
                    ask["key"] = keys.get(card).cloned().unwrap_or(json!(""));
                }
                if let Some(at) = ask["at"].as_i64() {
                    *fake.clock.borrow_mut() = at;
                }
                if let Some(card) = ask["reissue"].as_str() {
                    reader.issue_key(&fake, card, None)?;
                }
                if ask["kill"] == true {
                    reader.kill();
                }
                if let Some(card) = ask["endRun"].as_str() {
                    reader.end_run(card);
                }
                answers.push(reader.on_message(&fake, &ask.to_string()).map(|a| serde_json::from_str::<Value>(&a).unwrap_or(Value::Null)));
            }
            fake.done(json!({ "keys": keys, "answers": answers }))
        }
        "relaySwitches" => {
            let w = mac_bridge_relay::relay_switches(&env(&i["env"]));
            json!({ "on": w.on, "url": w.url, "secret": w.secret })
        }
        "relayConnect" => {
            // Runs until the test's relay has had its answer and closed, then is stopped.
            let bridge = mac_bridge_relay::RelayBridge { enabled: true, secret: b"main-secret".to_vec(), max_file_bytes: 1000 };
            let mut reader = mac_bridge_relay::RelayReader::new(bridge);
            let stop = mac_bridge_relay::RelayStop::default();
            let stopper = stop.clone();
            let after = num("forMs") as u64;
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(after));
                stopper.stop();
            });
            mac_bridge_relay::connect_relay(&s(&i["url"]), &s(&i["secret"]), &mut reader, &fake, &stop, Duration::from_millis(50), &|l| fake.call(json!(l)));
            let after_stop = reader.answer(&fake, &mac_bridge_relay::RelayAsk { id: "z".into(), key: "a:1:1".into(), tool: "read_file".into(), args: Default::default() });
            fake.done(json!(after_stop))
        }
        "handshake" => {
            let paths: Vec<PathBuf> = strings(&i["candidates"]).into_iter().map(PathBuf::from).collect();
            let connect: discord_ipc::Connector = if i["explode"] == true {
                Box::new(|_| Err(std::io::Error::other("EACCES")))
            } else {
                discord_ipc::net_connector()
            };
            match discord_ipc::handshake(&s(&i["clientId"]), &paths, &connect, Duration::from_millis(num("timeoutMs") as u64)) {
                Ok(c) => json!({ "user": c.user, "path": c.path }),
                Err(e) => json!({ "code": e.code, "message": e.message }),
            }
        }
        "presencePreview" => {
            let (source, presence) = kept.presence.as_mut().ok_or("no presence")?;
            *source.0.lock().unwrap() = (i["snapshot"].clone(), i["settings"].clone(), num("now"));
            json!([presence.preview(i["level"].as_str()), presence.status()])
        }
        "findDir" => {
            let remotes = i["remotes"].clone();
            json!(revisione_pr::find_project_dir_for_repo(&s(&i["repo"]), &strings(&i["dirs"]), &|d| remotes[d].as_str().map(str::to_string)))
        }
        "triageBoard" => {
            let db = open(i)?;
            let result = backlog_triage::triage_board(&db, &fake, &s(&i["board"]))?;
            fake.done(json!(result))
        }
        "triageOptions" => json!(backlog_triage::triage_options(&s(&i["provider"]), &s(&i["tier"]))),
        "commitOnMain" => {
            let db = open(i)?;
            let base = s(&i["base"]);
            json!(backlog_triage::commit_on_main(&db, &Real, &|_, _| Ok(base.clone()), &s(&i["board"]), &s(&i["sha"]))?)
        }
        "sessionsParked" => {
            let rows: Vec<parked_asks::ParkedAskRow> = i["rows"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|r| parked_asks::ParkedAskRow {
                    session_key: r["sessionKey"].as_str().map(str::to_string),
                    tool_calls: r["toolCalls"].as_str().map(str::to_string),
                    blocks: r["blocks"].as_str().map(str::to_string),
                    archived: r["archived"] == true,
                })
                .collect();
            json!(parked_asks::sessions_parked_on_question(&fake, &rows, num("now"), num("ttl")))
        }
        "translateFake" => {
            /// The scripted translator of the service's cases.
            struct Scripted<'a>(&'a Value, Vec<Value>, i64);
            impl Translator for Scripted<'_> {
                fn available(&mut self) -> bool {
                    self.0["available"] != false
                }
                fn detect(&mut self, text: &str) -> Result<Option<(String, f64)>, String> {
                    self.2 += 1;
                    let d = match self.0.get("detected") {
                        Some(d) => d.clone(),
                        None => json!({ "language": self.0["languages"][text], "confidence": 0.99 }),
                    };
                    Ok(d["language"].as_str().map(|l| (l.to_string(), d["confidence"].as_f64().unwrap_or(0.0))))
                }
                fn pair_ready(&mut self, _: &str, _: &str) -> Result<bool, String> {
                    Ok(self.0["pairReady"] != false)
                }
                fn translate(&mut self, text: &str, _: &str, _: &str) -> Result<String, String> {
                    self.1.push(json!(text));
                    match self.0["failOn"].as_str() {
                        Some(f) if text.contains(f) => Err("boom".into()),
                        _ => Ok(format!("«{text}»")),
                    }
                }
            }
            /// The splitter's answers, computed by the test with the shared rules.
            struct Split<'a>(&'a Value);
            impl Sentences for Split<'_> {
                fn split(&self, text: &str) -> Vec<String> {
                    strings(&self.0["split"][text])
                }
                fn is_translatable(&self, sentence: &str) -> bool {
                    self.0["translatable"].as_array().is_some_and(|l| l.iter().any(|v| v == sentence))
                }
            }
            let db = open(i)?;
            let store = reasoning_translation::SqliteStore { db: &db };
            let mut translator = Scripted(&i["options"], Vec::new(), 0);
            let mut service = reasoning_translation::TranslationService::default();
            let mut out = Vec::new();
            for text in strings(&i["texts"]) {
                out.push(service.translate_text(&mut translator, &store, &Split(i), &text, &s(&i["target"]))?);
            }
            json!({ "results": out, "translated": translator.1, "detects": translator.2 })
        }
        "appleDirect" => {
            let mut apple = reasoning_translation::AppleTranslator::new(Path::new("/nonexistent"), Some(PathBuf::from(s(&i["helper"]))));
            let mut out = Vec::new();
            for call in i["calls"].as_array().into_iter().flatten() {
                out.push(match s(&call[0]).as_str() {
                    "available" => json!(apple.available()),
                    "detect" => json!(apple.detect(&s(&call[1]))?.map(|(l, c)| json!({ "language": l, "confidence": c }))),
                    "pair" => json!(apple.pair_ready(&s(&call[1]), &s(&call[2]))?),
                    _ => match apple.translate(&s(&call[1]), &s(&call[2]), &s(&call[3])) {
                        Ok(text) => json!(text),
                        Err(_) => json!({ "rejected": true }),
                    },
                });
            }
            json!(out)
        }
        "runsRemotely" => json!([remote_check::is_heavy_check(&s(&i["cmd"])), remote_check::runs_remotely(&s(&i["template"]), &s(&i["cmd"])), remote_check::remote_command(&s(&i["template"]), &s(&i["cwd"]), &s(&i["cmd"]))]),
        "socketPath" => json!(webrtc_bridge::socket_path(&env(&i["env"]), &s(&i["cwd"]), i["dataDir"].as_str())),
        #[cfg(unix)]
        "webrtcNew" => {
            kept.webrtc = Some(webrtc_bridge::Bridge::with_answer_timeout(i["bin"].as_str().map(PathBuf::from), s(&i["sock"]).into(), Duration::from_millis(1500)));
            json!(null)
        }
        #[cfg(unix)]
        "webrtcDo" => {
            let bridge = kept.webrtc.as_ref().ok_or("no bridge")?;
            let peer = s(&i["peer"]);
            match i["do"].as_str() {
                Some("offer") => {
                    let events = kept.events.clone();
                    let name = peer.clone();
                    bridge.offer(&peer, &s(&i["target"]), &s(&i["sdp"]), std::sync::Arc::new(move |event| {
                        let value = match event {
                            webrtc_bridge::PeerEvent::Answer(sdp) => json!([name, "answer", sdp]),
                            webrtc_bridge::PeerEvent::Ice { candidate, sdp_mid, sdp_m_line_index } => json!([name, "ice", candidate, sdp_mid, sdp_m_line_index]),
                            webrtc_bridge::PeerEvent::Error(message) => json!([name, "error", message]),
                        };
                        events.lock().unwrap().push(value);
                    }));
                }
                Some("ice") => bridge.ice(&peer, &s(&i["candidate"]), &json!("0"), &json!(0)),
                Some("close") => bridge.close(&peer),
                Some("shutdown") => bridge.shutdown(),
                _ => {}
            }
            std::thread::sleep(Duration::from_millis(num("waitMs") as u64));
            json!(std::mem::take(&mut *kept.events.lock().unwrap()))
        }
        other => return Err(format!("unknown op {other}")),
    })
}

fn main() {
    let mut kept = Kept::default();
    let out = std::io::stdout();
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let request: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let answer = match run(request["op"].as_str().unwrap_or_default(), &request["input"], &mut kept) {
            Ok(ok) => json!({ "ok": ok }),
            Err(err) => json!({ "err": err }),
        };
        let mut out = out.lock();
        let _ = writeln!(out, "{answer}");
        let _ = out.flush();
    }
}
