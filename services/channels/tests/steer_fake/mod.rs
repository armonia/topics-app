//! A fake Topics for the races of a message steered while its chat's turn is open (`TurnQueue::steer`): the first
//! message stays open until `release`, every later one runs as an ordinary turn of its own (200 and a stream), a
//! message sent again under its key gets `duplicate_message` with its row. Each test file using it is one process: the
//! service folder is an environment variable and the live slot of a Topics chat is process-wide.
#![allow(dead_code)]
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// What the fake Topics took, in order: turn n is the user row `u<n>`, its answer `a<n>`.
#[derive(Default)]
pub struct Took {
    pub keys: Vec<String>,
    // the user message of each turn, as the service wrote it
    pub bodies: Vec<String>,
    pub steers: usize,
    pub refused: usize,
    pub done: Vec<bool>,
    pub stopped: Vec<bool>,
}

#[derive(Clone, Default)]
pub struct Knobs {
    pub release: Arc<AtomicBool>,
    // turn 2 stays open until an abort, then ends as «stopped» with its draft
    pub hold_second: bool,
    pub aborted: Arc<AtomicBool>,
    // the headers of a steer's answer arrive after this delay (Topics busy setting the turn up)
    pub steer_delay_ms: u64,
    // how long a turn of its own runs (default 2.5 s)
    pub own_ms: u64,
    // the first steer is not taken (a non-200/202 answer): its message stays queued in its lane
    pub refuse_first_steer: bool,
}

pub fn answer(n: usize) -> String {
    format!("risposta {n}")
}

pub fn read_request(stream: &mut std::net::TcpStream) -> (String, String, String) {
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
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    (head.lines().next().unwrap_or("").to_string(), head.to_string(), body.to_string())
}

