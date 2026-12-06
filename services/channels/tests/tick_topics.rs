// T6: il giro in più del tick passa dal motore vero di Topics (cmd vuoto), contro un Topics finto che registra le richieste.
// Due lavori dello stesso turno che chiedono un giro ciascuno devono arrivare entrambi a Topics, con chiavi di idempotenza
// diverse: con la stessa chiave Topics scarta il secondo come doppione e l'agente non sa del secondo guasto.
// Un file a parte: la cartella viva del servizio si sceglie con una variabile d'ambiente, uguale per tutto il processo.
use chrono::{TimeZone, Utc};
use jarvis_channels::bg::{self, NewJob};
use jarvis_channels::launch::Probe;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store;
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

const MIN: i64 = 60_000;

struct Topics(Value);
impl Probe for Topics {
    fn topic_for(&self, _: &str) -> Option<String> {
        Some("T1".into())
    }
    fn scripts(&self) -> Result<Value, String> {
        Ok(self.0.clone())
    }
    fn live_work(&self, _: &str) -> Result<Value, String> {
        Ok(json!({"rows": []}))
    }
}

/// Un Topics finto: crea la chat, accetta le modifiche e risponde ai messaggi con uno stream vuoto. Ogni POST /api/chat
/// è registrato come (chiave di idempotenza, testo del messaggio).
fn fake_topics() -> (String, Arc<Mutex<Vec<(String, String)>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let chats = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&chats);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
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
            let first = head.lines().next().unwrap_or("");
            let reply = if first.starts_with("POST /api/topics") {
                ("200 OK", "application/json", r#"{"id":"c1","sessionKey":"sk1"}"#.to_string())
            } else if first.starts_with("POST /api/chat") {
                let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                let sent = serde_json::from_str::<Value>(body).ok().and_then(|v| v["messages"][0]["content"].as_str().map(str::to_string)).unwrap_or_default();
                let mut seen = seen.lock().unwrap();
                // l'idempotenza di Topics: la stessa chiave la seconda volta è un doppione
                if seen.iter().any(|(k, _)| *k == key) {
                    seen.push((key, sent));
                    ("409 Conflict", "application/json", r#"{"code":"duplicate_message","messageId":"m0"}"#.to_string())
                } else {
                    seen.push((key, sent));
                    ("200 OK", "text/event-stream", "data: [DONE]\n\n".to_string())
                }
            } else {
                ("200 OK", "application/json", "{}".to_string())
            };
            let _ = write!(stream, "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", reply.0, reply.1, reply.2.len(), reply.2);
        }
    });
    (url, chats)
}

#[tokio::test(flavor = "multi_thread")]
async fn two_jobs_of_one_turn_failing_in_a_guest_chat_each_reach_topics_with_their_own_key() {
    let (url, chats) = fake_topics();
    let dir = std::env::temp_dir().join(format!("jc-tick-topics-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };

    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    // cmd vuoto = il motore vero, quello che in produzione parla con Topics
    let queue = TurnQueue::new(db.clone(), outbox, TurnConfig { cmd: vec![], max_seconds: 30 }, Rules::default());
    let started = Utc.with_ymd_and_hms(2026, 11, 4, 10, 0, 0).unwrap().timestamp_millis();
    // il lavoro di Jarvis per un gruppo: non murato, non del proprietario
    let meta = Meta { agent: "main".into(), owner: false, ..Default::default() };
    let turn_id = {
        let c = db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('jarvis:g', 'whatsapp', 'g', NULL, 'group', '', 'done', ?1, ?2)",
            (store::now_ms(), serde_json::to_string(&meta).unwrap()),
        )
        .unwrap();
        c.last_insert_rowid()
    };
    let scripts: Vec<Value> = ["p1", "p2"]
        .iter()
        .map(|id| {
            json!({"processId": id, "scriptName": "x", "command": "comando interno", "projectPath": "/x", "status": "error", "pid": 1,
                "startedAt": "2026-11-04T10:00:00.000Z", "completedAt": "2026-11-04T10:05:00.000Z", "exitCode": 3, "source": "agent", "topicId": "T1", "ports": []})
        })
        .collect();
    queue.set_probe(Arc::new(Topics(json!({ "scripts": scripts }))));
    for (r, label) in [("p1", "uno"), ("p2", "due")] {
        bg::register(
            &db,
            &NewJob {
                turn_id,
                key: "jarvis:g",
                channel: "whatsapp",
                chat: "g",
                thread: None,
                chat_type: "group",
                topic_id: "T1",
                kind: "command",
                reference: r,
                label,
                eta_min: None,
                meta: &serde_json::to_string(&meta).unwrap(),
                wakes: true,
                started,
            },
        )
        .unwrap();
    }
    queue.bg_tick(started + 20 * MIN).await;
    queue.idle().await;
    let seen = chats.lock().unwrap().clone();
    assert_eq!(seen.len(), 2, "un giro per lavoro: {seen:?}");
    assert_ne!(seen[0].0, seen[1].0, "stessa chiave = Topics scarta il secondo come doppione: {seen:?}");
    assert!(seen[0].1.contains("uno") && seen[1].1.contains("due") || seen[0].1.contains("due") && seen[1].1.contains("uno"), "{seen:?}");
    std::fs::remove_dir_all(&dir).ok();
}
