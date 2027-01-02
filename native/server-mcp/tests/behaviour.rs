//! What the parity test cannot see: clocks, retries, the Stop, the idle sweep,
//! the stdio loop and the two routes. The cases are those of the Bun tests.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use topics_server_core::{Bun, Caller, Ctx, Db, Events};
use topics_server_mcp::gateway::McpGateway;
use topics_server_mcp::http::OutageClock;
use topics_server_mcp::listening::serves_html;
use topics_server_mcp::ports::{CookieScan, McpConnection, Ports, RoutePorts, ViewSummary};
use topics_server_mcp::*;

#[derive(Default)]
struct Fake {
    connects: AtomicUsize,
    closed: Arc<AtomicUsize>,
    saved: Mutex<Vec<(String, usize)>>,
}

struct Child(Arc<AtomicUsize>);

#[async_trait]
impl McpConnection for Child {
    fn tools(&self) -> Vec<Value> {
        vec![json!({ "name": "echo" })]
    }
    async fn call(&self, _: &str, _: Value) -> Result<Value, String> {
        Ok(json!({ "content": "ok" }))
    }
    fn close(&self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

#[async_trait]
impl Ports for Fake {
    fn comment_author_label(&self, _: Option<&Value>) -> String {
        "you".into()
    }
    fn acceptance_bar_line(&self, _: &Value) -> String {
        String::new()
    }
    fn unclear_ask(&self, task: &Value) -> Option<String> {
        (task["humanAsk"] == "Merge?").then(|| "human_ask_short: say it in one sentence.".into())
    }
    fn archived_sentence(&self, _: Option<&Value>) -> String {
        String::new()
    }
    fn question_asks_human(&self, _: &[String]) -> bool {
        true
    }
    fn is_board_action_label(&self, _: &str) -> bool {
        false
    }
    fn land_action_label(&self) -> String {
        String::new()
    }
    fn parked_waited_out(&self) -> String {
        String::new()
    }
    fn has_code_to_land(&self, _: &Value) -> bool {
        false
    }
    fn checks_leg_ms(&self) -> u64 {
        10
    }
    fn subagent_wake_text(&self, _: &Value) -> String {
        String::new()
    }
    fn clean_image_ref(&self, _: Option<&Value>) -> Option<String> {
        None
    }
    fn clean_image_refs(&self, _: Option<&Value>) -> Vec<String> {
        Vec::new()
    }
    fn question_image_refs(&self, _: &Value) -> Vec<String> {
        Vec::new()
    }
    fn ask_image_path(&self, reference: &str) -> String {
        reference.into()
    }
    fn talks_about_pictures(&self, _: &[Value]) -> bool {
        false
    }
    fn view_summary(&self, _: &Value) -> Option<ViewSummary> {
        None
    }
    fn view_app_shell(&self) -> String {
        String::new()
    }
    fn is_view_id(&self, _: &str) -> bool {
        false
    }
    fn session_headers(&self, _: &Path, _: &str) -> Vec<(String, String)> {
        Vec::new()
    }
    fn agent_type_description(&self) -> String {
        "profiles".into()
    }
    async fn scan_browser_cookies(&self, _: &[String]) -> Result<Vec<CookieScan>, String> {
        Ok(Vec::new())
    }
    async fn phone_test(&self, _: Value) -> Result<String, String> {
        Ok(String::new())
    }
    async fn mcp_connect(&self, _: &str, _: Value) -> Result<Box<dyn McpConnection>, String> {
        self.connects.fetch_add(1, Ordering::SeqCst);
        tokio::task::yield_now().await;
        Ok(Box::new(Child(self.closed.clone())))
    }
    fn reachable_from_network(&self, _: &str) -> bool {
        false
    }
    fn listen_url(&self, host: &str, port: u32) -> String {
        format!("http://{host}:{port}/")
    }
    fn record_spawn(&self, _: &str, _: &str) {}
    fn parse_codex_rollout(&self, _: &str) -> Vec<Value> {
        Vec::new()
    }
}

#[async_trait]
impl RoutePorts for Fake {
    fn agent_auth_ok(&self, headers: &axum::http::HeaderMap) -> bool {
        headers.contains_key("x-daemon-token")
    }
    async fn save_local_messages(&self, session_key: &str, messages: Vec<Value>) -> Result<(), String> {
        self.saved.lock().unwrap().push((session_key.into(), messages.len()));
        Ok(())
    }
}

/// One scripted exchange: a whole HTTP answer, silence, or a dropped socket.
enum Reply {
    Json(u16, &'static str),
    Silent,
    Drop,
    Raw(&'static str),
}

/// Serves the script in order, the last entry for ever; counts the requests.
async fn serve(script: Vec<Reply>) -> (String, u16, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    let script = Arc::new(Mutex::new(VecDeque::from(script)));
    tokio::spawn(async move {
        let mut held = Vec::new();
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let mut buffer = vec![0; 65536];
            let _ = socket.read(&mut buffer).await;
            count.fetch_add(1, Ordering::SeqCst);
            let next = {
                let mut s = script.lock().unwrap();
                let next = s.pop_front().unwrap_or(Reply::Drop);
                if s.is_empty() {
                    s.push_back(match &next {
                        Reply::Json(a, b) => Reply::Json(*a, b),
                        Reply::Silent => Reply::Silent,
                        Reply::Drop => Reply::Drop,
                        Reply::Raw(r) => Reply::Raw(r),
                    });
                }
                next
            };
            let answer = match next {
                Reply::Json(status, body) => format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()),
                Reply::Raw(raw) => raw.to_string(),
                Reply::Silent => {
                    held.push(socket);
                    continue;
                }
                Reply::Drop => continue,
            };
            let _ = socket.write_all(answer.as_bytes()).await;
        }
    });
    (format!("http://127.0.0.1:{port}"), port, asked)
}

fn bridge(base_url: String) -> Bridge {
    let args = BridgeArgs { base_url, session_key: "topic:t".into(), ..BridgeArgs::default() };
    let mut b = Bridge::new(args, Arc::new(Fake::default()));
    b.timings.ask_backoff = vec![Duration::from_millis(1)];
    b
}

/// The bridge of a chat `tool` is offered to: the tools of every board are only the orchestrator's.
fn offering(tool: &str, base_url: String) -> Bridge {
    if !tool.contains("_global_") {
        return bridge(base_url);
    }
    let args = BridgeArgs { base_url, session_key: "topic:t".into(), profile: Some("global-orchestrator".into()), ..BridgeArgs::default() };
    Bridge::new(args, Arc::new(Fake::default()))
}

async fn text_of(bridge: &Bridge, tool: &str, args: Value) -> (bool, String) {
    let message = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": tool, "arguments": args } });
    let answer = bridge.handle_message(&message, &|_| {}).await.unwrap();
    let text = answer["result"]["content"][0]["text"].as_str().unwrap_or_default().to_string();
    (answer["result"]["isError"] == true, text)
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("server-mcp-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_sleeping_machine_is_charged_one_attempt() {
    let mut clock = OutageClock::new(Duration::from_secs(55));
    assert_eq!(clock.fail(0), 0);
    assert_eq!(clock.fail(1_000), 1_000);
    assert_eq!(clock.fail(1_000_000), 56_000);
    clock.reset();
    assert_eq!(clock.fail(2_000_000), 0);
}

#[tokio::test]
async fn a_lost_get_is_sent_again_once_and_a_lost_post_is_not() {
    let (url, _, asked) = serve(vec![Reply::Drop, Reply::Json(200, r#"{"agents":[]}"#)]).await;
    assert_eq!(text_of(&bridge(url), "list_agents", json!({})).await, (false, "No sub-agents spawned.".into()));
    assert_eq!(asked.load(Ordering::SeqCst), 2);

    let (url, _, asked) = serve(vec![Reply::Drop]).await;
    let (failed, text) = text_of(&bridge(url), "run_script", json!({ "script": "s" })).await;
    assert!(failed && text.ends_with("(topics-app unreachable?)"), "{text}");
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

/// @covers KANBAN-OTHER-BOARD-CARD-01
#[tokio::test]
async fn a_card_of_another_project_says_it_is_only_read() {
    let card = r#"{"task":{"id":"t","text":"Header","status":"todo"},"comments":[],"otherProject":"Alpha"}"#;
    let (url, ..) = serve(vec![Reply::Json(200, card)]).await;
    let (failed, text) = text_of(&bridge(url), "get_task", json!({ "task_id": "t" })).await;
    assert!(!failed && text.contains("Header") && text.contains("«Alpha»") && text.contains("not change it or comment on it"), "{text}");
}

/// @covers KANBAN-OTHER-BOARD-CARD-02
#[tokio::test]
async fn who_created_a_card_of_another_project_is_told_what_it_can_do_with_it() {
    let card = r#"{"task":{"id":"t","text":"Header","status":"backlog"},"comments":[],"otherProject":"Alpha","createdHere":true}"#;
    let (url, ..) = serve(vec![Reply::Json(200, card)]).await;
    let (_, text) = text_of(&bridge(url), "get_task", json!({ "task_id": "t" })).await;
    assert!(text.contains("«Alpha»") && text.contains("move it from backlog to todo"), "{text}");

    for (answer, told) in [(r#"{"id":"t","status":"backlog","otherProject":"Alpha"}"#, true), (r#"{"id":"t","status":"backlog"}"#, false)] {
        let (url, ..) = serve(vec![Reply::Json(201, answer)]).await;
        let (failed, text) = text_of(&bridge(url), "create_task", json!({ "text": "Header" })).await;
        assert!(!failed && text.starts_with("created task t [backlog]: Header"), "{text}");
        assert_eq!(text.contains("BORN ON ANOTHER BOARD") && text.contains("«Alpha»"), told, "{text}");
    }
}

/// The card was moved, or taken by a person, while its wait was being written.
#[tokio::test]
async fn an_agent_is_not_told_that_a_moved_card_waits() {
    let (wait, mail) = (json!({ "task_id": "t", "reason": "CI" }), json!({ "mailbox": "m", "from": "f", "expires_in_minutes": 5, "task_id": "t" }));
    for (tool, args, answer) in [
        ("wait_for_condition", &wait, r#"{"status":"review","dispatchState":null}"#),
        ("wait_for_condition", &wait, r#"{"status":"in_progress","dispatchState":"working"}"#),
        ("wait_for_mail", &mail, r#"{"waitId":"w","status":"cancelled","parked":false}"#),
    ] {
        let (url, ..) = serve(vec![Reply::Json(200, answer)]).await;
        let (failed, text) = text_of(&bridge(url), tool, args.clone()).await;
        assert!(!failed && text.contains("NOT waiting") && text.contains("Your turn is done"), "{text}");
        assert!(!text.contains("released to the queue") && !text.contains("parked"), "{text}");
    }
    let (url, ..) = serve(vec![Reply::Json(200, r#"{"status":"todo","dispatchState":"waiting"}"#)]).await;
    assert!(text_of(&bridge(url), "wait_for_condition", wait).await.1.contains("released to the queue"));
}

/// @covers HOLD-31
#[tokio::test]
async fn who_reads_a_card_again_is_told_its_question_is_not_clear() {
    for (body, told) in [(r#"{"task":{"id":"t","humanAsk":"Merge?"}}"#, true), (r#"{"task":{"id":"t","humanAsk":"Do I merge the new colours?"}}"#, false)] {
        let (url, ..) = serve(vec![Reply::Json(200, body)]).await;
        let (_, text) = text_of(&bridge(url), "get_task", json!({ "task_id": "t" })).await;
        assert_eq!(text.contains("CANNOT BE UNDERSTOOD") && text.contains("say it in one sentence"), told, "{text}");
    }
}

#[tokio::test]
async fn a_silent_server_is_given_up_on() {
    let (url, _, _) = serve(vec![Reply::Silent]).await;
    let mut b = bridge(url);
    b.timings.request = Duration::from_millis(50);
    let (_, text) = text_of(&b, "run_script", json!({ "script": "s" })).await;
    assert_eq!(text, "POST /api/sessions/topic%3At/scripts/run: no answer in 0s (topics-app unreachable?)");
}

/// @covers APPROVAL-01
#[tokio::test]
async fn a_question_survives_a_restart_and_a_server_gone_for_good_ends_it() {
    let questions = json!({ "questions": [{ "question": "q", "options": [{ "label": "a" }] }] });
    let (url, _, asked) = serve(vec![Reply::Drop, Reply::Drop, Reply::Json(200, r#"{"answers":{"q":"a"}}"#)]).await;
    assert_eq!(text_of(&bridge(url), "ask_user_question", questions.clone()).await, (false, r#"{"answers":{"q":"a"}}"#.into()));
    assert_eq!(asked.load(Ordering::SeqCst), 3);

    let (url, _, _) = serve(vec![Reply::Drop]).await;
    let mut b = bridge(url);
    b.timings.ask_grace = Duration::from_millis(20);
    b.timings.ask_backoff = vec![Duration::from_millis(30)];
    let (failed, text) = text_of(&b, "ask_user_question", questions).await;
    assert!(failed && text.starts_with("ask_user_question: lost contact with topics-app for"), "{text}");
    let (_, permission) = text_of(&b, "approval_prompt", json!({ "tool_name": "Bash" })).await;
    assert!(permission.contains(r#""behavior":"deny""#), "{permission}");
}

#[tokio::test]
async fn the_poll_loops_have_an_end() {
    let (url, _, _) = serve(vec![Reply::Json(202, r#"{"pending":true}"#)]).await;
    let mut b = bridge(url);
    b.timings.permission_max_legs = 3;
    let beats = Mutex::new(Vec::new());
    let message = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "approval_prompt", "arguments": { "tool_name": "Bash" }, "_meta": { "progressToken": 9 } } });
    let answer = b.handle_message(&message, &|v| beats.lock().unwrap().push(v["params"]["progress"].as_u64())).await.unwrap();
    assert!(answer["result"]["content"][0]["text"].as_str().unwrap().contains("nessuna risposta dopo 3 gambe"));
    assert_eq!(*beats.lock().unwrap(), vec![Some(1), Some(2), Some(3)]);
}

/// @covers KANBAN-08
#[tokio::test]
async fn a_step_put_in_todo_under_an_idle_parent_says_it_will_not_start() {
    const CHILD: &str = r#"{"id":"c","text":"step","status":"todo","parentTaskId":"p"}"#;
    let create = json!({ "text": "step", "parent_task_id": "p", "wait_reason": "CI", "wait_minutes": 5 });
    let update = json!({ "task_id": "c", "status": "todo" });
    for (tool, args) in [("create_task", &create), ("update_task", &update), ("update_global_task", &update)] {
        for parent in [r#"{"task":{"id":"p","status":"backlog"}}"#, r#"{"task":{"id":"p","status":"review"}}"#] {
            let (url, ..) = serve(vec![Reply::Json(200, CHILD), Reply::Json(200, parent)]).await;
            let (failed, text) = text_of(&offering(tool, url), tool, args.clone()).await;
            assert!(!failed && text.contains("will NOT start by itself") && text.contains("blockedByTaskIds"), "{tool}: {text}");
        }
        for silent in [Reply::Json(200, r#"{"task":{"id":"p","status":"in_progress"}}"#), Reply::Json(500, "{}")] {
            let (url, ..) = serve(vec![Reply::Json(200, CHILD), silent]).await;
            let (failed, text) = text_of(&offering(tool, url), tool, args.clone()).await;
            assert!(!failed && !text.contains("WARNING"), "{tool}: {text}");
        }
    }
    // A card of its own asks nothing more.
    let (url, _, asked) = serve(vec![Reply::Json(200, r#"{"id":"c","text":"step","status":"todo","parentTaskId":null}"#)]).await;
    assert!(!text_of(&bridge(url), "update_task", update).await.1.contains("WARNING"));
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_delivery_still_being_gated_does_not_hold_the_agent() {
    let (url, _, _) = serve(vec![Reply::Json(202, r#"{"pending":true,"wakes":true}"#)]).await;
    let b = bridge(url);
    let (failed, text) = tokio::time::timeout(Duration::from_secs(2), text_of(&b, "update_task", json!({ "task_id": "t", "status": "review" }))).await.expect("answered at once");
    assert!(!failed && text.contains("delivery accepted") && text.contains("you are woken with it"), "{text}");
}

#[tokio::test]
async fn a_stop_drops_a_waiting_browser_call_and_a_foreground_spawn() {
    let (url, _, _) = serve(vec![Reply::Silent]).await;
    let b = Arc::new(bridge(url));
    let waiting = b.clone();
    let call = tokio::spawn(async move { text_of(&waiting, "browser_observe", json!({})).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    b.stop();
    let (failed, text) = tokio::time::timeout(Duration::from_secs(5), call).await.unwrap().unwrap();
    assert!(failed && text.contains("(topics-app unreachable?)"), "{text}");

    let (url, _, _) = serve(vec![Reply::Json(200, r#"{"agentId":"a"}"#)]).await;
    let b = bridge(url);
    b.stop();
    let (failed, text) = text_of(&b, "spawn_agent", json!({ "prompt": "p", "run_in_background": false })).await;
    assert!(failed && text.starts_with("spawn_agent: the turn was stopped while waiting;"), "{text}");
}

#[tokio::test]
async fn the_stdio_loop_answers_line_by_line_and_ends_with_its_input() {
    let input: &[u8] = b"\n{oops\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n";
    let (out, mut read) = tokio::io::duplex(1 << 16);
    Arc::new(bridge("http://127.0.0.1:1".into())).serve(input, out).await;
    let mut said = String::new();
    read.read_to_string(&mut said).await.unwrap();
    let lines: Vec<Value> = said.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["error"]["code"], -32700);
    assert!(lines[0]["id"].is_null());
}

/// @covers GATEWAY-02, GATEWAY-03
#[tokio::test]
async fn one_child_is_mounted_once_and_a_parked_one_rests_when_idle() {
    let dir = scratch("gateway");
    let settings = json!({ "children": [{ "name": "kid", "command": "c", "autoMount": false, "idleParkMinutes": 1 }] });
    std::fs::write(dir.join("mcp-gateway.json"), settings.to_string()).unwrap();
    let fake = Arc::new(Fake::default());
    let mut gateway = McpGateway::new(fake.clone(), dir.clone(), "linux");
    gateway.now = || 0;
    let gateway = Arc::new(gateway);
    let args = json!({});
    let (a, b) = tokio::join!(gateway.call_tool("kid__echo", &args), gateway.call_tool("kid__echo", &args));
    assert_eq!(a, b);
    assert_eq!(fake.connects.load(Ordering::SeqCst), 1);
    assert!(gateway.park_idle().is_empty());
    let gateway = Arc::into_inner(gateway).map(|mut g| {
        g.now = || 61_000;
        Arc::new(g)
    });
    let gateway = gateway.expect("the sweep holds no strong reference");
    assert_eq!(gateway.park_idle(), vec!["kid".to_string()]);
    assert_eq!(fake.closed.load(Ordering::SeqCst), 1);
    gateway.close();
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn only_a_2xx_in_html_is_a_page() {
    let page = "HTTP/1.1 200 X\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    let (_, port, _) = serve(vec![Reply::Raw(page)]).await;
    let timeout = Duration::from_millis(500);
    assert!(serves_html("127.0.0.1", port.into(), timeout, &Fake::default()).await);
    let missing = "HTTP/1.1 404 X\r\ncontent-type: text/html\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    let (_, port, _) = serve(vec![Reply::Raw(missing)]).await;
    assert!(!serves_html("127.0.0.1", port.into(), timeout, &Fake::default()).await);
    let (_, port, _) = serve(vec![Reply::Silent]).await;
    assert!(!serves_html("127.0.0.1", port.into(), Duration::from_millis(50), &Fake::default()).await);
}

#[tokio::test]
async fn the_two_routes() {
    use tower::ServiceExt;
    let home = scratch("routes");
    let store = home.join(".claude/projects/p");
    std::fs::create_dir_all(&store).unwrap();
    std::fs::write(store.join("s.jsonl"), r#"{"type":"user","message":{"content":"hi"}}"#).unwrap();
    let fake = Arc::new(Fake::default());
    let bun = Bun::new(1, "secret");
    let ctx = Ctx { db: Db::new(None, []), home: home.clone(), data_dir: home.clone(), caller: Caller::unknown(), events: Events::new(bun.clone()), bun };
    let router = topics_server_mcp::routes::router(fake.clone(), fake.clone()).with_state(ctx);
    let send = |path: &str, token: bool, body: String| {
        let mut request = axum::http::Request::post(path);
        if token {
            request = request.header("x-daemon-token", "t");
        }
        let router = router.clone();
        let request = request.body(axum::body::Body::from(body)).unwrap();
        async move {
            let response = router.oneshot(request).await.unwrap();
            let status = response.status().as_u16();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            (status, String::from_utf8_lossy(&bytes).into_owned())
        }
    };
    let file = store.join("s.jsonl").to_string_lossy().into_owned();
    let import = json!({ "provider": "claude-code", "path": file }).to_string();
    assert_eq!(send("/api/transcripts/import", false, import).await, (200, r#"{"sessionKey":"external:claude-code:s","imported":1}"#.into()));
    assert_eq!(*fake.saved.lock().unwrap(), vec![("external:claude-code:s".to_string(), 1)]);
    assert_eq!(send("/api/transcripts/import", false, "nope".into()).await, (400, r#"{"error":"unknown provider: "}"#.into()));
    assert_eq!(send("/api/mcp/gateway", false, "{}".into()).await, (401, r#"{"error":"daemon token required"}"#.into()));
    assert_eq!(send("/api/mcp/gateway", true, "{".into()).await.0, 400);
    std::fs::remove_dir_all(home).unwrap();
}

#[test]
fn the_catalog_built_into_the_binary_reads() {
    let tools = tools_for_profile(None, "linux", || "d".into());
    assert!(tools.len() > 50);
    let spawn = tools.iter().find(|t| t["name"] == "spawn_agent").unwrap();
    assert_eq!(spawn["inputSchema"]["properties"]["agent_type"]["description"], "d");
}

/// @covers KANBAN-REVIEW-TOOL-01
#[test]
fn the_review_verdict_tool_says_how_to_wait_on_ci_and_test_one_file() {
    let tools = tools_for_profile(None, "linux", String::new);
    let review = tools.iter().find(|t| t["name"] == "review_task").unwrap();
    let text = review["description"].as_str().unwrap();
    assert!(text.contains("wait_for_pr with until=checks_done and end your turn"), "{text}");
    assert!(text.contains("review-test command, if present on this machine"), "{text}");
}
