// 28/12, turns 1003394 and 1003402: the owner's question joined the turn in flight (steer), that turn answered it with
// `jc s` under ITS id and closed with NO_REPLY. Topics then no longer knew the steer, the row went back to the queue,
// found its message inside the finished turn and read its NO_REPLY. Only `invio:<its own id>` counted, so the question
// looked unanswered: one more round, and a second answer 21 minutes after the first. No outbound channel has a native reply,
// so a send quotes a question when its text carries it (a `>` line or «…»); without that the round runs, shows what left
// and lets the agent answer NO_REPLY. Real queue and real engine against
// a fake Topics. A file of its own: the service folder is an environment variable.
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

#[derive(Default)]
struct Took {
    keys: Vec<String>,
    // the body of each POST that opened a round after the first turn
    rounds: Vec<String>,
    posts: usize,
    steered: bool,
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

fn fake_topics(release: Arc<AtomicBool>, again: &str) -> (String, Arc<Mutex<Took>>) {
    let again = again.to_string();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let took = Arc::new(Mutex::new(Took::default()));
    let shared = Arc::clone(&took);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (took, release, again) = (Arc::clone(&shared), Arc::clone(&release), again.clone());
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
                        t.posts += 1;
                        if steer {
                            t.keys.push(key);
                            t.steered = true;
                            drop(t);
                            return reply(&mut stream, "202 Accepted", r#"{"steerId":"s1"}"#.into());
                        }
                        if t.keys.contains(&key) {
                            drop(t);
                            return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": "u2"}).to_string());
                        }
                        t.keys.push(key);
                        if t.keys.len() > 2 || (t.keys.len() > 1 && !t.steered) {
                            t.rounds.push(body.clone());
                        }
                        t.keys.len()
                    };
                    let id = if n == 1 { "a1" } else { "extra" };
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"{id}\"}}}}\n\n");
                    let _ = stream.flush();
                    let t0 = Instant::now();
                    while n == 1 && !release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(40) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    let _ = write!(stream, "data: [DONE]\n\n");
                    return;
                }
                // Topics restarted meanwhile: it no longer knows the steer
                if first.starts_with("GET /api/chat/steer") {
                    return reply(&mut stream, "404 Not Found", "{}".into());
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let rows = json!([{"id": "u1", "role": "user"}, {"id": "a1", "role": "assistant"}, {"id": "u2", "role": "user", "blocks": [{"kind": "steered", "into": "a1"}]}]);
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/") {
                    let id = rest.split(' ').next().unwrap_or("");
                    let m = match id {
                        "a1" if !release.load(Ordering::SeqCst) => json!({"id": "a1", "role": "assistant", "partial": true}),
                        "a1" => json!({"id": "a1", "role": "assistant", "partial": false, "endReason": "done", "content": "NO_REPLY"}),
                        _ => json!({"id": id, "role": "assistant", "partial": false, "endReason": "done", "content": again}),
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

struct Run {
    asked_again: Vec<String>,
    // the lines that give the question a send of the turn it had joined as its answer
    answered: Vec<String>,
    out: Vec<String>,
    posts: usize,
    rounds: Vec<String>,
}

/// Runs the scenario: the turn in flight sends `said` after the question joined it, then closes with NO_REPLY.
/// An extra round, if one is asked, answers `again`.
async fn scenario(name: &str, said: &str, again: &str) -> Run {
    let release = Arc::new(AtomicBool::new(false));
    let (url, took) = fake_topics(Arc::clone(&release), again);
    let dir = std::env::temp_dir().join(format!("jc-joined-answer-{name}-{}", std::process::id()));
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
        queue.submit(Submit { key: "whatsapp:100@lid:".into(), channel: "whatsapp", chat: "100@lid", thread: None, chat_type: "dm", text, meta })
    };

    let first = owner("sistema il sito");
    wait_for("the first turn on Topics", || took.lock().unwrap().keys.len() == 1).await;
    owner("è già online?");
    wait_for("the question joins the turn", || took.lock().unwrap().steered).await;
    wait_for("the row is marked joined", || !texts(&db, "SELECT what FROM log WHERE what = 'messaggio_nel_turno'").is_empty()).await;
    // the agent of the turn in flight reads the question and answers it under the id of ITS turn
    jarvis_channels::turn::send_explicit(&dir, &db, "whatsapp", "100@lid", None, &first.to_string(), said, None).await;
    release.store(true, Ordering::SeqCst);
    queue.idle().await;

    let asked_again = texts(&db, "SELECT detail FROM log WHERE what = 'proprietario_senza_risposta'");
    let out = texts(&db, "SELECT origin || ' ' || COALESCE(text, '') FROM outbox WHERE chat = '100@lid' AND origin != 'attesa' ORDER BY id");
    let answered = texts(&db, "SELECT detail FROM log WHERE what = 'risposta_dal_turno_in_volo'");
    let (posts, rounds) = {
        let t = took.lock().unwrap();
        (t.posts, t.rounds.clone())
    };
    std::fs::remove_dir_all(&dir).ok();
    Run { asked_again, answered, out, posts, rounds }
}

// one test, the scenarios in a row: the service folder is an environment variable
#[tokio::test(flavor = "multi_thread")]
async fn a_joined_question_is_asked_again_unless_a_send_quotes_it() {
    // only a send that quotes the question spares the round
    for (name, said) in [("angle", "Sì, è online. «è già online?»"), ("line", "> è già online?\nSì, è online.")] {
        let run = scenario(name, said, "risposta doppia").await;
        assert!(run.asked_again.is_empty(), "{said:?} quotes the question: {:?}, outbox {:?}", run.asked_again, run.out);
        assert_eq!(run.answered.len(), 1, "{said:?} is its answer: {:?}", run.answered);
        assert_eq!(run.out.len(), 1, "one answer, not a second one later: {:?}", run.out);
        assert_eq!(run.posts, 3, "the turn, the steer, the resend under the same key: no extra round");
    }

    // anything else runs the round: no list of phrases tells an answer from a word to wait
    let unquoted = ["ricevuto", "ok", "ci penso io", "guardo e ti dico", "arrivo", "Ci lavoro, ci vogliono circa 10 minuti.", "> sistema il sito\nfatto"];
    for (i, said) in unquoted.into_iter().enumerate() {
        let run = scenario(&format!("unquoted{i}"), said, "Sì, è online.").await;
        assert_eq!(run.asked_again.len(), 1, "{said:?} does not quote the question: {:?}", run.out);
        assert_eq!(run.out.len(), 2, "{said:?}, then the answer of the round: {:?}", run.out);
        assert_eq!(run.rounds.len(), 1, "{:?}", run.rounds);
        let shown = said.lines().last().unwrap();
        assert!(run.rounds[0].contains(shown), "the round shows what already left ({shown:?}): {}", run.rounds[0]);
        assert!(run.rounds[0].contains("NO_REPLY"), "and lets the agent stay silent: {}", run.rounds[0]);
        assert!(run.answered.is_empty(), "{:?}", run.answered);
    }

    // the agent reads what left and stays silent: that send was the answer, nothing else leaves
    let run = scenario("silent", "Sì, è online.", "NO_REPLY").await;
    assert_eq!(run.asked_again.len(), 1, "{:?}", run.out);
    assert_eq!(run.out.len(), 1, "no second answer: {:?}", run.out);
    assert_eq!(run.answered.len(), 1, "the measure counts it: {:?}", run.answered);
}
