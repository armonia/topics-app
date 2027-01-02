// T6: il tick dei lavori in background. Tutto passa da TurnQueue::bg_tick, la stessa funzione che il servizio chiama ogni
// 30 secondi; Topics è un Probe finto e l'orologio è l'argomento `now`. I giri in più girano per il motore vero della coda
// (un `sh -c`), che può chiamare il binario (`s`) contro lo stesso channels.sqlite. Mai testi veri né nomi di persone.
mod common;
use common::device_in_rome;
use chrono::{TimeZone, Utc};
use jarvis_channels::bg::{self, NewJob};
use jarvis_channels::launch::Probe;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const MIN: i64 = 60_000;
const DAY: i64 = 86_400_000;

/// Le 11:00 di Roma, di giorno: l'ora in cui le righe partono.
fn day() -> i64 {
    device_in_rome(); // gli orari di questo file sono scritti a Roma
    Utc.with_ymd_and_hms(2026, 11, 4, 10, 0, 0).unwrap().timestamp_millis()
}

/// Un'ora UTC di novembre (Roma = UTC+1).
fn utc(h: u32, m: u32) -> i64 {
    Utc.with_ymd_and_hms(2026, 11, 4, h, m, 0).unwrap().timestamp_millis()
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Un Topics finto: ciò che risponde cambia da un tick all'altro, e ogni chiamata è registrata.
struct FakeProbe {
    scripts: Mutex<Result<Value, String>>,
    live: Mutex<Result<Value, String>>,
    /// Ciò che ogni comando ha stampato, per processId (`/api/scripts/<id>/output`).
    output: Mutex<HashMap<String, String>>,
    /// What `/api/scripts/<id>/end` answers, by processId: Topics remembers the end of a row it no longer lists.
    ends: Mutex<HashMap<String, Value>>,
    /// Il file che Topics segue per un comando (`follows`), per processId.
    follows: Mutex<HashMap<String, String>>,
    /// `/api/topics/<id>/messages`: `None` = illeggibili, e il tick non decide niente sugli esiti.
    msgs: Mutex<Option<Value>>,
    /// L'ora dell'ultimo messaggio di un sottoagente (`Probe::agent_last_activity`): `Err` = illeggibile.
    activity: Mutex<Result<Option<i64>, String>>,
    calls: Mutex<Vec<String>>,
}

impl FakeProbe {
    fn new() -> Arc<FakeProbe> {
        Arc::new(FakeProbe { scripts: Mutex::new(Ok(json!({"scripts": []}))), live: Mutex::new(Ok(json!({"rows": []}))), output: Mutex::default(), ends: Mutex::default(), follows: Mutex::default(), msgs: Mutex::default(), activity: Mutex::new(Err("attività non leggibile".into())), calls: Mutex::default() })
    }
    fn set_scripts(&self, v: Vec<Value>) {
        *self.scripts.lock().unwrap() = Ok(json!({ "scripts": v }));
    }
    fn set_live(&self, v: Vec<Value>) {
        *self.live.lock().unwrap() = Ok(json!({ "rows": v }));
    }
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
    fn set_output(&self, id: &str, out: &str) {
        self.output.lock().unwrap().insert(id.into(), out.into());
    }
}

impl Probe for FakeProbe {
    fn topic_for(&self, _: &str) -> Option<String> {
        Some("T1".into())
    }
    fn scripts(&self) -> Result<Value, String> {
        self.calls.lock().unwrap().push("scripts".into());
        self.scripts.lock().unwrap().clone()
    }
    fn live_work(&self, topic: &str) -> Result<Value, String> {
        self.calls.lock().unwrap().push(format!("live-work {topic}"));
        self.live.lock().unwrap().clone()
    }
    fn script_output(&self, id: &str) -> Result<String, String> {
        self.calls.lock().unwrap().push(format!("output {id}"));
        self.output.lock().unwrap().get(id).cloned().ok_or_else(|| "output non leggibile".into())
    }
    fn script_log(&self, id: &str) -> Result<(String, Option<String>), String> {
        let out = self.script_output(id)?;
        Ok((out, self.follows.lock().unwrap().get(id).cloned()))
    }
    fn script_end(&self, id: &str) -> Result<Value, String> {
        self.calls.lock().unwrap().push(format!("end {id}"));
        self.ends.lock().unwrap().get(id).cloned().ok_or_else(|| "Topics: HTTP 404".into())
    }
    fn messages(&self, _topic: &str) -> Result<Value, String> {
        self.msgs.lock().unwrap().clone().ok_or_else(|| "messaggi non leggibili".into())
    }
    fn agent_last_activity(&self, agent: &str) -> Result<Option<i64>, String> {
        self.calls.lock().unwrap().push(format!("activity {agent}"));
        self.activity.lock().unwrap().clone()
    }
}

struct PanicProbe;
impl Probe for PanicProbe {
    fn topic_for(&self, _: &str) -> Option<String> {
        None
    }
    fn scripts(&self) -> Result<Value, String> {
        panic!("Topics ha fatto un disastro")
    }
    fn live_work(&self, _: &str) -> Result<Value, String> {
        panic!("Topics ha fatto un disastro")
    }
}

/// Una riga di /api/scripts coi nomi di campo veri.
fn script(id: &str, status: &str, exit: Option<i64>, stopped: bool) -> Value {
    let mut v = json!({"processId": id, "scriptName": "x", "command": "comando interno", "projectPath": "/x", "status": status, "pid": 1,
        "startedAt": iso(day()), "completedAt": if status == "running" { Value::Null } else { json!(iso(day() + 5 * MIN)) },
        "exitCode": exit, "source": "agent", "topicId": "T1", "ports": []});
    if stopped {
        v["stopped"] = json!(true);
    }
    v
}

fn owner_dm() -> Meta {
    Meta { agent: "main".into(), owner: true, ..Default::default() }
}

/// Il gruppo di un ospite: murato, a invio esplicito, non del proprietario.
fn guest_group() -> Meta {
    Meta { agent: "main".into(), owner: false, walled: true, explicit_send_only: true, ..Default::default() }
}

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    probe: Arc<FakeProbe>,
    dir: PathBuf,
}

impl Harness {
    /// `engine` è il corpo dello script del motore per ogni giro in più (`$BIN` è il binario).
    fn new(name: &str, engine: &str) -> Harness {
    device_in_rome(); // gli orari di questo file sono scritti a Roma
        let dir = std::env::temp_dir().join(format!("jc-tick-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let script = format!(
            "export JARVIS_CHANNELS_HOME='{d}' BIN='{b}'; n=$(ls '{d}'/call.* 2>/dev/null | wc -l | tr -d ' '); cat > '{d}'/call.$n; {engine}",
            d = dir.display(),
            b = BIN
        );
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 };
        let queue = TurnQueue::new(db.clone(), outbox, cfg, Rules::default());
        let probe = FakeProbe::new();
        queue.set_probe(probe.clone());
        Harness { db, queue, probe, dir }
    }

    /// Un turno già chiuso di quella chat, come lo lascia la coda.
    fn turn(&self, chat: &str, chat_type: &str, meta: &Meta) -> i64 {
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'whatsapp', ?2, NULL, ?3, '', 'done', ?4, ?5)",
            (format!("whatsapp:{chat}"), chat, chat_type, store::now_ms(), serde_json::to_string(meta).unwrap()),
        )
        .unwrap();
        c.last_insert_rowid()
    }

    /// Registra un lavoro partito a `started`, di un turno nuovo di quella chat.
    #[allow(clippy::too_many_arguments)]
    fn job(&self, chat: &str, chat_type: &str, meta: &Meta, kind: &str, reference: &str, label: &str, started: i64) -> i64 {
        let turn_id = self.turn(chat, chat_type, meta);
        bg::register(
            &self.db,
            &NewJob {
                turn_id,
                key: &format!("whatsapp:{chat}"),
                channel: "whatsapp",
                chat,
                thread: Some("th1"),
                chat_type,
                topic_id: "T1",
                kind,
                reference,
                label,
                eta_min: None,
                meta: &serde_json::to_string(meta).unwrap(),
                wakes: true,
                started,
            },
        )
        .unwrap()
    }

    fn owner_job(&self, reference: &str, label: &str, started: i64) -> i64 {
        self.job("1", "dm", &owner_dm(), "command", reference, label, started)
    }

    async fn tick(&self, now: i64) {
        self.queue.bg_tick(now).await;
        self.queue.idle().await;
    }

    /// Le righe del tick in coda: (origine, chat, thread, testo). Senza la risposta dell'agente al giro del lavoro appeso
    /// (`bg:<id>:appeso:<giro>`): è un suo messaggio, non una riga del tick.
    fn lines(&self) -> Vec<(String, String, Option<String>, String)> {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT origin, chat, thread, text FROM outbox WHERE origin LIKE 'bg:%' AND origin NOT LIKE 'bg:%:appeso:%' ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect()
    }

    fn texts(&self) -> Vec<String> {
        self.lines().into_iter().map(|l| l.3).collect()
    }

    fn all_outbox_text(&self) -> String {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT origin || ' ' || text FROM outbox").unwrap();
        q.query_map([], |r| r.get::<_, String>(0)).unwrap().map(Result::unwrap).collect::<Vec<_>>().join("\n")
    }

    fn state(&self, id: i64) -> (String, i64) {
        self.db.lock().unwrap().query_row("SELECT state, notified FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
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

    fn logged(&self, what: &str) -> i64 {
        self.db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = ?1", [what], |r| r.get(0)).unwrap()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Regola 1: 15, 45 e 90 come sempre; poi, se Topics vede il lavoro vivo, una riga ogni 60 minuti col passo nuovo.
#[tokio::test]
async fn a_running_job_in_the_owner_chat_reports_at_start_15_45_90_and_then_every_hour_with_the_new_step() {
    let h = Harness::new("marks", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET eta_min = 40 WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + MIN).await;
    assert_eq!(h.texts(), ["⏳ build sito: partito, ti scrivo a 15 minuti e alla fine"]);
    h.tick(day() + 14 * MIN).await;
    assert_eq!(h.texts().len(), 1, "prima dei 15 minuti niente");
    h.tick(day() + 15 * MIN).await;
    h.tick(day() + 20 * MIN).await;
    h.tick(day() + 45 * MIN).await;
    h.tick(day() + 90 * MIN).await;
    for (m, step) in [(120, "fase A"), (150, "fase A"), (180, "fase B"), (210, "fase B"), (240, "fase C"), (270, "fase D")] {
        h.probe.set_output("p1", &format!("⏳ {step}\n"));
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(
        h.texts(),
        [
            "⏳ build sito: partito, ti scrivo a 15 minuti e alla fine",
            "⏳ build sito: in corso da 15 min, manca circa 25 min",
            "⏳ build sito: in corso da 45 min, oltre la stima di 40 min",
            // past the estimate the line says it once, then what the job is still doing (18/12)
            "⏳ build sito: in corso da 90 min, oltre la stima",
            "⏳ build sito: in corso da 2 h 30 min, oltre la stima, sta ancora facendo: fase A",
            "⏳ build sito: in corso da 3 h 30 min, oltre la stima, sta ancora facendo: fase B",
            "⏳ build sito: in corso da 4 h 30 min, oltre la stima, sta ancora facendo: fase D",
        ],
        "dopo il 90 una riga ogni ora col passo nuovo, niente in mezzo"
    );
    // ogni riga va nella chat e nel thread del turno che ha lanciato il lavoro
    assert!(h.lines().iter().all(|l| l.1 == "1" && l.2.as_deref() == Some("th1")), "{:?}", h.lines());
    assert_eq!(
        h.lines().iter().map(|l| l.0.clone()).collect::<Vec<_>>(),
        [format!("bg:{id}:start"), format!("bg:{id}:15"), format!("bg:{id}:45"), format!("bg:{id}:90"), format!("bg:{id}:150"), format!("bg:{id}:210"), format!("bg:{id}:270")]
    );
    h.done();
}

/// 08/11, lavoro 53: tre righe «ancora in corso, N min» senza contenuto e poi niente per ore. Ora a 150 e a 210 la riga
/// porta l'ultimo passo vero del lavoro (la riga «⏳ …» più recente di ciò che ha stampato), ripulito e senza segreti.
#[tokio::test]
async fn a_long_job_reports_its_last_real_step_every_hour_and_says_when_nothing_moved() {
    let h = Harness::new("step", "printf mai");
    // partito alle 18:55 di Roma, come il lavoro 53
    let id = h.owner_job("p1", "consistenza", utc(17, 55));
    h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'start'), (?1, '15'), (?1, '45'), (?1, '90')", [id]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output(
        "p1",
        "⏳ Consistenza: parto\n⏳ \u{1b}[32m20:41 Fase A: cancelli statici verdi\u{1b}[0m, commit\nUn paragrafo di **riepilogo** in mezzo.\n\n",
    );
    h.tick(utc(20, 25)).await; // 21:25, 150 minuti
    assert_eq!(h.texts(), ["⏳ consistenza: in corso da 2 h 30 min, stima non data. Fase A: cancelli statici verdi, commit (alle 20:41)"]);
    // alle 22:25 è notte: niente. La mattina dopo il passo è lo stesso, e lo dice invece di ripeterlo
    h.tick(utc(21, 25)).await;
    assert_eq!(h.texts().len(), 1, "di notte muto: {:?}", h.texts());
    h.tick(utc(7, 1) + DAY).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ consistenza: fermo sullo stesso passo da 10 h 36 min, in corso da 13 h 6 min, stima non data (ultimo passo delle 20:41)");
    // la cadenza conta dall'ultima riga partita (le 8:01), non dalla partenza: alle 8:25 niente, il mark 810 non esiste
    h.tick(utc(7, 25) + DAY).await;
    assert_eq!(h.texts().len(), 2, "due righe in mezz'ora la mattina: {:?}", h.texts());
    // un passo nuovo si dice, con una sola riga per mark
    h.probe.set_output("p1", &format!("⏳ 21:21 Fase B consegnata\nfatto token=abc123def456 con Bearer sk-{}\n", "ant-api03-aaaaaaaaaaaaaaaa"));
    h.tick(utc(8, 5) + DAY).await;
    h.tick(utc(8, 6) + DAY).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ consistenza: in corso da 14 h 10 min, stima non data. Fase B consegnata (alle 21:21)");
    assert_eq!(h.texts().len(), 3, "{:?}", h.texts());
    assert_eq!(h.state(id).0, "running", "visto vivo da Topics dopo 14 ore: non è perso");
    h.done();
}

/// L'ultimo passo da un output qualsiasi: escape, ritorni carrello, segreti, righe lunghe, niente di leggibile.
#[test]
fn the_last_step_is_clean_short_and_without_secrets() {
    use jarvis_channels::tick::last_step;
    assert_eq!(last_step("scarico\r 10%\r 55%\n").as_deref(), Some("55%"));
    assert_eq!(last_step("\u{1b}]0;titolo\u{7}\u{1b}[1mcompilo\u{1b}[0m il sito\n").as_deref(), Some("compilo il sito"));
    assert_eq!(last_step("ok\npassword: hunter2 e API_KEY=xyz e ghp_abcdefghijklmnop1234\n").as_deref(), Some("password: […] e API_KEY=[…] e […]"));
    assert_eq!(last_step("---\n\n```\n"), None);
    assert_eq!(last_step(""), None);
    let long = "x".repeat(400);
    assert_eq!(last_step(&long).unwrap().chars().count(), 160);
    // i segreti nelle forme che si vedono davvero in un output, ognuno sulla riga scelta come passo
    let jwt = concat!("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U");
    for (line, hidden) in [
        (format!("Authorization: Bearer {jwt}"), "eyJ"),
        ("scarico https://x.example/f?access_token=abcd1234efgh5678 ora".into(), "abcd1234"),
        (r#"risposta {"token": "abcd1234efgh"}"#.into(), "abcd1234"),
        ("login --password hunter2 fatto".into(), "hunter2"),
        (format!("ho il token {jwt}"), "eyJ"),
        ("postgres://admin:s3greta@db.example.com:5432/app pronto".into(), "s3greta"),
        ("chiamo con --token abc123 e Bearer qwertyuiop123".into(), "abc123"),
    ] {
        let step = last_step(&format!("{line}\n")).unwrap();
        assert!(!step.contains(hidden), "{line} → {step}");
        assert!(step.contains("[…]"), "{line} → {step}");
    }
    assert!(!last_step("chiamo con --token abc123 e Bearer qwertyuiop123\n").unwrap().contains("qwertyuiop"));
    // le parole comuni restano: «tokens: 12000» è un conteggio, non un segreto
    assert_eq!(last_step("usati tokens: 12000, monkey: sì\n").as_deref(), Some("usati tokens: 12000, monkey: sì"));
}

/// 08/11, lavoro 53: vale la riga «⏳» più in basso, non quella con l'ora più recente. Topics segue il file per offset e
/// aggiunge in coda ciò che arriva: più in basso = più nuovo. Il buffer vero di Topics alle 23:41: dopo «⏳ 23:05 Revisione
/// visiva…» c'era «⏳ Cancelli ancora in corso…», più nuova, e la regola dell'ora la scavalcava.
#[test]
fn the_last_step_is_the_lowest_hourglass_line_not_the_latest_clock() {
    use jarvis_channels::tick::last_step;
    let out = "⏳ Consistenza Delta: parto\n⏳ 21:21 Fase B consegnata (4 tracce)\n⏳ 23:05 Revisione visiva: 33 difetti confermati su 34\nRiepilogo dell'agente in mezzo\n⏳ Cancelli ancora in corso sul Mac carico, aspetto\n\n";
    assert_eq!(last_step(out).as_deref(), Some("Cancelli ancora in corso sul Mac carico, aspetto"));
    assert_eq!(last_step("⏳ uno\n⏳ due\naltro\n").as_deref(), Some("due"));
    assert_eq!(last_step("uno\ndue\n").as_deref(), Some("due"));
    // tagliato a una parola intera, mai a metà
    let long = format!("⏳ {}\n", "Ricontrollo dei difetti e poi catture ".repeat(8));
    let step = last_step(&long).unwrap();
    assert!(step.ends_with("catture…") || step.ends_with("dei…") || step.ends_with("difetti…") || step.ends_with("poi…") || step.ends_with("Ricontrollo…") || step.ends_with("e…"), "{step}");
    assert!(step.chars().count() <= 160);
}

/// Il passo di un agente da live-work: uno strumento non è un passo, del testo incollato vale l'ultima frase intera. Per
/// un agente CLI live-work dà solo lo strumento (`toolLine`), mai un testo.
#[test]
fn an_agent_step_is_its_last_whole_sentence_never_a_tool() {
    use jarvis_channels::tick::agent_step;
    for tool in ["Bash: npm test", "mcp__topics__run_command: build", "mcp__topics__run_command", "TodoWrite", "ToolSearch: select:Read,Edit", "Monitor: until test -f x", "BashOutput: bash_3", "AskUserQuestion: quale strada?", "KillShell: bash_1"] {
        assert_eq!(agent_step(tool, "topics"), None, "{tool}");
    }
    assert_eq!(agent_step("Leggo il piano e i test", "cli"), None, "un agente CLI non ha passi in live-work");
    // la riga di live-work: frasi incollate senza spazio, tagliata a 199 caratteri
    let p = "Ora il backup prima di toccare il DB. Guardo la barra e preparo il branch di sicurezza.Build verde sul PC. Sistemo il formato dei due test e porto il bran…";
    assert_eq!(agent_step(p, "topics").as_deref(), Some("Build verde sul PC."));
    assert_eq!(agent_step("Leggo il piano e i test", "topics").as_deref(), Some("Leggo il piano e i test"));
    assert_eq!(agent_step("Nota: il piano regge", "topics").as_deref(), Some("Nota: il piano regge"));
    assert_eq!(agent_step("", "topics"), None);
}

/// 22/11: «⏳ Zeno fase 1: in corso da 10 h 41 min. Non chiuderla: aspetta…» ogni ora, e il proprietario chiedeva
/// «quanto manca». La riga dice quanto manca (la stima detta dall'agente vale come quella data al via), «stima non data» se
/// non c'è, e come passo l'ultima frase che dice qualcosa, non le righe di chiusura del resoconto.
#[tokio::test]
async fn the_progress_line_says_how_much_is_left() {
    let h = Harness::new("eta-agent", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    let live = |p: &str| h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "preview": p, "startedAt": iso(day())})]);
    live("L'ultimo commit è di 14 minuti fa. Non chiuderla: aspetta i test.");
    h.tick(day() + 16 * MIN).await;
    live("Test verdi, restano le catture: circa 40 min. Non chiuderla: aspetta le catture.");
    h.tick(day() + 46 * MIN).await;
    h.tick(day() + 91 * MIN).await;
    let t = h.texts();
    assert_eq!(t[..2], ["⏳ ricerca: in corso da 16 min, stima non data. L'ultimo commit è di 14 minuti fa.", "⏳ ricerca: in corso da 46 min, manca circa 40 min. Test verdi, restano le catture: circa 40 min."], "{t:?}");
    assert!(t[2].starts_with("⏳ ricerca: in corso da 91 min, oltre la stima di 86 min; nessun passo nuovo"), "{t:?}");
    h.done();
}

