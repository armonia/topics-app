// «stop» (or «aspetta») a few seconds after a message Topics runs as a turn of its own, before that turn wrote anything:
// Topics drops the empty answer (topics-abort.ts `discardIfEmptyTurn`), so the run never reads «stopped». It read the
// answer gone (404), waited the restart grace for a replacement, and the stop it was marked with did not count: the
// turn was held and run again, «Riprendo da solo fra 5 minuti».
mod steer_fake;

use jarvis_channels::channel::Inbound;
use serde_json::{Value, json};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use steer_fake::{env_at, owner, read_request, texts, wait_for};

/// The first message held until `release`; the second runs as a turn of its own (`a2`) and writes nothing until an
/// abort; Topics then drops the empty answer: its id answers 404 and the list ends on the second message's own row.
fn fake_empty_turn(release: Arc<AtomicBool>) -> (String, Arc<Mutex<Vec<String>>>, Arc<AtomicBool>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let aborted = Arc::new(AtomicBool::new(false));
    let (sk, sab) = (Arc::clone(&keys), Arc::clone(&aborted));
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (keys, release, aborted) = (Arc::clone(&sk), Arc::clone(&release), Arc::clone(&sab));
            std::thread::spawn(move || {
                let (first, head, _) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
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
                        while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": "risposta 1"}}]}));
                    }
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let n = keys.lock().unwrap().len();
                    let mut rows: Vec<Value> = vec![];
                    for i in 1..=n {
                        rows.push(json!({"id": format!("u{i}"), "role": "user"}));
                        if !(i == 2 && aborted.load(Ordering::SeqCst)) {
                            rows.push(json!({"id": format!("a{i}"), "role": "assistant"}));
                        }
                    }
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/a") {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    if n == 2 && aborted.load(Ordering::SeqCst) {
                        return reply(&mut stream, "404 Not Found", json!({"error": "message not found"}).to_string());
                    }
                    let m = if n == 1 && release.load(Ordering::SeqCst) {
                        json!({"id": "a1", "role": "assistant", "partial": false, "endReason": "done", "content": "risposta 1"})
                    } else {
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": true})
                    };
                    return reply(&mut stream, "200 OK", json!({"message": m}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, keys, aborted)
}

#[tokio::test(flavor = "multi_thread")]
async fn an_early_stop_of_a_turn_of_its_own_closes_it_as_stopped_at_once() {
    // shorter than the real 600 s, still longer than the wait below: a run that waits it out is not closed in time
    jarvis_channels::engine::set_restart_grace_secs(30);
    let release = Arc::new(AtomicBool::new(false));
    let (url, keys, aborted) = fake_empty_turn(Arc::clone(&release));
    let e = env_at("early-stop", &url, Arc::default());
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&e.queue, "manda la mail a Mario");
    wait_for("the second message runs as a turn of its own", || texts(&e.db, "SELECT what FROM log WHERE what = 'steer_own_turn'").len() == 1).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let stop = Inbound { channel: "whatsapp".into(), account: "default".into(), chat: "100@lid".into(), user: "7".into(), chat_type: "dm", text: "aspetta".into(), msg_id: Some("m-stop".into()), ..Default::default() };
    e.queue.receive(&stop);
    wait_for("the abort reached Topics", || aborted.load(Ordering::SeqCst)).await;
    let t0 = Instant::now();
    while texts(&e.db, "SELECT status FROM turns WHERE id = 2").first().is_some_and(|s| s == "pending") && t0.elapsed() < Duration::from_secs(12) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let rows = texts(&e.db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let out = texts(&e.db, "SELECT origin || ' | ' || text FROM outbox WHERE chat = '100@lid' ORDER BY id");
    release.store(true, Ordering::SeqCst);
    e.queue.idle().await;
    assert!(!out.iter().any(|o| o.contains("Riprendo da solo")), "the owner's «aspetta» did not stop it, it runs again: outbox {out:?} turns {rows:?}");
    assert_eq!(rows.get(1).map(String::as_str), Some("2 done "), "the stopped turn of its own is not closed within seconds of the stop: {rows:?} outbox {out:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
