// T8: i lavori staccati (nohup, setsid, `&` finale, delegate, museagent). Topics non li vede e nessuno li risveglia.
// (a) A fine turno si guardano i comandi bash del turno: lanciato senza registrare = un giro in più, uno solo.
// (b) Un lavoro registrato con `jc bg start --pid` lo guarda il tick: a processo finito l'agente rientra con un turno vero.
// I turni girano per la coda vera (TurnQueue) con un motore finto `sh -c` che chiama il binario vero contro lo stesso
// channels.sqlite; Topics è un Probe finto coi nomi di campo veri.
use jarvis_channels::channel::Inbound;
use jarvis_channels::detached::{commands_from_messages, commands_from_transcript, is_detached};
use jarvis_channels::launch::Probe;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

struct FakeProbe {
    scripts: Mutex<Value>,
    /// Se c'è, `scripts` compare in Topics solo quando questo file esiste: un comando lanciato dopo la prima lettura.
    gate: Mutex<Option<PathBuf>>,
    messages: Mutex<Result<Value, String>>,
    transcript: Mutex<Result<String, String>>,
}

impl Probe for FakeProbe {
    fn topic_for(&self, _: &str) -> Option<String> {
        Some("T1".into())
    }
    fn scripts(&self) -> Result<Value, String> {
        match &*self.gate.lock().unwrap() {
            Some(g) if !g.exists() => Ok(json!({"scripts": []})),
            _ => Ok(self.scripts.lock().unwrap().clone()),
        }
    }
    fn live_work(&self, _: &str) -> Result<Value, String> {
        Ok(json!({"rows": []}))
    }
    fn messages(&self, _: &str) -> Result<Value, String> {
        self.messages.lock().unwrap().clone()
    }
    fn transcript(&self, _: &str) -> Result<String, String> {
        self.transcript.lock().unwrap().clone()
    }
}

/// Una risposta dell'agente con un blocco strumento, come la scrive Topics. Il minuto in più la tiene dopo l'inizio del turno.
fn assistant_with(tool: &str, command: &str) -> Value {
    let at = store::now_ms() + 60_000;
    json!({"id": "a1", "role": "assistant", "timestamp": at, "endReason": "done",
        "blocks": [{"kind": "tool", "toolCall": {"id": "t1", "name": tool, "args": {"command": command}, "status": "success"}}, {"kind": "text", "text": "fatto"}]})
}

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    probe: Arc<FakeProbe>,
    dir: PathBuf,
}

impl Harness {
    /// `first` è ciò che l'agente finto esegue nel primo giro (sh); `$BIN` è il binario vero. Ogni chiamata lascia il suo stdin in call.N.
    fn new(name: &str, first: &str) -> Harness {
        Harness::with_second(name, first, "true")
    }

    /// Come `new`, con in più ciò che l'agente finto fa nel giro in più (la seconda chiamata). Ciò che scrive su stdout è la risposta del giro.
    fn with_second(name: &str, first: &str, second: &str) -> Harness {
        let dir = std::env::temp_dir().join(format!("jc-detached-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let script = format!(
            "export JARVIS_CHANNELS_HOME='{d}' BIN='{b}'; n=$(ls '{d}'/call.* 2>/dev/null | wc -l | tr -d ' '); cat > '{d}'/call.$n; \
             if [ \"$n\" = 0 ]; then {first}; elif [ \"$n\" = 1 ]; then {second}; fi; printf NO_REPLY",
            d = dir.display(),
            b = BIN
        );
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let rules = Rules {
            owners: vec!["f:7".into()],
            groups: vec![Group { channel: "f".into(), chat: "g".into(), active: true, ..Default::default() }],
            dm: HashMap::from([("f".to_string(), vec!["7".to_string()])]),
            ..Default::default()
        };
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 };
        let queue = TurnQueue::new(db.clone(), outbox, cfg, rules);
        let probe = Arc::new(FakeProbe { gate: Mutex::new(None), scripts: Mutex::new(json!({"scripts": []})), messages: Mutex::new(Ok(json!({"messages": []}))), transcript: Mutex::new(Err("nessuna trascrizione".into())) });
        queue.set_probe(probe.clone());
        Harness { db, queue, probe, dir }
    }

