// Il registro dei lavori in background (`bg_jobs`) e il comando `jc bg`. I turni girano per la coda vera (TurnQueue)
// con un motore finto `sh -c` che chiama il binario vero contro lo stesso channels.sqlite: è il percorso di produzione.
use jarvis_channels::channel::Inbound;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::Arc;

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
        Command::new(BIN).arg("bg").args(args).env("JARVIS_CHANNELS_HOME", &self.dir).output().unwrap()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn a_job_started_in_a_group_thread_keeps_that_chat_thread_and_the_turn_meta() {
    let h = Harness::new("group", "\"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'resoconto del giorno' --eta 20 --pid 4242");
    h.guest_in_thread().await;
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 1);
    let turn: i64 = h.query("SELECT id FROM turns");
    let (job_turn, key, channel, chat, thread, kind, reference, label, eta, state): (i64, String, String, String, Option<String>, String, String, String, i64, String) = h
        .db
        .lock()
        .unwrap()
        .query_row("SELECT turn_id, key, channel, chat, thread, kind, ref, label, eta_min, state FROM bg_jobs", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?))
        })
        .unwrap();
    assert_eq!((job_turn, channel.as_str(), chat.as_str(), thread.as_deref()), (turn, "f", "g", Some("th1")));
    assert_eq!((kind.as_str(), reference.as_str(), label.as_str(), eta, state.as_str()), ("pid", "4242", "resoconto del giorno", 20, "running"));
    assert_eq!(key, h.query::<String>("SELECT key FROM turns"), "la chiave del turno, per rientrare nella stessa sessione");
    assert_eq!(h.query::<String>("SELECT chat_type FROM bg_jobs"), "group");
    // la partenza è «adesso» (da lì T6 conta 15/45/90 minuti) e il lavoro risveglia l'agente alla fine
    let started: i64 = h.query("SELECT started FROM bg_jobs");
    assert!((store::now_ms() - started).abs() < 60_000, "started = {started}");
    assert_eq!(h.query::<i64>("SELECT wakes FROM bg_jobs"), 1);
    // il Meta è quello del turno, copiato com'è: l'ospite resta murato e a invio esplicito
    let meta: serde_json::Value = serde_json::from_str(&h.query::<String>("SELECT meta FROM bg_jobs")).unwrap();
    assert_eq!((meta["walled"].clone(), meta["explicit_send_only"].clone(), meta["owner"].clone()), (true.into(), true.into(), false.into()));
    assert_eq!(h.query::<String>("SELECT meta FROM bg_jobs"), h.query::<String>("SELECT meta FROM turns"));
    h.done();
}

#[tokio::test]
async fn a_job_started_by_the_owner_goes_back_to_the_account_that_received() {
    let h = Harness::new("owner", "\"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'build' --pid 4243");
    h.owner_dm().await;
    let (channel, chat, thread, chat_type): (String, String, Option<String>, String) =
        h.db.lock().unwrap().query_row("SELECT channel, chat, thread, chat_type FROM bg_jobs", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
    assert_eq!((channel.as_str(), chat.as_str(), thread, chat_type.as_str()), ("f:visione", "1", None, "dm"));
    let meta: serde_json::Value = serde_json::from_str(&h.query::<String>("SELECT meta FROM bg_jobs")).unwrap();
    assert_eq!((meta["owner"].clone(), meta["walled"].clone(), meta["explicit_send_only"].clone()), (true.into(), false.into(), false.into()));
    h.done();
}

#[tokio::test]
async fn starting_the_same_job_twice_is_one_row_and_a_reused_pid_is_a_new_job() {
    let start = "\"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'build' --pid 4244; \"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'build' --pid 4244";
    let h = Harness::new("twice", start);
    h.owner_dm().await;
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 1, "il doppio start è una riga");
    // a mano, senza pid: stessa etichetta nello stesso turno = stessa riga
    let turn: i64 = h.query("SELECT id FROM turns");
    let t = turn.to_string();
    let first = h.cli(&["start", "-t", &t, "--label", "compilo a mano"]);
    let again = h.cli(&["start", "-t", &t, "--label", "compilo a mano"]);
    assert!(first.status.success() && again.status.success());
    assert!(String::from_utf8_lossy(&again.stdout).contains("già registrato"));
    assert_eq!(h.query::<String>("SELECT kind FROM bg_jobs WHERE ref LIKE 'manual:%'"), "manual");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 2);
    // il pid 4244 finisce; dopo giorni lo stesso numero è un altro processo e un altro lavoro
    assert!(h.cli(&["done", "1"]).status.success());
    assert!(h.cli(&["start", "-t", &t, "--label", "altro", "--pid", "4244"]).status.success());
    assert_eq!(h.query::<String>("SELECT label FROM bg_jobs WHERE ref = '4244'"), "altro");
    assert_eq!(h.query::<String>("SELECT state FROM bg_jobs WHERE ref = '4244'"), "running");
    h.done();
}

