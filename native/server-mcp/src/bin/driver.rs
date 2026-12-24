//! Answers the parity test (`parity.test.ts`) on stdio. Not a server. One
//! command at a time; a function of another slice is asked back to the test,
//! which answers it with Bun's own code.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_mcp::gateway::{gateway_server_spec, GatewayHttp, McpGateway};
use topics_server_mcp::port_owner::{PortListener, PortOwnerDeps};
use topics_server_mcp::ports::{CookieScan, McpConnection, Ports, ViewSummary};
use topics_server_mcp::squatter::{Answer, ProbePortDeps};
use topics_server_mcp::tools::{login, task_lines};
use topics_server_mcp::*;

fn say(line: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{}", topics_server_mcp::js::stringify(line));
    let _ = out.flush();
}

fn read_line() -> Option<Value> {
    let mut line = String::new();
    match std::io::stdin().lock().read_line(&mut line) {
        Ok(0) | Err(_) => None,
        Ok(_) => serde_json::from_str(&line).ok(),
    }
}

/// Asks the test and blocks until it answers.
fn ask(name: &str, args: Value) -> Value {
    static ONE: Mutex<()> = Mutex::new(());
    let _turn = ONE.lock().unwrap_or_else(|p| p.into_inner());
    say(&json!({ "port": name, "args": args }));
    read_line().map(|v| v["reply"].clone()).unwrap_or(Value::Null)
}

fn text(v: Value) -> String {
    v.as_str().unwrap_or("").to_string()
}

struct Bun;

struct Child {
    name: String,
    tools: Vec<Value>,
}

#[async_trait]
impl McpConnection for Child {
    fn tools(&self) -> Vec<Value> {
        self.tools.clone()
    }
    async fn call(&self, tool: &str, args: Value) -> Result<String, String> {
        let r = ask("mcpCall", json!([self.name, tool, args]));
        match r.get("error") {
            Some(e) => Err(text(e.clone())),
            None => Ok(topics_server_mcp::js::stringify(&r)),
        }
    }
    fn close(&self) {
        ask("mcpClose", json!([self.name]));
    }
}

#[async_trait]
impl Ports for Bun {
    fn comment_author_label(&self, author: Option<&Value>) -> String {
        text(ask("commentAuthorLabel", json!([author])))
    }
    fn acceptance_bar_line(&self, bar: &Value) -> String {
        text(ask("acceptanceBarLine", json!([bar])))
    }
    fn archived_sentence(&self, comments: Option<&Value>) -> String {
        text(ask("archivedSentence", json!([comments])))
    }
    fn question_asks_human(&self, options: &[String]) -> bool {
        ask("questionAsksHuman", json!([options])) == true
    }
    fn is_board_action_label(&self, label: &str) -> bool {
        ask("isBoardActionLabel", json!([label])) == true
    }
    fn land_action_label(&self) -> String {
        text(ask("landActionLabel", json!([])))
    }
    fn parked_waited_out(&self) -> String {
        text(ask("parkedWaitedOut", json!([])))
    }
    fn has_code_to_land(&self, card: &Value) -> bool {
        ask("hasCodeToLand", json!([card])) == true
    }
    fn checks_leg_ms(&self) -> u64 {
        ask("checksLegMs", json!([])).as_u64().unwrap_or(0)
    }
    fn subagent_wake_text(&self, result: &Value) -> String {
        text(ask("subagentWakeText", json!([result])))
    }
    fn clean_image_ref(&self, value: Option<&Value>) -> Option<String> {
        ask("cleanImageRef", json!([value])).as_str().map(String::from)
    }
    fn clean_image_refs(&self, value: Option<&Value>) -> Vec<String> {
        serde_json::from_value(ask("cleanImageRefs", json!([value]))).unwrap_or_default()
    }
    fn question_image_refs(&self, questions: &Value) -> Vec<String> {
        serde_json::from_value(ask("questionImageRefs", json!([questions]))).unwrap_or_default()
    }
    fn ask_image_path(&self, reference: &str) -> String {
        text(ask("askImagePath", json!([reference])))
    }
    fn talks_about_pictures(&self, texts: &[Value]) -> bool {
        ask("talksAboutPictures", json!([texts])) == true
    }
    fn view_summary(&self, spec: &Value) -> Option<ViewSummary> {
        let r = ask("viewSummary", json!([spec]));
        Some(ViewSummary { kind: r["kind"].as_str()?.into(), count: r["count"].as_u64()?, unit: r["unit"].as_str()?.into() })
    }
    fn view_app_shell(&self) -> String {
        text(ask("viewAppShell", json!([])))
    }
    fn is_view_id(&self, id: &str) -> bool {
        ask("isViewId", json!([id])) == true
    }
    fn session_headers(&self, topics_home: &Path, session_key: &str) -> Vec<(String, String)> {
        serde_json::from_value(ask("sessionHeaders", json!([topics_home.to_string_lossy(), session_key]))).unwrap_or_default()
    }
    fn agent_type_description(&self) -> String {
        text(ask("agentTypeDescription", json!([])))
    }
    async fn scan_browser_cookies(&self, domains: &[String]) -> Result<Vec<CookieScan>, String> {
        let r = ask("scanBrowsers", json!([domains]));
        let rows = r.as_array().ok_or("scan failed")?;
        Ok(rows
            .iter()
            .map(|r| CookieScan { label: text(r["label"].clone()), profile: r["profile"].clone(), browser: r["browser"].clone(), auth_cookies: r["authCookies"].as_f64().unwrap_or(0.0) })
            .collect())
    }
    async fn phone_test(&self, request: Value) -> Result<String, String> {
        let r = ask("phoneTest", json!([request]));
        match r.get("error") {
            Some(e) => Err(text(e.clone())),
            None => Ok(text(r)),
        }
    }
    async fn mcp_connect(&self, name: &str, def: Value) -> Result<Box<dyn McpConnection>, String> {
        let r = ask("mcpConnect", json!([name, def]));
        match r.get("error") {
            Some(e) => Err(text(e.clone())),
            None => Ok(Box::new(Child { name: name.into(), tools: r["tools"].as_array().cloned().unwrap_or_default() })),
        }
    }
    fn reachable_from_network(&self, host: &str) -> bool {
        ask("reachableFromNetwork", json!([host])) == true
    }
    fn listen_url(&self, host: &str, port: u32) -> String {
        text(ask("listenUrl", json!([host, port])))
    }
    fn record_spawn(&self, _kind: &str, _cause: &str) {}
    fn parse_codex_rollout(&self, rollout: &str) -> Vec<Value> {
        ask("parseCodexRollout", json!([rollout])).as_array().cloned().unwrap_or_default()
    }
}