/// Un agente porta come passo ciò che live-work dice di lui (`preview`); mentre usa uno strumento, la riga coi minuti.
#[tokio::test]
async fn an_agent_reports_what_live_work_says_it_is_doing() {
    let h = Harness::new("agent-step", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "preview": "Leggo il piano e i test.", "startedAt": iso(day())})]);
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.texts(), ["⏳ ricerca: in corso da 16 min, stima non data. Leggo il piano e i test."]);
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "preview": "Bash: npm test", "startedAt": iso(day())})]);
    h.tick(day() + 46 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ ricerca: in corso da 46 min, stima non data");
    h.done();
}

/// A 150 e a 210 minuti, di giorno, la riga porta l'ultimo passo di quel momento.
#[tokio::test]
async fn at_150_and_210_minutes_the_line_carries_the_last_step_of_that_moment() {
    let h = Harness::new("step-150-210", "printf mai");
    let id = h.owner_job("p1", "build sito", utc(7, 0)); // 08:00 di Roma
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ 08:10 scarico le pagine\n");
    for m in [15, 45, 90] {
        h.tick(utc(7, 0) + m * MIN).await;
    }
    h.probe.set_output("p1", "⏳ 08:10 scarico le pagine\n⏳ 10:20 controllo i collegamenti\n");
    h.tick(utc(7, 0) + 120 * MIN).await;
    h.tick(utc(7, 0) + 150 * MIN).await;
    h.probe.set_output("p1", "⏳ 08:10 scarico le pagine\n⏳ 10:20 controllo i collegamenti\n⏳ 11:15 carico le immagini\n");
    h.tick(utc(7, 0) + 180 * MIN).await;
    h.tick(utc(7, 0) + 210 * MIN).await;
    assert_eq!(h.texts()[0], "⏳ build sito: in corso da 15 min, stima non data. Scarico le pagine (alle 08:10)");
    assert_eq!(h.texts()[2], "⏳ build sito: in corso da 90 min, stima non data; nessun passo nuovo dalle 08:10");
    assert_eq!(
        h.texts()[3..],
        [
            "⏳ build sito: in corso da 2 h 30 min, stima non data. Controllo i collegamenti (alle 10:20)",
            "⏳ build sito: in corso da 3 h 30 min, stima non data. Carico le immagini (alle 11:15)",
        ]
    );
    assert_eq!(h.lines().iter().map(|l| l.0.clone()).collect::<Vec<_>>()[3..], [format!("bg:{id}:150"), format!("bg:{id}:210")]);
    h.done();
}

/// Un passo in inglese non fa sparire la riga: il filtro d'uscita annulla come «narrazione inglese» una riga senza parole
/// italiane, e la nota del mark si scriveva lo stesso.
#[tokio::test]
async fn an_english_step_does_not_cancel_the_line() {
    let h = Harness::new("step-en", "printf mai");
    h.owner_job("p1", "build", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "Fetching the latest changes for this repo\n");
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.texts(), ["⏳ build: in corso da 16 min, stima non data. Fetching the latest changes for this repo"]);
    assert_eq!(h.logged("annullato:narrazione_inglese"), 0);
    h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "preview": "Now let me check the tests", "startedAt": iso(day())})]);
    h.tick(day() + 17 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ ricerca: in corso da 17 min, stima non data. Now let me check the tests");
    h.done();
}

/// Un nome registrato prima dell'08/11, tagliato a 60 caratteri con lo spazio in coda (il lavoro 53), si legge senza.
#[tokio::test]
async fn a_label_with_a_trailing_space_reads_clean() {
    let h = Harness::new("label-space", "printf mai");
    let id = h.owner_job("p1", "build", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET label = 'Delta: filtri ' WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.texts(), ["⏳ Delta: filtri: in corso da 16 min, stima non data"]);
    h.done();
}

/// Regola 1 e 2: nessun caso speciale per i server. Il server di ACE Step (comando con una porta aperta, che live-work dice
/// `listen`) e un agente in attesa sono lavori che Topics vede vivi: righe diradate come per ogni lavoro dal passo fermo,
/// mai chiusi in silenzio né dati per persi alla sesta ora. L'agente fermo sullo stesso passo da due ore si chiude
/// (`tick::close_stale`) e chi l'aveva lanciato riceve il giro per riprenderlo. Un processo staccato, che Topics non vede, resta senza righe
/// dopo il 90 e al tetto si dà per perso.
#[tokio::test]
async fn a_server_and_a_waiting_agent_are_ordinary_live_work_and_a_detached_process_is_capped() {
    let h = Harness::new("quiet-kinds", "printf mai");
    let server = h.owner_job("p1", "server musica", day());
    let agent = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    let pid = h.job("1", "dm", &owner_dm(), "pid", &std::process::id().to_string(), "app aperta", day());
    let mut serving = script("p1", "running", None, false);
    serving["ports"] = json!([5321]);
    h.probe.set_scripts(vec![serving]);
    h.probe.set_output("p1", "INFO: 127.0.0.1:5321 - \"GET /v1/audio HTTP/1.1\" 200 OK\n");
    h.probe.set_live(vec![
        json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "waiting", "preview": "Leggo il piano.", "startedAt": iso(day())}),
        json!({"kind": "command", "id": "p1", "name": "server musica", "listen": [{"port": 5321}], "startedAt": iso(day())}),
    ]);
    // l'agente non scrive più nella sua chat dalla partenza
    *h.probe.activity.lock().unwrap() = Ok(Some(day()));
    // fino alle 21:45 di Roma: le sette ore passano e di giorno le righe partono
    for m in (15..=645).step_by(15) {
        h.tick(day() + m * MIN).await;
    }
    let of = |id: i64| h.lines().iter().filter(|l| l.0.starts_with(&format!("bg:{id}:"))).map(|l| l.0.rsplit(':').next().unwrap().to_string()).collect::<Vec<_>>();
    // 90, poi 60, 120 e 240 minuti dall'avviso prima: 150, 270, 510
    assert_eq!(of(server), ["15", "45", "90", "150", "270", "510"], "{:?}", h.texts());
    // l'agente vivo ma fermo sullo stesso passo da due ore si chiude (cura del 19/11, soglia a due ore dal 23/11), mai
    // «perso»: chi l'ha lanciato riceve il giro per riprenderlo (la prova sta in tests/wake.rs). Righe: solo gli avvisi
    // fino al 90, mai una ✅
    // one message per chat (18/12): the agent's lines ride in the server's message of the same round
    assert!(of(agent).is_empty(), "{:?}", h.lines());
    assert_eq!(h.texts().iter().filter(|t| t.contains("\n⏳ ricerca: in corso da ")).count(), 4, "{:?}", h.texts());
    assert!(!h.texts().iter().any(|t| t.starts_with("✅ ricerca")), "{:?}", h.texts());
    assert_eq!(h.state(server).0, "running", "visto vivo = mai chiuso né perso");
    assert_eq!(h.state(agent).0, "ended", "un agente fermo da due ore si chiude; il giro al padre lo consegna il tick degli esiti (tests/wake.rs)");
    assert!(h.db.lock().unwrap().query_row("SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark = 'fermo'", [agent], |_| Ok(())).is_ok());
    assert!(!h.texts().iter().any(|t| t.contains("«server musica» si era perso") || t.contains("«ricerca» si era perso")), "{:?}", h.texts());
    assert_eq!(h.db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_notes WHERE mark = 'server'", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    // il processo staccato non lo vede Topics: niente righe dopo il 90, al tetto perso
    // its 15, 45 and 90 ride in the server's message of the same round, as the agent's
    assert_eq!(of(pid), ["perso_detto"], "{:?}", h.texts());
    assert_eq!(h.texts().iter().filter(|t| t.contains("\n⏳ app aperta: in corso da ")).count(), 3, "{:?}", h.texts());
    h.done();
}

/// Dopo la sesta ora una lettura in cui Topics non elenca il lavoro (si è riavviato) non lo dà per perso: prima il tetto
/// scattava subito, saltando la regola delle tre letture, e il lavoro restava perso anche quando tornava in elenco.
#[tokio::test]
async fn one_missing_read_after_six_hours_does_not_lose_a_live_job() {
    let h = Harness::new("cap-one-read", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    let agent = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    let live = json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "startedAt": iso(day())});
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_live(vec![live.clone()]);
    h.tick(day() + 400 * MIN).await;
    h.probe.set_scripts(vec![]);
    h.probe.set_live(vec![]);
    h.tick(day() + 401 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    assert_eq!(h.state(agent).0, "running");
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_live(vec![live]);
    h.tick(day() + 402 * MIN).await;
    h.probe.set_scripts(vec![script("p1", "done", Some(0), false)]);
    h.tick(day() + 403 * MIN).await;
    assert_eq!(h.state(id).0, "ended", "finito bene, non perso");
    assert_eq!(h.state(agent).0, "running");
    assert!(!h.texts().iter().any(|t| t.contains("non ne ho più notizie")), "{:?}", h.texts());
    h.done();
}

#[tokio::test]
async fn the_same_tick_twice_adds_no_lines() {
    let h = Harness::new("twice", "printf mai");
    h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.lines().len(), 1);
    h.tick(day() + 16 * MIN).await;
    h.tick(day() + 17 * MIN).await;
    assert_eq!(h.lines().len(), 1, "stessa riga due volte = un guasto della dedup");
    h.done();
}

#[tokio::test]
async fn after_a_restart_or_a_gap_only_the_highest_due_mark_goes_out() {
    let h = Harness::new("gap", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 100 * MIN).await;
    assert_eq!(h.texts(), ["⏳ build sito: in corso da 100 min, stima non data"], "né il 15 né il 45 arretrati");
    h.tick(day() + 101 * MIN).await;
    assert_eq!(h.lines().len(), 1, "i mark saltati non tornano");
    let marks: i64 = h.db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_notes WHERE job_id = ?1", [id], |r| r.get(0)).unwrap();
    // 15, 45, 90 e il minuto in cui il 90 è partito davvero (100): la cadenza conta da lì
    assert_eq!(marks, 4);
    h.done();
}

