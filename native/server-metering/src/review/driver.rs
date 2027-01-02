//! Operations of this area reachable from the parity test, with fake ports: the
//! rules owned elsewhere come as tables computed by Bun in the request, the
//! doors of a pass follow the request's script, the machine is the real one.

use std::cell::RefCell;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::api::*;
use super::sense::{earlier_send_back, pr_mark, read_card_verdict};
use super::ports::*;

fn read<T: DeserializeOwned + Default>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn options_of(args: &Value, repo: &Path) -> InspectOptions {
    let named = args["turnHosts"].as_array().into_iter().flatten().filter_map(|bin| bin.as_str().map(PathBuf::from));
    InspectOptions { unit_ran_in_ci: args["unitRanInCi"] == true, turn_hosts: named.chain([repo.join(turn_host_path())]).collect() }
}

struct Table(Value);

impl ReviewPolicy for Table {
    fn person_place(&self, path: &str, _: &[Value]) -> Option<String> {
        self.0["places"][path].as_str().map(String::from)
    }
    fn same_commit(&self, a: Option<&str>, b: Option<&str>) -> bool {
        let clean = |s: Option<&str>| s.unwrap_or("").trim().to_lowercase();
        let (x, y) = (clean(a), clean(b));
        x.len() >= 7 && y.len() >= 7 && (x.starts_with(&y) || y.starts_with(&x))
    }
    fn person_spoke_since_review(&self, review_at: Option<&str>, thread: &[ReplayComment]) -> bool {
        if let Some(at) = review_at.filter(|a| !a.is_empty()) {
            return thread.iter().any(|c| self.is_person_speech(c) && c.created_at.as_deref().is_some_and(|t| !t.is_empty() && t >= at));
        }
        thread
            .iter()
            .rev()
            .filter(|c| self.is_thread_speech(c))
            .find(|c| !["system", "dispatcher", "verifier"].contains(&self.comment_author_kind(c.author.as_deref().unwrap_or("")).as_str()))
            .is_some_and(|c| self.is_person_speech(c))
    }
    fn asks_only_approval(&self, ask: &str) -> bool {
        self.0["approvals"][ask].as_bool().unwrap_or(false)
    }
    fn effective_reviewer_covers(&self, covers: &[String]) -> Vec<String> {
        let always: Vec<String> = read(&self.0["alwaysPerson"]);
        covers.iter().filter(|c| !always.contains(c)).cloned().collect()
    }
    fn person_ask_classes(&self) -> Vec<String> {
        read(&self.0["personClasses"])
    }
    fn is_thread_speech(&self, comment: &ReplayComment) -> bool {
        !matches!(comment.kind.as_deref(), Some("status" | "service"))
    }
    fn is_person_speech(&self, comment: &ReplayComment) -> bool {
        self.is_thread_speech(comment)
            && !comment.quiet
            && ["user", "guest"].contains(&self.comment_author_kind(comment.author.as_deref().unwrap_or("")).as_str())
    }
    fn comment_author_kind(&self, author: &str) -> String {
        self.0["kinds"][author].as_str().unwrap_or("agent").to_string()
    }
    fn real_data_rule(&self) -> String {
        text(&self.0["rule"]).to_string()
    }
    fn newest_claude_id(&self, family: &str) -> String {
        text(&self.0["newest"][family]).to_string()
    }
}

struct Script {
    script: Value,
    trace: Vec<Value>,
    sensed: usize,
    decided_calls: u64,
}

impl Script {
    fn door<T: DeserializeOwned + Default>(&mut self, name: &str) -> Result<T, String> {
        self.trace.push(json!([name]));
        let said = &self.script[name];
        match said["err"].as_str() {
            Some(error) => Err(error.to_string()),
            None => Ok(read(&said["ok"])),
        }
    }
    fn write(&mut self, name: &str, said: &str) -> bool {
        self.trace.push(json!([name, said]));
        self.script[name].as_bool().unwrap_or(true)
    }
}

