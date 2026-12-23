// 18/12, Discord thread of a client: a turn streamed its first output (a message the chat already shows), the owner
// wrote while it ran, the message joined the turn (steer «taken»), and the answer to it became an EDIT of that first
// message. An edit does not notify and stays above the owner's message, out of sight: he never got the «Sì» and wrote
// «?» 15 minutes later. What a turn says after a joined message has to leave as a new message.
use jarvis_channels::channel::{Capabilities, Channel, Inbound, SendResult};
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

const FINAL: &str = "Sì: se alle 8:29 tutto ha passato le revisioni, la mail parte da sola.";

#[derive(Default)]
struct Seen {
    normal: usize,
    steered: usize,
}

/// A Topics whose first turn stays open until `release`, with a draft that grows meanwhile; a steer joins it (202) and
/// comes back «taken»; once released the answer is `FINAL`.
fn fake_topics(release: Arc<AtomicBool>) -> (String, Arc<Mutex<Seen>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Seen::default()));
    let log = Arc::clone(&seen);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (log, release) = (Arc::clone(&log), Arc::clone(&release));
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
                let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
                let first = head.lines().next().unwrap_or("").to_string();
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("GET /api/chat/steer?") {
                    return reply(&mut stream, "200 OK", json!({"state": "taken"}).to_string());
                }
                if first.starts_with("POST /api/chat ") {
                    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                    if v["steer"] == true {
                        log.lock().unwrap().steered += 1;
                        return reply(&mut stream, "202 Accepted", json!({"steered": true, "steerId": "s1", "messageId": "m1"}).to_string());
                    }
                    log.lock().unwrap().normal += 1;
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"m1\"}}}}\n\n");
                    let _ = stream.flush();
                    let t0 = Instant::now();
                    while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": FINAL}}]}));
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages/m1") {
                    let m = if release.load(Ordering::SeqCst) {
                        json!({"id": "m1", "role": "assistant", "partial": false, "endReason": "done", "content": FINAL})
                    } else {
                        json!({"id": "m1", "role": "assistant", "partial": true, "blocks": [{"kind": "text", "text": "Il link brandizzato è quello giusto"}]})
                    };
                    return reply(&mut stream, "200 OK", json!({"message": m}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, seen)
}

/// A Discord that edits: every progress write is recorded with the handle it edits (None = a new message).
struct Discord {
    progress: Arc<Mutex<Vec<(Option<String>, String)>>>,
}

#[async_trait::async_trait]
impl Channel for Discord {
    fn name(&self) -> &str {
        "discord"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities { edits: true, ..Default::default() }
    }
    async fn start(&self, _: tokio::sync::mpsc::UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok_id("d2")
    }
    async fn progress(&self, _chat: &str, _thread: Option<&str>, handle: Option<&str>, text: &str) -> Option<String> {
        self.progress.lock().unwrap().push((handle.map(str::to_string), text.to_string()));
        Some("d1".into())
    }
    async fn stop(&self) {}
}

fn owner(queue: &Arc<TurnQueue>, text: &str) {
    let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    queue.submit(Submit { key: "discord:g:th".into(), channel: "discord", chat: "g", thread: Some("th"), chat_type: "group", text, meta });
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !cond() {
        assert!(t0.elapsed() < Duration::from_secs(20), "waiting for: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn rows(db: &Db) -> Vec<(String, String, String)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT origin, status, text FROM outbox WHERE chat = 'g' ORDER BY id").unwrap();
    q.query_map([], |x| Ok((x.get(0)?, x.get(1)?, x.get(2)?))).unwrap().map(Result::unwrap).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_answer_after_a_joined_message_leaves_as_a_new_message_not_as_an_edit() {
    let release = Arc::new(AtomicBool::new(false));
    let (url, seen) = fake_topics(Arc::clone(&release));
    let dir = std::env::temp_dir().join(format!("jc-steer-after-progress-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    // SAFETY: one test in this file, set before the queue starts any thread that reads it
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let progress = Arc::new(Mutex::new(Vec::new()));
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("discord".to_string(), Arc::new(Discord { progress: Arc::clone(&progress) }) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let queue = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec![], max_seconds: 60 }, Rules::default());

    owner(&queue, "ma il link che usano loro non è quello brandizzato");
    wait_for("the turn on Topics", || seen.lock().unwrap().normal == 1).await;
    // the first output reaches the chat: a new message, which the stream then grows
    wait_for("the streamed first output in the chat", || progress.lock().unwrap().iter().any(|(h, _)| h.is_none())).await;
    owner(&queue, "comunque ok, quindi se è tutto a posto la mandi giusto?");
    wait_for("the message joins the turn", || seen.lock().unwrap().steered == 1).await;
    release.store(true, Ordering::SeqCst);
    queue.idle().await;

    let edits = progress.lock().unwrap().clone();
    let out = rows(&db);
    assert_eq!(seen.lock().unwrap().normal, 1, "the joined message ran in the same turn, not in a turn of its own");
    assert!(
        !edits.iter().any(|(h, t)| h.is_some() && t.contains("8:29")),
        "the answer to the joined message became an edit of the message already in the chat (no notification): {edits:?}"
    );
    assert!(
        out.iter().any(|(o, s, t)| o.starts_with("turno:") && s == "pending" && t == FINAL),
        "the answer is a new message in the outbox: {out:?}"
    );
    std::fs::remove_dir_all(&dir).ok();
}