#[tokio::test]
async fn the_start_line_is_skipped_when_the_turn_already_wrote_in_that_chat() {
    let h = Harness::new("wrote", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    let turn: i64 = h.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    // l'agente ha già scritto «lancio il build» con jc s: la partenza sarebbe un doppione
    h.db.lock().unwrap().execute("INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created) VALUES ('whatsapp', '1', 'th1', 'lancio', ?1, 'sent', 0, 0)", [format!("invio:{turn}")]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + MIN).await;
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    // e non arriva più, nemmeno ai tick dopo
    h.tick(day() + 2 * MIN).await;
    assert!(h.lines().is_empty());
    // un testo scritto in un'altra chat non conta
    let other = Harness::new("wrote-other", "printf mai");
    let id = other.owner_job("p1", "build sito", day());
    let turn: i64 = other.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    other.db.lock().unwrap().execute("INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created) VALUES ('whatsapp', '999', NULL, 'altrove', ?1, 'sent', 0, 0)", [format!("invio:{turn}")]).unwrap();
    other.probe.set_scripts(vec![script("p1", "running", None, false)]);
    other.tick(day() + MIN).await;
    assert_eq!(other.lines().len(), 1);
    other.done();
    h.done();
}

#[tokio::test]
async fn a_failed_command_says_the_exit_code_once_and_a_dead_one_says_interrupted() {
    let h = Harness::new("fail", "printf mai");
    let a = h.owner_job("p-err", "deploy", day());
    let b = h.owner_job("p-dead", "migrazione", day());
    h.probe.set_scripts(vec![script("p-err", "error", Some(3), false), script("p-dead", "error", Some(-1), false)]);
    h.tick(day() + 2 * MIN).await;
    let mut texts = h.texts();
    texts.sort();
    assert_eq!(texts, ["❌ deploy: fallito (codice 3)", "❌ migrazione: interrotto"]);
    h.tick(day() + 3 * MIN).await;
    h.tick(day() + 60 * MIN).await;
    assert_eq!(h.lines().len(), 2, "il guasto si dice una volta");
    assert_eq!(h.state(a), ("failed".into(), 2));
    assert_eq!(h.state(b), ("failed".into(), 2));
    h.done();
}

#[tokio::test]
async fn a_command_stopped_by_a_person_closes_quietly() {
    let h = Harness::new("stopped", "printf mai");
    let id = h.owner_job("p1", "deploy", day());
    // l'owner ha già avuto la partenza; poi preme Stop: Topics lo segna error con stopped e non lo risveglia
    h.probe.set_scripts(vec![script("p1", "error", Some(-1), true)]);
    h.tick(day() + 20 * MIN).await;
    assert_eq!(h.state(id).0, "closed");
    assert!(h.lines().is_empty(), "{:?}", h.lines());
    h.done();
}

#[tokio::test]
async fn a_finished_command_changes_state_and_the_report_is_left_to_the_wake() {
    let h = Harness::new("ended", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![script("p1", "done", Some(0), false)]);
    h.tick(day() + 20 * MIN).await;
    assert_eq!(h.state(id).0, "ended");
    assert!(h.lines().is_empty(), "l'esito lo porta il risveglio, non un template: {:?}", h.lines());
    h.done();
}

#[tokio::test]
async fn at_night_progress_waits_and_at_eight_only_the_highest_mark_goes() {
    let h = Harness::new("night", "printf mai");
    // partito alle 03:00 di Roma
    h.owner_job("p1", "build sito", utc(2, 0));
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(utc(2, 20)).await; // 03:20
    h.tick(utc(5, 0)).await; // 06:00
    assert!(h.lines().is_empty(), "di notte niente avanzamento né partenza: {:?}", h.lines());
    h.tick(utc(7, 1)).await; // 08:01
    assert_eq!(h.texts(), ["⏳ build sito: in corso da 5 h 1 min, stima non data"]);
    h.tick(utc(7, 2)).await;
    assert_eq!(h.lines().len(), 1);
    h.done();
}

#[tokio::test]
async fn a_start_line_postponed_by_the_night_is_dropped() {
    let h = Harness::new("night-start", "printf mai");
    h.owner_job("p1", "build sito", utc(21, 50)); // 22:50
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(utc(21, 55)).await;
    h.tick(utc(23, 0)).await; // 00:00
    assert!(h.lines().is_empty());
    h.tick(utc(7, 1) + DAY).await; // 08:01: 9 ore dopo, il lavoro è ancora in corso: un avviso, non una partenza fuori tempo
    assert!(h.texts().iter().all(|t| !t.contains("partito")), "{:?}", h.texts());
    h.done();
}

#[tokio::test]
async fn a_failure_at_night_goes_at_once_in_the_owner_private_chat_and_in_a_group_waits_for_eight() {
    let h = Harness::new("night-fail", "printf mai");
    h.job("1", "dm", &owner_dm(), "command", "p-dm", "deploy", utc(21, 0));
    h.job("77", "group", &owner_dm(), "command", "p-gr", "migrazione", utc(21, 0));
    h.probe.set_scripts(vec![script("p-dm", "error", Some(2), false), script("p-gr", "error", Some(2), false)]);
    h.tick(utc(22, 30)).await; // 23:30
    assert_eq!(h.texts(), ["❌ deploy: fallito (codice 2)"], "nel privato subito, nel gruppo no");
    h.tick(utc(3, 0) + DAY).await; // notte fonda
    assert_eq!(h.lines().len(), 1);
    h.tick(utc(7, 1) + DAY).await; // 08:01
    let mut texts = h.texts();
    texts.sort();
    assert_eq!(texts, ["❌ deploy: fallito (codice 2)", "❌ migrazione: fallito (codice 2)"]);
    h.done();
}

/// 08/11, lavoro 53: vivo dopo sei ore, Topics lo dà in corso. Il tetto lo dava «non ne ho più notizie»: ora resta in
/// corso e continua con gli avvisi, un'ora dopo l'ultimo se il passo è nuovo.
#[tokio::test]
async fn a_job_topics_sees_running_past_six_hours_is_not_lost() {
    let h = Harness::new("cap-alive", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ fase uno\n");
    h.tick(day() + 359 * MIN).await;
    h.tick(day() + 360 * MIN).await;
    h.probe.set_output("p1", "⏳ fase due\n");
    h.tick(day() + 420 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0));
    assert!(!h.texts().iter().any(|t| t.contains("non ne ho più notizie")), "{:?}", h.texts());
    assert_eq!(h.texts().last().unwrap(), "⏳ build sito: in corso da 7 h, stima non data. Fase due", "oltre le sei ore gli avvisi continuano, un'ora dopo l'ultimo");
    h.done();
}

/// Il tetto resta per ciò che nessuno può dire vivo: un comando che Topics non elenca più (il pid risponde ancora, e
/// l'assenza da sola non basta a darlo per perso) dopo sei ore si dà per perso, con una riga, e poi non costa più niente.
#[tokio::test]
async fn after_six_hours_a_job_nobody_sees_is_given_up_with_one_line_and_then_ignored() {
    let h = Harness::new("cap", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET pid = ?2 WHERE id = ?1", (id, i64::from(std::process::id()))).unwrap();
    h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) SELECT ?1, value FROM json_each('[\"start\",\"15\",\"45\",\"90\",\"150\",\"210\",\"270\",\"330\"]')", [id]).unwrap();
    h.probe.set_scripts(vec![]);
    for m in 355..=359 {
        h.tick(day() + m * MIN).await;
    }
    assert!(h.lines().is_empty(), "{:?}", h.texts());
    assert_eq!(h.state(id).0, "running", "il pid risponde: non ancora perso");
    h.tick(day() + 360 * MIN).await;
    assert_eq!(h.texts(), ["⚠️ «build sito» si era perso dalle 17:00: non sono riuscito a rilanciarlo."]);
    assert_eq!(h.state(id), ("lost".into(), 2));
    h.tick(day() + 361 * MIN).await;
    assert_eq!(h.lines().len(), 1);
    // un lavoro a mano (nessuno lo legge) dopo sei ore è perso come prima
    let manual = h.job("1", "dm", &owner_dm(), "manual", "m1", "a mano", day());
    h.tick(day() + 360 * MIN).await;
    assert_eq!(h.state(manual).0, "lost");
    // per mezz'ora il perso si rilegge (può tornare in elenco), poi non costa più niente
    h.tick(day() + 391 * MIN).await;
    let reads = h.probe.calls().len();
    h.tick(day() + 392 * MIN).await;
    assert_eq!(h.probe.calls().len(), reads, "perso = chiuso, nessun costo dopo");
    h.done();
}

#[tokio::test]
async fn a_command_that_vanished_from_topics_for_minutes_is_lost() {
    let h = Harness::new("gone", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![script("altro", "running", None, false)]);
    // tre letture di fila e tre minuti dalla prima: prima di allora il lavoro è ancora in corso
    h.tick(day() + 20 * MIN).await;
    h.tick(day() + 21 * MIN).await;
    h.tick(day() + 22 * MIN).await;
    assert_eq!(h.state(id).0, "running", "tre minuti non sono ancora passati: {:?}", h.texts());
    assert!(!h.texts().iter().any(|t| t.contains("non ne ho più notizie")), "{:?}", h.texts());
    h.tick(day() + 23 * MIN).await;
    assert_eq!(h.state(id).0, "lost");
    assert!(h.texts().contains(&"⚠️ «build sito» si era perso dalle 11:23: non sono riuscito a rilanciarlo.".to_string()), "{:?}", h.texts());
    h.done();
}

/// 08/11, lavoro 8: una sola lettura di /api/scripts senza il comando lo dichiarava perso, e il processo viveva.
#[tokio::test]
async fn one_read_without_the_command_does_not_lose_it() {
    let h = Harness::new("gone-once", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 20 * MIN).await;
    h.probe.set_scripts(vec![script("altro", "running", None, false)]);
    h.tick(day() + 21 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0));
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 22 * MIN).await;
    // la lettura che lo ritrova azzera il conto: altre due mancanti di fila non bastano
    h.probe.set_scripts(vec![]);
    h.tick(day() + 23 * MIN).await;
    h.tick(day() + 30 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0), "{:?}", h.texts());
    assert!(!h.texts().iter().any(|t| t.contains("non ne ho più notizie")), "{:?}", h.texts());
    h.done();
}

/// Un processo che vive non è perso, qualunque cosa dica l'elenco: il pid visto una volta si conserva.
#[tokio::test]
async fn a_command_missing_from_topics_whose_pid_is_alive_is_not_lost_and_a_dead_pid_is() {
    let h = Harness::new("gone-pid", "printf mai");
    let alive = h.owner_job("p-alive", "copia dei siti", day());
    let dead = h.owner_job("p-dead", "migrazione", day());
    let gone_pid = {
        let mut c = std::process::Command::new("true").spawn().unwrap();
        c.wait().unwrap();
        c.id()
    };
    let mut a = script("p-alive", "running", None, false);
    a["pid"] = json!(std::process::id());
    let mut d = script("p-dead", "running", None, false);
    d["pid"] = json!(gone_pid);
    h.probe.set_scripts(vec![a, d]);
    h.tick(day() + 10 * MIN).await;
    let pid: Option<i64> = h.db.lock().unwrap().query_row("SELECT pid FROM bg_jobs WHERE id = ?1", [alive], |r| r.get(0)).unwrap();
    assert_eq!(pid, Some(i64::from(std::process::id())), "il pid visto si conserva");
    // da qui Topics non li elenca più
    h.probe.set_scripts(vec![]);
    for m in 11..=40 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(alive).0, "running", "il processo è vivo: {:?}", h.texts());
    assert_eq!(h.state(dead).0, "lost");
    assert_eq!(h.texts().iter().filter(|t| t.contains("si era perso")).count(), 1, "{:?}", h.texts());
    assert!(h.texts().iter().any(|t| t.contains("«migrazione» si era perso")));
    h.done();
}

/// Un comando che apre una porta, o il cui figlio ascolta, non è un server da non seguire: se già lo seguiamo, resta in corso.
#[tokio::test]
async fn a_followed_command_that_starts_listening_is_still_running() {
    let h = Harness::new("listening", "printf mai");
    let id = h.owner_job("p1", "claude con un server", day());
    let mut with_ports = script("p1", "running", None, false);
    with_ports["ports"] = json!([5173]);
    h.probe.set_scripts(vec![with_ports]);
    for m in 20..=30 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "running", "{:?}", h.texts());
    // lo stesso per l'elenco `listen` di live-work, che si legge quando la chat ha anche degli agenti
    let h2 = Harness::new("listening-live", "printf mai");
    let id2 = h2.owner_job("p1", "claude con un server", day());
    h2.job("1", "dm", &owner_dm(), "agent", "ag1", "un agente", day());
    h2.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h2.probe.set_live(vec![json!({"id": "p1", "kind": "command", "listen": [{"port": 3000}]}), json!({"id": "ag1", "kind": "agent", "name": "x", "state": "running", "startedAt": iso(day())})]);
    for m in 20..=30 {
        h2.tick(day() + m * MIN).await;
    }
    assert_eq!(h2.state(id2).0, "running", "{:?}", h2.texts());
    // e finisce davvero: lo si vede anche da lì
    let mut gone = script("p1", "error", Some(1), false);
    gone["ports"] = json!([5173]);
    h.probe.set_scripts(vec![gone]);
    h.tick(day() + 31 * MIN).await;
    assert_eq!(h.state(id), ("failed".into(), 2));
    h2.done();
    h.done();
}

/// Un lavoro dato per perso che Topics elenca ancora in corso torna in corso, senza una riga; oltre il tetto no.
#[tokio::test]
async fn a_lost_command_that_shows_up_running_again_returns_to_running_quietly() {
    let h = Harness::new("revive", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![]);
    for m in 20..=24 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "lost");
    let said = h.texts().len();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 30 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0));
    assert_eq!(h.texts().len(), said, "tornare in corso non fa rumore: {:?}", h.texts());
    // poi finisce: il guasto si dice come per ogni altro comando
    h.probe.set_scripts(vec![script("p1", "error", Some(255), false)]);
    h.tick(day() + 40 * MIN).await;
    assert_eq!(h.state(id), ("failed".into(), 2));
    assert_eq!(h.texts().last().unwrap(), "❌ build sito: fallito (codice 255)");
    h.done();
    // perso e poi di nuovo perso: la riga del perso è una sola
    let h = Harness::new("revive-twice", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.probe.set_scripts(vec![]);
    for m in 20..=24 {
        h.tick(day() + m * MIN).await;
    }
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 25 * MIN).await;
    h.probe.set_scripts(vec![]);
    for m in 26..=32 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "lost");
    assert_eq!(h.texts().iter().filter(|t| t.contains("si era perso")).count(), 1, "{:?}", h.texts());
    h.done();
}

/// Regola 6: un lavoro già «lost» dal binario vecchio (il 53 dopo la sesta ora) che Topics vede ancora in corso torna in
/// corso al primo tick dopo l'avvio, senza la finestra di mezz'ora, e dice il suo passo come ogni lavoro vivo. Uno che
/// Topics non elenca resta perso, uno che Topics dà finito non si resuscita (il suo esito non si rimanda), e dopo il primo
/// giro i persi da tempo non costano più letture.
#[tokio::test]
async fn a_job_lost_long_ago_that_topics_still_sees_running_returns_at_the_first_tick() {
    let h = Harness::new("revive-old", "printf mai");
    let started = day();
    let alive = h.owner_job("p-alive", "consistenza", started);
    let finished = h.owner_job("p-done", "copia", started);
    let missing = h.owner_job("p-none", "vecchio", started);
    let old_lost = started + 6 * 3_600_000;
    for id in [alive, finished, missing] {
        h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'lost', ended = ?2, notified = 2 WHERE id = ?1", (id, old_lost)).unwrap();
        h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'start'), (?1, '15'), (?1, '45'), (?1, '90'), (?1, 'lost'), (?1, 'lost_told')", [id]).unwrap();
    }
    h.probe.set_scripts(vec![script("p-alive", "running", None, false), script("p-done", "done", Some(0), false)]);
    h.probe.set_output("p-alive", "⏳ Fase C: controllo dei difetti\n");
    // otto ore dopo la partenza: perso da due ore, ben oltre la mezz'ora del ritorno
    h.tick(started + 8 * 3_600_000).await;
    assert_eq!(h.state(alive), ("running".into(), 0), "visto vivo: torna al primo tick");
    assert_eq!(h.state(finished).0, "lost", "finito: non si resuscita");
    assert_eq!(h.state(missing).0, "lost", "non elencato: resta perso");
    assert_eq!(h.texts(), ["⏳ consistenza: in corso da 8 h, stima non data. Fase C: controllo dei difetti"]);
    // i persi da tempo si rileggono una volta sola: il secondo giro non li guarda più
    h.probe.set_scripts(vec![script("p-alive", "running", None, false), script("p-none", "running", None, false)]);
    h.tick(started + 8 * 3_600_000 + MIN).await;
    assert_eq!(h.state(missing).0, "lost", "dopo il primo giro un perso da tempo non si rilegge");
    h.done();
    // Topics giù al primo giro: il recupero non si dà per fatto, si ripete al giro dopo
    let h = Harness::new("revive-old-down", "printf mai");
    let id = h.owner_job("p1", "consistenza", started);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'lost', ended = ?2, notified = 2 WHERE id = ?1", (id, old_lost)).unwrap();
    h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'start'), (?1, '15'), (?1, '45'), (?1, '90'), (?1, 'lost')", [id]).unwrap();
    *h.probe.scripts.lock().unwrap() = Err("Topics non risponde".into());
    h.tick(started + 8 * 3_600_000).await;
    assert_eq!(h.state(id).0, "lost");
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(started + 8 * 3_600_000 + MIN).await;
    assert_eq!(h.state(id).0, "running");
    h.done();
}

#[tokio::test]
async fn when_topics_is_down_nothing_changes_and_nothing_is_said() {
    let h = Harness::new("down", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    *h.probe.scripts.lock().unwrap() = Err("Topics non risponde".into());
    h.tick(day() + 20 * MIN).await;
    h.tick(day() + 400 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0));
    assert!(h.lines().is_empty());
    // Topics torna: si riparte da dove si era
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 21 * MIN).await;
    assert_eq!(h.texts(), ["⏳ build sito: in corso da 21 min, stima non data"]);
    h.done();
}