struct FakeOwner(Value);

#[async_trait]
impl PortOwnerDeps for FakeOwner {
    async fn find_listener(&self, _port: u16) -> Option<PortListener> {
        let l = &self.0["listener"];
        Some(PortListener { pid: l["pid"].as_i64()?, command: text(l["command"].clone()) })
    }
    async fn cwd_for_pid(&self, _pid: i64) -> Option<String> {
        self.0["cwd"].as_str().map(String::from)
    }
}

struct FakeProbe(Value);

#[async_trait]
impl ProbePortDeps for FakeProbe {
    async fn ask(&self, url: &str) -> Result<Option<Answer>, String> {
        let r = if url.starts_with("https:") { &self.0["https"] } else { &self.0["http"] };
        if let Some(e) = r["error"].as_str() {
            return Err(e.into());
        }
        Ok(r["body"].as_str().map(|b| Answer { ok: true, body: b.into() }))
    }
    async fn holder(&self, _port: u16) -> Option<(i64, Option<String>)> {
        let h = &self.0["holder"];
        Some((h["pid"].as_i64()?, h["command"].as_str().map(String::from)))
    }
    fn own_pid(&self) -> i64 {
        1
    }
}

fn bridge_of(c: &Value) -> Bridge {
    let args = BridgeArgs {
        base_url: text(c["baseUrl"].clone()),
        session_key: text(c["sessionKey"].clone()),
        topics_home: c["topicsHome"].as_str().map(PathBuf::from),
        profile: c["profile"].as_str().map(String::from),
        call_id: c["callId"].as_str().map(String::from),
    };
    let mut bridge = Bridge::new(args, Arc::new(Bun));
    if let Some(p) = c["platform"].as_str() {
        bridge.platform = p.into();
    }
    // The waits a case would otherwise sit through.
    bridge.timings.ask_backoff = vec![Duration::from_millis(5)];
    bridge.timings.cut_send_poll = Duration::from_millis(5);
    bridge
}