#[tokio::test]
async fn a_retried_job_does_not_inherit_the_notes_of_the_one_it_replaces() {
    let h = Harness::new("retry", "true");
    h.owner_dm().await;
    let t = h.query::<i64>("SELECT id FROM turns").to_string();
    // a mano: partenza, note già date, fallimento, e lo stesso lavoro riprovato nello stesso turno (la riga vecchia ha l'id più alto)
    assert!(h.cli(&["start", "-t", &t, "--label", "build"]).status.success());
    let first: i64 = h.query("SELECT id FROM bg_jobs");
    h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'avvio'), (?1, 'esito')", [first]).unwrap();
    assert!(h.cli(&["fail", &first.to_string()]).status.success());
    assert!(h.cli(&["start", "-t", &t, "--label", "build"]).status.success());
    let second: i64 = h.query("SELECT id FROM bg_jobs");
    assert_ne!(first, second, "l'id di un lavoro cancellato non si riusa");
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_notes"), 0, "il lavoro riprovato riparte senza avvisi già dati");
    // stesso per un pid riusato dopo un done
    assert!(h.cli(&["start", "-t", &t, "--label", "p", "--pid", "5001"]).status.success());
    let pid_job: i64 = h.query("SELECT id FROM bg_jobs WHERE ref = '5001'");
    h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'avvio')", [pid_job]).unwrap();
    assert!(h.cli(&["done", &pid_job.to_string()]).status.success());
    assert!(h.cli(&["start", "-t", &t, "--label", "p", "--pid", "5001"]).status.success());
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_notes"), 0);
    h.done();
}

#[tokio::test]
async fn a_turn_without_a_chat_cannot_start_a_job() {
    let h = Harness::new("nochat", "true");
    h.db
        .lock()
        .unwrap()
        .execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES ('k', '-', '-', 'dm', '', 'done', ?1)", [store::now_ms()])
        .unwrap();
    let t = h.query::<i64>("SELECT id FROM turns").to_string();
    assert_eq!(h.cli(&["start", "-t", &t, "--label", "x", "--pid", "5002"]).status.code(), Some(2));
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 0);
    h.done();
}

#[tokio::test]
async fn a_missing_or_unfit_turn_or_input_is_exit_2_and_registers_nothing() {
    let h = Harness::new("bad", "true");
    h.owner_dm().await;
    let turn: i64 = h.query("SELECT id FROM turns");
    let t = turn.to_string();
    let code = |args: &[&str]| h.cli(args).status.code();
    assert_eq!(code(&["start", "-t", "99999", "--label", "x", "--pid", "4245"]), Some(2), "turno inesistente");
    assert_eq!(code(&["start", "-t", &t, "--pid", "4245"]), Some(2), "senza etichetta");
    assert_eq!(code(&["start", "-t", &t, "--label", "x", "--pid", "abc"]), Some(2));
    assert_eq!(code(&["start", "-t", &t, "--label", "x", "--eta", "0"]), Some(2));
    assert_eq!(code(&["done", "77"]), Some(2), "lavoro sconosciuto");
    assert_eq!(code(&["boh"]), Some(2));
    // un turno chiuso da oltre 24 ore non presta più la sua chat (come jc s -t)
    h.db.lock().unwrap().execute("UPDATE turns SET created = ?1", [store::now_ms() - 25 * 3_600_000]).unwrap();
    assert_eq!(code(&["start", "-t", &t, "--label", "x", "--pid", "4245"]), Some(2));
    assert_eq!(h.query::<i64>("SELECT COUNT(*) FROM bg_jobs"), 0);
    h.done();
}