#[tokio::test]
async fn without_open_jobs_the_tick_reads_nothing_and_with_jobs_it_makes_one_scripts_call() {
    let h = Harness::new("cost", "printf mai");
    h.tick(day()).await;
    assert!(h.probe.calls().is_empty(), "nessun lavoro aperto = nessuna lettura");
    h.owner_job("p1", "uno", day());
    h.owner_job("p2", "due", day());
    h.owner_job("p3", "tre", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false), script("p2", "running", None, false), script("p3", "running", None, false)]);
    h.tick(day() + MIN).await;
    // the tick's own call, then one look every two minutes for work launched after a turn or a wake (`wake_launches`)
    assert_eq!(h.probe.calls(), ["scripts", "scripts", "live-work T1"], "una GET per tick, e live-work solo se c'è un agente aperto");
    h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.tick(day() + 2 * MIN).await;
    assert_eq!(h.probe.calls()[3..], ["scripts", "live-work T1"], "the last look is one minute old");
    h.tick(day() + 3 * MIN).await;
    assert_eq!(h.probe.calls()[5..], ["scripts", "live-work T1", "scripts", "live-work T1"], "two minutes after the last look");
    h.tick(day() + 3 * MIN + 30_000).await;
    assert_eq!(h.probe.calls()[9..], ["scripts", "live-work T1"]);
    h.done();
}

#[tokio::test]
async fn an_agent_is_followed_through_live_work_and_its_end_is_left_to_the_wake() {
    let h = Harness::new("agent", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "waiting", "startedAt": iso(day())})]);
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    assert_eq!(h.texts(), ["⏳ ricerca: in corso da 16 min, stima non data"]);
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "ended", "startedAt": iso(day()), "endedAt": iso(day() + 17 * MIN)})]);
    h.tick(day() + 17 * MIN).await;
    assert_eq!(h.state(id).0, "ended");
    assert_eq!(h.lines().len(), 1);
    h.done();
}

#[tokio::test]
async fn a_job_with_wakes_off_still_gets_the_failure_line() {
    let h = Harness::new("nowake", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET wakes = 0 WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + MIN).await;
    assert_eq!(h.texts(), ["⏳ build sito: partito, ti scrivo a 15 minuti e se qualcosa va storto"]);
    h.probe.set_scripts(vec![script("p1", "error", Some(1), false)]);
    h.tick(day() + 2 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "❌ build sito: fallito (codice 1)");
    h.done();
}

#[tokio::test]
async fn a_guest_group_gets_no_line_and_the_agent_gets_one_round_to_send_the_outcome() {
    // l'agente, al giro in più, manda l'esito con jc s: parte solo quello
    let h = Harness::new("guest-sends", "\"$BIN\" s 'esito per chi ha scritto'");
    h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno", day());
    h.probe.set_scripts(vec![script("p1", "error", Some(4), false)]);
    h.tick(day() + 20 * MIN).await;
    h.tick(day() + 21 * MIN).await;
    assert!(h.lines().is_empty(), "nessuna riga a template in un gruppo a invio esplicito: {:?}", h.lines());
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro, non uno per tick");
    assert!(calls[0].contains("jc s") && calls[0].contains("NO_REPLY") && calls[0].contains("codice 4"), "{}", calls[0]);
    let all = h.all_outbox_text();
    assert!(all.contains("esito per chi ha scritto"), "{all}");
    assert!(!all.contains("Segreto interno") && !all.contains("codice 4"), "il nome del lavoro è testo interno: {all}");
    assert_eq!(h.logged("ospite_senza_risposta"), 0);
    h.done();
}

#[tokio::test]
async fn a_guest_group_where_the_agent_says_nothing_is_counted_and_the_internal_text_never_goes_out() {
    let h = Harness::new("guest-silent", "printf '%s' 'resoconto interno del lavoro'");
    h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno", day());
    h.probe.set_scripts(vec![script("p1", "error", Some(-1), false)]);
    h.tick(day() + 20 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    assert_eq!(h.all_outbox_text(), "", "il testo del giro in più non è mai un messaggio");
    assert_eq!(h.logged("ospite_senza_risposta"), 1);
    h.done();
    // NO_REPLY è una scelta: niente messaggio e niente buco
    let h = Harness::new("guest-noreply", "printf NO_REPLY");
    h.job("g", "group", &guest_group(), "command", "p1", "Segreto interno", day());
    h.probe.set_scripts(vec![script("p1", "error", Some(1), false)]);
    h.tick(day() + 20 * MIN).await;
    assert_eq!((h.all_outbox_text().as_str(), h.logged("ospite_senza_risposta"), h.logged("testo_finale_privato")), ("", 0, 1));
    h.done();
}

#[tokio::test]
async fn a_job_for_a_group_that_is_not_the_owner_gets_no_template_line_either() {
    // il lavoro che Jarvis fa per un gruppo (turno jarvis:): chat non del proprietario, anche senza invio esplicito
    let h = Harness::new("jarvis-work", "printf NO_REPLY");
    let meta = Meta { agent: "main".into(), owner: false, ..Default::default() };
    h.job("g", "group", &meta, "command", "p1", "Segreto interno", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + MIN).await;
    h.tick(day() + 16 * MIN).await;
    assert!(h.lines().is_empty());
    h.probe.set_scripts(vec![]);
    for m in 17..=21 {
        h.tick(day() + m * MIN).await;
    }
    // perso: il giro in più, poi soltanto la riga del codice sul perso, mai il testo del giro
    assert!(h.lines().len() == 1 && h.lines()[0].0.ends_with(":perso_detto"), "{:?}", h.lines());
    assert_eq!(h.calls().len(), 1);
    assert!(!h.all_outbox_text().contains("non ho più notizie"), "{}", h.all_outbox_text());
    h.done();
}

#[tokio::test]
async fn the_owner_in_a_group_with_explicit_send_gets_no_template_line_but_one_round() {
    // il proprietario che scrive in un gruppo a invio esplicito: il testo finale lì non parte, quindi nemmeno la riga a template
    // (l'etichetta del lavoro è testo interno e nel gruppo ci sono anche gli ospiti)
    let h = Harness::new("owner-explicit", "printf NO_REPLY");
    let meta = Meta { agent: "main".into(), owner: true, explicit_send_only: true, ..Default::default() };
    h.job("g", "group", &meta, "command", "p1", "Segreto interno", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + MIN).await;
    h.tick(day() + 16 * MIN).await;
    assert!(h.lines().is_empty(), "né partenza né avanzamento: {:?}", h.lines());
    h.probe.set_scripts(vec![script("p1", "error", Some(2), false)]);
    h.tick(day() + 20 * MIN).await;
    // nessuna riga a template con l'etichetta; l'agente tace (NO_REPLY), e al proprietario resta una riga fatta dal codice, senza etichetta
    assert_eq!(h.texts(), ["❌ Un lavoro che avevi chiesto è fallito (codice 2)."], "{:?}", h.lines());
    assert_eq!(h.calls().len(), 1, "al guasto un giro all'agente");
    assert!(!h.all_outbox_text().contains("Segreto interno"));
    h.done();
}

#[tokio::test]
async fn a_probe_that_panics_leaves_the_jobs_and_the_queue_alone() {
    let h = Harness::new("panic", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    h.queue.set_probe(Arc::new(PanicProbe));
    h.tick(day() + 20 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0));
    assert_eq!(h.logged("bg_tick_errore"), 1);
    h.done();
}

#[tokio::test]
async fn health_counts_jobs_open_for_hours_and_jobs_finished_without_an_outcome() {
    let h = Harness::new("health", "printf mai");
    let now = store::now_ms();
    h.owner_job("old", "vecchio", now - 4 * 3_600_000);
    h.owner_job("fresh", "recente", now - 10 * MIN);
    let finished = h.owner_job("fin", "finito", now - 3_600_000);
    // registrato alla partenza, come a fine di un turno breve: dalla registrazione il tick ha mezz'ora per l'esito
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'ended', ended = ?2, registered = ?3 WHERE id = ?1", (finished, now - 40 * MIN, now - 3_600_000)).unwrap();
    let closed = h.owner_job("clo", "chiuso", now - 3_600_000);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed', ended = ?2 WHERE id = ?1", (closed, now - 40 * MIN)).unwrap();
    // un diario finto: le prove non scrivono mai in quello vero
    let mut text = String::new();
    let ok = jarvis_channels::health::round(&h.dir, now, &mut |_| {}, &mut |line, _| {
        text.push_str(line);
        true
    });
    assert!(ok);
    assert!(text.contains("1 lavori aperti da oltre 3 ore") && text.contains("1 lavori senza esito"), "{text}");
    h.done();
}

/// 08/11: al guasto di un lavoro del proprietario il giro in più non offre più NO_REPLY come uscita: dice di ritentare se
/// il guasto è passeggero e di scrivere cosa è fallito altrimenti. Se l'agente tace lo stesso, è un buco che la salute conta.
#[tokio::test]
async fn the_round_for_an_owner_failure_asks_to_retry_or_explain_and_silence_is_a_hole() {
    let h = Harness::new("owner-fail-round", "printf NO_REPLY");
    let meta = Meta { agent: "main".into(), owner: true, explicit_send_only: true, ..Default::default() };
    h.job("g", "group", &meta, "command", "p1", "copia dei siti", day());
    h.probe.set_scripts(vec![script("p1", "error", Some(255), false)]);
    h.tick(day() + 20 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].contains("codice 255") && calls[0].contains("rilancialo") && calls[0].contains("NO_REPLY qui non è ammesso"), "{}", calls[0]);
    assert!(!calls[0].contains("rispondi esattamente NO_REPLY"), "{}", calls[0]);
    assert_eq!(h.logged("ospite_senza_risposta"), 1, "NO_REPLY su un guasto del proprietario non è una scelta");
    assert_eq!(h.logged("testo_finale_privato"), 0);
    h.done();
}

/// Ciò che l'agente rilancia durante il giro (il nuovo tentativo) entra nel registro e risponde nella stessa chat.
#[tokio::test]
async fn what_the_agent_relaunches_during_the_failure_round_is_followed() {
    let h = Harness::new("retry-followed", "printf NO_REPLY");
    let meta = Meta { agent: "main".into(), owner: true, explicit_send_only: true, ..Default::default() };
    h.job("g", "group", &meta, "command", "p1", "copia dei siti", day());
    let mut retry = script("p-retry", "running", None, false);
    // parte durante il giro, che gira all'ora vera
    retry["startedAt"] = json!(iso(store::now_ms() + 5_000));
    h.probe.set_scripts(vec![script("p1", "error", Some(255), false), retry]);
    h.tick(day() + 20 * MIN).await;
    let rows: Vec<(String, String, String)> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT ref, chat, state FROM bg_jobs ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(), ["p1", "p-retry"], "{rows:?}");
    assert_eq!((rows[1].1.as_str(), rows[1].2.as_str()), ("g", "running"));
    h.done();
}

fn agent_row(state: &str) -> Value {
    json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": state, "startedAt": iso(day())})
}

/// 08/11, difetto 6: un agente che manca da una sola lettura di live-work diventava subito «finito» mentre Topics lo dava in
/// corso, e non veniva mai ripreso. Stessa regola dei comandi: più letture mancanti, distanziate, e ripresa se ricompare.
#[tokio::test]
async fn an_agent_missing_from_one_read_is_still_running_and_one_gone_for_minutes_is_ended() {
    let h = Harness::new("agent-gone", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![agent_row("working")]);
    h.tick(day() + 16 * MIN).await;
    h.probe.set_live(vec![]);
    h.tick(day() + 17 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0), "una lettura sola senza l'agente non lo finisce");
    // lo ritrova: il conto riparte, e due mancanti di fila non bastano
    h.probe.set_live(vec![agent_row("working")]);
    h.tick(day() + 18 * MIN).await;
    h.probe.set_live(vec![]);
    h.tick(day() + 19 * MIN).await;
    h.tick(day() + 20 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0), "{:?}", h.texts());
    // tre letture di fila e tre minuti dalla prima: da qui è finito
    h.tick(day() + 21 * MIN).await;
    assert_eq!(h.state(id).0, "running", "tre letture ma tre minuti non ancora passati");
    h.tick(day() + 22 * MIN).await;
    assert_eq!(h.state(id).0, "ended");
    assert!(!h.texts().iter().any(|t| t.contains("finito")), "il finito lo dice il risveglio o il silenzio dei dieci minuti: {:?}", h.texts());
    h.done();
}

/// Un agente dato per finito perché mancava dall'elenco, che Topics poi elenca di nuovo in corso, torna in corso: finché
/// nessuno ha consegnato il suo esito, il «finito» non è detto.
#[tokio::test]
async fn an_agent_given_up_for_missing_that_comes_back_running_returns_to_running() {
    let h = Harness::new("agent-back", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![]);
    for m in 20..=24 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "ended");
    h.probe.set_live(vec![agent_row("working")]);
    h.tick(day() + 25 * MIN).await;
    assert_eq!(h.state(id), ("running".into(), 0));
    // oltre i dieci minuti senza risveglio il «finito» non parte per un agente che Topics dà in corso
    h.tick(day() + 45 * MIN).await;
    assert_eq!(h.state(id).0, "running");
    assert!(!h.texts().iter().any(|t| t.contains("finito")), "{:?}", h.texts());
    h.done();
}

/// Fissa l'ultima scrittura di un file a un istante dell'orologio finto.
fn touch_at(path: &std::path::Path, body: &str, ms: i64) {
    std::fs::write(path, body).unwrap();
    let f = std::fs::File::options().write(true).open(path).unwrap();
    f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(u64::try_from(ms).unwrap())).unwrap();
}

/// Un passo che non cambia non si ridice ogni ora: dopo il 90 si rilegge ogni ora, ma la riga parte a intervalli che
/// raddoppiano (tanto dopo l'ultima quanto il passo è fermo da quando è stato detto), al più ogni quattro ore. Il 08/11 un
/// lavoro fermo avrebbe dato 14 righe uguali al giorno, dalle 8 alle 21.
#[tokio::test]
async fn a_step_that_does_not_move_is_said_at_doubling_intervals() {
    let h = Harness::new("stale-gap", "printf mai");
    let id = h.owner_job("p1", "build sito", day()); // 11:00 di Roma
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ scarico le pagine\n");
    for m in (15..=600).step_by(15) {
        h.tick(day() + m * MIN).await;
    }
    let marks: Vec<String> = h.lines().iter().map(|l| l.0.rsplit(':').next().unwrap().to_string()).collect();
    // detto alle 15; poi fermo, riletto ogni ora: il 90 chiude i fissi, poi 60 minuti (150), 120 (270), 240 (510); il
    // prossimo sarebbe a 750, ed è notte
    assert_eq!(marks, ["15", "45", "90", "150", "270", "510"], "{:?}", h.texts());
    // sotto le 3 ore dallo stesso passo «è ancora in corso», dopo «fermo sullo stesso passo da X» (19/11: 12 h con «ancora in corso»)
    assert!(h.texts()[1..4].iter().all(|t| t.ends_with("nessun passo nuovo dalle 11:15")), "{:?}", h.texts());
    assert_eq!(h.texts()[4], "⏳ build sito: fermo sullo stesso passo da 4 h 15 min, in corso da 4 h 30 min, stima non data");
    assert_eq!(h.texts()[5], "⏳ build sito: fermo sullo stesso passo da 8 h 15 min, in corso da 8 h 30 min, stima non data");
    // un passo nuovo parte alla lettura dopo (un'ora dopo quella delle 20:30), senza aspettare l'intervallo
    h.probe.set_output("p1", "⏳ scarico le pagine\n⏳ controllo i collegamenti\n");
    h.tick(day() + 615 * MIN).await;
    assert_eq!(h.lines().len(), 6);
    h.tick(day() + 630 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ build sito: in corso da 10 h 30 min, stima non data. Controllo i collegamenti");
    assert_eq!(h.state(id).0, "running");
    h.done();
}

/// Dopo la notte la riga delle 8 non presenta come attuale un passo della mezzanotte: per un comando che scrive su un file
/// (Topics lo segue, `follows`) l'ora vera è l'ultima scrittura del file. E la riga sta sotto i 250 caratteri, tagliata a
/// una parola intera. Il caso è il lavoro 53 (08/11), col suo ultimo passo vero.
#[tokio::test]
async fn after_the_night_the_step_carries_the_time_the_log_stopped_and_fits_the_line() {
    let h = Harness::new("log-time", "printf mai");
    let id = h.job("g1", "group", &Meta { agent: "main".into(), owner: true, ..Default::default() }, "command", "p1", "Delta: struttura come Topics, filtri", utc(17, 55));
    h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'start'), (?1, '15'), (?1, '45'), (?1, '90')", [id]).unwrap();
    let log = h.dir.join("delta-consistenza.log");
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.follows.lock().unwrap().insert("p1".into(), log.to_string_lossy().into());
    let a = "⏳ Catture nuove in corso sul PC (circa 10 min), poi ricontrollo dei 33 difetti e barra intera dei browser (circa 2 ore). Riprendo alla notifica.\n";
    touch_at(&log, a, utc(20, 20));
    h.probe.set_output("p1", a);
    h.tick(utc(20, 25)).await; // 21:25, 150 minuti: il log si è mosso 5 minuti fa
    let b = "⏳ Ricontrollo: 6 difetti risolti su 33, 26 a metà, 1 è una tua decisione; trovati 15 difetti nuovi. Quattro tracce di correzione in corso (circa 40 min), poi catture e ricontrollo di nuovo.\n";
    let both = format!("{a}{b}");
    touch_at(&log, &both, utc(23, 23)); // 00:23
    h.probe.set_output("p1", &both);
    h.tick(utc(21, 25)).await; // 22:25: notte
    h.tick(utc(7, 0) + DAY).await; // 08:00
    h.tick(utc(8, 0) + DAY).await; // 09:00
    let t = h.texts();
    assert_eq!(t.len(), 3, "{t:?}");
    assert!(t[0].starts_with("⏳ Delta: struttura come Topics, filtri: in corso da 2 h 30 min, manca circa 2 h. Catture nuove in corso sul PC"), "{}", t[0]);
    assert!(!t[0].contains("il log è fermo"), "{}", t[0]);
    // the end moved from 4 h 30 min to 13 h 45 min: the line says the estimate was revised
    assert!(t[1].starts_with("⏳ Delta: struttura come Topics, filtri: in corso da 13 h 5 min, stima rivista: manca circa 40 min, era 2 h. Ricontrollo: 6 difetti risolti su 33"), "{}", t[1]);
    assert!(t[1].ends_with("… (il log è fermo dalle 00:23)"), "{}", t[1]);
    assert_eq!(t[2], "⏳ Delta: struttura come Topics, filtri: fermo sullo stesso passo da 8 h 37 min, in corso da 14 h 5 min, oltre la stima di 13 h 45 min (il log è fermo dalle 00:23)");
    for l in &t {
        assert!(l.chars().count() < 250, "{} caratteri: {l}", l.chars().count());
    }
    // tagliata a una parola intera: prima dei puntini c'è una parola del passo
    let w = t[1].split('…').next().unwrap().rsplit(' ').next().unwrap();
    assert!([" ", ",", ";", "."].iter().any(|after| b.contains(&format!(" {w}{after}"))), "{w} → {}", t[1]);
    h.done();
}

