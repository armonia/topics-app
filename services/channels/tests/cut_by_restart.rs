// 12/11, cron «Posta Giuseppe: controllo backup solo posta»: Topics si è riavviato a metà turno e ha tagliato la risposta
// (`cut-by-restart`), poi l'ha ripresa da sé con un messaggio nuovo e l'ha portata a termine («backup scaricato e
// verificato»). Il motore guardava solo la riga tagliata: ha chiuso il giro come errore («Non riesco a rispondere ora») e
// l'esito vero, arrivato 17 minuti dopo, non l'ha letto nessuno. Qui un Topics finto che fa la stessa cosa.
// Un file a parte: la cartella viva del servizio si sceglie con una variabile d'ambiente, uguale per tutto il processo.
use jarvis_channels::engine::{self, Turn};
use jarvis_channels::turn::Meta;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

static CHATS: AtomicUsize = AtomicUsize::new(0);
static CONTINUATION_POLLS: AtomicUsize = AtomicUsize::new(0);

fn user(id: &str, text: &str) -> Value {
    json!({"id": id, "role": "user", "content": text})
}

fn assistant(id: &str, text: &str, end: Value, partial: bool) -> Value {
    json!({"id": id, "role": "assistant", "content": text, "endReason": end, "partial": partial})
}

/// La conversazione dopo il riavvio. `c1`: il messaggio, il taglio, l'avviso del riavvio, la ripresa di Topics che
/// all'inizio è ancora in corso. `c2`: il taglio e basta, Topics non riprende niente.
fn messages(chat: &str) -> Vec<Value> {
    let cut = assistant("a1", "", json!("cut-by-restart"), false);
    let notice = assistant("n1", "⚠️ Turno interrotto da un riavvio del server. Il messaggio che hai inviato e' ancora qui: premi Riprova per inviarlo di nuovo.", Value::Null, false);
    if chat == "c1" {
        let polls = CONTINUATION_POLLS.load(Ordering::SeqCst);
        let answer = if polls < 2 { assistant("a2", "sto riprendendo", Value::Null, true) } else { assistant("a2", "Backup scaricato e verificato: 17,7 GB.", json!("done"), false) };
        vec![user("u1", "controlla il backup"), cut, notice, user("u2", "controlla il backup"), answer]
    } else {
        vec![user("u1", "controlla il backup"), cut]
    }
}

fn fake_topics() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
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
                let first = text.lines().next().unwrap_or("").to_string();
                let path = first.split_whitespace().nth(1).unwrap_or("").to_string();
                let (code, body) = if first.starts_with("POST /api/topics") && !path.starts_with("/api/topics/") {
                    // la cartella dei lavori programmati si crea prima della chat, senza `parentId`: non è una delle due chat
                    if text.contains("\"parentId\"") {
                        let n = CHATS.fetch_add(1, Ordering::SeqCst) + 1;
                        (200, json!({"id": format!("c{n}"), "sessionKey": format!("sk{n}")}))
                    } else {
                        (200, json!({"id": "cartella", "sessionKey": "skf"}))
                    }
                } else if first.starts_with("POST /api/chat") {
                    // il processo nuovo rimanda il messaggio con la stessa chiave: Topics lo riconosce e dice qual era
                    (409, json!({"code": "duplicate_message", "messageId": "u1"}))
                } else if first.starts_with("GET /api/topics/") && path.contains("/messages?") {
                    let chat = path.trim_start_matches("/api/topics/").split('/').next().unwrap_or("").to_string();
                    (200, json!({"messages": messages(&chat)}))
                } else if first.starts_with("GET /api/topics/") && path.contains("/messages/") {
                    let chat = path.trim_start_matches("/api/topics/").split('/').next().unwrap_or("").to_string();
                    let id = path.rsplit('/').next().unwrap_or("");
                    if chat == "c1" && id == "a2" {
                        CONTINUATION_POLLS.fetch_add(1, Ordering::SeqCst);
                    }
                    let m = messages(&chat).into_iter().find(|m| m["id"] == id).unwrap_or(Value::Null);
                    (200, json!({"message": m}))
                } else {
                    (200, json!({}))
                };
                let body = body.to_string();
                let _ = write!(stream, "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            });
        }
    });
    url
}

fn run_turn(home: &std::path::Path, id: i64, key: &'static str) -> Result<String, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let home = home.to_path_buf();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let meta = Meta { agent: "main".into(), owner: true, ..Default::default() };
        let t = Turn { id, key, channel: "discord", chat: "1", thread: Some("2"), chat_type: "cron", text: "controlla il backup", meta: &meta };
        let _ = tx.send(rt.block_on(engine::run(&home, &t)));
    });
    rx.recv_timeout(Duration::from_secs(120)).expect("il motore è rimasto appeso")
}

// Un test solo, in sequenza: la cartella del servizio e il tempo di attesa sono uguali per tutto il processo.
#[test]
fn a_turn_cut_by_a_topics_restart_is_followed_to_the_answer_topics_resumes_it_with() {
    let url = fake_topics();
    let dir = std::env::temp_dir().join(format!("jc-cut-by-restart-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    engine::set_max_secs(600);
    engine::set_restart_grace_secs(600);

    // Topics riprende da solo: l'esito del turno è la risposta della ripresa, non il taglio
    let r = run_turn(&dir, 1, "cron:uno");
    assert_eq!(r.as_deref(), Ok("Backup scaricato e verificato: 17,7 GB."), "il taglio non è la fine del turno");

    // Topics non riprende niente: passata l'attesa il taglio è un guasto, e il motivo dice che è un riavvio
    engine::set_restart_grace_secs(4);
    let start = Instant::now();
    let r = run_turn(&dir, 2, "cron:due");
    let took = start.elapsed();
    let _ = std::fs::remove_dir_all(&dir);
    let why = r.expect_err("senza ripresa il taglio resta un guasto");
    assert!(engine::is_restart_cut(&why), "{why}");
    assert!(took < Duration::from_secs(60), "l'attesa è quella data, non il tetto del turno: {took:?}");
}
