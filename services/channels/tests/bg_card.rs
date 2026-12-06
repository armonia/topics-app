// Every background job has its card on the board: `jc bg start` opens it assigned to Jarvis, `done` moves it to Review. I turni girano per la coda vera (TurnQueue)
// con un motore finto `sh -c` che chiama il binario vero contro lo stesso channels.sqlite: è il percorso di produzione.
use jarvis_channels::channel::Inbound;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::io::{Read, Write};
use std::process::{Command, Output};
use std::sync::Mutex;
use std::sync::Arc;

type Seen = Arc<Mutex<Vec<(String, String, String, String)>>>;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    dir: PathBuf,
}

impl Harness {
    /// `script` è ciò che l'agente finto esegue dentro il turno (sh); `$BIN` è il binario vero.
    fn new(name: &str, script: &str) -> Harness {
        let dir = std::env::temp_dir().join(format!("jc-bg-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let cmd = format!("export JARVIS_CHANNELS_HOME='{d}' BIN='{b}'; cat >/dev/null; {script}; printf NO_REPLY", d = dir.display(), b = BIN);
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let rules = Rules {
            owners: vec!["f:7".into()],
            groups: vec![Group { channel: "f".into(), chat: "g".into(), active: true, ..Default::default() }],
            dm: HashMap::from([("f".to_string(), vec!["7".to_string()])]),
            ..Default::default()
        };
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), cmd], max_seconds: 20 };
        Harness { queue: TurnQueue::new(db.clone(), outbox, cfg, rules), db, dir }
    }

    /// Il proprietario scrive in privato sul secondo account.
    async fn owner_dm(&self) {
        let m = Inbound { channel: "f".into(), account: "visione".into(), chat: "1".into(), user: "7".into(), chat_type: "dm", text: "fai".into(), ..Default::default() };
        assert!(self.queue.receive(&m));
        self.queue.idle().await;
    }

    /// Un ospite scrive nel gruppo murato, dentro un thread.
    async fn guest_in_thread(&self) {
        let m = Inbound { channel: "f".into(), account: "default".into(), chat: "g".into(), thread: Some("th1".into()), user: "9".into(), chat_type: "group", text: "fai".into(), ..Default::default() };
        assert!(self.queue.receive(&m));
        self.queue.idle().await;
    }

    fn query<T: rusqlite::types::FromSql>(&self, sql: &str) -> T {
        self.db.lock().unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn cli(&self, args: &[&str]) -> Output {
        Command::new(BIN).arg("bg").args(args).env("JARVIS_CHANNELS_HOME", &self.dir).env("TOPICS_AGENT_TOKEN", "t").output().unwrap()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}


/// A fake Topics that records (method, path, x-topics-agent, body) of every request.
fn fake_topics() -> (String, Seen) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen: Seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                let n = stream.read(&mut chunk).unwrap_or(0);
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                if let Some((head, body)) = text.split_once("\r\n\r\n") {
                    let len = head.to_lowercase().split("content-length:").nth(1).and_then(|s| s.lines().next()).and_then(|s| s.trim().parse::<usize>().ok()).unwrap_or(0);
                    if body.len() >= len {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&buf).to_string();
            let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
            let first = head.lines().next().unwrap_or("");
            let mut parts = first.split_whitespace();
            let (method, path) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
            let agent = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-topics-agent:").map(|v| v.trim().to_string())).unwrap_or_default();
            log.lock().unwrap().push((method.clone(), path.clone(), agent, body.to_string()));
            let reply = if path == "/api/projects" {
                r#"{"projects":[{"id":"p1","slug":"jarvis","name":"Jarvis","archived":false}]}"#
            } else if method == "POST" && path == "/api/boards/p1/tasks" {
                r#"{"id":"card1"}"#
            } else if path == "/api/all-boards/tasks" {
                r#"{"tasks":[{"id":"card1","projectId":"p1"}]}"#
            } else {
                "{}"
            };
            let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len());
        }
    });
    (url, seen)
}

fn count(seen: &Seen, method: &str, path: &str) -> usize {
    seen.lock().unwrap().iter().filter(|r| r.0 == method && r.1 == path).count()
}