/// In un gruppo un passo in inglese (la narrazione di un agente, o un output) non si legge: la riga parte coi minuti. Nel
/// privato del proprietario resta.
#[tokio::test]
async fn in_a_group_an_english_step_is_left_out() {
    let h = Harness::new("step-en-group", "printf mai");
    h.job("g1", "group", &Meta { agent: "main".into(), owner: true, ..Default::default() }, "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "runtime": "topics", "preview": "Now let me check the tests", "startedAt": iso(day())})]);
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.texts(), ["⏳ ricerca: in corso da 16 min, stima non data"]);
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "runtime": "topics", "preview": "Leggo il piano e i test.", "startedAt": iso(day())})]);
    h.tick(day() + 46 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ ricerca: in corso da 46 min, stima non data. Leggo il piano e i test.");
    h.done();
}

/// Un agente oltre la sesta ora che Topics non elenca per qualche minuto (riavvio) e poi rielenca vivo non riceve un
/// «✅ finito»: l'assenza lo dava per finito e, col tetto contato dalla partenza, dieci minuti dopo partiva l'esito e il
/// lavoro si chiudeva per sempre.
#[tokio::test]
async fn an_agent_past_six_hours_missing_for_a_few_minutes_is_not_told_finished() {
    for (name, started) in [("agent-6h", day() - 6 * 60 * MIN), ("agent-ctl", day() - 60 * MIN)] {
        let h = Harness::new(name, "printf mai");
        let at = day() + 40 * MIN;
        let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", started);
        h.db.lock().unwrap().execute("UPDATE bg_jobs SET registered = ?2 WHERE id = ?1", (id, started)).unwrap();
        *h.probe.msgs.lock().unwrap() = Some(json!({"messages": []}));
        let live = json!({"kind": "agent", "id": "a1", "name": "ricerca", "state": "working", "runtime": "topics", "preview": "", "startedAt": iso(started)});
        h.probe.set_live(vec![live.clone()]);
        h.tick(at).await;
        h.probe.set_live(vec![]);
        for m in [1, 2, 3, 4, 5, 8, 12, 14, 15] {
            h.tick(at + m * MIN).await;
        }
        h.probe.set_live(vec![live.clone()]);
        h.tick(at + 16 * MIN).await;
        h.tick(at + 17 * MIN).await;
        assert_eq!(h.state(id).0, "running", "{name}: {:?}", h.texts());
        assert!(!h.texts().iter().any(|t| t.contains("finito")), "{name}: {:?}", h.texts());
        h.done();
    }
}

/// Regola 3: di notte le righe partono solo dove il proprietario ha scritto negli ultimi 60 minuti (alle 01:18 del 09/11
/// il proprietario ha lanciato un lavoro: è sveglio). Dove ha scritto più di un'ora prima, o ha scritto un ospite, o il turno è del
/// sistema, restano mute e alle 8 parte la più alta.
#[tokio::test]
async fn at_night_the_lines_go_only_where_the_owner_wrote_in_the_last_hour() {
    let h = Harness::new("night-awake", "printf mai");
    // partito alle 01:00 di Roma (00:00 UTC): alle 01:30 sono 30 minuti
    let start = utc(0, 0);
    let write = |h: &Harness, chat: &str, meta: &Meta, at: i64| {
        let c = h.db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'whatsapp', ?2, NULL, 'dm', 'ciao', 'done', ?3, ?4)",
            (format!("whatsapp:{chat}"), chat, at, serde_json::to_string(meta).unwrap()),
        )
        .unwrap();
    };
    let awake = h.job("awake", "dm", &owner_dm(), "command", "p-awake", "lavoro sveglio", start);
    let asleep = h.job("asleep", "dm", &owner_dm(), "command", "p-asleep", "lavoro a dormire", start);
    let guest = h.job("guest", "dm", &owner_dm(), "command", "p-guest", "lavoro con un ospite", start);
    let system = h.job("system", "dm", &owner_dm(), "command", "p-system", "lavoro col richiamo", start);
    h.probe.set_scripts(["p-awake", "p-asleep", "p-guest", "p-system"].map(|p| script(p, "running", None, false)).to_vec());
    let now = start + 30 * MIN;
    write(&h, "awake", &owner_dm(), now - 20 * MIN);
    write(&h, "asleep", &owner_dm(), now - 90 * MIN);
    write(&h, "guest", &Meta { agent: "main".into(), owner: false, ..Default::default() }, now - 5 * MIN);
    write(&h, "system", &Meta { agent: "main".into(), owner: true, internal: true, ..Default::default() }, now - 5 * MIN);
    h.tick(now).await; // 01:30, sono passati 30 minuti: il 15 è dovuto
    let of = |id: i64| h.lines().iter().filter(|l| l.0.starts_with(&format!("bg:{id}:"))).count();
    assert_eq!(of(awake), 1, "il proprietario ha scritto venti minuti fa: {:?}", h.texts());
    assert_eq!(h.texts(), ["⏳ lavoro sveglio: in corso da 30 min, stima non data"]);
    assert_eq!((of(asleep), of(guest), of(system)), (0, 0, 0), "{:?}", h.texts());
    // un'ora e un minuto dopo la sua ultima riga, senza nuovi messaggi: muto
    h.tick(start + 91 * MIN).await; // 02:31, il 90: l'ultimo messaggio è di 71 minuti prima
    assert_eq!(of(awake), 1, "{:?}", h.texts());
    // a un messaggio nuovo si riparte
    write(&h, "awake", &owner_dm(), start + 100 * MIN);
    h.tick(start + 110 * MIN).await;
    assert_eq!(of(awake), 2, "{:?}", h.texts());
    // alle 8 le altre danno la loro riga più alta, una
    h.tick(utc(7, 1)).await;
    assert_eq!(of(asleep), 1, "{:?}", h.texts());
    assert_eq!((of(guest), of(system)), (1, 1), "{:?}", h.texts());
    h.done();
}

/// Regola 4: gli strumenti nativi di Topics (minuscoli, da `server/providers/native/tools.ts`) e quelli di Claude Code non
/// sono un passo; e il testo di un passo non si altera: i due asterischi di un glob restano, il grassetto va.
#[test]
fn native_topics_tools_are_not_a_step_and_a_glob_keeps_its_asterisks() {
    use jarvis_channels::tick::{agent_step, last_step};
    for tool in [
        "bash: npm test", "bash", "grep: TODO in src", "glob: src/**/*.rs", "skill: senior-pass", "read_file: src/a.rs", "write_file: out.md", "edit_file: src/b.rs",
        "todo_write", "web_fetch: https://example.com", "read: src/a.rs", "edit: src/b.rs", "write: out.md", "Glob: src/**/*.rs", "Grep: foo", "Skill: x",
    ] {
        assert_eq!(agent_step(tool, "topics"), None, "{tool}");
    }
    // il testo di un agente che nomina un glob non si altera
    assert_eq!(agent_step("Controllo i file in src/**/*.rs e poi i test.", "topics").as_deref(), Some("Controllo i file in src/**/*.rs e poi i test."));
    assert_eq!(last_step("⏳ glob: src/**/*.rs\n").as_deref(), Some("glob: src/**/*.rs"));
    assert_eq!(last_step("⏳ copio **/*.log in archivio\n").as_deref(), Some("copio **/*.log in archivio"));
    // il grassetto di markdown si toglie, anche più di uno
    assert_eq!(last_step("⏳ **Fase B** consegnata, **4 tracce** su 5\n").as_deref(), Some("Fase B consegnata, 4 tracce su 5"));
    assert_eq!(agent_step("Ora **controllo** i **test**.", "topics").as_deref(), Some("Ora controllo i test."));
    // una frase che non è uno strumento resta un passo anche se comincia con una parola minuscola e i due punti
    assert_eq!(agent_step("nota: il piano regge", "topics").as_deref(), Some("nota: il piano regge"));
}

/// Regola 4, difetti del verificatore: una sigla o un nome con la maiuscola seguiti da «: » sono un passo vero (solo l'elenco
/// degli strumenti e i `mcp__…` non lo sono), e i due asterischi di un glob preceduto da uno spazio non sono grassetto.
#[test]
fn an_acronym_is_a_step_and_a_glob_after_a_space_keeps_its_asterisks() {
    use jarvis_channels::tick::{agent_step, last_step};
    for s in ["CI: verde su main", "QA: tutto ok", "Delta: struttura come Topics", "API: 12 endpoint migrati", "PR: unita", "iOS: build verde", "test_foo: passato"] {
        assert_eq!(agent_step(s, "topics").as_deref(), Some(s), "{s}");
    }
    for tool in ["mcp__topics__run_command: x", "mcp__gateway__beeper__search", "TodoWrite", "WebFetch: https://example.com", "Bash: npm test"] {
        assert_eq!(agent_step(tool, "topics"), None, "{tool}");
    }
    assert_eq!(last_step("⏳ glob: **/dist/**").as_deref(), Some("glob: **/dist/**"));
    assert_eq!(last_step("⏳ ignoro **/node_modules/** nel giro").as_deref(), Some("ignoro **/node_modules/** nel giro"));
    assert_eq!(last_step("⏳ **Fatto:** build verde").as_deref(), Some("Fatto: build verde"));
}

/// Il recupero dei persi da tempo, se Topics non risponde mai, si ripete poche volte e poi smette: un tick ogni 30 secondi non
/// rilegge per sempre un lavoro perso la cui chat non c'è più.
#[tokio::test]
async fn the_recovery_of_old_lost_jobs_gives_up_when_topics_never_answers() {
    let h = Harness::new("revive-old-never", "printf mai");
    let started = day();
    let id = h.owner_job("p1", "consistenza", started);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'lost', ended = ?2, notified = 2 WHERE id = ?1", (id, started + 6 * 3_600_000)).unwrap();
    h.db.lock().unwrap().execute("INSERT INTO bg_notes (job_id, mark) VALUES (?1, 'start'), (?1, '15'), (?1, '45'), (?1, '90'), (?1, 'lost')", [id]).unwrap();
    *h.probe.scripts.lock().unwrap() = Err("Topics non risponde".into());
    for i in 0..20 {
        h.tick(started + 8 * 3_600_000 + i * MIN / 2).await;
    }
    let reads = h.probe.calls().iter().filter(|c| c.as_str() == "scripts").count();
    // one in four ticks also looks for work launched after a turn (`wake_launches`): those five reads are not the recovery's
    let looks = 20 / 4;
    assert!((looks + 1..=looks + 10).contains(&reads), "letture: {reads}");
    h.done();
}

/// Regola 5: la salute non conta fra i «lavori aperti da oltre 3 ore» quelli che Topics vede vivi (`alive_at` recente) e che
/// hanno dato un passo o scritto in chat nelle ultime 3 ore (`last_step_at`, `activity_at`).
#[tokio::test]
async fn health_does_not_count_open_jobs_topics_sees_alive_with_a_recent_step() {
    let h = Harness::new("health-alive", "printf mai");
    let now = store::now_ms();
    let started = now - 5 * 3_600_000;
    let alive = h.owner_job("alive", "vivo col passo", started);
    let stale_step = h.owner_job("stale-step", "vivo ma fermo", started);
    let not_seen = h.owner_job("not-seen", "non visto", started);
    let no_step = h.owner_job("no-step", "senza passo", started);
    let set = |id: i64, alive_at: Option<i64>, step_at: Option<i64>| {
        h.db.lock().unwrap().execute("UPDATE bg_jobs SET alive_at = ?2, last_step_at = ?3 WHERE id = ?1", (id, alive_at, step_at)).unwrap();
    };
    set(alive, Some(now - MIN), Some(now - 3_600_000));
    set(stale_step, Some(now - MIN), Some(now - 4 * 3_600_000));
    set(not_seen, Some(now - 30 * MIN), Some(now - 3_600_000));
    set(no_step, Some(now - MIN), None);
    // passo vecchio ma chat scritta un'ora fa: vivo e al lavoro, non conta (25/11, lavoro 1370)
    let chatting = h.owner_job("chatting", "stessa frase, chat viva", started);
    set(chatting, Some(now - MIN), Some(now - 20 * 3_600_000));
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET activity_at = ?2 WHERE id = ?1", (chatting, now - 3_600_000)).unwrap();
    // the fixture turns end quietly on purpose: this test is about jobs, not about lost replies
    h.db.lock().unwrap().execute("UPDATE turns SET silence = 'voluto'", []).unwrap();
    let found = jarvis_channels::health::problems(&h.dir, now).unwrap();
    assert_eq!(found, ["3 lavori aperti da oltre 3 ore"], "{found:?}");
    // il vivo col passo recente era l'unico escluso: con un solo lavoro vivo e col passo la riga non c'è
    for id in [stale_step, not_seen, no_step] {
        h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed', ended = ?2 WHERE id = ?1", (id, now)).unwrap();
    }
    assert!(jarvis_channels::health::problems(&h.dir, now).unwrap().is_empty());
    h.done();
}