    fn set_messages(&self, rows: Vec<Value>) {
        *self.probe.messages.lock().unwrap() = Ok(json!({ "messages": rows }));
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

    fn calls(&self) -> Vec<String> {
        let mut n = 0;
        let mut out = vec![];
        while let Ok(s) = std::fs::read_to_string(self.dir.join(format!("call.{n}"))) {
            out.push(s);
            n += 1;
        }
        out
    }

    fn count(&self, sql: &str) -> i64 {
        self.db.lock().unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn logged(&self, what: &str) -> i64 {
        self.count(&format!("SELECT COUNT(*) FROM log WHERE what = '{what}'"))
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const NOHUP: &str = "nohup ./build.sh > /tmp/x.log 2>&1 &";

#[tokio::test]
async fn an_owner_turn_that_starts_a_detached_job_without_registering_it_gets_one_more_round() {
    let h = Harness::new("owner", "true");
    h.set_messages(vec![assistant_with("bash", NOHUP)]);
    h.owner_dm().await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "un giro in più, non di più");
    let turn: i64 = h.count("SELECT id FROM turns");
    assert!(calls[1].contains("fuori da run_command") && calls[1].contains(&format!("jc bg start -t {turn} --pid")), "{}", calls[1]);
    assert_eq!(h.logged("bg_staccato"), 1);
    h.done();
}

#[tokio::test]
async fn a_registered_job_or_a_tracked_command_means_nobody_is_asked() {
    // registrato dall'agente con jc bg start --pid
    let h = Harness::new("registered", "\"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'build' --pid 4242");
    h.set_messages(vec![assistant_with("bash", NOHUP)]);
    h.owner_dm().await;
    assert_eq!(h.calls().len(), 1);
    h.done();

    // un comando che Topics segue (run_command): entra nel registro a fine turno, e il suo `&` non è un lavoro staccato
    let h = Harness::new("tracked", "true");
    let at = chrono::DateTime::from_timestamp_millis(store::now_ms() + 30_000).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [{"processId": "p1", "scriptName": "build", "command": "x", "projectPath": "/x", "status": "running", "pid": 1,
        "startedAt": at, "source": "agent", "topicId": "T1", "ports": []}]});
    h.set_messages(vec![assistant_with("bash", NOHUP)]);
    h.owner_dm().await;
    assert_eq!(h.count("SELECT COUNT(*) FROM bg_jobs"), 1);
    assert_eq!(h.calls().len(), 1, "il turno ha un lavoro seguito: niente giro");
    h.done();

    // run_command non è un blocco bash: il suo comando non si scansiona
    let h = Harness::new("run-command", "true");
    h.set_messages(vec![assistant_with("run_command", NOHUP)]);
    h.owner_dm().await;
    assert_eq!(h.calls().len(), 1);
    h.done();
}

/// Il rimedio che il giro in più offre per primo è «rilancialo con run_command»: quel comando parte dopo la prima lettura di Topics.
#[tokio::test]
async fn a_command_the_extra_round_starts_with_run_command_enters_the_registry() {
    let h = Harness::with_second("second-read", "true", "touch \"$JARVIS_CHANNELS_HOME/launched\"");
    let at = chrono::DateTime::from_timestamp_millis(store::now_ms() + 30_000).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    *h.probe.scripts.lock().unwrap() = json!({"scripts": [{"processId": "p1", "scriptName": "build", "command": "x", "projectPath": "/x", "status": "running", "pid": 1,
        "startedAt": at, "source": "agent", "topicId": "T1", "ports": []}]});
    *h.probe.gate.lock().unwrap() = Some(h.dir.join("launched"));
    h.set_messages(vec![assistant_with("bash", NOHUP)]);
    h.owner_dm().await;
    assert_eq!(h.calls().len(), 2, "il giro in più c'è stato");
    assert_eq!(h.count("SELECT COUNT(*) FROM bg_jobs"), 1, "il comando lanciato nel giro in più è seguito");
    h.done();
}

/// Il giro in più dice all'ospite murato di passare il lavoro a Jarvis: la sua risposta a quel giro deve poterlo fare.
#[tokio::test]
async fn a_walled_guest_asking_jarvis_in_the_extra_round_starts_the_jarvis_turn() {
    let h = Harness::with_second("wall-jarvis", "true", "printf 'PER JARVIS: ripeti il calcolo notturno\\n'");
    let new = chrono::DateTime::from_timestamp_millis(store::now_ms() + 60_000).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let line = json!({"type": "assistant", "timestamp": new, "message": {"content": [{"type": "tool_use", "name": "Bash", "input": {"command": "setsid ./job.sh &"}}]}}).to_string();
    *h.probe.transcript.lock().unwrap() = Ok(format!("{line}\n"));
    h.guest_in_thread().await;
    assert_eq!(h.count("SELECT COUNT(*) FROM turns WHERE key LIKE 'jarvis:%'"), 1, "la richiesta dell'ospite diventa un turno di Jarvis");
    assert_eq!(h.logged("richiesta_a_jarvis"), 1);
    h.done();
}

#[tokio::test]
async fn an_ordinary_command_and_an_unreadable_topics_do_not_ask_and_the_turn_stays_done() {
    let h = Harness::new("plain", "true");
    h.set_messages(vec![assistant_with("bash", "ls -la && echo fatto")]);
    h.owner_dm().await;
    assert_eq!(h.calls().len(), 1);
    h.done();

    let h = Harness::new("unreadable", "true");
    *h.probe.messages.lock().unwrap() = Err("Topics: HTTP 500".into());
    h.owner_dm().await;
    assert_eq!(h.calls().len(), 1);
    assert_eq!(h.count("SELECT COUNT(*) FROM turns WHERE status = 'done'"), 1, "un errore di lettura non fa fallire il turno");
    assert_eq!(h.logged("bg_staccato_non_letto"), 1);
    h.done();
}

#[tokio::test]
async fn a_walled_guest_gets_the_wall_wording_read_from_the_session_transcript() {
    let h = Harness::new("wall", "true");
    // la sessione di `claude -p`: una riga JSON per voce; la voce vecchia (prima del turno) non conta
    let new = chrono::DateTime::from_timestamp_millis(store::now_ms() + 60_000).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let line = |at: &str, cmd: &str| json!({"type": "assistant", "timestamp": at, "message": {"content": [{"type": "tool_use", "name": "Bash", "input": {"command": cmd}}]}}).to_string();
    *h.probe.transcript.lock().unwrap() = Ok(format!("{}\n{}\n", line("2020-01-01T00:00:00.000Z", "nohup vecchio &"), line(&new, "setsid ./job.sh &")));
    h.guest_in_thread().await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2);
    assert!(calls[1].contains("nel muro non lo segue nessuno") && calls[1].contains("PER JARVIS") && !calls[1].contains("jc bg start"), "{}", calls[1]);
    h.done();

