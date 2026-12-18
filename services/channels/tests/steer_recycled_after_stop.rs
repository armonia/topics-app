// After a «stop», a lane turn marked by it but not stopped lost its answer when Topics recycled it later (its empty
// answer dropped by the stall judge, a new one in its place): «aborted since this turn started» held for the whole run,
// so the 404 closed it at once as stopped and the answer that replaced it was never read.
mod steer_fake;

use jarvis_channels::channel::Inbound;
use serde_json::{Value, json};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use steer_fake::{deliver, env_at, owner, read_request, texts, wait_for};

/// A runs in the lane (a1, still empty); B runs as TB (a2, empty). A «stop» aborts TB, dropped (404). Then
/// `recycle` (Topics' stall judge, a machine abort): A's empty a1 is dropped too and a3 takes its place, partial for 6 s,
/// then done with A's answer. A's stream is cut when it is recycled.
fn fake_recycling_topics(recycle: Arc<AtomicBool>) -> (String, Arc<Mutex<Vec<String>>>, Arc<AtomicBool>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let aborted = Arc::new(AtomicBool::new(false));
    let recycled_at: Arc<Mutex<Option<(Instant, String)>>> = Arc::new(Mutex::new(None));
    let (sk, sab) = (Arc::clone(&keys), Arc::clone(&aborted));
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (keys, aborted, recycle, recycled_at) = (Arc::clone(&sk), Arc::clone(&sab), Arc::clone(&recycle), Arc::clone(&recycled_at));
            std::thread::spawn(move || {
                let (first, head, _) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                let a3 = || {
                    recycled_at.lock().unwrap().clone().map(|(t, ts)| {
                        if t.elapsed() >= Duration::from_secs(6) {
                            json!({"id": "a3", "role": "assistant", "partial": false, "endReason": "done", "content": "risposta 1", "timestamp": ts})
                        } else {
                            json!({"id": "a3", "role": "assistant", "partial": true, "timestamp": ts})
                        }
                    })
                };
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("POST /api/chat/abort") {
                    aborted.store(true, Ordering::SeqCst);
                    return reply(&mut stream, "200 OK", json!({"ok": true, "cleared": false}).to_string());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let n = {
                        let mut k = keys.lock().unwrap();
                        if let Some(i) = k.iter().position(|x| *x == key) {
                            drop(k);
                            return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": format!("u{}", i + 1)}).to_string());
                        }
                        k.push(key);
                        k.len()
                    };
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    if n == 1 {
                        let t0 = Instant::now();
                        while !recycle.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(50) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        *recycled_at.lock().unwrap() = Some((Instant::now(), chrono::Utc::now().to_rfc3339()));
                        // the stall judge cuts the stream: no [DONE]
                    }
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let n = keys.lock().unwrap().len();
                    let mut rows: Vec<Value> = vec![json!({"id": "u1", "role": "user"})];
                    if !recycle.load(Ordering::SeqCst) {
                        rows.push(json!({"id": "a1", "role": "assistant"}));
                    }
                    if n >= 2 {
                        rows.push(json!({"id": "u2", "role": "user"}));
                        if !aborted.load(Ordering::SeqCst) {
                            rows.push(json!({"id": "a2", "role": "assistant"}));
                        }
                    }
                    if let Some(m) = a3() {
                        rows.push(m);
                    }
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/a") {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    let gone = (n == 1 && recycle.load(Ordering::SeqCst)) || (n == 2 && aborted.load(Ordering::SeqCst));
                    if gone {
                        return reply(&mut stream, "404 Not Found", json!({"error": "message not found"}).to_string());
                    }
                    let m = if n == 3 { a3().unwrap_or(json!({})) } else { json!({"id": format!("a{n}"), "role": "assistant", "partial": true}) };
                    return reply(&mut stream, "200 OK", json!({"message": m}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, keys, aborted)
}

/// The owner stops the turn of its own (empty, dropped: closed as stopped, right). The lane turn was marked by that stop
/// but not aborted. Seconds later Topics' stall judge recycles it: its empty answer is dropped and a new one takes its
/// place. The lane turn waits for it and answers.
#[tokio::test(flavor = "multi_thread")]
async fn a_lane_turn_recycled_after_a_stop_of_the_turn_of_its_own_keeps_its_answer() {
    jarvis_channels::engine::set_restart_grace_secs(40);
    let recycle = Arc::new(AtomicBool::new(false));
    let (url, keys, aborted) = fake_recycling_topics(Arc::clone(&recycle));
    let e = env_at("recycled", &url, Arc::default());
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&e.queue, "manda la mail a Mario");
    wait_for("the second message runs as a turn of its own", || texts(&e.db, "SELECT what FROM log WHERE what = 'steer_own_turn'").len() == 1).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let stop = Inbound { channel: "whatsapp".into(), account: "default".into(), chat: "100@lid".into(), user: "7".into(), chat_type: "dm", text: "stop".into(), msg_id: Some("m-stop".into()), ..Default::default() };
    e.queue.receive(&stop);
    wait_for("the abort reached Topics", || aborted.load(Ordering::SeqCst)).await;
    let t0 = Instant::now();
    while texts(&e.db, "SELECT status FROM turns WHERE id = 2").first().is_some_and(|s| s == "pending") && t0.elapsed() < Duration::from_secs(40) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    // the stall judge recycles the lane turn later (in real life minutes: it waits for a stall)
    tokio::time::sleep(Duration::from_secs(18)).await;
    recycle.store(true, Ordering::SeqCst);
    let t0 = Instant::now();
    while texts(&e.db, "SELECT status FROM turns WHERE id = 1").first().is_some_and(|s| s == "pending") && t0.elapsed() < Duration::from_secs(60) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    e.queue.idle().await;
    deliver(&e).await;
    let rows = texts(&e.db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let said = texts(&e.db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    assert!(rows.get(1).is_some_and(|r| r.starts_with("2 done")), "the stopped turn of its own closes: {rows:?}");
    assert!(said.iter().any(|s| s == "risposta 1"), "the lane turn's answer (after the recycle) never reached the chat: said {said:?} turns {rows:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