#[tokio::test]
async fn a_job_gets_one_card_for_jarvis_and_done_moves_it_to_review() {
    let (url, seen) = fake_topics();
    let h = Harness::new("card", "true");
    std::fs::write(h.dir.join("engine.json"), format!(r#"{{"topics":"{url}","card_project":"jarvis"}}"#)).unwrap();
    h.owner_dm().await;
    let turn: i64 = h.query("SELECT id FROM turns ORDER BY id DESC LIMIT 1");
    let start = h.cli(&["start", "-t", &turn.to_string(), "--label", "Giro di prova", "--eta", "5"]);
    assert!(String::from_utf8_lossy(&start.stdout).contains("card: "), "{start:?}");
    let job: i64 = h.query("SELECT id FROM bg_jobs ORDER BY id DESC LIMIT 1");
    {
        let s = seen.lock().unwrap();
        let create = s.iter().find(|r| r.0 == "POST" && r.1 == "/api/boards/p1/tasks").expect("card created");
        assert!(create.3.contains(r#""assignee": "Jarvis""#) && create.3.contains("Giro di prova"), "{create:?}");
        assert!(create.2.eq_ignore_ascii_case("Jarvis"), "signed as Jarvis");
        let patch = s.iter().find(|r| r.0 == "PATCH").expect("card moved");
        assert!(patch.3.contains("in_progress"));
    }
    let done = h.cli(&["done", &job.to_string(), "Fatto.\n\nSeconda riga\nterza\nquarta\nquinta"]);
    assert!(done.status.success());
    let s = seen.lock().unwrap();
    let comment = s.iter().find(|r| r.1.ends_with("/comments")).expect("outcome written");
    assert!(comment.3.contains("quarta") && !comment.3.contains("quinta"), "four lines: {comment:?}");
    assert!(s.iter().any(|r| r.0 == "PATCH" && r.3.contains(r#""status": "review""#)), "moved to Review");
    drop(s);
    h.done();
}

#[tokio::test]
async fn two_jobs_in_the_same_thread_share_one_card() {
    let (url, seen) = fake_topics();
    let h = Harness::new("card-thread", "true");
    std::fs::write(h.dir.join("engine.json"), format!(r#"{{"topics":"{url}","card_project":"jarvis"}}"#)).unwrap();
    h.guest_in_thread().await;
    let turn: i64 = h.query("SELECT id FROM turns ORDER BY id DESC LIMIT 1");
    let t = turn.to_string();
    h.cli(&["start", "-t", &t, "--label", "Primo"]);
    h.cli(&["start", "-t", &t, "--label", "Secondo"]);
    assert_eq!(count(&seen, "POST", "/api/boards/p1/tasks"), 1, "no second card for the same thread");
    let cards: i64 = h.query("SELECT COUNT(DISTINCT card) FROM bg_jobs");
    assert_eq!(cards, 1);
    // the first job done keeps the card in progress while the second still runs
    let first: i64 = h.query("SELECT MIN(id) FROM bg_jobs");
    h.cli(&["done", &first.to_string(), "ok"]);
    assert!(!seen.lock().unwrap().iter().any(|r| r.0 == "PATCH" && r.3.contains("review")));
    h.done();
}

#[tokio::test]
async fn a_failed_job_writes_the_reason_and_a_dead_topics_does_not_stop_the_job() {
    let (url, seen) = fake_topics();
    let h = Harness::new("card-fail", "true");
    std::fs::write(h.dir.join("engine.json"), format!(r#"{{"topics":"{url}","card_project":"jarvis"}}"#)).unwrap();
    h.owner_dm().await;
    let t: i64 = h.query("SELECT id FROM turns ORDER BY id DESC LIMIT 1");
    h.cli(&["start", "-t", &t.to_string(), "--label", "Rotto"]);
    let job: i64 = h.query("SELECT id FROM bg_jobs ORDER BY id DESC LIMIT 1");
    h.cli(&["fail", &job.to_string(), "build rotta"]);
    assert!(seen.lock().unwrap().iter().any(|r| r.1.ends_with("/comments") && r.3.contains("build rotta")));
    // Topics unreachable: the job is still registered
    std::fs::write(h.dir.join("engine.json"), r#"{"topics":"http://127.0.0.1:9","card_project":"jarvis"}"#).unwrap();
    let out = h.cli(&["start", "-t", &t.to_string(), "--label", "Senza Topics"]);
    assert!(out.status.success(), "{out:?}");
    let n: i64 = h.query("SELECT COUNT(*) FROM bg_jobs WHERE label = 'Senza Topics'");
    assert_eq!(n, 1);
    h.done();
}

#[tokio::test]
async fn a_scratch_home_without_its_own_topics_never_reaches_the_real_board() {
    let h = Harness::new("card-guard", "true");
    h.owner_dm().await;
    let turn: i64 = h.query("SELECT id FROM turns ORDER BY id DESC LIMIT 1");
    // no engine.json: the address would be the real board. The job must register with no card and no request.
    let out = h.cli(&["start", "-t", &turn.to_string(), "--label", "Prova"]);
    assert!(out.status.success());
    assert!(!String::from_utf8_lossy(&out.stdout).contains("card: "), "{out:?}");
    let cards: i64 = h.query("SELECT COUNT(*) FROM bg_jobs WHERE card IS NOT NULL");
    assert_eq!(cards, 0);
    assert!(!jarvis_channels::bg::cards_allowed(&h.dir));
    h.done();
}