pub fn fake_topics(k: Knobs) -> (String, Arc<Mutex<Took>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let took = Arc::new(Mutex::new(Took::default()));
    let shared = Arc::clone(&took);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (took, k) = (Arc::clone(&shared), k.clone());
            std::thread::spawn(move || {
                let (first, head, body) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("POST /api/chat/abort") {
                    k.aborted.store(true, Ordering::SeqCst);
                    return reply(&mut stream, "200 OK", "{}".into());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let v = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
                    let steer = v["steer"] == true;
                    if steer && k.steer_delay_ms > 0 {
                        std::thread::sleep(Duration::from_millis(k.steer_delay_ms));
                    }
                    let n = {
                        let mut t = took.lock().unwrap();
                        if let Some(i) = t.keys.iter().position(|x| *x == key) {
                            drop(t);
                            return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": format!("u{}", i + 1)}).to_string());
                        }
                        if steer && k.refuse_first_steer && t.refused == 0 {
                            t.refused += 1;
                            drop(t);
                            return reply(&mut stream, "409 Conflict", json!({"code": "turn_busy"}).to_string());
                        }
                        t.keys.push(key);
                        t.bodies.push(v["messages"][0]["content"].as_str().unwrap_or_default().to_string());
                        t.done.push(false);
                        t.stopped.push(false);
                        t.steers += usize::from(steer);
                        t.keys.len()
                    };
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    let t0 = Instant::now();
                    if n == 1 {
                        while !k.release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    } else if n == 2 && k.hold_second {
                        while !k.aborted.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        let mut t = took.lock().unwrap();
                        t.stopped[1] = true;
                        t.done[1] = true;
                        return;
                    } else {
                        std::thread::sleep(Duration::from_millis(if k.own_ms > 0 { k.own_ms } else { 2500 }));
                    }
                    took.lock().unwrap().done[n - 1] = true;
                    let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": answer(n)}}]}));
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let n = took.lock().unwrap().keys.len();
                    let rows: Vec<Value> = (1..=n).flat_map(|i| [json!({"id": format!("u{i}"), "role": "user"}), json!({"id": format!("a{i}"), "role": "assistant"})]).collect();
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/a") {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    let (done, stopped) = {
                        let t = took.lock().unwrap();
                        (n > 0 && t.done.get(n - 1).copied().unwrap_or(false), n > 0 && t.stopped.get(n - 1).copied().unwrap_or(false))
                    };
                    let m = if stopped {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": false, "endReason": "stopped", "content": format!("bozza {n}"), "blocks": [{"kind": "text", "text": format!("bozza {n}")}]})
                    } else if done {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": false, "endReason": "done", "content": answer(n)})
                    } else {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": true, "blocks": [{"kind": "text", "text": format!("bozza {n}")}]})
                    };
                    return reply(&mut stream, "200 OK", json!({"message": m}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, took)
}

/// A Topics where the first steer runs as a turn of its own (TB, answer `a2`) for `tb_ms`: its draft «bozza 2», with a
/// question waiting for a click when `waiting`. The first message stays open until `release`; a plain turn posted while
/// TB runs gets 409 `stream_in_flight` with TB's answer id (server/routes/chat.ts). Returns the url and the keys taken.
pub fn fake_tb(release: Arc<AtomicBool>, tb_ms: u64, waiting: bool) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let tb: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
    let sk = Arc::clone(&keys);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (keys, tb, release) = (Arc::clone(&sk), Arc::clone(&tb), Arc::clone(&release));
            std::thread::spawn(move || {
                let (first, head, body) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                let tb_live = || tb.lock().unwrap().is_some_and(|t| t.elapsed() < Duration::from_millis(tb_ms));
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let steer = serde_json::from_str::<Value>(&body).is_ok_and(|v| v["steer"] == true);
                    let mut k = keys.lock().unwrap();
                    if let Some(i) = k.iter().position(|x| *x == key) {
                        drop(k);
                        return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": format!("u{}", i + 1)}).to_string());
                    }
                    if !steer && tb_live() {
                        drop(k);
                        return reply(&mut stream, "409 Conflict", json!({"code": "stream_in_flight", "messageId": "a2"}).to_string());
                    }
                    k.push(key);
                    let n = k.len();
                    drop(k);
                    if n == 2 {
                        *tb.lock().unwrap() = Some(Instant::now());
                    }
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    if n == 1 {
                        let t0 = Instant::now();
                        while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(50) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                    // TB: the steer dropped its stream, the turn goes on in Topics
                    if n != 2 {
                        let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": answer(n)}}]}));
                    }
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let n = keys.lock().unwrap().len();
                    let rows: Vec<Value> = (1..=n).flat_map(|i| [json!({"id": format!("u{i}"), "role": "user"}), json!({"id": format!("a{i}"), "role": "assistant"})]).collect();
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/a") {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    let done = match n {
                        1 => release.load(Ordering::SeqCst),
                        2 => tb.lock().unwrap().is_some() && !tb_live(),
                        _ => true,
                    };
                    let m = if done {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": false, "endReason": "done", "content": answer(n)})
                    } else if n == 2 {
                        let mut blocks = vec![json!({"kind": "text", "text": "bozza 2"})];
                        if waiting {
                            blocks.push(json!({"kind": "tool", "toolCall": {"id": "tc-mail", "name": "gmail_send", "args": {"description": "manda la mail"}, "status": "waiting_for_input",
                                "userInputSchema": {"questions": [{"question": "Mando la mail a Mario?", "options": [{"label": "Manda"}, {"label": "Annulla"}]}]}}}));
                        }
                        json!({"id": "a2", "role": "assistant", "partial": true, "blocks": blocks})
                    } else {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": true})
                    };
                    return reply(&mut stream, "200 OK", json!({"message": m}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, keys)
}

/// A WhatsApp that edits and delivers: records every progress text it is asked to show.
pub struct Edits(pub Arc<Mutex<Vec<String>>>);

#[async_trait::async_trait]
impl Channel for Edits {
    fn name(&self) -> &str {
        "whatsapp"
    }
    fn capabilities(&self) -> jarvis_channels::channel::Capabilities {
        jarvis_channels::channel::Capabilities { edits: true, ..Default::default() }
    }
    async fn start(&self, _: tokio::sync::mpsc::UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok_id("w1".to_string())
    }
    async fn progress(&self, _chat: &str, _thread: Option<&str>, _handle: Option<&str>, text: &str) -> Option<String> {
        self.0.lock().unwrap().push(text.to_string());
        Some("p1".into())
    }
    async fn stop(&self) {}
}

pub async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !cond() {
        assert!(t0.elapsed() < Duration::from_secs(20), "waiting for: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

pub fn texts(db: &Db, sql: &str) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut q = c.prepare(sql).unwrap();
    q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
}

pub struct Env {
    pub db: Db,
    pub outbox: Arc<Outbox>,
    pub queue: Arc<TurnQueue>,
    pub took: Arc<Mutex<Took>>,
    pub shown: Arc<Mutex<Vec<String>>>,
    pub dir: std::path::PathBuf,
}

pub fn env(name: &str, k: Knobs) -> Env {
    let (url, took) = fake_topics(k);
    env_at(name, &url, took)
}

/// The queue against the Topics at `url` (`took` stays empty when that Topics is not `fake_topics`).
pub fn env_at(name: &str, url: &str, took: Arc<Mutex<Took>>) -> Env {
    let dir = std::env::temp_dir().join(format!("jc-steer-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    // SAFETY: one test per file, set before the queue starts any thread that reads it
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let shown = Arc::new(Mutex::new(Vec::new()));
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), Arc::new(Edits(Arc::clone(&shown))) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let rules = Rules { owners: vec!["whatsapp:7".into(), "discord:7".into()], groups: vec![Group { channel: "discord".into(), chat: "*".into(), active: true, ..Default::default() }], ..Default::default() };
    let queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec![], max_seconds: 300 }, rules);
    Env { db, outbox, queue, took, shown, dir }
}

/// A message of the owner in their private chat.
pub fn owner(q: &Arc<TurnQueue>, text: &str) {
    let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    q.submit(Submit { key: "whatsapp:100@lid:".into(), channel: "whatsapp", chat: "100@lid", thread: None, chat_type: "dm", text, meta });
}

/// The outbox delivers what is queued: the answers reach `chat_log`.
pub async fn deliver(e: &Env) {
    let t0 = Instant::now();
    loop {
        e.outbox.tick().await;
        let left = texts(&e.db, "SELECT status FROM outbox WHERE chat = '100@lid' AND status = 'pending'");
        if left.is_empty() || t0.elapsed() > Duration::from_secs(10) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
