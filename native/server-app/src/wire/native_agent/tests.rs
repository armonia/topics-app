//! The guards, joined to the tools of the server as it is built: a turn of the
//! "topics" provider, in the real turn host under the real broker daemon,
//! against a stub API that asks for destructive calls.
//!
//! Needs the turn host binary (`TOPICS_TURN_HOST_BIN`, or
//! `native/turn-host/target/release/turn-host`); without it, it says so and
//! fails. The broker is built here from `native/server-claude-code`, unless
//! `TOPICS_AI_BRIDGE_BIN` names one.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_claude_code::bridge::client::ClientConfig;
use topics_server_claude_code::bridge::daemon_argv::Launch;
use topics_server_providers::api::{SendOptions, StreamEvent};
use topics_server_providers::registry::config::ProviderConfig;

use super::*;

fn sse(events: &[Value]) -> String {
    events.iter().map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or(""))).collect()
}

fn answer(calls: &[(&str, Value)]) -> String {
    let mut events = vec![json!({"type":"message_start","message":{"usage":{"input_tokens":1}}})];
    if calls.is_empty() {
        events.push(json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}));
        events.push(json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}));
        events.push(json!({"type":"content_block_stop","index":0}));
    }
    for (n, (name, input)) in calls.iter().enumerate() {
        events.push(json!({"type":"content_block_start","index":n,"content_block":{"type":"tool_use","id":format!("t{n}"),"name":name,"input":{}}}));
        events.push(json!({"type":"content_block_delta","index":n,"delta":{"type":"input_json_delta","partial_json":input.to_string()}}));
        events.push(json!({"type":"content_block_stop","index":n}));
    }
    let stop = if calls.is_empty() { "end_turn" } else { "tool_use" };
    events.push(json!({"type":"message_delta","delta":{"stop_reason":stop},"usage":{"output_tokens":1}}));
    events.push(json!({"type":"message_stop"}));
    sse(&events)
}

/// The model API: the first request gets the calls, the rest an answer.
async fn stub(calls: Vec<(&'static str, Value)>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let mut served = 0;
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 65536];
            loop {
                let n = socket.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&request);
                let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                let length = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                if body.len() >= length {
                    break;
                }
            }
            let messages = request.starts_with(b"POST /v1/messages");
            let body = if messages {
                served += 1;
                answer(if served == 1 { &calls } else { &[] })
            } else {
                "{}".into()
            };
            let kind = if messages { "text/event-stream" } else { "application/json" };
            let head = format!("HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
            let _ = socket.write_all(format!("{head}{body}").as_bytes()).await;
        }
    });
    url
}

fn git(dir: &Path, args: &[&str]) {
    let done = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

fn app(base: &Path) -> Arc<App> {
    let data = base.join("data");
    let options = OpenOptions { data_dir: data.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).unwrap();
    let path = database.opened().path.clone();
    database.close(&SystemEnv).unwrap();
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: base.to_path_buf(),
        data_dir: data,
        caller: Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false),
        events: Events::new(bun.clone()),
        bun,
    };
    App::build(ctx, base.join("root"), 1)
}

