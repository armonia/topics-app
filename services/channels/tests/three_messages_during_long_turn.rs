// Card 07a3d848 (11/12): with a long owner turn open on Topics, three more messages arrive in the same chat. Each one is
// steered into the running turn (202) and has to hear back within seconds, not at the end of the long turn: the night
// of 11/12 the owner wrote four times in 26 minutes and got only the wait note. The long turn then goes on, delivers its
// outcome, and no row is left pending.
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

#[derive(Default)]
struct Seen {
    /// POST /api/chat senza steer: (chiave, testo)
    normal: Vec<(String, String)>,
    /// POST /api/chat con steer: (chiave, testo)
    steered: Vec<(String, String)>,
}

/// Un Topics finto. Il PRIMO turno normale di ogni chat resta aperto finché non arriva uno steer; lo steer n prende
/// l'id «s<n>», il cui esito è `outcome(n)`.
fn fake_topics(outcome: fn(usize) -> &'static str, release: Arc<AtomicBool>) -> (String, Arc<Mutex<Seen>>) {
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
                    let n: usize = first.split("id=s").nth(1).and_then(|s| s.split([' ', '&']).next()).and_then(|s| s.parse().ok()).unwrap_or(0);
                    return reply(&mut stream, "200 OK", json!({"state": outcome(n)}).to_string());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                    let sent = v["messages"][0]["content"].as_str().unwrap_or_default().to_string();
                    if v["steer"] == true {
                        let n = {
                            let mut s = log.lock().unwrap();
                            s.steered.push((key, sent));
                            s.steered.len()
                        };
                        return reply(&mut stream, "202 Accepted", json!({"steered": true, "steerId": format!("s{n}"), "messageId": "m1"}).to_string());
                    }
                    let first_turn = {
                        let mut s = log.lock().unwrap();
                        s.normal.push((key, sent));
                        s.normal.len() == 1
                    };
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"m1\"}}}}\n\n");
                    let _ = stream.flush();
                    // il primo turno lavora finché non gli arriva il secondo messaggio
                    if first_turn {
                        let t0 = Instant::now();
                        while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                    let _ = write!(stream, "data: {{\"choices\":[{{\"delta\":{{\"content\":\"fatto\"}}}}]}}\n\ndata: [DONE]\n\n");
                    return;
                }
                // la risposta finita, che il motore rilegge a fine turno (`wait_done`)
                if first.starts_with("GET /api/topics/") && first.contains("/messages/") {
                    return reply(&mut stream, "200 OK", json!({"message": {"partial": false, "content": "fatto"}}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, seen)
}

// both tests point JARVIS_CHANNELS_HOME (process-wide) at their own folder: one at a time
static HOME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn harness(name: &str, outcome: fn(usize) -> &'static str, release: Arc<AtomicBool>) -> (Db, Arc<TurnQueue>, Arc<Mutex<Seen>>, std::path::PathBuf) {
    let (url, seen) = fake_topics(outcome, release);
    let dir = std::env::temp_dir().join(format!("jc-three-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let queue = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec![], max_seconds: 60 }, Rules::default());
    (db, queue, seen, dir)
}

fn owner(queue: &Arc<TurnQueue>, text: &str) {
    owner_in(queue, text, "dm");
}

fn owner_in(queue: &Arc<TurnQueue>, text: &str, chat_type: &str) {
    let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    queue.submit(Submit { key: "f:g:th".into(), channel: "f", chat: "g", thread: Some("th"), chat_type, text, meta });
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !cond() {
        assert!(t0.elapsed() < Duration::from_secs(20), "aspettavo: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn turns(db: &Db) -> Vec<(String, String, Option<String>)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text, status, error FROM turns ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
}


fn outbox(db: &Db) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text FROM outbox WHERE chat = 'g' ORDER BY id").unwrap();
    q.query_map([], |x| x.get(0)).unwrap().map(Result::unwrap).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn three_messages_during_a_long_turn_each_hear_back_and_the_long_turn_still_delivers() {
    let _home = HOME.lock().await;
    let release = Arc::new(AtomicBool::new(false));
    let (db, queue, seen, dir) = harness("joined", |_| "taken", Arc::clone(&release));
    owner(&queue, "rifai tutto il sito");
    wait_for("the long turn on Topics", || seen.lock().unwrap().normal.len() == 1).await;
    for (i, text) in ["?", "ci sei?", "aggiungi anche la pagina contatti"].into_iter().enumerate() {
        let before = outbox(&db).len();
        let t0 = Instant::now();
        owner(&queue, text);
        wait_for("the message joins the long turn", || seen.lock().unwrap().steered.len() == i + 1).await;
        // 60 s is the bar; the fake answers at once, so a few seconds already means «not at the end of the long turn»
        while outbox(&db).len() == before && t0.elapsed() < Duration::from_secs(5) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(outbox(&db).len() > before, "message {} got nothing in the chat while the long turn ran: {:?}", i + 2, outbox(&db));
    }
    assert_eq!(seen.lock().unwrap().normal.len(), 1, "the long turn kept running, no new turn: {:?}", seen.lock().unwrap().normal);
    release.store(true, Ordering::SeqCst);
    queue.idle().await;
    let out = outbox(&db);
    assert!(out.iter().any(|x| x == "fatto"), "the long turn delivered its outcome: {out:?}");
    let t = turns(&db);
    assert!(t.iter().all(|(_, s, _)| s != "pending"), "no row left pending: {t:?}");
    std::fs::remove_dir_all(&dir).ok();
}

// Card 07a3d848, review: a group holds other people (clients), so the «read» note stays in the owner's direct chat.
#[tokio::test(flavor = "multi_thread")]
async fn in_a_group_a_message_joined_into_the_long_turn_gets_no_read_note() {
    let _home = HOME.lock().await;
    let release = Arc::new(AtomicBool::new(false));
    let (db, queue, seen, dir) = harness("group", |_| "taken", Arc::clone(&release));
    owner_in(&queue, "rifai tutto il sito", "group");
    wait_for("the long turn on Topics", || seen.lock().unwrap().normal.len() == 1).await;
    owner_in(&queue, "?", "group");
    wait_for("the message joins the long turn", || seen.lock().unwrap().steered.len() == 1).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!outbox(&db).iter().any(|x| x.starts_with("\u{1f4e5}")), "no read note in a group: {:?}", outbox(&db));
    release.store(true, Ordering::SeqCst);
    queue.idle().await;
    assert!(outbox(&db).iter().any(|x| x == "fatto"), "the long turn delivered its outcome: {:?}", outbox(&db));
    std::fs::remove_dir_all(&dir).ok();
}