async fn run(c: &Value, gateway: &mut Option<GatewayHttp>) -> Value {
    let s = |k: &str| c[k].as_str().unwrap_or("");
    match s("op") {
        "mcp" => {
            let bridge = bridge_of(c);
            let notes = Mutex::new(Vec::new());
            let emit = |v: Value| notes.lock().unwrap_or_else(|p| p.into_inner()).push(v);
            let response = bridge.handle_message(&c["message"], &emit).await;
            let notifications = notes.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "response": response, "notifications": notifications })
        }
        "parseArgs" => {
            let argv: Vec<String> = serde_json::from_value(c["argv"].clone()).unwrap_or_default();
            match parse_args(&argv) {
                Err(e) => json!({ "error": e }),
                Ok(a) => json!({ "baseUrl": a.base_url, "sessionKey": a.session_key, "topicsHome": a.topics_home, "profile": a.profile }),
            }
        }
        "allowed" => json!(is_tool_allowed_for_profile(c["profile"].as_str(), s("name"))),
        "lsof" => json!(parse_lsof(s("text"), &Bun)),
        "ss" => json!(parse_ss(s("text"), &Bun)),
        "portsInUse" => {
            let listeners: Vec<ListeningPort> = serde_json::from_value(c["listeners"].clone()).unwrap_or_default();
            let owner = |pid: i64| c["owners"][pid.to_string()].as_str().map(String::from);
            let own = topics_server_mcp::listening::own_server_port(c["bunPort"].as_str());
            json!({ "own": topics_server_mcp::js::value_of(own), "used": ports_in_use(&listeners, owner, own) })
        }
        "ownership" => {
            let found = check_port_ownership(s("url"), c["caller"].as_str(), &FakeOwner(c["deps"].clone())).await;
            json!(found.as_ref().map(format_port_warning))
        }
        "probe" => {
            let port = c["port"].as_u64().unwrap_or(0) as u16;
            json!(verdict_message(port, &probe_port(port, &FakeProbe(c["deps"].clone())).await))
        }
        "bridgeArgv" => {
            let flags: Vec<String> = serde_json::from_value(c["flags"].clone()).unwrap_or_default();
            let exists = c["exists"] == true;
            let (command, args) = topics_mcp_bridge_launch(&flags, Path::new(s("moduleDir")), s("execPath"), |_| exists);
            json!({ "command": command, "args": args })
        }
        "claude" => {
            let d = parse_transcript_delta(s("text"), c["parentId"].as_str());
            json!({ "messages": d.messages, "resolutions": d.resolutions })
        }
        "jcode" => json!(topics_server_mcp::transcript::parse_jcode_journal(s("text"), None)),
        "readTranscript" => match read_transcript(s("provider"), s("file"), c["sessionKey"].as_str(), Path::new(s("home")), &Bun) {
            TranscriptImport::Read { session_key, messages } => json!({ "sessionKey": session_key, "messages": messages }),
            TranscriptImport::Refused { status, error } => json!({ "error": error, "status": status }),
        },
        "login" => json!([login::looks_like_login(s("url")), login::has_left_login(s("start"), s("url"))]),
        "notice" => login::login_notice_input(s("contextId"), s("url"), c["topicId"].as_str()),
        "taskList" => {
            let tasks = c["tasks"].as_array().cloned().unwrap_or_default();
            let kept = task_lines::filter_listed_tasks(&tasks, s("query"));
            json!(task_lines::format_task_list(&kept, c["allProjects"] == true, c["now"].as_i64().unwrap_or(0)))
        }
        "gatewayNew" => {
            if let Some(g) = gateway.take() {
                g.gateway.close();
            }
            *gateway = Some(GatewayHttp::new(Arc::new(McpGateway::new(Arc::new(Bun), PathBuf::from(s("appData")), s("platform")))));
            Value::Null
        }
        "gateway" => {
            let Some(g) = gateway else { return Value::Null };
            let body = s("body").as_bytes().to_vec();
            match g.handle(s("method"), c["session"].as_str(), &body).await {
                Ok(a) => {
                    let headers: serde_json::Map<String, Value> = a.headers.into_iter().map(|(k, v)| (k.to_string(), json!(v))).collect();
                    json!({ "status": a.status, "headers": headers, "body": a.body })
                }
                Err(e) => json!({ "thrown": e }),
            }
        }
        "gatewaySpec" => json!(gateway_server_spec(s("baseUrl"), Path::new(s("appData")), Path::new(s("topicsHome")))),
        other => json!({ "unknownOp": other }),
    }
}

fn main() {
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() else { return };
    let mut gateway = None;
    while let Some(command) = read_line() {
        let result = runtime.block_on(run(&command, &mut gateway));
        say(&json!({ "result": result }));
    }
}
