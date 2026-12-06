// 11/11, Migrazione server Giuseppe: Topics ha chiuso il turno (NO_REPLY) alle 22:05, ma lo stream della risposta è rimasto
// aperto senza `[DONE]`. Il motore leggeva lo stream fino al tetto del turno e la chat si è fermata: due messaggi del proprietario
// in coda dietro un turno già finito. Qui un Topics finto che apre lo stream, dà l'id del messaggio e poi tace per sempre;
// il messaggio, letto a parte, è chiuso. Il motore deve tornare con la risposta entro un controllo (30 s), non al tetto.
// Un file a parte: la cartella viva del servizio si sceglie con una variabile d'ambiente, uguale per tutto il processo.
use jarvis_channels::engine::{self, Turn};
use jarvis_channels::turn::Meta;
use serde_json::json;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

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
                if first.starts_with("POST /api/chat") {
                    // lo stream: l'id del messaggio, un pezzo di testo, e poi niente, con la connessione aperta
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n");
                    let _ = write!(stream, "data: {}\n\n", json!({"turn": {"messageId": "m1"}}));
                    let _ = write!(stream, "data: {}\n\n", json!({"choices": [{"delta": {"content": "Fatto."}}]}));
                    let _ = stream.flush();
                    std::thread::sleep(Duration::from_secs(600));
                    return;
                }
                let body = if first.starts_with("POST /api/topics") {
                    json!({"id": "c1", "sessionKey": "sk1"}).to_string()
                } else if first.starts_with("GET /api/topics/c1/messages/m1") {
                    json!({"message": {"id": "m1", "role": "assistant", "content": "Fatto.", "endReason": "done", "partial": false}}).to_string()
                } else {
                    "{}".to_string()
                };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            });
        }
    });
    url
}

// Un test sincrono col motore in un thread suo: se il motore resta appeso il test fallisce al tempo e basta (un runtime
// tokio che si chiude aspetterebbe il thread bloccato, e il test resterebbe appeso con lui).
#[test]
fn a_stream_that_never_ends_does_not_hold_the_turn_once_topics_has_closed_the_message() {
    let url = fake_topics();
    let dir = std::env::temp_dir().join(format!("jc-stream-appeso-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    engine::set_max_secs(600);
    let (tx, rx) = std::sync::mpsc::channel();
    let home = dir.clone();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let meta = Meta { agent: "main".into(), owner: true, ..Default::default() };
        let t = Turn { id: 1, key: "discord:1:2", channel: "discord", chat: "1", thread: Some("2"), chat_type: "group", text: "ciao", meta: &meta };
        let _ = tx.send(rt.block_on(engine::run(&home, &t)));
    });
    let start = Instant::now();
    let r = rx.recv_timeout(Duration::from_secs(90));
    let took = start.elapsed();
    let _ = std::fs::remove_dir_all(&dir);
    let r = r.expect("il motore è rimasto appeso allo stream");
    assert_eq!(r.as_deref(), Ok("Fatto."));
    assert!(took < Duration::from_secs(70), "{took:?}");
}