    // solo il comando vecchio: niente
    let h = Harness::new("wall-old", "true");
    *h.probe.transcript.lock().unwrap() = Ok(format!("{}\n", line("2020-01-01T00:00:00.000Z", "nohup vecchio &")));
    h.guest_in_thread().await;
    assert_eq!(h.calls().len(), 1);
    h.done();
}

#[test]
fn the_detached_signs_are_read_from_the_command_not_from_quoted_text() {
    for yes in ["nohup ./x.sh > /dev/null 2>&1 &", "setsid foo", "cd d && nohup foo", "FOO=1 delegate -C d \"fai\"", "~/.claude/jarvis/scripts/delegate x", "museagent -C d task", "sleep 5 &", "(sleep 5; echo x) &", "sudo nohup foo"] {
        assert!(is_detached(yes), "{yes}");
    }
    for no in [
        "ls -la",
        "echo \"nohup x &\"",
        "grep -r nohup src",
        "git commit -m 'delegate le righe'",
        "make 2>&1 | tail",
        "cmd &> out.log",
        "a && b",
        "sleep 1 & sleep 1 & wait",
        "echo delegate",
    ] {
        assert!(!is_detached(no), "{no}");
    }
}

#[test]
fn bash_blocks_are_read_with_the_real_field_names_and_only_for_the_turn() {
    let old = json!({"role": "assistant", "timestamp": "2020-01-01T00:00:00.000Z", "blocks": [{"kind": "tool", "toolCall": {"name": "bash", "args": {"command": "vecchio"}}}]});
    let user = json!({"role": "user", "timestamp": "2099-01-01T00:00:00.000Z", "blocks": [{"kind": "tool", "toolCall": {"name": "bash", "args": {"command": "non suo"}}}]});
    let new = json!({"role": "assistant", "timestamp": "2099-01-01T00:00:00.000Z", "blocks": [
        {"kind": "text", "text": "ok"}, {"kind": "tool", "toolCall": {"name": "bash", "args": {"command": "uno"}}}, {"kind": "tool", "toolCall": {"name": "web_fetch", "args": {"url": "x"}}}, {"kind": "tool", "toolCall": {"name": "Bash", "args": {"command": "due"}}}]});
    let got = commands_from_messages(&json!({"messages": [old, user, new]}), 1_900_000_000_000);
    assert_eq!(got, ["uno", "due"]);
    assert!(commands_from_transcript("non json\n{\"type\":\"user\"}\n", 0).is_empty());
}

// ---------- (b) il lavoro staccato registrato torna all'agente ----------

/// Lancia un processo staccato che finisce quando il test crea il file `go` (fuori dal pipe del motore, o il turno aspetterebbe la sua fine) e lo registra con il suo pid.
const SHORT_JOB: &str = "( while [ ! -e \"$JARVIS_CHANNELS_HOME/go\" ]; do sleep 0.1; done ) >/dev/null 2>&1 </dev/null & \"$BIN\" bg start -t \"$JARVIS_TURN_ID\" --label 'build notturna' --pid $!";