#[tokio::test]
async fn done_and_fail_close_a_running_job_once_and_ls_lists_it() {
    let h = Harness::new("close", "\"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'primo' --pid 4246; \"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'secondo' --pid 4247");
    h.owner_dm().await;
    let ls = String::from_utf8(h.cli(&["ls"]).stdout).unwrap();
    assert_eq!(ls.lines().count(), 2, "{ls}");
    assert!(ls.contains("primo") && ls.contains("running"), "{ls}");
    assert!(h.cli(&["done", "1", "tutto", "a", "posto"]).status.success());
    assert!(h.cli(&["fail", "2"]).status.success());
    let row = |id: i64| -> (String, Option<i64>, Option<String>) {
        h.db.lock().unwrap().query_row("SELECT state, exit_code, result FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    };
    assert_eq!(row(1), ("ended".into(), Some(0), Some("tutto a posto".into())));
    assert_eq!(row(2), ("failed".into(), Some(1), None));
    // chiuso una volta: il secondo done non cambia l'esito
    let again = h.cli(&["fail", "1"]);
    assert!(again.status.success() && String::from_utf8_lossy(&again.stdout).contains("già chiuso"));
    assert_eq!(row(1).0, "ended");
    h.done();
}

#[test]
fn an_existing_database_gets_the_job_tables_and_keeps_its_rows() {
    let dir = std::env::temp_dir().join(format!("jc-bg-{}-migrate", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("channels.sqlite");
    {
        // un file di prima: solo i turni, nessuna tabella dei lavori
        let c = rusqlite::Connection::open(&file).unwrap();
        c.execute_batch(
            "CREATE TABLE turns (id INTEGER PRIMARY KEY, key TEXT NOT NULL, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT,
               chat_type TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, meta TEXT);
             INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES ('k', 'f', 'c', 'dm', '', 'pending', 1);",
        )
        .unwrap();
    }
    let db = store::open(file.to_str().unwrap()).unwrap();
    // una seconda apertura non rompe niente
    drop(store::open(file.to_str().unwrap()).unwrap());
    let c = db.lock().unwrap();
    let tables: i64 = c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name IN ('bg_jobs', 'bg_notes')", [], |r| r.get(0)).unwrap();
    assert_eq!(tables, 2);
    assert_eq!(c.query_row::<i64, _, _>("SELECT COUNT(*) FROM turns", [], |r| r.get(0)).unwrap(), 1);
    // il vincolo c'è anche sul file migrato
    let ins = "INSERT INTO bg_jobs (turn_id, key, channel, chat, chat_type, topic_id, kind, ref, label, meta, started) VALUES (1, 'k', 'f', 'c', 'dm', 'T', 'command', 'p1', 'x', '{}', 1)";
    assert_eq!(c.execute(ins, []).unwrap(), 1);
    assert!(c.execute(ins, []).is_err(), "(topic, ref) è unico");
    drop(c);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn prune_drops_old_finished_jobs_with_their_notes_and_keeps_running_ones() {
    let db = store::open(":memory:").unwrap();
    let old = store::now_ms() - 40 * 86_400_000;
    let now = store::now_ms();
    {
        let c = db.lock().unwrap();
        for (i, (state, started)) in [("closed", old), ("failed", old), ("running", old), ("closed", now)].into_iter().enumerate() {
            c.execute(
                "INSERT INTO bg_jobs (turn_id, key, channel, chat, chat_type, topic_id, kind, ref, label, meta, started, state) VALUES (1, 'k', 'f', 'c', 'dm', 'T', 'command', ?1, 'x', '{}', ?2, ?3)",
                (format!("p{i}"), started, state),
            )
            .unwrap();
            c.execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'avvio')", [i as i64 + 1]).unwrap();
        }
    }
    assert_eq!(store::prune(&db, 30), 4, "due lavori vecchi e le loro due note");
    let c = db.lock().unwrap();
    let ids: Vec<i64> = c.prepare("SELECT id FROM bg_jobs ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    assert_eq!(ids, [3, 4], "resta quello in corso, anche se vecchio, e quello recente");
    let notes: Vec<i64> = c.prepare("SELECT job_id FROM bg_notes ORDER BY job_id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    assert_eq!(notes, [3, 4]);
}
