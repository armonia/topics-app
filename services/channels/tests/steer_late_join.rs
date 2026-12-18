// A message steered into the lane turn just as that turn ends: Topics' 202 arrives after the turn settled its steered
// messages, so the row turns «unito» with nobody left to settle it, and the lane (which waits for the steer) drops it.
// The next lane turn's settling finds it «returned» and puts it back «pending», but only a turn of its own put the
// rows it got back into the lane: the message stayed pending, unanswered, until a restart.
mod steer_fake;

use serde_json::{Value, json};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use steer_fake::{answer, deliver, env_at, owner, read_request, texts, wait_for};

/// The first message held until `release`; a steer joins it (202) but its answer arrives `steer_delay` late, after that
/// turn ended on Topics, which then reports the steer «returned» (turn-steer.ts close()). Every other turn answers at once.
fn fake_late_steer(release: Arc<AtomicBool>, steer_delay: Duration) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let sk = Arc::clone(&keys);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (keys, release) = (Arc::clone(&sk), Arc::clone(&release));
            std::thread::spawn(move || {
                let (first, head, body) = read_request(&mut stream);
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("GET /api/chat/steer") {
                    return reply(&mut stream, "200 OK", json!({"state": "returned"}).to_string());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let steer = serde_json::from_str::<Value>(&body).is_ok_and(|v| v["steer"] == true);
                    let n = {
                        let mut k = keys.lock().unwrap();
                        if let Some(i) = k.iter().position(|x| *x == key) {
                            drop(k);
                            return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": format!("u{}", i + 1)}).to_string());
                        }
                        k.push(key);
                        k.len()
                    };
                    if steer {
                        std::thread::sleep(steer_delay);
                        return reply(&mut stream, "202 Accepted", json!({"steered": true, "steerId": "s2", "messageId": "a1"}).to_string());
                    }
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    if n == 1 {
                        let t0 = Instant::now();
                        while !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                    let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": answer(n)}}]}));
                    return;
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let n = keys.lock().unwrap().len();
                    let rows: Vec<Value> = (1..=n).flat_map(|i| [json!({"id": format!("u{i}"), "role": "user"}), json!({"id": format!("a{i}"), "role": "assistant"})]).collect();
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/a") {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    let done = n != 1 || release.load(Ordering::SeqCst);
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
    (url, keys)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_put_back_by_a_lane_turn_settling_is_answered() {
    let release = Arc::new(AtomicBool::new(false));
    let (url, keys) = fake_late_steer(Arc::clone(&release), Duration::from_secs(2));
    let e = env_at("late-join", &url, Arc::default());
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&e.queue, "trovi un coupon?");
    wait_for("the steer reached Topics", || keys.lock().unwrap().len() == 2).await;
    // the first turn ends on Topics while the steer's 202 is on its way
    release.store(true, Ordering::SeqCst);
    wait_for("the first turn done", || texts(&e.db, "SELECT status FROM turns WHERE id = 1").first().is_some_and(|s| s == "done")).await;
    wait_for("the steered row marked unito", || texts(&e.db, "SELECT status FROM turns WHERE id = 2").first().is_some_and(|s| s == "unito")).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    // the next message: a lane turn whose settling finds the steer «returned»
    owner(&e.queue, "e su temu?");
    e.queue.idle().await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    e.queue.idle().await;
    deliver(&e).await;
    let rows = texts(&e.db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let said = texts(&e.db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    assert!(rows.get(1).is_some_and(|r| r.starts_with("2 done")), "the second message was put back pending and never ran: {rows:?} said {said:?}");
    // card 07a3d848, review: the 202 came after the turn in front had ended, so nothing was «in progress» to join
    let joined_said = texts(&e.db, "SELECT detail FROM log WHERE what = 'unito_detto'");
    assert!(joined_said.is_empty(), "a read note for a message joined into a turn already over: {joined_said:?}");
    let read = texts(&e.db, "SELECT text FROM outbox WHERE chat = '100@lid' AND text LIKE '\u{1f4e5}%'");
    assert!(read.is_empty(), "the read note went out after the turn in front had ended: {read:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
