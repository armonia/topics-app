// Un messaggio del proprietario arrivato mentre il suo turno lavora su Topics entra in quel turno (`steer`, CHAT-QUEUE-08 di
// Topics) invece di aspettare in coda. Coda vera (TurnQueue) e motore vero (cmd vuoto) contro un Topics finto che tiene
// aperto lo stream del primo turno finché non arriva lo steer. Letto dal turno: niente turno a parte. Rimandato da Topics:
// riparte con la stessa chiave, che Topics riconosce. Un file a parte: la cartella del servizio è una variabile d'ambiente.
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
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
fn fake_topics(outcome: fn(usize) -> &'static str) -> (String, Arc<Mutex<Seen>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Seen::default()));
    let log = Arc::clone(&seen);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let log = Arc::clone(&log);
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
                        while log.lock().unwrap().steered.is_empty() && t0.elapsed() < Duration::from_secs(20) {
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

fn harness(name: &str, outcome: fn(usize) -> &'static str) -> (Db, Arc<TurnQueue>, Arc<Mutex<Seen>>, std::path::PathBuf) {
    let (url, seen) = fake_topics(outcome);
    let dir = std::env::temp_dir().join(format!("jc-steer-{}-{name}", std::process::id()));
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
    let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    queue.submit(Submit { key: "f:g:th".into(), channel: "f", chat: "g", thread: Some("th"), chat_type: "group", text, meta });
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

#[tokio::test(flavor = "multi_thread")]
async fn a_message_written_while_the_turn_runs_joins_it_and_the_returned_one_goes_out_under_its_own_key() {
    // ── letto dal turno ──────────────────────────────────────────────────────────────────────────────────────────────
    let (db, queue, seen, dir) = harness("taken", |_| "taken");
    owner(&queue, "migra il server");
    wait_for("il primo turno su Topics", || seen.lock().unwrap().normal.len() == 1).await;
    owner(&queue, "usa la porta 2222");
    queue.idle().await;

    let s = seen.lock().unwrap();
    assert_eq!(s.normal.len(), 1, "il secondo messaggio non diventa un turno a parte: {:?}", s.normal);
    assert_eq!(s.steered.len(), 1, "{:?}", s.steered);
    assert!(s.steered[0].1.contains("usa la porta 2222"), "{:?}", s.steered);
    assert_ne!(s.steered[0].0, s.normal[0].0, "ogni messaggio ha la sua chiave");
    drop(s);
    let t = turns(&db);
    assert_eq!(t[1].1, "unito", "{t:?}");
    assert_eq!(t[1].2.as_deref(), Some("steer:s1:preso"), "{t:?}");
    std::fs::remove_dir_all(&dir).ok();

    // ── rimandato da Topics (il turno è finito prima di leggerlo) ────────────────────────────────────────────────────
    let (db, queue, seen, dir) = harness("returned", |_| "returned");
    owner(&queue, "prepara il deploy");
    wait_for("il primo turno su Topics", || seen.lock().unwrap().normal.len() == 1).await;
    owner(&queue, "e avvisa il cliente");
    queue.idle().await;

    let s = seen.lock().unwrap();
    assert_eq!(s.steered.len(), 1, "{:?}", s.steered);
    assert_eq!(s.normal.len(), 2, "rimandato, il messaggio parte da solo: {:?}", s.normal);
    // la stessa chiave dello steer: se Topics ha già la sua riga lo riconosce, invece di farne un turno nuovo
    assert_eq!(s.normal[1].0, s.steered[0].0);
    drop(s);
    let t = turns(&db);
    assert_eq!(t[1].1, "done", "{t:?}");
    std::fs::remove_dir_all(&dir).ok();

    // ── letto da un turno che aveva già preannunciato con `invia` ─────────────────────────────────────────────────────
    // 22-25/11: il testo finale era la risposta al messaggio unito, ma col preannuncio partito valeva da resoconto e non
    // partiva (turni 995494, 995495, 995749, 996281, 996283).
    let (db, queue, seen, dir) = harness("taken-after-preannounce", |_| "taken");
    owner(&queue, "rifai la slide 4");
    wait_for("il primo turno su Topics", || seen.lock().unwrap().normal.len() == 1).await;
    let first: i64 = db.lock().unwrap().query_row("SELECT MIN(id) FROM turns", [], |x| x.get(0)).unwrap();
    let _ = Outbox::new(db.clone(), HashMap::new(), None).enqueue(jarvis_channels::outbox::Message { channel: "f", chat: "g", thread: Some("th"), text: "Ci lavoro, ti scrivo qui.", origin: &format!("invio:{first}"), media: None });
    owner(&queue, "e la 6?");
    queue.idle().await;
    let t = turns(&db);
    assert_eq!(t[1].2.as_deref(), Some("steer:s1:preso"), "{t:?}");
    let out: Vec<String> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT text FROM outbox WHERE chat = 'g' ORDER BY id").unwrap();
        q.query_map([], |x| x.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert!(out.iter().any(|x| x == "fatto"), "la risposta al messaggio unito parte: {out:?}");
    std::fs::remove_dir_all(&dir).ok();
}
