// A message steered into a turn that Topics no longer runs becomes a turn of its own there: Topics answers the steer
// with 200 and a stream, not 202 (server/routes/chat.ts: a steer with no turn in flight falls through to an ordinary
// turn). 11/12, private chat of the owner: a Topics restart left the first turn open on this service, and the next four
// messages each ran on Topics as their own turn. Their answers were written there and never read, and the rows stayed
// pending behind the first turn. Real queue and real engine (empty cmd) against a fake Topics that holds the first turn
// open and runs every later message as an ordinary turn. A file of its own: the service folder is an environment variable.
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// What the fake Topics took, in order: message n is the user row `u<n>`, its answer `a<n>`.
#[derive(Default)]
struct Took {
    keys: Vec<String>,
    steers: usize,
    done: Vec<bool>,
}

fn answer(n: usize) -> String {
    format!("risposta {n}")
}

fn read_request(stream: &mut std::net::TcpStream) -> (String, String, String) {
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

/// A Topics with no turn in flight on its side: every new message runs as an ordinary turn (200 and a stream), the
/// first one stays open until `release`, a message sent again under its key gets `duplicate_message` with its row.
fn fake_topics(release: Arc<AtomicBool>) -> (String, Arc<Mutex<Took>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let took = Arc::new(Mutex::new(Took::default()));
    let shared = Arc::clone(&took);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (took, release) = (Arc::clone(&shared), Arc::clone(&release));
            std::thread::spawn(move || {
                let (first, head, body) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let steer = serde_json::from_str::<Value>(&body).is_ok_and(|v| v["steer"] == true);
                    let n = {
                        let mut t = took.lock().unwrap();
                        if let Some(i) = t.keys.iter().position(|k| *k == key) {
                            drop(t);
                            return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": format!("u{}", i + 1)}).to_string());
                        }
                        t.keys.push(key);
                        t.done.push(false);
                        t.steers += usize::from(steer);
                        t.keys.len()
                    };
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    if n == 1 {
                        let t0 = Instant::now();
                        while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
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
                    let done = n > 0 && took.lock().unwrap().done.get(n - 1).copied().unwrap_or(false);
                    let m = if done {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": false, "endReason": "done", "content": answer(n)})
                    } else {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": true})
                    };
                    return reply(&mut stream, "200 OK", json!({"message": m}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, took)
}

/// A WhatsApp that delivers everything: the answers reach `chat_log` through the real delivery of the outbox.
struct Delivers;

#[async_trait::async_trait]
impl Channel for Delivers {
    fn name(&self) -> &str {
        "whatsapp"
    }
    async fn start(&self, _: tokio::sync::mpsc::UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok_id("w1".to_string())
    }
    async fn stop(&self) {}
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !cond() {
        assert!(t0.elapsed() < Duration::from_secs(20), "waiting for: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn texts(db: &Db, sql: &str) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut q = c.prepare(sql).unwrap();
    q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_topics_runs_as_their_own_turns_are_answered_while_the_first_turn_is_open() {
    let release = Arc::new(AtomicBool::new(false));
    let (url, took) = fake_topics(Arc::clone(&release));
    let dir = std::env::temp_dir().join(format!("jc-steer-own-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), Arc::new(Delivers) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec![], max_seconds: 60 }, Rules::default());
    let owner = |text: &str| {
        let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
        queue.submit(Submit { key: "whatsapp:100@lid:".into(), channel: "whatsapp", chat: "100@lid", thread: None, chat_type: "dm", text, meta });
    };

    owner("che giacca è?");
    wait_for("the first turn on Topics", || took.lock().unwrap().keys.len() == 1).await;
    // three messages in a row while the first turn is open on this service: Topics runs each as a turn of its own
    for text in ["trovi un coupon?", "?", "e su temu?"] {
        let before = took.lock().unwrap().keys.len();
        owner(text);
        wait_for("Topics takes the message", || took.lock().unwrap().keys.len() == before + 1).await;
    }
    // their answers are finished on Topics: they go out now, not after the first turn (on 11/12 it never ended)
    let queued = || texts(&db, "SELECT text FROM outbox WHERE chat = '100@lid'");
    let t0 = Instant::now();
    while !(2..=4).all(|n| queued().contains(&answer(n))) && t0.elapsed() < Duration::from_secs(15) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let early = queued();
    release.store(true, Ordering::SeqCst);
    queue.idle().await;
    let t0 = Instant::now();
    while !texts(&db, "SELECT status FROM outbox WHERE chat = '100@lid' AND status = 'pending'").is_empty() && t0.elapsed() < Duration::from_secs(10) {
        outbox.tick().await;
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let said = texts(&db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    let rows = texts(&db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let out = texts(&db, "SELECT status || ' ' || origin || ' ' || text FROM outbox WHERE chat = '100@lid' ORDER BY id");
    for n in 1..=4 {
        assert!(said.contains(&answer(n)), "the answer to message {n} never reached the chat: {said:?}, turns {rows:?}, outbox {out:?}");
    }
    assert_eq!(said.len(), 4, "one answer per message, none twice: {said:?}");
    assert!(rows.iter().all(|r| !r.contains(" pending")), "no turn stays pending: {rows:?}");
    assert!((2..=4).all(|n| early.contains(&answer(n))), "answered while the first turn was still open: {early:?}");
    assert_eq!(took.lock().unwrap().steers, 3, "the three messages went to Topics as steers");
    std::fs::remove_dir_all(&dir).ok();
}