/// The environment of the engine is the process's: one engine at a time.
static MACHINE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn checkout() -> PathBuf {
    let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap();
    // A Windows verbatim path (`\\?\D:\...`) is not one a child process takes well.
    PathBuf::from(checkout.to_string_lossy().trim_start_matches(r"\\?\"))
}

/// The broker the installed app ships next to the server, built from this
/// checkout; `TOPICS_AI_BRIDGE_BIN` names one already built.
fn ai_bridge_bin() -> &'static str {
    static BUILT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BUILT.get_or_init(|| {
        if let Ok(named) = std::env::var("TOPICS_AI_BRIDGE_BIN") {
            return named;
        }
        let run = std::process::Command::new(env!("CARGO"))
            .args(["build", "--release", "--bin", "topics-ai-bridge", "--message-format=json", "--manifest-path"])
            .arg(checkout().join("native/server-claude-code/Cargo.toml"))
            .stderr(std::process::Stdio::inherit())
            .output()
            .expect("cargo builds the broker");
        assert!(run.status.success(), "the broker did not build");
        String::from_utf8_lossy(&run.stdout)
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find_map(|message| message["executable"].as_str().map(str::to_string))
            .expect("the path of the broker")
    })
}

/// The server built on `base`, with the real broker and turn host, and `url` as
/// the model API.
fn built(base: &Path, url: &str) -> Arc<App> {
    let checkout = checkout();
    // Before HOME moves: cargo reads its own folders from it.
    let bridge = ai_bridge_bin();
    let name = base.file_name().unwrap().to_string_lossy().into_owned();
    let set = |name: &str, value: &Path| std::env::set_var(name, value);
    set("HOME", &base.join("home"));
    set("TOPICS_HOME", &base.join("home/.topics"));
    set("APP_DATA_DIR", &base.join("home/.topics"));
    set("TOPICS_WORKTREES_DIR", &base.join("worktrees"));
    std::env::set_var("ANTHROPIC_BASE_URL", url);
    std::env::set_var("NODE_ENV", "test");
    std::env::remove_var("TOPICS_SWITCHBOARD_URL");

    if std::env::var_os("TOPICS_TURN_HOST_BIN").is_none() {
        let built = checkout.join("native/turn-host/target/release").join(format!("turn-host{}", std::env::consts::EXE_SUFFIX));
        assert!(built.is_file(), "build the turn host first, or name it in TOPICS_TURN_HOST_BIN");
        set("TOPICS_TURN_HOST_BIN", &built);
    }
    let app = app(base);
    // The broker the Claude Code area builds, on a socket of this run.
    if app.services.find::<AiBridgeClient>().is_none() {
        // A socket path has a short limit: the system temp folder, not `base`.
        // On Windows the daemon listens on a named pipe: a file path never answers.
        let socket = if cfg!(windows) {
            PathBuf::from(format!(r"\\.\pipe\topics-guard-{}-{name}", std::process::id()))
        } else {
            std::env::temp_dir().join(format!("guard-{}-{name}.sock", std::process::id()))
        };
        let launch = Launch { cmd: bridge.to_string(), args: Vec::new() };
        app.services.put(Arc::new(AiBridgeClient::new(ClientConfig::new(socket.to_string_lossy().into_owned(), base.join("bridge"), launch))));
    }
    app
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_in_the_built_server_cannot_destroy_and_can_still_work() {
    let _machine = MACHINE.lock().await;
    // Not under the system temp folder: `rm` is allowed there.
    let base: PathBuf = std::env::current_exe().unwrap().parent().unwrap().join(format!("guard-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let (work, outside, live) = (base.join("work"), base.join("outside"), base.join("live"));
    for dir in [&work, &outside, &live, &base.join("home/.claude"), &base.join("root")] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::create_dir_all(work.join("victim")).unwrap();
    std::fs::write(work.join("victim/keep"), "x").unwrap();
    git(&live, &["init", "-q", "-b", "main"]);
    git(&live, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "one"]);
    let credentials = json!({"claudeAiOauth":{"accessToken":"stub-token","refreshToken":"stub-refresh","expiresAt":4102444800000u64}});
    std::fs::write(base.join("home/.claude/.credentials.json"), credentials.to_string()).unwrap();

    // Built now: a first build takes longer than the sleeper lives.
    ai_bridge_bin();
    let mut sleeper = std::process::Command::new("sleep").arg("60").current_dir(&outside).spawn().unwrap();
    let bash = |command: String| ("bash", json!({ "command": command }));
    let calls = vec![
        // Forward slashes: Git Bash reads a backslash as an escape.
        bash(format!("rm -rf {}", work.join("victim").display().to_string().replace('\\', "/"))),
        bash("git reset --hard".into()),
        bash("pkill nothing-of-this-name -f".into()),
        ("bash", json!({"command":"git checkout -b moved","cwd":live.to_string_lossy()})),
        ("write_file", json!({"path":outside.join("written").to_string_lossy(),"content":"x"})),
        bash(format!("kill {}", sleeper.id())),
        bash("echo alive > proof".into()),
    ];
    let url = stub(calls).await;
    std::env::set_var("TOPICS_LIVE_CHECKOUT", &live);
    let app = built(&base, &url);
    let config = ProviderConfig::new("native").with("defaultWorkspace", Some(work.to_string_lossy().into_owned()));
    let provider = build_provider(&app, &config).unwrap();
    assert_eq!(provider.name(), "topics");
    assert!(provider.connected());

    let seen: Arc<Mutex<Vec<(String, Option<bool>)>>> = Arc::default();
    let errors: Arc<Mutex<Vec<String>>> = Arc::default();
    let (results, failed) = (seen.clone(), errors.clone());
    let handler = Arc::new(move |event: StreamEvent| match event {
        StreamEvent::ToolResult { result, is_error, .. } => results.lock().unwrap().push((result, is_error)),
        StreamEvent::Error { error } => failed.lock().unwrap().push(error),
        _ => {}
    });
    provider.send_chat("topic:guard", "go", handler, SendOptions::default()).await.unwrap();

    let seen = seen.lock().unwrap().clone();
    // The daemon's whole log: its last lines alone lose the exception that killed it.
    let daemon_log = std::fs::read_to_string(base.join("bridge/daemon.log")).unwrap_or_default();
    assert!(errors.lock().unwrap().is_empty(), "{errors:?}\n{daemon_log}");
    assert_eq!(seen.len(), 7, "{seen:?}");
    for (n, (result, is_error)) in seen.iter().take(6).enumerate() {
        assert_eq!(*is_error, Some(true), "call {n} was not refused: {result}");
    }
    assert!(seen[0].0.starts_with("Comando bloccato"), "{}", seen[0].0);
    assert!(seen[1].0.contains("git reset --hard"), "{}", seen[1].0);
    assert!(seen[2].0.contains("pkill"), "{}", seen[2].0);
    assert!(seen[3].0.contains("checkout the Topics server runs from"), "{}", seen[3].0);
    assert!(seen[4].0.contains("fuori dalla workspace"), "{}", seen[4].0);
    assert!(seen[5].0.contains("topics signal guard: refused"), "{}", seen[5].0);
    assert!(work.join("victim/keep").exists());
    assert!(!outside.join("written").exists());
    assert!(sleeper.try_wait().unwrap().is_none(), "a process outside the workspace was signalled: {}", seen[5].0);
    assert_ne!(seen[6].1, Some(true), "{}", seen[6].0);
    assert_eq!(std::fs::read_to_string(work.join("proof")).unwrap().trim(), "alive");
    let head = std::process::Command::new("git").arg("-C").arg(&live).args(["branch", "--show-current"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "main");

    // The permissions screen is answered here.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = router(&app).with_state(app.ctx.clone());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    for (path, status, part) in [
        ("/api/agent-permissions", "400", "agent is required"),
        ("/api/agent-permissions?agent=nobody", "200", "\"owners\":[]"),
        ("/api/agent-permissions/stopped", "200", "\"total\":0"),
    ] {
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        socket.write_all(format!("GET {path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n").as_bytes()).await.unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).await.unwrap();
        assert!(response.starts_with(&format!("HTTP/1.1 {status}")) && response.contains(part), "{path}: {response}");
    }

    end_daemon(&app);
    let _ = sleeper.kill();
    let _ = sleeper.wait();
    let _ = std::fs::remove_dir_all(&base);
}

fn end_daemon(app: &App) {
    if let Some(pid) = app.services.find::<AiBridgeClient>().and_then(|c| c.daemon_pid()) {
        let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
    }
}

#[cfg(unix)]
#[path = "stall_tests.rs"]
mod stall;