impl ReviewDoors for Script {
    fn files(&mut self, _: &ScheduledReviewCard) -> Result<Option<Vec<String>>, String> {
        self.door("files")
    }
    fn person_paths(&mut self, _: &str) -> Vec<Value> {
        Vec::new()
    }
    fn inspect(&mut self, _: &ScheduledReviewCard, _: &[String], _: bool) -> Result<InspectionReport, String> {
        self.trace.push(json!(["inspect"]));
        let said = &self.script["inspect"];
        match said["err"].as_str() {
            Some(error) => Err(error.to_string()),
            None => serde_json::from_value(said["ok"].clone()).map_err(|e| e.to_string()),
        }
    }
    fn false_main_claims(&mut self, _: &ScheduledReviewCard) -> Result<Option<Vec<String>>, String> {
        self.door("falseMainClaims")
    }
    fn on_main(&mut self, _: &ScheduledReviewCard) -> Result<Option<OnMain>, String> {
        let said: Option<Value> = self.door("onMain")?;
        Ok(said.as_ref().and_then(OnMain::from_word))
    }
    fn outside_main(&mut self, _: &ScheduledReviewCard) -> Result<BranchRest, String> {
        let said: Value = self.door("outsideMain")?;
        Ok(BranchRest::from_word(&said))
    }
    fn bounced_before(&mut self, _: &ScheduledReviewCard) -> Option<String> {
        self.trace.push(json!(["bouncedBefore"]));
        self.script["bouncedBefore"].as_str().map(String::from)
    }
    fn sense(&mut self, card: &ScheduledReviewCard, files: &[String], options: Option<&SenseOptions>) -> Result<SenseVerdict, String> {
        self.trace.push(json!(["sense", card.human_ask, files, options]));
        let said = self.script["sense"].as_array().and_then(|all| all.get(self.sensed).or_else(|| all.last())).cloned().unwrap_or(Value::Null);
        self.sensed += 1;
        match said["err"].as_str() {
            Some(error) => Err(error.to_string()),
            None => serde_json::from_value(said["ok"].clone()).map_err(|e| e.to_string()),
        }
    }
    fn covers(&mut self, _: &str) -> Vec<String> {
        read(&self.script["covers"])
    }
    fn diff_chunks(&mut self, _: &ScheduledReviewCard) -> Result<Option<u32>, String> {
        if self.script["diffChunks"].is_null() {
            return Ok(None);
        }
        self.door("diffChunks")
    }
    fn reads_threads(&self) -> bool {
        !self.script["thread"].is_null()
    }
    fn thread(&mut self, _: &ScheduledReviewCard) -> Result<Option<Vec<ThreadLine>>, String> {
        self.trace.push(json!(["thread"]));
        let said = &self.script["thread"];
        match said["err"].as_str() {
            Some(error) => Err(error.to_string()),
            None => Ok(serde_json::from_value(said["ok"].clone()).ok()),
        }
    }
    fn record(&mut self, entry: OutcomeRecord) -> Result<(), String> {
        self.trace.push(json!(["record", entry]));
        self.script["record"].as_str().map_or(Ok(()), |error| Err(error.to_string()))
    }
    fn turn_is_live(&mut self, _: &ScheduledReviewCard) -> bool {
        self.trace.push(json!(["turnIsLive"]));
        self.script["turnIsLive"].as_bool().unwrap_or(false)
    }
    fn pr_ci(&mut self, _: &ScheduledReviewCard) -> Option<PrCi> {
        let said = &self.script["prCi"];
        if let Some(name) = said["red"].as_str() {
            return Some(PrCi::Red(name.to_string()));
        }
        said["held"].as_str().map(|why| PrCi::Held(why.to_string()))
    }
    fn decided_since(&mut self, _: &ScheduledReviewCard) -> bool {
        self.decided_calls += 1;
        self.script["decidedAfter"].as_u64().is_some_and(|n| self.decided_calls > n)
    }
    fn bounce(&mut self, _: &ScheduledReviewCard, why: &str) -> bool {
        self.write("bounce", why)
    }
    fn answer(&mut self, _: &ScheduledReviewCard, answer: &str) -> bool {
        self.write("answer", answer)
    }
    fn rounds_spent(&mut self, _: &ScheduledReviewCard) -> bool {
        self.script["roundsSpent"].as_bool().unwrap_or(false)
    }
    fn left_at_cap(&mut self, _: &ScheduledReviewCard) -> bool {
        self.script["leftAtCap"].as_bool().unwrap_or(false)
    }
    fn say_capped(&mut self, _: &ScheduledReviewCard, why: &str) {
        self.trace.push(json!(["sayCapped", why]));
    }
    fn clear(&mut self, _: &ScheduledReviewCard, note: &str) {
        self.write("clear", note);
    }
    fn land(&mut self, _: &ScheduledReviewCard) -> bool {
        self.write("land", "")
    }
    fn close(&mut self, _: &ScheduledReviewCard, proof: &str) -> bool {
        self.write("close", proof)
    }
    fn close_with_proof(&mut self, _: &ScheduledReviewCard, proof: &str) -> bool {
        !self.script["closeWithProof"].is_null() && self.write("closeWithProof", proof)
    }
    fn stamp(&mut self, _: &ScheduledReviewCard, at: &str) {
        self.trace.push(json!(["stamp", at]));
    }
    fn log(&mut self, line: &str) {
        self.trace.push(json!(["log", line]));
    }
}

