// «stop» while the run of a turn of its own has not yet read the answer Topics already finished (it reads every 3 s),
// and a lane turn already runs on Topics. Topics aborts the turn really in flight, the lane one; the stop was put on the
// turn of its own alone. Its complete answer was thrown away, and the lane turn, stopped without its mark, read
// «stopped» as a passing failure: «Riprendo da solo fra 5 minuti».
mod steer_fake;

use jarvis_channels::channel::Inbound;
use serde_json::{Value, json};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use steer_fake::{answer, deliver, env_at, owner, read_request, texts, wait_for};

/// The first message held until `release`; the first steer runs as a turn of its own (TB, answer `a2`); a later plain
/// turn (`a3`) runs until an abort, then ends «stopped». TB finished before the stop, but its answer reads finished
/// only once the stop has come: the few seconds between two reads of the turn of its own, widened.
fn fake_topics_stop(release: Arc<AtomicBool>) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let aborted = Arc::new(AtomicBool::new(false));
    let sk = Arc::clone(&keys);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (keys, release, aborted) = (Arc::clone(&sk), Arc::clone(&release), Arc::clone(&aborted));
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
                    return reply(&mut stream, "200 OK", "{}".into());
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
                    let t0 = Instant::now();
                    match n {
                        1 => {
                            while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                                std::thread::sleep(Duration::from_millis(50));
                            }
                            let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": answer(1)}}]}));
                        }
                        // the lane turn: open until the abort, then the stream closes without [DONE]
                        3 => {
                            while !aborted.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                                std::thread::sleep(Duration::from_millis(50));
                            }
                        }
                        // TB: the steer dropped its stream, the turn goes on in Topics
                        _ => {}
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
                    let stopped = aborted.load(Ordering::SeqCst);
                    let m = match n {
                        1 if release.load(Ordering::SeqCst) => json!({"id": "a1", "role": "assistant", "partial": false, "endReason": "done", "content": answer(1)}),
                        2 if stopped => json!({"id": "a2", "role": "assistant", "partial": false, "endReason": "done", "content": answer(2)}),
                        3 if stopped => json!({"id": "a3", "role": "assistant", "partial": false, "endReason": "stopped", "content": "bozza 3"}),
                        _ => json!({"id": format!("a{n}"), "role": "assistant", "partial": true, "blocks": [{"kind": "text", "text": format!("bozza {n}")}]}),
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
async fn stop_after_a_turn_of_its_own_finished_keeps_its_answer_and_stops_the_lane_turn() {
    let release = Arc::new(AtomicBool::new(false));
    let (url, keys) = fake_topics_stop(Arc::clone(&release));
    let e = env_at("stop-late", &url, Arc::default());
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&e.queue, "trovi un coupon?");
    wait_for("the second message runs as a turn of its own", || texts(&e.db, "SELECT what FROM log WHERE what = 'steer_own_turn'").len() == 1).await;
    release.store(true, Ordering::SeqCst);
    wait_for("the first turn done", || texts(&e.db, "SELECT status FROM turns WHERE id = 1").first().is_some_and(|s| s == "done")).await;
    // no lane turn running: not steered, a lane turn on Topics
    owner(&e.queue, "e su temu?");
    wait_for("the third message on Topics", || keys.lock().unwrap().len() == 3).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let stop = Inbound { channel: "whatsapp".into(), account: "default".into(), chat: "100@lid".into(), user: "7".into(), chat_type: "dm", text: "stop".into(), msg_id: Some("m-stop".into()), ..Default::default() };
    e.queue.receive(&stop);
    e.queue.idle().await;
    deliver(&e).await;
    let rows = texts(&e.db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let said = texts(&e.db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    assert!(said.contains(&answer(2)), "the answer of the turn of its own, finished before the stop, was thrown away: said {said:?} turns {rows:?}");
    assert!(!said.iter().any(|s| s.contains("Riprendo da solo")), "the lane turn Topics stopped is scheduled to run again: said {said:?} turns {rows:?}");
    assert_eq!(rows.get(2).map(String::as_str), Some("3 done "), "the stopped lane turn is closed: {rows:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
