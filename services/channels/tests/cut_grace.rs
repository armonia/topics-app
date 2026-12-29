// 28/12, turn 1003399: cut by a Topics restart, the chat heard of it 38 minutes after the message. The wait for Topics to
// resume a cut turn started when this service first SAW the cut, not when the cut happened: a service that sees it late
// (restarted, or busy following something else) gave it a whole grace again, with nothing in the log. The restart notice
// Topics writes carries the time of the cut. A file of its own: the service folder is an environment variable.
use jarvis_channels::engine::{self, Turn};
use jarvis_channels::turn::Meta;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::time::{Duration, Instant};

/// The message, the cut answer, the notice written twenty minutes ago. Topics resumes nothing.
fn messages() -> Vec<Value> {
    let at = (chrono::Utc::now() - chrono::Duration::minutes(20)).to_rfc3339();
    vec![
        json!({"id": "u1", "role": "user", "content": "controlla il backup"}),
        json!({"id": "a1", "role": "assistant", "content": "", "endReason": "cut-by-restart", "partial": false}),
        json!({"id": "n1", "role": "assistant", "partial": false, "timestamp": at,
            "content": "⚠️ Turno interrotto da un riavvio del server. Il messaggio che hai inviato e' ancora qui: premi Riprova per inviarlo di nuovo."}),
    ]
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
                    let text = String::from_utf8_lossy(&buf).to_string();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else {
                        if n == 0 { break } else { continue }
                    };
                    let len = head.to_lowercase().split("content-length:").nth(1).and_then(|s| s.lines().next()).and_then(|s| s.trim().parse::<usize>().ok()).unwrap_or(0);
                    if body.len() >= len || n == 0 {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&buf).to_string();
                let first = text.lines().next().unwrap_or("").to_string();
                let path = first.split_whitespace().nth(1).unwrap_or("").to_string();
                let (code, body) = if first.starts_with("POST /api/topics") && !path.starts_with("/api/topics/") {
                    (200, json!({"id": "c1", "sessionKey": "sk1"}))
                } else if first.starts_with("POST /api/chat") {
                    (409, json!({"code": "duplicate_message", "messageId": "u1"}))
                } else if first.starts_with("GET /api/topics/") && path.contains("/messages?") {
                    (200, json!({"messages": messages()}))
                } else if first.starts_with("GET /api/topics/") && path.contains("/messages/") {
                    let id = path.rsplit('/').next().unwrap_or("");
                    let m = messages().into_iter().find(|m| m["id"] == id).unwrap_or(Value::Null);
                    (200, json!({"message": m}))
                } else {
                    (200, json!({}))
                };
                let body = body.to_string();
                let _ = write!(stream, "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            });
        }
    });
    url
}

fn run_turn(home: &std::path::Path, id: i64, key: &'static str) -> Result<String, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let home = home.to_path_buf();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let meta = Meta { agent: "main".into(), owner: true, ..Default::default() };
        let t = Turn { id, key, channel: "discord", chat: "1", thread: Some("2"), chat_type: "cron", text: "controlla il backup", meta: &meta };
        let _ = tx.send(rt.block_on(engine::run(&home, &t)));
    });
    rx.recv_timeout(Duration::from_secs(120)).expect("il motore è rimasto appeso")
}

#[test]
fn a_cut_seen_late_does_not_get_a_whole_grace_again_and_leaves_its_times_in_the_log() {
    let url = fake_topics();
    let dir = std::env::temp_dir().join(format!("jc-cut-grace-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = jarvis_channels::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    engine::set_max_secs(600);
    engine::set_restart_grace_secs(40);

    let start = Instant::now();
    let why = run_turn(&dir, 7, "cron:uno").expect_err("no resume: the cut is a failure");
    let took = start.elapsed();
    assert!(engine::is_restart_cut(&why), "{why}");
    assert!(took < Duration::from_secs(25), "the cut was 20 minutes old, the grace of 40 s long over: {took:?}");

    let log: Vec<String> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT what || ' ' || detail FROM log WHERE what LIKE 'taglio_%' ORDER BY rowid").unwrap();
        q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert!(log.iter().any(|l| l.starts_with("taglio_visto turno:7 ")), "{log:?}");
    assert!(log.iter().any(|l| l.starts_with("taglio_senza_ripresa turno:7 ")), "{log:?}");
    std::fs::remove_dir_all(&dir).ok();
}