fn wait_dead(pid: &str) {
    for _ in 0..100 {
        if !std::process::Command::new("kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().unwrap().success() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    panic!("il processo {pid} non finisce");
}

fn meta_of(h: &Harness, turn: i64) -> Meta {
    let s: String = h.db.lock().unwrap().query_row("SELECT meta FROM turns WHERE id = ?1", [turn], |r| r.get(0)).unwrap();
    serde_json::from_str(&s).unwrap()
}

/// Un'ora di giorno per il giro: di notte il rientro di un ospite aspetta le 8 (`bg_returns`), e con l'orologio vero la
/// prova cadeva fra le 22 e le 8 (06/11, 22:26). È nel passato: per il giro il lavoro è appena partito, come di giorno.
fn daytime() -> i64 {
    use chrono::TimeZone;
    chrono::Utc.with_ymd_and_hms(2026, 11, 4, 10, 0, 0).unwrap().timestamp_millis()
}

#[tokio::test]
async fn when_the_registered_pid_ends_one_new_turn_of_the_same_chat_and_meta_wakes_the_agent_once() {
    let h = Harness::new("pid", SHORT_JOB);
    h.guest_in_thread().await;
    assert_eq!(h.count("SELECT COUNT(*) FROM turns"), 1);
    let pid: String = h.db.lock().unwrap().query_row("SELECT ref FROM bg_jobs", [], |r| r.get(0)).unwrap();
    // il processo c'è ancora: il tick non fa niente
    h.queue.bg_tick(daytime()).await;
    h.queue.idle().await;
    assert_eq!(h.count("SELECT COUNT(*) FROM turns"), 1, "lavoro ancora in corso");
    std::fs::write(h.dir.join("go"), "").unwrap();
    wait_dead(&pid);
    h.queue.bg_tick(daytime()).await;
    h.queue.idle().await;
    assert_eq!(h.count("SELECT COUNT(*) FROM turns"), 2, "un turno di rientro");
    // un secondo tick non lo richiama
    h.queue.bg_tick(daytime()).await;
    h.queue.idle().await;
    assert_eq!(h.count("SELECT COUNT(*) FROM turns"), 2, "tick doppio = un solo rientro");
    assert_eq!(h.count("SELECT COUNT(*) FROM bg_jobs WHERE state = 'closed'"), 1);
    let (first, second): (i64, i64) = (h.count("SELECT MIN(id) FROM turns"), h.count("SELECT MAX(id) FROM turns"));
    let same: i64 = h.count("SELECT COUNT(DISTINCT key || '|' || channel || '|' || chat || '|' || COALESCE(thread, '') || '|' || chat_type) FROM turns");
    assert_eq!(same, 1, "stessa chiave, canale, chat, thread e tipo");
    let thread: Option<String> = h.db.lock().unwrap().query_row("SELECT thread FROM turns WHERE id = ?1", [second], |r| r.get(0)).unwrap();
    assert_eq!(thread.as_deref(), Some("th1"));
    // il Meta del muro e dell'invio esplicito arriva intero: con uno di default l'ospite non sarebbe più murato
    let (a, b) = (meta_of(&h, first), meta_of(&h, second));
    assert!(b.walled && b.explicit_send_only && !b.owner, "{b:?}");
    assert_eq!((a.walled, a.explicit_send_only, a.owner, &a.sender_id, &a.agent), (b.walled, b.explicit_send_only, b.owner, &b.sender_id, &b.agent));
    let calls = h.calls();
    assert!(calls.iter().any(|c| c.contains("(lavoro finito: build notturna. Leggi log e codice e scrivi l'esito.)")), "{calls:?}");
    h.done();
}

#[tokio::test]
async fn an_owner_job_returns_in_the_owner_chat_and_the_old_message_is_not_replayed() {
    let h = Harness::new("pid-owner", SHORT_JOB);
    h.owner_dm().await;
    let pid: String = h.db.lock().unwrap().query_row("SELECT ref FROM bg_jobs", [], |r| r.get(0)).unwrap();
    std::fs::write(h.dir.join("go"), "").unwrap();
    wait_dead(&pid);
    h.queue.bg_tick(store::now_ms()).await;
    h.queue.idle().await;
    assert_eq!(h.count("SELECT COUNT(*) FROM turns"), 2);
    let same: i64 = h.count("SELECT COUNT(DISTINCT key || '|' || channel || '|' || chat || '|' || chat_type) FROM turns");
    assert_eq!(same, 1, "stessa conversazione e stesso account");
    let second: i64 = h.count("SELECT MAX(id) FROM turns");
    let m = meta_of(&h, second);
    assert!(m.owner && m.media.is_empty() && m.msg_id.is_none() && m.retry == 0, "{m:?}");
    h.done();
}
