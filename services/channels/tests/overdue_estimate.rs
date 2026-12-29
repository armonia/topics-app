// 28/12, turn 1003403: taken in charge in 10 s with «about 10 minutes», then 35 minutes of work with no word. When the
// estimate the chat was given runs out and the turn still works, one line says so. Real queue and real engine against a
// fake Topics that holds the turn open. A file of its own: the service folder is an environment variable.
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use serde_json::json;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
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

fn fake_topics(release: Arc<AtomicBool>, started: Arc<Mutex<usize>>) -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (release, started) = (Arc::clone(&release), Arc::clone(&started));
            std::thread::spawn(move || {
                let (first, _, _) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, body: String| {
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("POST /api/chat ") {
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a1\"}}}}\n\n");
                    let _ = stream.flush();
                    *started.lock().unwrap() += 1;
                    let t0 = Instant::now();
                    while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(60) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    let _ = write!(stream, "data: [DONE]\n\n");
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages/a1") {
                    let m = if release.load(Ordering::SeqCst) {
                        json!({"id": "a1", "role": "assistant", "partial": false, "endReason": "done", "content": "Fatto."})
                    } else {
                        json!({"id": "a1", "role": "assistant", "partial": true})
                    };
                    return reply(&mut stream, json!({"message": m}).to_string());
                }
                reply(&mut stream, "{}".into());
            });
        }
    });
    url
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

/// A turn in a chat of `chat_type` sends `said` to `to`, then the clock passes ten minutes. Returns (the estimates
/// noted, the «past the estimate» lines noted, what left as a wait line).
async fn scenario(name: &str, chat_type: &str, to: &str, said: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let release = Arc::new(AtomicBool::new(false));
    let started = Arc::new(Mutex::new(0));
    let url = fake_topics(Arc::clone(&release), Arc::clone(&started));
    let dir = std::env::temp_dir().join(format!("jc-overdue-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), Arc::new(Delivers) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec![], max_seconds: 120 }, Rules::default());
    let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    let turn = queue.submit(Submit { key: "whatsapp:100@lid:".into(), channel: "whatsapp", chat: "100@lid", thread: None, chat_type, text: "rifai il sito", meta });
    wait_for("the turn on Topics", || *started.lock().unwrap() == 1).await;
    jarvis_channels::turn::send_explicit(&dir, &db, "whatsapp", to, None, &turn.to_string(), said, None).await;

    let digests = || texts(&db, "SELECT detail FROM log WHERE what = 'stima_scaduta_detta'");
    let lines = || texts(&db, "SELECT COALESCE(text, '') || COALESCE(digest, '') FROM outbox WHERE origin = 'attesa'");
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(digests().is_empty(), "within the estimate nothing is said: {:?}", lines());

    queue.set_clock(Some(store::now_ms() + 11 * 60_000));
    // two rounds of the progress loop, so a second line would show
    tokio::time::sleep(Duration::from_secs(18)).await;
    let got = (texts(&db, "SELECT detail FROM log WHERE what = 'stima_detta'"), digests(), lines());
    release.store(true, Ordering::SeqCst);
    queue.idle().await;
    std::fs::remove_dir_all(&dir).ok();
    got
}

// one test, the scenarios in a row: the service folder is an environment variable
#[tokio::test(flavor = "multi_thread")]
async fn a_turn_past_the_estimate_it_gave_says_it_is_still_working_once() {
    let work = "Ci lavoro, ci vogliono circa 10 minuti.";
    let (_, past, said) = scenario("dm", "dm", "100@lid", work).await;
    assert_eq!((past.len(), said.len()), (1, 1), "once per estimate: {said:?}");

    let (_, past, said) = scenario("group", "group", "100@lid", work).await;
    assert!(past.is_empty() && said.is_empty(), "only in the direct chat: {said:?}");

    let (noted, _, said) = scenario("meeting", "dm", "100@lid", "La riunione è tra 10 minuti.").await;
    assert!(noted.is_empty() && said.is_empty(), "not an estimate of the work: {noted:?} {said:?}");

    let (noted, _, said) = scenario("elsewhere", "dm", "200@lid", work).await;
    assert!(noted.is_empty() && said.is_empty(), "said in another chat: {noted:?} {said:?}");
}
