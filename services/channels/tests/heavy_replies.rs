//! FEEDCOST-09: a reply heavier than one page of messages still reaches the person who asked. The fake Topics cuts
//! `fit=1` the way the real one does (`shared/list-page.ts`): newest rows first, until they weigh 240 KB.
//! A file of its own: the service folder and the ceilings are one per process.
use jarvis_channels::engine::{self, Turn};
use jarvis_channels::launch::{HttpProbe, Probe};
use jarvis_channels::turn::Meta;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

const PAGE: usize = 240 * 1024;

static CHATS: AtomicUsize = AtomicUsize::new(0);
static CUT_READ: AtomicBool = AtomicBool::new(false);

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn user(id: &str, client: &str) -> Value {
    json!({"id": id, "role": "user", "content": "domanda", "clientMessageId": client, "timestamp": now()})
}

/// An answer that carries `kb` KB of tool output beside its text.
fn assistant(id: &str, text: &str, end: &str, kb: usize) -> Value {
    let blocks = json!([{"kind": "tool", "toolCall": {"name": "Bash", "result": "x".repeat(kb * 1024)}}, {"kind": "text", "text": text}]);
    json!({"id": id, "role": "assistant", "content": text, "endReason": end, "partial": false, "blocks": blocks, "timestamp": now()})
}

fn messages(chat: &str) -> Vec<Value> {
    match chat {
        // taken already, and answered with 300 KB
        "c1" => vec![user("u1", ""), assistant("a1", "Risposta pesante.", "done", 300)],
        // cut by a restart with 200 KB; the 60 KB resume shows up once the cut row has been read
        "c2" => {
            let mut all = vec![user("u1", ""), assistant("a1", "a metà", "cut-by-restart", 200)];
            if CUT_READ.load(Ordering::SeqCst) {
                let notice = json!({"id": "n1", "role": "assistant", "content": "⚠️ Turno interrotto da un riavvio del server."});
                all.extend([notice, user("u2", ""), assistant("a2", "Risposta della ripresa.", "done", 60)]);
            }
            all
        }
        // the turn whose answer Topics resumes by itself (`follow_resume`)
        "c3" => vec![user("u1", "channels-turn-3-x"), assistant("a1", "Risposta seguita.", "done", 300)],
        // an agent's answer, with a small row after it
        "agent" => vec![user("u1", ""), assistant("a1", "Esito dell'agente.", "done", 300), user("u2", "")],
        _ => vec![],
    }
}

/// `fitNewest` of `shared/list-page.ts`.
fn fit_newest(rows: Vec<Value>) -> Vec<Value> {
    let (mut start, mut size) = (rows.len(), 0);
    while start > 0 {
        size += rows[start - 1].to_string().len() + 1;
        if size > PAGE && start < rows.len() {
            break;
        }
        start -= 1;
    }
    rows[start..].to_vec()
}

fn answer(request: &str) -> (u16, Value) {
    let first = request.lines().next().unwrap_or("");
    let path = first.split_whitespace().nth(1).unwrap_or("");
    let chat = path.trim_start_matches("/api/topics/").split('/').next().unwrap_or("");
    if first.starts_with("POST /api/topics ") {
        // the folder of the scheduled jobs is created without `parentId`: it is none of the chats
        if !request.contains("\"parentId\"") {
            return (200, json!({"id": "folder", "sessionKey": "skf"}));
        }
        let n = CHATS.fetch_add(1, Ordering::SeqCst) + 1;
        return (200, json!({"id": format!("c{n}"), "sessionKey": format!("sk{n}")}));
    }
    if first.starts_with("POST /api/chat ") {
        return (409, json!({"code": "duplicate_message", "messageId": "u1"}));
    }
    if first.starts_with("GET /api/topics/") && path.contains("/messages?") {
        let rows = messages(chat);
        let rows = if path.contains("fit=1") { fit_newest(rows) } else { rows };
        return (200, json!({"messages": rows}));
    }
    if first.starts_with("GET /api/topics/") && path.contains("/messages/") {
        let id = path.rsplit('/').next().unwrap_or("");
        let m = messages(chat).into_iter().find(|m| m["id"] == id).unwrap_or(Value::Null);
        if chat == "c2" && id == "a1" {
            CUT_READ.store(true, Ordering::SeqCst);
        }
        return (200, json!({"message": m}));
    }
    (200, json!({}))
}

fn fake_topics() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    let n = stream.read(&mut chunk).unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_lowercase();
                    let whole = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                        let len = head.split("content-length:").nth(1).and_then(|s| s.lines().next()).and_then(|s| s.trim().parse::<usize>().ok()).unwrap_or(0);
                        body.len() >= len
                    });
                    if whole || n == 0 {
                        break;
                    }
                }
                let (code, body) = answer(&String::from_utf8_lossy(&buf));
                let body = body.to_string();
                let _ = write!(stream, "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            });
        }
    });
    url
}

fn run_turn(home: &std::path::Path, id: i64, key: &'static str, follow_topics: Option<i64>) -> Result<String, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let home = home.to_path_buf();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let meta = Meta { agent: "main".into(), owner: true, follow_topics, ..Default::default() };
        let t = Turn { id, key, channel: "discord", chat: "1", thread: Some("2"), chat_type: "cron", text: "domanda", meta: &meta };
        let _ = tx.send(rt.block_on(engine::run(&home, &t)));
    });
    rx.recv_timeout(Duration::from_secs(90)).expect("the engine hangs")
}

/// @covers FEEDCOST-09
#[test]
fn a_reply_heavier_than_a_page_is_delivered() {
    let url = fake_topics();
    let dir = std::env::temp_dir().join(format!("jc-heavy-replies-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    engine::set_max_secs(15);
    engine::set_restart_grace_secs(4);
    engine::set_follow_window_secs(4);

    let ready = run_turn(&dir, 1, "cron:one", None);
    let resumed = run_turn(&dir, 2, "cron:two", None);
    let followed = run_turn(&dir, 3, "cron:three", Some(chrono::Utc::now().timestamp_millis() - 60_000));
    let probe = HttpProbe::at(dir.clone(), &url, "token");
    let agent = probe.agent_reply("agent");
    let listed = probe.messages("agent").map(|v| v["messages"].as_array().map_or(0, Vec::len));
    let _ = std::fs::remove_dir_all(&dir);

    // together, so that one run names every reader that loses its row
    assert_eq!(
        (ready.as_deref(), resumed.as_deref(), followed.as_deref(), agent, listed),
        (Ok("Risposta pesante."), Ok("Risposta della ripresa."), Ok("Risposta seguita."), Ok(Some("Esito dell'agente.".to_string())), Ok(3)),
    );
}