/// The real machine, with the scratch folder and the reviewer binary of the request.
struct Machine {
    scratch: PathBuf,
    claude: Option<String>,
    trace: RefCell<Vec<Value>>,
}

pub(super) fn execute(argv: &[String], cwd: Option<&Path>, env: &[(String, String)], stdin: Option<&str>, timeout: Duration) -> ProcessResult {
    let failed = |error: String| ProcessResult { spawn_failed: true, spawn_error: Some(error), ..Default::default() };
    let Some((program, rest)) = argv.split_first() else { return failed("empty argv".into()) };
    let mut command = Command::new(program);
    if program == "bun" {
        std::env::vars_os().map(|(name, _)| name).filter(|name| is_server_setting(&name.to_string_lossy())).for_each(|name| {
            command.env_remove(name);
        });
    }
    command.args(rest).envs(env.iter().cloned()).stdout(Stdio::piped()).stderr(Stdio::piped());
    command.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return failed(error.to_string()),
    };
    let writer = child.stdin.take().zip(stdin.map(str::to_string)).map(|(mut pipe, body)| {
        std::thread::spawn(move || {
            let _ = pipe.write_all(body.as_bytes());
        })
    });
    fn drain(mut pipe: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            String::from_utf8_lossy(&bytes).into_owned()
        })
    }
    let out = child.stdout.take().map(drain);
    let err = child.stderr.take().map(drain);
    let started = Instant::now();
    let (exit_code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(status)) => break (status.code(), false),
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break (None, true);
            }
        }
    };
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    let said = |handle: Option<std::thread::JoinHandle<String>>| handle.and_then(|h| h.join().ok()).unwrap_or_default();
    ProcessResult { spawn_failed: false, spawn_error: None, timed_out, exit_code, stdout: said(out), stderr: said(err) }
}

impl ReviewSystem for Machine {
    fn run_git(&self, cwd: &Path, args: &[&str], timeout_ms: u64, env: &[(&str, &str)]) -> GitResult {
        self.trace.borrow_mut().push(json!([args.first(), timeout_ms]));
        let mut argv = vec!["git".to_string(), "-C".to_string(), cwd.to_string_lossy().into_owned()];
        argv.extend(args.iter().map(|a| a.to_string()));
        let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let run = execute(&argv, None, &env, None, Duration::from_millis(timeout_ms));
        if run.spawn_failed {
            return GitResult { code: 1, stdout: String::new(), stderr: run.spawn_error.unwrap_or_default() };
        }
        let stderr = if run.stderr.is_empty() && run.timed_out { "timeout".to_string() } else { run.stderr };
        GitResult { code: run.exit_code.unwrap_or(124), stdout: run.stdout, stderr }
    }
    fn run(&self, request: ProcessRequest) -> ProcessResult {
        execute(&request.argv, Some(&request.cwd), &request.env, request.stdin.as_deref(), Duration::from_millis(request.timeout_ms))
    }
    fn claude_bin(&self) -> Option<String> {
        self.claude.clone()
    }
    fn scratch_dir(&self, name: &str) -> Result<PathBuf, String> {
        let dir = self.scratch.join(name);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }
}

