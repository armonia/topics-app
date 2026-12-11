// A message steered into a turn of its own (`Steered::OwnTurn`), settled by the turn open in the lane. The first message
// is open in its lane; the second runs on Topics as a turn of its own (TB); the third, steered while TB runs, joins TB
// (202). The first turn ends before TB takes the third: its settling saw «pending» for every try, put the third back in
// the lane, and the lane sent it again: Topics answered `duplicate_message` with a row steered into TB, so the third
// delivered TB's answer, which TB delivers too. Said twice: «risposta 2 e 3».
mod steer_fake;

use jarvis_channels::channel::Channel;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store;
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use steer_fake::{Edits, owner, read_request, texts, wait_for};

/// A held open; B runs as a turn of its own (TB); C steered while TB runs joins TB (202). TB takes C only after
/// `take_after` and ends at `done_after`. C sent again gets 202 while its steer is pending, then `duplicate_message` with
/// its row, whose `steered` block points at TB's answer (as server/routes/chat.ts does).
fn fake_steering_topics(release: Arc<AtomicBool>, take_after: Duration, done_after: Duration) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    // keys[0] = A, keys[1] = B (TB), keys[2] = C (steered into TB)
    let keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let joined: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
    let shared = Arc::clone(&keys);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (keys, joined, release) = (Arc::clone(&shared), Arc::clone(&joined), Arc::clone(&release));
            std::thread::spawn(move || {
                let (first, head, body) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                let taken = || joined.lock().unwrap().is_some_and(|t| t.elapsed() >= take_after);
                let tb_done = || joined.lock().unwrap().is_some_and(|t| t.elapsed() >= done_after);
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("GET /api/chat/steer") {
                    let st = if taken() { "taken" } else { "pending" };
                    return reply(&mut stream, "200 OK", json!({"state": st}).to_string());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let steer = serde_json::from_str::<Value>(&body).is_ok_and(|v| v["steer"] == true);
                    let mut k = keys.lock().unwrap();
                    if let Some(i) = k.iter().position(|x| *x == key) {
                        drop(k);
                        if i == 2 {
                            // C: still waiting in TB, or taken and written under its key
                            return if taken() {
                                reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": "u3"}).to_string())
                            } else {
                                reply(&mut stream, "202 Accepted", json!({"steered": true, "steerId": "s3", "duplicate": true, "messageId": null}).to_string())
                            };
                        }
                        return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": format!("u{}", i + 1)}).to_string());
                    }
                    if k.len() == 2 && steer {
                        // TB in flight and taking messages
                        k.push(key);
                        *joined.lock().unwrap() = Some(Instant::now());
                        drop(k);
                        return reply(&mut stream, "202 Accepted", json!({"steered": true, "steerId": "s3", "messageId": "a2"}).to_string());
                    }
                    k.push(key);
                    let n = k.len();
                    drop(k);
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    if n == 1 {
                        let t0 = Instant::now();
                        while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(50) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": "risposta 1"}}]}));
                    }
                    // TB: the steer dropped its stream, the turn goes on in Topics
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let mut rows = vec![json!({"id": "u1", "role": "user"}), json!({"id": "a1", "role": "assistant"}), json!({"id": "u2", "role": "user"}), json!({"id": "a2", "role": "assistant"})];
                    if taken() {
                        rows.push(json!({"id": "u3", "role": "user", "blocks": [{"kind": "steered", "into": "a2"}]}));
                    }
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/a") {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    let done = match n {
                        1 => release.load(Ordering::SeqCst),
                        2 => tb_done(),
                        _ => false,
                    };
                    let text = if n == 2 { "risposta 2 e 3".to_string() } else { format!("risposta {n}") };
                    let m = if done {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": false, "endReason": "done", "content": text})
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

#[tokio::test(flavor = "multi_thread")]
async fn a_message_steered_into_a_turn_of_its_own_gets_that_turns_answer_once() {
    let release = Arc::new(AtomicBool::new(false));
    // TB takes C 25 s after C joins: later than the lane turn's settling (10 tries, 2 s apart)
    let (url, keys) = fake_steering_topics(Arc::clone(&release), Duration::from_secs(25), Duration::from_secs(28));
    let dir = std::env::temp_dir().join(format!("jc-steer-into-own-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    // SAFETY: one test in this file, set before the queue starts any thread that reads it
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), Arc::new(Edits(Arc::default())) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec![], max_seconds: 60 }, Rules::default());
    owner(&queue, "che giacca è?");
    wait_for("A on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&queue, "trovi un coupon?");
    wait_for("B runs as a turn of its own", || keys.lock().unwrap().len() == 2).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    owner(&queue, "e su temu?");
    wait_for("C joins TB", || keys.lock().unwrap().len() == 3).await;
    wait_for("C marked unito", || texts(&db, "SELECT status FROM turns WHERE id = 3").first().is_some_and(|s| s == "unito")).await;
    // A ends while TB still runs and has not taken C yet
    tokio::time::sleep(Duration::from_secs(1)).await;
    release.store(true, Ordering::SeqCst);
    // A's answer does not wait for the settling tries of a message that is still in the turn of its own
    let t0 = Instant::now();
    while texts(&db, "SELECT origin FROM outbox WHERE origin = 'turno:1'").is_empty() && t0.elapsed() < Duration::from_secs(40) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let a_late = t0.elapsed();
    queue.idle().await;
    for _ in 0..30 {
        outbox.tick().await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let said = texts(&db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    let rows = texts(&db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let out = texts(&db, "SELECT origin || ' | ' || text FROM outbox WHERE chat = '100@lid' ORDER BY id");
    let twice = said.iter().filter(|s| *s == "risposta 2 e 3").count();
    assert_eq!(twice, 1, "the answer of the turn C joined reached the chat {twice} times: said {said:?} turns {rows:?} outbox {out:?}");
    assert!(said.iter().any(|s| s == "risposta 1"), "A answered: {said:?}");
    assert!(a_late < Duration::from_secs(8), "A's answer waited {a_late:?} for the settling of a message steered into the turn of its own");
    assert!(rows.iter().all(|r| !r.contains(" pending")), "no row left pending: {rows:?}");
    std::fs::remove_dir_all(&dir).ok();
}