/// 11/11: un sottoagente fermo 22 ore sul passo «ok / ok ma 2 no», una domanda che nessuno gli portava, e la chat riceveva
/// solo «è ancora in corso». Un lavoro sullo stesso passo da 90 minuti è appeso: l'agente che l'ha lanciato riceve un
/// giro, una volta sola, che gli chiede di deciderla o di portarla al proprietario; se il passo non è una domanda, di
/// fermarlo o dire a che punto è. NO_REPLY non vale.
#[tokio::test]
async fn a_job_stuck_on_the_same_step_wakes_whoever_launched_it_once() {
    let h = Harness::new("stuck", "printf mai");
    h.owner_job("p1", "CI sul PC", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "Due strade, la prima consigliata: ok / ok ma 2 no\n");
    for m in (15..=600).step_by(15) {
        h.tick(day() + m * MIN).await;
    }
    let calls = h.calls();
    let stuck: Vec<&String> = calls.iter().filter(|c| c.contains("(lavoro appeso)")).collect();
    assert_eq!(stuck.len(), 1, "{calls:?}");
    assert!(stuck[0].contains("CI sul PC") && stuck[0].contains("ok / ok ma 2 no") && stuck[0].contains("send_message"), "{}", stuck[0]);
    assert!(stuck[0].contains("NO_REPLY qui non è ammesso"), "{}", stuck[0]);
    assert_eq!(h.logged("bg_appeso"), 1);
    h.done();
    // un passo che non è una domanda chiede di guardarlo e fermarlo o dire a che punto è; uno che si muove non sveglia nessuno
    let h = Harness::new("stuck-plain", "printf mai");
    h.owner_job("p1", "copia", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ scarico le pagine\n");
    for m in (15..=300).step_by(15) {
        h.tick(day() + m * MIN).await;
    }
    let calls = h.calls();
    assert_eq!(calls.iter().filter(|c| c.contains("(lavoro appeso)") && c.contains("fermalo")).count(), 1, "{calls:?}");
    h.done();
    let h = Harness::new("moving", "printf mai");
    h.owner_job("p1", "copia", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    let mut out = String::new();
    for m in (15..=300).step_by(15) {
        out.push_str(&format!("⏳ passo {m}\n"));
        h.probe.set_output("p1", &out);
        h.tick(day() + m * MIN).await;
    }
    assert!(h.calls().iter().all(|c| !c.contains("(lavoro appeso)")), "{:?}", h.calls());
    h.done();
}

/// 22/11 20:15 (lavoro 1179): il giro del lavoro appeso chiedeva «di' qui a che punto è e quanto manca», l'agente rispondeva
/// col testo («circa 2-3 ore… ti mando qui il link») e il testo restava nel registro (`ospite_senza_risposta`), fino al «quanto
/// manca?» delle 23:56. Il prompt chiede `jc s` come gli altri giri; se l'agente risponde lo stesso col testo, il testo parte
/// nella chat del lavoro una volta sola, e la sua stima diventa quella del lavoro.
#[tokio::test]
async fn the_answer_to_a_stuck_round_reaches_the_chat_once() {
    let h = Harness::new("stuck-answer", "printf 'Va avanti: dopo i test restano cornice e catture, circa 2-3 ore. Poi ti mando qui il link.'");
    let id = h.owner_job("p1", "copia", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ scarico le pagine\n");
    for m in (15..=300).step_by(15) {
        h.queue.set_clock(Some(day() + m * MIN));
        h.tick(day() + m * MIN).await;
    }
    let calls = h.calls();
    let stuck: Vec<&String> = calls.iter().filter(|c| c.contains("(lavoro appeso)")).collect();
    assert_eq!(stuck.len(), 1, "{calls:?}");
    assert!(stuck[0].contains("con `jc s`"), "{}", stuck[0]);
    let answers: Vec<String> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT text FROM outbox WHERE origin LIKE ?1").unwrap();
        q.query_map([format!("bg:{id}:appeso:%")], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(answers, ["Va avanti: dopo i test restano cornice e catture, circa 2-3 ore. Poi ti mando qui il link."]);
    assert_eq!((h.logged("ospite_senza_risposta"), h.logged("giro_appeso_in_chat")), (0, 1));
    let eta: Option<i64> = h.db.lock().unwrap().query_row("SELECT eta_min FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    assert!(eta.is_some_and(|e| (180..=480).contains(&e)), "{eta:?}");
    assert!(h.texts().iter().any(|t| t.contains("manca circa")), "{:?}", h.texts());
    h.done();
}

/// La stima detta annunciando il lavoro è la prima che si ha: entra nei lavori del turno che non ne hanno una, contata dal
/// via di ognuno, e la prima riga dice quanto manca invece di «stima non data». Una stima già data non si tocca.
#[tokio::test]
async fn the_estimate_in_the_announcement_becomes_the_jobs() {
    let h = Harness::new("eta-annuncio", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    let turn: i64 = h.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    let said = "Ci lavoro: rifaccio la build e le catture, ci vogliono circa 40 minuti. Ti scrivo qui l'esito.";
    assert_eq!(jarvis_channels::launch::eta_from_announcement(&h.db, turn, "Ci lavoro, ti scrivo qui.", day() + 2 * MIN), 0);
    assert_eq!(jarvis_channels::launch::eta_from_announcement(&h.db, turn, said, day() + 2 * MIN), 1);
    assert_eq!(jarvis_channels::launch::eta_from_announcement(&h.db, turn, "mancano 3 ore", day() + 3 * MIN), 0, "una stima già data resta");
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.tick(day() + 16 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ build sito: in corso da 16 min, manca circa 26 min");
    h.done();
}

/// The estimate said with `invia` (`jc s`) is the jobs' estimate too. From 23/11 Jarvis announced work that way and closed
/// the turn with NO_REPLY, so only the final text was read and every ⏳ line said «stima non data» (0 of 43 jobs).
/// The send is noted at once (the outbox empties the text on delivery) and the jobs registered at turn end take it.
#[tokio::test]
async fn the_estimate_sent_with_invia_becomes_the_jobs() {
    let h = Harness::new("eta-invia", "printf mai");
    let id = h.owner_job("p1", "build sito", day());
    let turn: i64 = h.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    let eta = || -> Option<i64> { h.db.lock().unwrap().query_row("SELECT eta_min FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap() };
    let out = jarvis_channels::turn::send_explicit(&std::env::temp_dir(), &h.db, "discord", "c1", None, &turn.to_string(), "Ci lavoro: rifaccio la build, ci vogliono circa 40 minuti. Ti scrivo qui.", None).await;
    assert!(out[0].starts_with("in coda"), "{out:?}");
    assert!(eta().is_some_and(|e| e >= 40), "a job already registered takes it at once: {:?}", eta());
    // a job registered only at turn end (the usual case) takes it from the note
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET eta_min = NULL WHERE id = ?1", [id]).unwrap();
    assert_eq!(jarvis_channels::launch::apply_announced_etas(&h.db, turn, 0), 1);
    assert!(eta().is_some_and(|e| e >= 40), "{:?}", eta());
    assert_eq!(jarvis_channels::launch::apply_announced_etas(&h.db, turn, 0), 0, "an estimate already given stays");
    h.done();
}

/// L'errore vero di Switchboard del 19/11 con solo la riserva rimasta.
const RESERVE: &str = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). Every other account is out until 09:00. Confirm to continue on the reserve (POST /api/reserve-confirm), or wait. (resets_at: 2026-11-04T14:00:00Z)"}}"#;

fn count(h: &Harness, sql: &str) -> i64 {
    h.db.lock().unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
}

/// 19/11: i giri dei lavori appesi continuavano contro lo stop sulla riserva, falliti in silenzio e con la nota già scritta
/// (non ripartivano più). Con un blocco aperto il giro non parte e la nota non c'è; finito il blocco il tick lo ripropone.
#[tokio::test]
async fn a_stuck_round_waits_for_the_quota_without_burning_its_note() {
    let h = Harness::new("stuck-quota-ferma", "printf mai");
    h.owner_job("p1", "CI sul PC", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "Due strade, la prima consigliata: ok / ok ma 2 no\n");
    let until = utc(14, 0);
    jarvis_channels::quota::record(&h.db, jarvis_channels::quota::TOPICS, Some(until), RESERVE, day());
    for m in (15..=240).step_by(15) {
        h.queue.set_clock(Some(day() + m * MIN));
        h.tick(day() + m * MIN).await;
    }
    assert!(h.calls().is_empty(), "{:?}", h.calls());
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_notes WHERE mark = 'appeso'"), 0, "la nota non è segnata");
    assert_eq!(h.logged("bg_appeso"), 0);
    // il giro riparte al primo avviso di avanzamento dovuto dopo il blocco (il controllo dell'appeso sta lì)
    for m in (0..=240).step_by(15) {
        h.queue.set_clock(Some(until + (2 + m) * MIN));
        h.tick(until + (2 + m) * MIN).await;
    }
    let calls = h.calls();
    assert_eq!(calls.iter().filter(|c| c.contains("(lavoro appeso)")).count(), 1, "{calls:?}");
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_notes WHERE mark = 'appeso'"), 1);
    h.done();
}

/// Il primo giro trova lo stop: il blocco si apre e il proprietario lo sa, la nota e la riga del giro si tolgono (il giro non è
/// stato fatto), e dopo la fine del blocco il tick lo rifà una volta sola.
#[tokio::test]
async fn a_stuck_round_that_hits_the_reserve_stop_opens_the_block_and_is_redone_after_it() {
    let h = Harness::new("stuck-quota-errore", "if [ -f \"$JARVIS_CHANNELS_HOME/quota\" ]; then printf '%s' \"$(cat \"$JARVIS_CHANNELS_HOME/quota\")\"; exit 1; fi; printf mai");
    std::fs::write(h.dir.join("quota"), RESERVE).unwrap();
    h.queue.set_main_chat(Some(jarvis_channels::cron::Deliver { channel: "whatsapp".into(), chat: "1".into(), thread: None }));
    h.owner_job("p1", "CI sul PC", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "Due strade, la prima consigliata: ok / ok ma 2 no\n");
    let until = utc(14, 0);
    let mut stuck_at = 0;
    for m in (15..=240).step_by(15) {
        h.queue.set_clock(Some(day() + m * MIN));
        h.tick(day() + m * MIN).await;
        if stuck_at == 0 && !h.calls().is_empty() {
            stuck_at = m;
        }
    }
    assert!(stuck_at > 0, "il giro appeso è partito");
    assert_eq!(h.calls().len(), 1, "un giro solo: poi il blocco lo tiene fermo");
    let b = jarvis_channels::quota::active(&h.db, jarvis_channels::quota::TOPICS, day() + 240 * MIN).expect("blocco aperto");
    assert!(b.reserve && b.until == until, "{b:?}");
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_notes WHERE mark = 'appeso'"), 0, "il giro non è stato fatto: niente nota");
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_rounds"), 0);
    assert_eq!(count(&h, "SELECT COUNT(*) FROM outbox WHERE origin = 'quota:topics' AND text LIKE '%riserva%'"), 1, "Owner lo sa, una volta");
    std::fs::remove_file(h.dir.join("quota")).unwrap();
    for m in (0..=240).step_by(15) {
        h.queue.set_clock(Some(until + (2 + m) * MIN));
        h.tick(until + (2 + m) * MIN).await;
    }
    assert_eq!(h.calls().len(), 2, "dopo il blocco il giro riparte, una volta sola");
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_notes WHERE mark = 'appeso'"), 1);
    h.done();
}

/// Revisione del 12/11: un lavoro perso del proprietario in un gruppo a invio esplicito ha il suo giro, che non dice
/// «interrotto»: perso vuol dire senza notizie. Dal 21/12 il giro chiede di verificare e rilanciare una volta, e se
/// l'agente tace la riga la scrive il codice: non è un buco.
#[tokio::test]
async fn the_round_for_a_lost_owner_job_forbids_silence_and_does_not_claim_it_stopped() {
    let h = Harness::new("owner-lost-round", "printf NO_REPLY");
    let meta = Meta { agent: "main".into(), owner: true, explicit_send_only: true, ..Default::default() };
    let id = h.job("g", "group", &meta, "command", "p1", "copia dei siti", day());
    h.probe.set_scripts(vec![script("altro", "running", None, false)]);
    for m in 20..=23 {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "lost");
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "un giro: {calls:?}");
    assert!(calls[0].contains("senza notizie") && calls[0].contains("retry_of=p1") && calls[0].contains("RILANCIATO") && !calls[0].contains("è interrotto"), "{}", calls[0]);
    assert_eq!(h.logged("ospite_senza_risposta"), 0, "the code wrote the line");
    assert_eq!(h.texts(), ["⚠️ «copia dei siti» si era perso dalle 11:23: non sono riuscito a rilanciarlo."]);
    h.done();
}

/// 19/11: i lavori 909, 866 e 853 dicevano «in corso da 12 h; nessun passo nuovo» da ore. Dal terzo ora di passo uguale
/// la riga dice «fermo sullo stesso passo da X», con l'ora in cui si è mosso l'ultima volta.
#[tokio::test]
async fn a_job_on_the_same_step_for_3_hours_says_frozen_not_still_running() {
    let h = Harness::new("fermo-3h", "printf mai");
    h.owner_job("p1", "verifica", day()); // 11:00 di Roma
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ aspetto i sottoagenti\n");
    for m in (15..=270).step_by(15) {
        h.tick(day() + m * MIN).await;
    }
    let t = h.texts();
    assert!(t.iter().all(|l| !l.contains("in corso da 4 h, stima non data") && !l.contains("in corso da 3 h 3")), "{t:?}");
    let last = t.last().unwrap();
    assert!(last.starts_with("⏳ verifica: fermo sullo stesso passo da "), "{last}");
    assert!(!last.contains("è ancora in corso"), "{last}");
    h.done();
}

/// 25-26/11: un agente senza passo leggibile in live-work ma che consegna un risultato al padre ogni 10-20 minuti era
/// trattato come fermo e le righe ⏳ si diradavano 60, 120, 240 minuti (4 ore di silenzio nel thread). Il suo ultimo
/// risultato (`bg_jobs.result`, scritto da `follow_on`) è il passo: finché cambia, la riga resta ogni ora.
#[tokio::test]
async fn an_agent_without_a_step_that_keeps_delivering_results_keeps_the_hourly_line() {
    let h = Harness::new("agent-result-step", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![agent_row("working")]);
    for m in (15..=330).step_by(15) {
        // ogni quarto d'ora l'agente consegna un avanzamento nuovo al padre
        h.db.lock().unwrap().execute("UPDATE bg_jobs SET result = ?2 WHERE id = ?1", (id, format!("Avanzamento {m}: passo al blocco successivo.\n\nDettagli."))).unwrap();
        h.tick(day() + m * MIN).await;
    }
    let marks: Vec<String> = h.lines().iter().map(|l| l.0.rsplit(':').next().unwrap().to_string()).collect();
    assert_eq!(marks, ["15", "45", "90", "150", "210", "270", "330"], "{:?}", h.texts());
    assert!(h.texts()[3].ends_with(". Avanzamento 150: passo al blocco successivo."), "{:?}", h.texts());
    h.done();
}

/// Senza nessun risultato dell'agente resta com'era: il passo fermo si dirada (nessuna invenzione).
#[tokio::test]
async fn an_agent_without_step_and_without_results_still_thins_out() {
    let h = Harness::new("agent-no-result", "printf mai");
    h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![agent_row("working")]);
    for m in (15..=330).step_by(15) {
        h.tick(day() + m * MIN).await;
    }
    let marks: Vec<String> = h.lines().iter().map(|l| l.0.rsplit(':').next().unwrap().to_string()).collect();
    assert_eq!(marks, ["15", "45", "90", "150", "270"], "{:?}", h.texts());
    h.done();
}

/// 25/11 (lavoro 1416): il comando aveva scritto «fine exit=5» ma Topics lo dava ancora in corso, e restava `running` per
/// ore con la sua riga ⏳. Un passo «fine exit=N» chiude il lavoro con quel codice: N diverso da 0 è un guasto, detto una volta.
#[tokio::test]
async fn a_step_saying_fine_exit_closes_the_job_with_that_code() {
    let h = Harness::new("fine-exit", "printf mai");
    let id = h.owner_job("p1", "prova dello strumento", day());
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ provo lo strumento\nfine exit=5\n");
    h.tick(day() + 15 * MIN).await;
    let (state, code): (String, Option<i64>) = h.db.lock().unwrap().query_row("SELECT state, exit_code FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((state.as_str(), code), ("failed", Some(5)), "{:?}", h.texts());
    h.tick(day() + 16 * MIN).await;
    h.tick(day() + 90 * MIN).await;
    let fails: Vec<String> = h.texts().into_iter().filter(|t| t.contains("fallito")).collect();
    assert_eq!(fails, ["❌ prova dello strumento: fallito (codice 5)"], "{:?}", h.texts());
    assert!(!h.texts().iter().any(|t| t.contains("ancora in corso")), "{:?}", h.texts());
    h.done();
}

/// «fine exit=0» chiude bene, e vale anche per il risultato di un agente senza passo in live-work.
#[tokio::test]
async fn fine_exit_zero_ends_the_job_without_a_failure_line() {
    let h = Harness::new("fine-exit-0", "printf mai");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca", day());
    h.probe.set_live(vec![agent_row("working")]);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET result = 'fine exit=0\n\nTutto fatto.' WHERE id = ?1", [id]).unwrap();
    h.tick(day() + 15 * MIN).await;
    assert_eq!(h.state(id).0, "ended");
    assert!(!h.texts().iter().any(|t| t.contains("fallito") || t.contains("ancora in corso")), "{:?}", h.texts());
    h.done();
}

// 18/12, Consorzio thread: the ⏳ lines told nothing. «15 min, stima non data» after the estimate had been given, a raw
// API error as «Ultimo passo», the CPU of other apps, a `MEDIA:` path instead of the picture, «oltre la stima di 40 min»
// every hour, three lines for three sub-jobs. The tests below take the real texts of those lines as their cases.

/// A job registered by turn `turn` in the owner's group thread (a project channel), not a new turn of its own.
#[allow(clippy::too_many_arguments)]
fn group_job(h: &Harness, turn: i64, kind: &str, reference: &str, label: &str, started: i64) -> i64 {
    let meta = serde_json::to_string(&owner_dm()).unwrap();
    bg::register(
        &h.db,
        &NewJob { turn_id: turn, key: "discord:g", channel: "whatsapp", chat: "g", thread: Some("th1"), chat_type: "group", topic_id: "T1", kind, reference, label, eta_min: None, meta: &meta, wakes: true, started },
    )
    .unwrap()
}

fn working_agent(id: &str, preview: &str) -> Value {
    json!({"kind": "agent", "id": id, "name": id, "state": "working", "preview": preview, "startedAt": iso(day())})
}

/// Before: «⏳ Revisione offerta Consorzio: come migliorarla: è ancora in corso, 15 min, manca circa 25 min» and then
/// «⏳ Revisore offerta Consorzio prima della pubblicazione: è ancora in corso, 15 min, stima non data». The second agent
/// continues the same work in the same thread: it keeps the work's name, clock and estimate.
/// @covers CHANNELS-PROGRESS-01
#[tokio::test]
async fn a_new_job_in_the_same_thread_keeps_the_name_the_clock_and_the_estimate_of_the_work() {
    let h = Harness::new("work-joined", "printf mai");
    let t1 = h.turn("g", "group", &owner_dm());
    let a = group_job(&h, t1, "agent", "a1", "Revisione offerta Consorzio: come migliorarla", day());
    assert_eq!(jarvis_channels::launch::eta_from_announcement(&h.db, t1, "Lancio la revisione, ci vogliono circa 40 minuti.", day()), 1);
    h.probe.set_live(vec![working_agent("a1", "Bash: npm test")]);
    h.tick(day() + 15 * MIN).await;
    assert_eq!(h.texts(), ["⏳ Revisione offerta Consorzio: come migliorarla: in corso da 15 min, manca circa 25 min"]);
    bg::settle(&h.db, a, "closed", None, day() + 20 * MIN);
    let t2 = h.turn("g", "group", &owner_dm());
    group_job(&h, t2, "agent", "a2", "Revisore offerta Consorzio prima della pubblicazione", day() + 22 * MIN);
    h.probe.set_live(vec![working_agent("a2", "Bash: npm test")]);
    h.tick(day() + 23 * MIN).await;
    assert_eq!(h.texts().len(), 1, "no «partito» for a step of a work already under way: {:?}", h.texts());
    h.tick(day() + 37 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ Revisione offerta Consorzio: come migliorarla: in corso da 37 min, manca circa 3 min");
    h.done();
}

/// Before: «…: è ancora in corso, 15 min, manca circa 25 min» and, for the next task given to the same agent, «…: è ancora
/// in corso, 15 min, manca circa 45 min», with no word that the estimate went up.
#[tokio::test]
async fn an_estimate_that_goes_up_is_told_as_revised() {
    let h = Harness::new("eta-rivista", "printf mai");
    let t1 = h.turn("g", "group", &owner_dm());
    let a = group_job(&h, t1, "agent", "a1", "Revisione offerta Consorzio: come migliorarla", day());
    h.probe.set_live(vec![working_agent("a1", "Rileggo i testi dell'offerta, circa 25 min.")]);
    h.tick(day() + 15 * MIN).await;
    assert_eq!(h.texts(), ["⏳ Revisione offerta Consorzio: come migliorarla: in corso da 15 min, manca circa 25 min. Rileggo i testi dell'offerta, circa 25 min."]);
    // the same agent gets a new task: a new row of the register, the same work
    bg::settle(&h.db, a, "closed", None, day() + 20 * MIN);
    let t2 = h.turn("g", "group", &owner_dm());
    group_job(&h, t2, "agent", "a1", "Revisione offerta Consorzio: come migliorarla", day() + 25 * MIN);
    h.probe.set_live(vec![working_agent("a1", "Sistemo le immagini della pagina, ancora circa 45 min.")]);
    h.tick(day() + 40 * MIN).await;
    assert_eq!(
        h.texts().last().unwrap(),
        "⏳ Revisione offerta Consorzio: come migliorarla: in corso da 40 min, stima rivista: manca circa 45 min, era 25 min. Sistemo le immagini della pagina, ancora circa 45 min."
    );
    h.done();
}

/// Before: «…: è ancora in corso, 2 h 30 min, oltre la stima di 40 min. Ultimo passo: ⚠️ API 429: usage window exhausted,
/// resets at 2026-12-23T04:00:00.000Z», then «…3 h 30 min, oltre la stima di 40 min. Ultimo passo: In testa ci sono Calendr
/// al 99% di CPU…». What the person needs is that the work is stopped and until when, in local time.
/// @covers CHANNELS-PROGRESS-01
#[tokio::test]
async fn a_quota_error_is_told_as_what_stops_the_work_and_until_when() {
    let h = Harness::new("quota-fermo", "printf mai");
    let id = h.owner_job("p1", "Offerta Consorzio su armonia.io", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET eta_min = 40 WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    for m in [15, 45, 90] {
        h.tick(day() + m * MIN).await;
    }
    h.probe.set_output("p1", "⚠️ API 429: usage window exhausted, resets at 2026-11-06T04:00:00.000Z\n");
    h.tick(day() + 150 * MIN).await;
    assert_eq!(h.texts().last().unwrap(), "⏳ Offerta Consorzio su armonia.io: in corso da 2 h 30 min, fermo: quota Claude finita, riparte il 06/11 alle 05:00");
    h.probe.set_output("p1", "In testa ci sono Calendr al 99% di CPU e l'estensione di Tailscale al 90%: build e controlli sulla pagina andranno lenti.\n");
    h.tick(day() + 210 * MIN).await;
    h.tick(day() + 270 * MIN).await;
    let t = h.texts();
    assert!(t.iter().all(|l| !l.contains("CPU") && !l.contains("2026-") && !l.contains("API 429")), "{t:?}");
    assert!(t.iter().skip(3).all(|l| l.ends_with("fermo: quota Claude finita, riparte il 06/11 alle 05:00")), "{t:?}");
    h.done();
}

/// Before: «…3 h 30 min, oltre la stima di 40 min. Ultimo passo: …» and «…4 h 30 min, oltre la stima di 40 min; nessun
/// passo nuovo dalle 17:50». Past the estimate the line says it once, then what the work is still doing.
#[tokio::test]
async fn past_the_estimate_the_line_says_what_it_is_still_doing() {
    let h = Harness::new("oltre-stima", "printf mai");
    let id = h.owner_job("p1", "Offerta Consorzio su armonia.io", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET eta_min = 40 WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    h.probe.set_output("p1", "⏳ Correggo lo spazio sotto il prezzo\n");
    h.tick(day() + 45 * MIN).await;
    h.probe.set_output("p1", "⏳ Rifaccio le catture a 1440 e 375\n");
    h.tick(day() + 90 * MIN).await;
    h.tick(day() + 150 * MIN).await;
    assert_eq!(
        h.texts(),
        [
            "⏳ Offerta Consorzio su armonia.io: in corso da 45 min, oltre la stima di 40 min. Correggo lo spazio sotto il prezzo",
            "⏳ Offerta Consorzio su armonia.io: in corso da 90 min, oltre la stima, sta ancora facendo: Rifaccio le catture a 1440 e 375",
            "⏳ Offerta Consorzio su armonia.io: in corso da 2 h 30 min, oltre la stima; nessun passo nuovo dalle 12:30",
        ]
    );
    h.done();
}

/// Before: «…45 min, manca circa 15 min. Ultimo passo: MEDIA:/Users/x/.topics/media/consorzio-dove-sta-anteprima-1440.png».
/// The picture goes as the attachment of the line, once, and the path never reaches the chat.
#[tokio::test]
async fn a_picture_the_agent_produced_goes_with_the_line_instead_of_its_path() {
    let h = Harness::new("media", "printf mai");
    let png = h.dir.join("consorzio-dove-sta-anteprima-1440.png");
    std::fs::write(&png, b"png").unwrap();
    let png = std::fs::canonicalize(&png).unwrap().to_string_lossy().into_owned();
    h.job("1", "dm", &owner_dm(), "agent", "a1", "Offerta Consorzio su armonia.io", day());
    h.probe.set_live(vec![working_agent("a1", &format!("MEDIA:{png}"))]);
    h.tick(day() + 15 * MIN).await;
    h.tick(day() + 45 * MIN).await;
    let rows: Vec<(String, Option<String>)> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT text, media FROM outbox WHERE origin LIKE 'bg:%' ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(rows[0], ("⏳ Offerta Consorzio su armonia.io: in corso da 15 min, stima non data".to_string(), Some(png.clone())));
    assert_eq!(rows[1].1, None, "the same picture is not sent twice: {rows:?}");
    assert!(rows.iter().all(|r| !r.0.contains("MEDIA") && !r.0.contains(".png")), "{rows:?}");
    h.done();
}

/// Before: one line per sub-job, minutes apart, in the same thread. Jobs of the same work due in the same round are one
/// line under the work's name that names them; a sibling right after the work's line stays quiet.
#[tokio::test]
async fn sub_jobs_of_the_same_chat_make_one_line() {
    let h = Harness::new("una-riga", "printf mai");
    let t1 = h.turn("g", "group", &owner_dm());
    group_job(&h, t1, "agent", "a1", "Revisione offerta Consorzio: come migliorarla", day());
    group_job(&h, t1, "agent", "a2", "Ferma i due server di prova dell'offerta rimasti accesi", day());
    group_job(&h, t1, "agent", "a3", "Revisore offerta Consorzio prima della pubblicazione", day() + 5 * MIN);
    h.probe.set_live(vec![working_agent("a1", "Rileggo i prezzi della pagina."), working_agent("a2", "Bash: kill"), working_agent("a3", "Bash: npm test")]);
    h.tick(day() + 15 * MIN).await;
    assert_eq!(
        h.texts(),
        ["⏳ Revisione offerta Consorzio: come migliorarla: in corso da 15 min, stima non data. Rileggo i prezzi della pagina. Al lavoro anche: Ferma i due server di prova dell'offerta rimasti accesi"]
    );
    h.tick(day() + 20 * MIN).await;
    assert_eq!(h.texts().len(), 1, "a3 reaches its 15 minutes 5 minutes after the work's line: {:?}", h.texts());
    h.done();
}

/// The real steps of 17-18/12, as the line now reads them.
/// @covers CHANNELS-PROGRESS-01
#[test]
fn a_step_is_what_a_person_reads() {
    use jarvis_channels::tick::{blocker, human_step, step_media};
    device_in_rome();
    let now = utc(10, 0);
    assert_eq!(human_step("_(fermato prima di finire il turno: fermato con stop_agent)_", now), None);
    assert_eq!(human_step("In testa ci sono Calendr al 99% di CPU e l'estensione di Tailscale al 90%: build e controlli sulla pagina andranno lenti.", now), None);
    assert_eq!(human_step("MEDIA:/Users/x/.topics/media/consorzio-dove-sta-anteprima-1440.png", now), None);
    assert_eq!(human_step(r#"Earliest reset: 17:00"}} (retried 27 times over 683s without success)"#, now).as_deref(), Some(r#"Earliest reset: 17:00"}} (retried 27 times over 683s without success)"#));
    assert_eq!(blocker(r#"Earliest reset: 17:00"}} (retried 27 times over 683s without success)"#, now).as_deref(), Some("quota Claude finita, riparte alle 17:00"));
    assert_eq!(
        human_step("Screenshot intermedi, prima della correzione dello spazio: ~/.topics/media/consorzio-investimento-un-prezzo-fix-1440.png e -375.png.", now).as_deref(),
        Some("Screenshot intermedi, prima della correzione dello spazio.")
    );
    assert_eq!(human_step("Ho fermato il revisore con stop_agent e rilanciato la build.", now).as_deref(), Some("Ho fermato il revisore e rilanciato la build."));
    assert_eq!(blocker("⚠️ API 429: usage window exhausted, resets at 2026-11-23T04:00:00.000Z", now).as_deref(), Some("quota Claude finita, riparte il 23/11 alle 05:00"));
    assert_eq!(blocker("⚠️ API 429: usage window exhausted, resets at 2026-11-04T09:00:00.000Z", now), None, "a reset already past stops nothing");
    assert_eq!(human_step("⚠️ API 429: usage window exhausted, resets at 2026-11-04T09:00:00.000Z", now), None);
    assert_eq!(human_step("Fase A: cancelli statici verdi, commit", now).as_deref(), Some("Fase A: cancelli statici verdi, commit"));
    assert_eq!(human_step("controllo src/**/*.rs", now).as_deref(), Some("controllo src/**/*.rs"));
    assert_eq!(step_media("MEDIA:/nessun/file/così.png"), None, "only a file that exists");
}

/// Card 15b4404f: a lost job in a group whose agent answers NO_REPLY to the extra round used to end in silence.
/// Since 21/12 the round itself ends with the code's line in the origin chat, once: nothing relaunched, so it says so.
#[tokio::test]
async fn a_lost_job_whose_agent_stays_silent_is_announced_in_its_chat_once() {
    let h = Harness::new("lost-silent", "printf NO_REPLY");
    let id = h.job("g1", "group", &guest_group(), "command", "p9", "pubblica offerta", day());
    h.probe.set_scripts(vec![script("altro", "running", None, false)]);
    for m in [20, 21, 22, 23] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "lost");
    let said: Vec<_> = h.lines().into_iter().filter(|l| l.0 == format!("bg:{id}:perso_detto")).collect();
    assert_eq!(said.len(), 1, "{:?}", h.lines());
    assert_eq!(said[0].1, "g1", "to the chat the job came from");
    assert_eq!(said[0].3, "⚠️ «pubblica offerta» si era perso dalle 11:23: non sono riuscito a rilanciarlo.");
    h.tick(day() + 60 * MIN).await;
    h.tick(day() + 90 * MIN).await;
    assert_eq!(h.lines().iter().filter(|l| l.0 == format!("bg:{id}:perso_detto")).count(), 1, "once only");
    assert_eq!(h.calls().len(), 1, "one round, never a second");
    h.done();
}

/// One relaunch in the messages of the topic, as the agent makes it in the round: `run_command` with `retry_of`, in the
/// shape `GET /messages` really serves (outcome in `detail.output`, no `toolCall.result`).
fn relaunch_msgs(new: &str, of: &str) -> Value {
    json!({"messages": [{"id": "m1", "role": "assistant", "blocks": [{"kind": "tool", "toolCall": {"id": "tc1", "name": "run_command", "status": "success",
        "args": {"command": "x", "description": "relaunch", "retry_of": of},
        "detail": {"type": "shell", "command": "x", "description": "relaunch", "output": format!("started · processId={new} · pid=7 · this topic gets a message with the outcome when it ends")}}}]}]})
}

/// The lines the code wrote about a lost job (`bg:<id>:perso_detto`).
fn lost_lines(h: &Harness, id: i64) -> Vec<String> {
    h.lines().into_iter().filter(|l| l.0 == format!("bg:{id}:perso_detto")).map(|l| l.3).collect()
}

/// Decision of 21/12: a lost job is relaunched by itself. The round asks the agent to check and relaunch once with
/// `retry_of`; the chat reads one line written by the code, «l'ho rilanciato», and no word to type.
#[tokio::test]
async fn a_lost_job_is_relaunched_once_and_the_chat_reads_one_line() {
    let h = Harness::new("lost-relaunch", "printf RILANCIATO");
    let id = h.owner_job("p9", "pubblica offerta", day());
    let mut retry = script("p-retry", "running", None, false);
    // starts during the round, which runs on the real clock
    retry["startedAt"] = json!(iso(store::now_ms() + 5_000));
    h.probe.set_scripts(vec![script("altro", "running", None, false), retry]);
    *h.probe.msgs.lock().unwrap() = Some(relaunch_msgs("p-retry", "p9"));
    for m in [20, 21, 22, 23] {
        h.tick(day() + m * MIN).await;
    }
    assert_eq!(h.state(id).0, "lost");
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "one round: {calls:?}");
    assert!(calls[0].contains("retry_of=p9") && calls[0].contains("FATTO") && calls[0].contains("una volta sola"), "{}", calls[0]);
    let chain: Vec<(String, i64, i64)> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT ref, attempt, COALESCE(root_job_id, id) FROM bg_jobs ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(chain, [("p9".to_string(), 1, id), ("p-retry".to_string(), 2, id)]);
    assert_eq!(lost_lines(&h, id), ["⚠️ «pubblica offerta» si era perso dalle 11:23: l'ho rilanciato."]);
    h.tick(day() + 60 * MIN).await;
    h.tick(day() + 90 * MIN).await;
    assert_eq!(lost_lines(&h, id).len(), 1, "once only: {:?}", h.lines());
    assert_eq!(h.calls().len(), 1, "no second round");
    h.done();
}

/// The agent finds the lost job already did its work: no relaunch and no line about a loss.
#[tokio::test]
async fn a_lost_job_that_already_did_its_work_is_closed_as_done_without_a_loss_line() {
    let h = Harness::new("lost-done", "printf 'FATTO: la pagina risulta già pubblicata'");
    let id = h.owner_job("p9", "pubblica offerta", day());
    h.probe.set_scripts(vec![script("altro", "running", None, false)]);
    for m in [20, 21, 22, 23] {
        h.tick(day() + m * MIN).await;
    }
    h.tick(day() + 60 * MIN).await;
    assert!(lost_lines(&h, id).is_empty(), "{:?}", h.lines());
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_jobs"), 1, "no relaunch");
    assert!(!h.all_outbox_text().contains("FATTO"), "the answer of the round is not a message");
    h.done();
}

/// The relaunch is lost too: a round that only checks, then the final notice and no third launch.
#[tokio::test]
async fn a_lost_relaunch_gets_the_final_notice_and_no_other_relaunch() {
    let h = Harness::new("lost-twice", "printf RILANCIATO");
    let id = h.owner_job("p9", "pubblica offerta", day());
    let retry_at = store::now_ms() + 5_000;
    let mut retry = script("p-retry", "running", None, false);
    retry["startedAt"] = json!(iso(retry_at));
    h.probe.set_scripts(vec![script("altro", "running", None, false), retry]);
    *h.probe.msgs.lock().unwrap() = Some(relaunch_msgs("p-retry", "p9"));
    for m in [20, 21, 22, 23] {
        h.tick(day() + m * MIN).await;
    }
    let relaunch: i64 = h.db.lock().unwrap().query_row("SELECT id FROM bg_jobs WHERE ref = 'p-retry'", [], |r| r.get(0)).unwrap();
    // from here Topics no longer lists the relaunch
    h.probe.set_scripts(vec![script("altro", "running", None, false)]);
    for m in [20, 21, 22, 23, 60, 90] {
        h.tick(retry_at + m * MIN).await;
    }
    assert_eq!(h.state(relaunch).0, "lost");
    let said = lost_lines(&h, relaunch);
    assert_eq!(said.len(), 1, "{:?}", h.lines());
    assert!(said[0].starts_with("⚠️ «pubblica offerta» si è perso di nuovo dalle ") && said[0].ends_with(": non sono riuscito a rilanciarlo."), "{}", said[0]);
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(calls[1].contains("NON FATTO") && !calls[1].contains("retry_of"), "{}", calls[1]);
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_jobs"), 2, "no third launch");
    assert_eq!(lost_lines(&h, id).len(), 1);
    h.done();
}

/// Marks a job lost at `ended`, as the tick leaves it (`notified` 1 = round still owed, 2 = handled).
fn make_lost(h: &Harness, id: i64, ended: i64, notified: i64) {
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'lost', ended = ?2, notified = ?3 WHERE id = ?1", rusqlite::params![id, ended, notified]).unwrap();
}

/// A lost agent: `spawn_agent` takes no `retry_of`, so the round does not ask for it, and the one agent born in the answer
/// is the relaunch (same chain, attempt 2), told as «l'ho rilanciato».
#[tokio::test]
async fn a_lost_agent_is_relaunched_with_spawn_agent_and_linked_without_retry_of() {
    let h = Harness::new("lost-agent", "printf RILANCIATO");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca fornitori", day());
    make_lost(&h, id, day() + 360 * MIN, 1);
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a2", "name": "ricerca fornitori", "state": "running", "startedAt": iso(store::now_ms() + 5_000)})]);
    *h.probe.msgs.lock().unwrap() = Some(json!({"messages": []}));
    h.tick(day() + 361 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "one round: {calls:?}");
    assert!(calls[0].contains("spawn_agent") && !calls[0].contains("retry_of") && calls[0].contains("list_agents"), "{}", calls[0]);
    let chain: Vec<(String, i64, i64)> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT ref, attempt, COALESCE(root_job_id, id) FROM bg_jobs ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(chain, [("a1".to_string(), 1, id), ("a2".to_string(), 2, id)]);
    assert_eq!(lost_lines(&h, id), ["⚠️ «ricerca fornitori» si era perso dalle 17:00: l'ho rilanciato."]);
    h.done();
}

/// Lost jobs the code before the self-relaunch already handled (`notified` 2) get no line and no round on the first
/// start of the new code; a job lost after it gets its line as usual.
#[tokio::test]
async fn lost_jobs_handled_before_the_install_are_not_announced_again() {
    let h = Harness::new("lost-before-install", "printf mai");
    let old = h.owner_job("p-old", "copia vecchia", day());
    let pending = h.owner_job("p-pend", "copia in attesa", day());
    make_lost(&h, old, day() + 5 * MIN, 2);
    make_lost(&h, pending, day() + 5 * MIN, 1);
    // the database as it was before this version: no marker, so the next open runs the backfill
    h.db.lock().unwrap().execute("DELETE FROM once_done", []).unwrap();
    h.db.lock().unwrap().execute("DELETE FROM bg_notes WHERE mark = 'lost_told'", []).unwrap();
    drop(store::open(h.dir.join("channels.sqlite").to_str().unwrap()).unwrap());
    let fresh = h.owner_job("p-new", "copia nuova", day());
    make_lost(&h, fresh, day() + 5 * MIN, 2);
    h.probe.set_scripts(vec![script("altro", "running", None, false)]);
    h.tick(day() + 40 * MIN).await;
    h.tick(day() + 41 * MIN).await;
    assert!(lost_lines(&h, old).is_empty(), "{:?}", h.lines());
    assert_eq!(lost_lines(&h, fresh), ["⚠️ «copia nuova» si era perso dalle 11:05: non sono riuscito a rilanciarlo."]);
    // the one still owed a round keeps the new flow: its round and its line
    assert_eq!(lost_lines(&h, pending).len(), 1, "{:?}", h.lines());
    assert!(h.calls().iter().all(|c| !c.contains("copia vecchia")), "no round for the old one");
    h.done();
}

/// Decision of 21/12: nobody has to type a word to restart a lost job, and no turn carries a list of lost jobs.
#[test]
fn no_word_to_type_and_no_lost_jobs_block_are_left_in_the_sources() {
    for (name, src) in [("tick.rs", include_str!("../src/tick.rs")), ("engine.rs", include_str!("../src/engine.rs"))] {
        for gone in ["rifallo", "<lavori-persi>", "lost_jobs_note", "lost_note"] {
            assert!(!src.contains(gone), "{name} still has {gone}");
        }
    }
}

/// The body of `GET /api/scripts/<id>/end` as Topics writes it for a `run_command` that left the list
/// (`server/routes/processes.forgotten-end.test.ts` holds the server to these names).
fn end_body(id: &str, status: &str, exit: i64) -> Value {
    json!({"processId": id, "status": status, "exitCode": exit, "startedAt": iso(day()), "completedAt": iso(day() + 5 * MIN)})
}

/// The list as Topics answers it once ten newer commands pushed the finished one out of it.
fn others() -> Vec<Value> {
    (0..10).map(|i| script(&format!("newer-{i}"), "done", Some(0), false)).collect()
}

/// 22/12, job 3425: exit 0, push and page online, then «si era perso, era già fatto».
/// @covers CHANNELS-05
#[tokio::test]
async fn a_finished_command_that_left_the_list_is_not_announced_as_lost() {
    let h = Harness::new("forgotten-first", "printf 'FATTO'");
    let id = h.owner_job("p9", "pubblica offerta", day());
    h.probe.set_scripts(others());
    h.probe.ends.lock().unwrap().insert("p9".into(), end_body("p9", "done", 0));
    for m in [20, 21, 22, 23, 60] {
        h.tick(day() + m * MIN).await;
    }
    assert!(!h.all_outbox_text().contains("si era perso"), "{}", h.all_outbox_text());
    assert_ne!(h.state(id).0, "lost");
    let code: Option<i64> = h.db.lock().unwrap().query_row("SELECT exit_code FROM bg_jobs WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    assert_eq!(code, Some(0));
    h.done();
}

/// 21/12, job 3315: the third attempt had passed, then «non sono riuscito a rilanciarlo».
/// @covers CHANNELS-05
#[tokio::test]
async fn a_finished_third_attempt_that_left_the_list_gets_no_final_notice() {
    let h = Harness::new("forgotten-third", "printf 'FATTO'");
    let id = h.owner_job("p9", "prova", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET attempt = 3 WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(others());
    h.probe.ends.lock().unwrap().insert("p9".into(), end_body("p9", "done", 0));
    for m in [20, 21, 22, 23, 60] {
        h.tick(day() + m * MIN).await;
    }
    assert!(!h.all_outbox_text().contains("non sono riuscito a rilanciarlo"), "{}", h.all_outbox_text());
    assert_ne!(h.state(id).0, "lost");
    h.done();
}

/// From the second attempt on, the loss is checked before it is told: a round that relaunches nothing.
/// @covers CHANNELS-05
#[tokio::test]
async fn a_lost_relaunch_is_checked_first_and_stays_silent_when_it_had_its_effect() {
    let h = Harness::new("lost-again-done", "printf 'FATTO'");
    let id = h.owner_job("p9", "prova", day());
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET attempt = 3 WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(others());
    for m in [20, 21, 22, 23, 60, 90] {
        h.tick(day() + m * MIN).await;
    }
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("FATTO") && !calls[0].contains("retry_of"), "{}", calls[0]);
    assert!(lost_lines(&h, id).is_empty(), "{:?}", h.lines());
    h.done();
}

/// A sub-agent launched only to check joins the chain: the answer FATTO still wins over it.
/// @covers CHANNELS-05
#[tokio::test]
async fn a_checking_agent_does_not_turn_done_into_relaunched() {
    let h = Harness::new("lost-checker", "printf 'FATTO'");
    let id = h.job("1", "dm", &owner_dm(), "agent", "a1", "ricerca fornitori", day());
    make_lost(&h, id, day() + 360 * MIN, 1);
    h.probe.set_live(vec![json!({"kind": "agent", "id": "a2", "name": "controllo", "state": "running", "startedAt": iso(store::now_ms() + 5_000)})]);
    *h.probe.msgs.lock().unwrap() = Some(json!({"messages": []}));
    h.tick(day() + 361 * MIN).await;
    assert!(lost_lines(&h, id).is_empty(), "{:?}", h.lines());
    h.done();
}

/// The one-off marker and its fix land together: a fix that fails leaves no marker, so the next start runs it again.
#[test]
fn a_one_off_fix_that_fails_leaves_no_done_marker() {
    let h = Harness::new("once-done-atomic", "printf mai");
    let id = h.owner_job("p-old", "copia vecchia", day());
    make_lost(&h, id, day(), 2);
    let file = h.dir.join("channels.sqlite");
    {
        let c = h.db.lock().unwrap();
        c.execute("DELETE FROM once_done", []).unwrap();
        c.execute("CREATE TRIGGER no_notes BEFORE INSERT ON bg_notes BEGIN SELECT RAISE(ABORT, 'no'); END", []).unwrap();
    }
    drop(store::open(file.to_str().unwrap()).unwrap());
    assert_eq!(count(&h, "SELECT COUNT(*) FROM once_done WHERE name = 'lost_told_backfill'"), 0);
    h.db.lock().unwrap().execute("DROP TRIGGER no_notes", []).unwrap();
    drop(store::open(file.to_str().unwrap()).unwrap());
    assert_eq!(count(&h, "SELECT COUNT(*) FROM once_done WHERE name = 'lost_told_backfill'"), 1);
    assert_eq!(count(&h, "SELECT COUNT(*) FROM bg_notes WHERE mark = 'lost_told'"), 1);
    h.done();
}

/// A message leaving for the chat at `at`, through the outbox like the real ones (`invio:<turn>`, `manda:`).
fn say_at(h: &Harness, origin: &str, at: i64, text: &str) {
    let outbox = Outbox::new(h.db.clone(), HashMap::new(), Some(Arc::new(move || at)));
    outbox.enqueue(jarvis_channels::outbox::Message { channel: "whatsapp", chat: "1", thread: Some("th1"), text, origin, media: None });
}

fn turn_of(h: &Harness, job: i64) -> i64 {
    h.db.lock().unwrap().query_row("SELECT turn_id FROM bg_jobs WHERE id = ?1", [job], |r| r.get(0)).unwrap()
}

fn progress_lines(h: &Harness) -> Vec<String> {
    h.lines().into_iter().filter(|l| l.0.starts_with("bg:")).map(|l| l.3).collect()
}

// the sentences of 22/12, as they left for the chat
const SLIPS_TO_13_30: &str = "⏳ Sito r47: le correzioni sono finite, compresi i collegamenti che ora stanno al massimo su 3 righe da 768 px in su. Il revisore la sta riguardando, quindi la consegna slitta alle 13:30.";
const DELIVERS_BY_19: &str = "Preso: faccio ripassare da capo al nuovo Opus tutti i tuoi feedback, con mockup, mano e braccio rifatti per primi. Te lo consegno qui come r48 con le affiancate entro le 19:00.";

/// 22/12 12:19: «in corso da 18 h 12 min, oltre la stima di 18 h 8 min» fifteen minutes after «la consegna slitta alle
/// 13:30», said by a send no turn owns (`manda:`): one work runs in the thread, so the time is its own.
/// @covers CHANNELS-PROGRESS-01
#[tokio::test]
async fn a_delivery_moved_by_voice_is_the_estimate_of_the_progress_line() {
    let h = Harness::new("due-moved", "printf mai");
    let started = utc(17, 7) - DAY;
    let id = h.owner_job("p1", "Sito r47", started);
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET eta_min = 1088 WHERE id = ?1", [id]).unwrap();
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    say_at(&h, "manda:", utc(11, 4), SLIPS_TO_13_30);
    // a step with a duration of its own does not take the place of the time told to the person
    h.probe.set_output("p1", "Il revisore ricontrolla, circa 5 min\n");
    h.tick(utc(11, 19)).await;
    let t = progress_lines(&h);
    // 71 minutes: the line writes hours from two on
    assert!(t.last().unwrap().contains("manca circa 71 min"), "{t:?}");
    h.done();
}

/// 22/12 14:43: «Te lo consegno qui come r48 … entro le 19:00», then four lines «stima non data».
/// @covers CHANNELS-PROGRESS-01
#[tokio::test]
async fn a_delivery_time_said_at_launch_is_told_by_the_first_progress_line() {
    let h = Harness::new("due-launch", "printf mai");
    let id = h.owner_job("p1", "Sito r48", utc(13, 44));
    h.probe.set_scripts(vec![script("p1", "running", None, false)]);
    say_at(&h, &format!("invio:{}", turn_of(&h, id)), utc(13, 43), DELIVERS_BY_19);
    h.tick(utc(13, 59)).await;
    let t = progress_lines(&h);
    assert!(t.last().unwrap().contains("in corso da 15 min, manca circa 4 h 1 min"), "{t:?}");
    h.done();
}

/// With two works in a thread the time belongs to the work of the turn that says it; said by no turn, to neither.
/// @covers CHANNELS-PROGRESS-01
#[tokio::test]
async fn in_a_thread_with_two_works_the_time_stays_with_the_turn_that_said_it() {
    let h = Harness::new("due-two", "printf mai");
    let a = h.owner_job("p1", "landing", day());
    // an hour earlier: two works, not two jobs of one
    h.owner_job("p2", "fatture", day() - 60 * MIN);
    h.probe.set_scripts(vec![script("p1", "running", None, false), script("p2", "running", None, false)]);
    say_at(&h, &format!("turno:{}", turn_of(&h, a)), day() + MIN, "La landing: te la consegno entro le 13:00.");
    say_at(&h, "manda:", day() + 2 * MIN, "La consegna slitta alle 18:00.");
    h.tick(day() + 16 * MIN).await;
    let said = progress_lines(&h).join("\n");
    let line = |name: &str| said.lines().find(|l| l.contains(name)).unwrap_or_else(|| panic!("{said}")).to_string();
    assert!(line("landing").contains("manca circa 104 min"), "{said}");
    assert!(line("fatture").contains("stima non data"), "{said}");
    h.done();
}