/// `None`: the operation is not one of this area.
pub fn call(op: &str, args: &Value) -> Option<Value> {
    let op = op.strip_prefix("review.")?;
    let table = || Table(args["policy"].clone());
    let machine = || Machine { scratch: PathBuf::from(text(&args["scratch"])), claude: args["bin"].as_str().map(String::from), trace: RefCell::default() };
    let repo = PathBuf::from(text(&args["repo"]));
    let commit = text(&args["commit"]);
    let strings = |v: &Value| -> Vec<String> { read(v) };
    Some(match op {
        "due" => {
            let options = DueOptions { immediate: args["immediate"].as_bool().unwrap_or(false), no_delivery: args["noDelivery"].as_bool().unwrap_or(false) };
            let now = args["now"].as_f64().unwrap_or(0.0);
            json!(scheduled_review_due(&read(&args["card"]), now, args["every"].as_f64().unwrap_or(0.0), options))
        }
        "pass" => {
            let mut script = Script { script: args["script"].clone(), trace: Vec::new(), sensed: 0, decided_calls: 0 };
            let outcome = review_scheduled(&read(&args["card"]), &mut script, &table(), args["now"].as_i64().unwrap_or(0));
            json!({ "outcome": outcome, "trace": script.trace })
        }
        "cardVerdict" => {
            let verdict: SenseVerdict = serde_json::from_value(args["verdict"].clone()).ok()?;
            json!(read_card_verdict(verdict, args["origin"].as_bool().unwrap_or(false), args["originLost"].as_bool().unwrap_or(false)))
        }
        "messages" => {
            let report: Option<InspectionReport> = serde_json::from_value(args["report"].clone()).ok();
            let chunks = args["chunks"].as_u64().unwrap_or(0) as u32;
            json!([
                report.and_then(|r| scheduled_review_message(commit, "main", &r)),
                redelivery_message(commit, text(&args["earlier"])),
                split_message(commit, chunks),
                no_proof_message(),
            ])
        }
        "nocode" => {
            let input: NoCodeInput = read(&args["input"]);
            let content = text(&args["content"]);
            json!({
                "judge": judge_no_code(&input),
                "touches": touches_people_or_money(&input.title, &input.description, &input.human_ask),
                "spoke": person_spoke_after_delivery(&input.thread, input.review_at.as_deref()),
                "proof": proof_line(content),
            })
        }
        "earlierSendBack" => {
            let comments: Vec<ReplayComment> = read(&args["comments"]);
            let body = args["body"].as_str().map(String::from);
            json!({ "standing": earlier_send_back(&comments, text(&args["marker"]), || body.clone(), &table()), "mark": pr_mark(body.as_deref()) })
        }
        "parseSense" => json!(parse_sense(text(&args["raw"]), text(&args["nonce"]))),
        "prompt" => json!(build_sense_prompt(&read(&args["input"]), &table())),
        "diff" => {
            let diff = text(&args["diff"]);
            json!({ "split": split_diff(diff, args["max"].as_u64().map(|m| m as usize)), "clipped": diff_is_clipped(diff) })
        }
        "text" => {
            let said = text(&args["text"]);
            json!({
                "shas": claimed_main_shas(said),
                "denied": land_is_denied_in_words(said),
                "failed": failed_test_names(said),
                "conflicted": conflicted_files(said),
            })
        }
        "note" => json!(main_claim_review_note(
            &strings(&args["claims"]),
            args["commits"].as_u64().unwrap_or(0) as usize,
            args["files"].as_u64().unwrap_or(0) as usize
        )),
        "senseModel" => json!(sense_model_for(args["writer"].as_str(), &read(&args["models"]), &table())),
        "nonce" => json!(new_sense_nonce()),
        "thread" => {
            let comments: Vec<ReplayComment> = read(&args["comments"]);
            json!({ "lines": thread_lines_of(&comments, &table()), "claim": delivery_claim_words(&comments, &table()) })
        }
        "eligible" => json!(replay_eligible(&read(&args["card"]))),
        "replay" => {
            let inputs: Vec<ReplayInput> = read(&args["inputs"]);
            let options = ReplayOptions { covers: strings(&args["covers"]), now_ms: args["now"].as_i64().unwrap_or(0), pass_after_minutes: args["passAfterMinutes"].as_f64() };
            json!(replay_scheduled_review(&inputs, &options, &table()))
        }
        "inspect" => {
            let system = machine();
            let report = inspect_delivery(&repo, text(&args["taskId"]), commit, &strings(&args["files"]), &options_of(args, &repo), &system);
            match report {
                Ok(report) => json!({ "ok": report }),
                Err(error) => json!({ "err": error }),
            }
        }
        "git" => {
            let system = machine();
            json!({
                "diff": delivery_diff(&repo, commit, &system),
                "onMain": is_on_main(&repo, commit, &system),
                "bad": false_main_claims(&repo, text(&args["text"]), &system),
                "since": commits_since_main(&repo, commit, &system),
            })
        }
        "runSense" => {
            let system = machine();
            json!(run_sense(text(&args["prompt"]), text(&args["model"]), Path::new(text(&args["cwd"])), text(&args["nonce"]), &system))
        }
        _ => return None,
    })
}
