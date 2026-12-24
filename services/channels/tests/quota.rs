//! Claude senza quota (06/11, 17:07-18:50: 16 turni falliti, «riprova tra qualche minuto» falso, il coordinatore del
//! Punto in errore ogni 10 minuti). Orologio finto: le 17:07 del 06/11 a Roma, ritorno alle 19:00.
mod common;
use common::{device_in_rome, rome};
use jarvis_channels::bg::{self, NewJob};
use jarvis_channels::channel::Inbound;
use jarvis_channels::launch::Probe;
use jarvis_channels::cron::{Deliver, Job, Run, Schedule, Scheduler};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::sync::Arc;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
/// Il testo vero dei turni di Topics il 06/11: l'ora del ritorno non c'è.
const CREDIT: &str = "⚠️ API 400: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Your credit balance is too low to access the Anthropic API.\"}} ";
const FIVE_HOURS: &str = "You've hit your limit · resets 7pm (Europe/Rome) ";

/// Il motore finto: con `quota` fallisce con quel testo davanti, senza risponde «risposta: <messaggio>».
fn engine(quota: Option<&str>) -> TurnConfig {
    let cmd = match quota {
        Some(q) => vec![BIN.into(), "fake-engine".into(), q.into(), "0".into(), "1".into()],
        None => vec![BIN.into(), "fake-engine".into(), "risposta: ".into()],
    };
    TurnConfig { cmd, max_seconds: 20 }
}

fn rules() -> Rules {
    Rules {
        owners: vec!["f:7".into()],
        dm: HashMap::from([("f".to_string(), vec!["7".to_string()])]),
        groups: vec![Group { channel: "f".into(), chat: "g".into(), active: true, ..Default::default() }],
        ..Default::default()
    }
}

/// Una coda col motore dato e l'ora finta; la chat principale del proprietario è «owner».
fn queue(db: &Db, quota: Option<&str>, now: i64) -> Arc<TurnQueue> {
    device_in_rome();
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let q = TurnQueue::new(db.clone(), outbox, engine(quota), rules());
    q.set_clock(Some(now));
    q.set_main_chat(Some(Deliver { channel: "f".into(), chat: "owner".into(), thread: None }));
    // nessun hub: l'ora viene dal testo, o è una stima
    q.set_pace_url("http://127.0.0.1:9/api/pace");
    q
}

fn owner_dm(text: &str) -> Inbound {
    Inbound { channel: "f".into(), account: "default".into(), chat: "dm7".into(), user: "7".into(), chat_type: "dm", text: text.into(), msg_id: Some(format!("dm-{text}")), ..Default::default() }
}

fn in_group(user: &str, text: &str) -> Inbound {
    Inbound { channel: "f".into(), account: "default".into(), chat: "g".into(), user: user.into(), chat_type: "group", text: text.into(), msg_id: Some(format!("g-{user}-{text}")), ..Default::default() }
}

/// Le righe in uscita: (chat, testo, origine).
fn outbox(db: &Db) -> Vec<(String, String, String)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT chat, text, origin FROM outbox ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().filter_map(Result::ok).collect()
}

fn statuses(db: &Db) -> Vec<(String, String)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text, status FROM turns ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect()
}

/// Un finto hub: risponde `body` a qualunque richiesta (le righe di `/api/pace`).
fn fake_hub(body: String) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/api/pace", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
        }
    });
    url
}

/// Punto 1: l'errore di quota si riconosce. Chi scrive non riceve più «riprova tra qualche minuto», e il turno non
/// risulta fallito (il controllo di salute non lo conta). Un guasto qualsiasi resta com'era.
#[tokio::test]
async fn a_quota_error_is_recognised_and_nobody_is_told_to_retry_in_a_few_minutes() {
    let db = store::open(":memory:").unwrap();
    let q = queue(&db, Some(CREDIT), rome(6, 17, 7));
    assert!(q.receive(&owner_dm("mandami il riepilogo")));
    q.idle().await;
    let out = outbox(&db);
    assert!(out.iter().all(|(_, t, _)| !t.contains("riprova tra qualche minuto")), "06/11: era falso per due ore: {out:?}");
    assert_eq!(statuses(&db), [("mandami il riepilogo".to_string(), "held".to_string())], "il messaggio aspetta la quota, non è un guasto");
    // controprova: un guasto che non è di quota e non passa da solo (un 4xx dell'API) si dice come prima. Non «Topics non risponde»: dal
    // 01/12 per un messaggio del proprietario è un guasto che passa, e il turno aspetta e riprova (tests/owner_retry.rs)
    let db2 = store::open(":memory:").unwrap();
    let broken = queue(&db2, Some("API 400 invalid_request_error "), rome(6, 17, 7));
    assert!(broken.receive(&owner_dm("ciao")));
    broken.idle().await;
    assert!(outbox(&db2).iter().any(|(_, t, _)| t.contains("riprova tra qualche minuto")));
    assert_eq!(statuses(&db2)[0].1, "failed");
}

/// Punto 2: al primo errore una riga sola al proprietario con l'ora del ritorno, mai una per turno. L'ora viene dal testo
/// dell'errore; se non c'è, dall'hub (`/api/pace`, il 06/11 alle 17:07: il primo account libero alle 19:00).
#[tokio::test]
async fn owner_gets_one_line_per_block_with_the_return_time() {
    let db = store::open(":memory:").unwrap();
    let now = rome(6, 17, 7);
    let q = queue(&db, Some(CREDIT), now);
    let rows = serde_json::json!([
        {"provider": "claude", "account": "hi@example.org", "login": "ok", "used": 100, "resetsAt": rome(8, 10, 0), "fiveHour": null, "status": "esaurito"},
        {"provider": "claude", "account": "owner@example.com", "login": "ok", "used": 100, "resetsAt": rome(11, 5, 0), "fiveHour": null, "status": "esaurito"},
        {"provider": "claude", "account": "bot@example.com", "login": "ok", "used": 61, "resetsAt": rome(12, 13, 0), "fiveHour": {"used": 100, "resetsAt": rome(6, 19, 0)}, "status": "veloce"}
    ]);
    q.set_pace_url(&fake_hub(rows.to_string()));
    assert!(q.receive(&owner_dm("primo")));
    q.idle().await;
    assert!(q.receive(&owner_dm("secondo")));
    assert!(q.receive(&in_group("7", "anche nel gruppo")));
    q.idle().await;
    let lines: Vec<_> = outbox(&db).into_iter().filter(|(_, _, o)| o == "quota:topics").collect();
    assert_eq!(lines.len(), 1, "una riga per blocco, non una per turno: {lines:?}");
    let (chat, text, _) = &lines[0];
    assert_eq!(chat, "dm7", "nella chat dove Owner ha scritto");
    assert!(text.contains("fino alle 19:00"), "l'ora del ritorno dall'hub: {text}");
    // il muro degli ospiti ha il suo blocco, con l'ora scritta nell'errore di Claude: una riga nella chat principale
    let db = store::open(":memory:").unwrap();
    let q = queue(&db, Some("You've hit your weekly limit · resets Nov 11 at 5am (Europe/Rome) "), now);
    assert!(q.receive(&in_group("9", "ci sei?")));
    q.idle().await;
    assert!(q.receive(&in_group("8", "e il preventivo?")));
    q.idle().await;
    let lines: Vec<_> = outbox(&db).into_iter().filter(|(_, _, o)| o == "quota:muro").collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0].0, "owner");
    assert!(lines[0].1.contains("fino a mer 11/11 alle 5:00"), "{}", lines[0].1);
}

/// Punto 3: i messaggi del proprietario (privato e suoi nei gruppi) aspettano e ripartono da soli al ritorno, una volta.
/// Quello dell'ospite no: riceve l'ora a cui riscrivere e basta.
#[tokio::test]
async fn owners_messages_resume_by_themselves_at_the_reset_and_guests_never_do() {
    let db = store::open(":memory:").unwrap();
    let blocked = queue(&db, Some(FIVE_HOURS), rome(6, 17, 7));
    assert!(blocked.receive(&owner_dm("a")));
    assert!(blocked.receive(&in_group("7", "b")));
    blocked.idle().await;
    assert!(blocked.receive(&in_group("9", "c")));
    blocked.idle().await;
    let st = statuses(&db);
    assert_eq!(st, [("a".into(), "held".into()), ("b".into(), "held".into()), ("c".into(), "quota".into())], "solo Owner aspetta: {st:?}");
    let guest: Vec<_> = outbox(&db).into_iter().filter(|(c, t, _)| c == "g" && t.starts_with("❌")).collect();
    assert_eq!(guest.len(), 1, "l'ospite sa quando riscrivere: {guest:?}");
    assert!(guest[0].1.contains("torna alle 19:00"), "{}", guest[0].1);
    // la quota torna: la stessa coda (lo stato è nel database) con un motore che risponde
    let back = queue(&db, None, rome(6, 18, 59));
    assert_eq!(back.quota_tick(rome(6, 18, 59)), 0, "prima dell'ora annunciata non riparte niente");
    back.set_clock(Some(rome(6, 19, 1) + 1000));
    assert_eq!(back.quota_tick(rome(6, 19, 1) + 1000), 2, "alle 19:01 ripartono i due messaggi del proprietario");
    back.idle().await;
    assert_eq!(back.quota_tick(rome(6, 19, 2)), 0, "una volta sola");
    let st = statuses(&db);
    assert_eq!(st[0].1, "done");
    assert_eq!(st[1].1, "done");
    assert_eq!(st[2].1, "quota", "l'ospite non si riprende da solo");
    // le due chat lavorano in parallelo: l'ordine fra loro non conta
    let mut answers: Vec<_> = outbox(&db).into_iter().filter(|(_, t, _)| t.starts_with("risposta: ")).map(|(c, t, _)| format!("{c} {t}")).collect();
    answers.sort();
    assert_eq!(answers, ["dm7 risposta: a", "g risposta: b"], "ogni risposta nella sua chat, nessuna all'ospite");
}

/// Punto 4: durante il blocco i cron con agente non partono e non scrivono errori; ripartono al prossimo orario.
#[tokio::test]
async fn agent_crons_skip_their_round_without_errors_while_claude_has_no_quota() {
    let db = store::open(":memory:").unwrap();
    let q = queue(&db, Some(FIVE_HOURS), rome(6, 17, 10));
    let outbox_w = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let sch = Scheduler::new(db.clone(), outbox_w, Arc::clone(&q));
    sch.set_role(jarvis_channels::cron::RoleSource::Fixed(jarvis_channels::cron::HostState::fixed(jarvis_channels::cron::Role::All)));
    *sch.main_chat.lock().unwrap() = Some(Deliver { channel: "f".into(), chat: "owner".into(), thread: None });
    let job = Job {
        id: "punto".into(),
        name: "Coordinatore del Punto".into(),
        paused: false,
        schedule: Schedule::Cron { expr: "*/10 * * * *".into(), tz: None },
        run: Run::Agent { prompt: "chiudi le cose aperte".into(), agent: None, model: None },
        deliver: Some(Deliver { channel: "f".into(), chat: "coordinatore".into(), thread: None }),
        host: None,
    host_reason: None,
    };
    let set_clock = |ms: i64| *sch.clock.lock().unwrap() = chrono::DateTime::from_timestamp_millis(ms);
    // 17:10: il giro trova la quota finita
    set_clock(rome(6, 17, 10));
    assert!(sch.fire(&job).await, "il primo giro parte: ancora non si sa");
    q.idle().await;
    // 17:20 e 17:30: il blocco è noto, il giro non parte
    for m in [20, 30] {
        set_clock(rome(6, 17, m));
        assert!(!sch.fire(&job).await, "17:{m}: niente giro");
    }
    let turns: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM turns", [], |r| r.get(0)).unwrap();
    assert_eq!(turns, 1, "nessun turno nuovo durante il blocco");
    let runs: Vec<String> = db.lock().unwrap().prepare("SELECT status FROM cron_runs ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().filter_map(Result::ok).collect();
    assert_eq!(runs, ["skipped", "skipped", "skipped"], "nessun errore: {runs:?}");
    let listing = jarvis_channels::cron::listing(&db, std::slice::from_ref(&job), chrono::Utc::now());
    assert_eq!(listing["jobs"][0]["state"]["consecutiveErrors"], 0, "il Punto non lo vede rotto");
    let out = outbox(&db);
    assert!(out.iter().all(|(c, _, _)| c != "coordinatore"), "niente errori nella chat del job: {out:?}");
    assert_eq!(out.iter().filter(|(c, _, o)| c == "owner" && o == "quota:topics").count(), 1, "al proprietario la riga del blocco, una: {out:?}");
    // 19:10: la quota è tornata, il giro al suo orario parte
    let back = queue(&db, None, rome(6, 19, 10));
    let sch = Scheduler::new(db.clone(), Arc::new(Outbox::new(db.clone(), HashMap::new(), None)), Arc::clone(&back));
    sch.set_role(jarvis_channels::cron::RoleSource::Fixed(jarvis_channels::cron::HostState::fixed(jarvis_channels::cron::Role::All)));
    *sch.clock.lock().unwrap() = chrono::DateTime::from_timestamp_millis(rome(6, 19, 10));
    assert!(sch.fire(&job).await);
    back.idle().await;
    let last: String = db.lock().unwrap().query_row("SELECT status FROM cron_runs ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(last, "ok");
}

/// Un blocco scoperto di notte da un cron non sveglia il proprietario: la riga parte al mattino, se il blocco dura ancora.
#[tokio::test]
async fn a_block_found_at_night_is_said_in_the_morning() {
    let db = store::open(":memory:").unwrap();
    let q = queue(&db, Some("You've hit your limit · resets 10am (Europe/Rome) "), rome(6, 23, 30));
    let sch = Scheduler::new(db.clone(), Arc::new(Outbox::new(db.clone(), HashMap::new(), None)), Arc::clone(&q));
    sch.set_role(jarvis_channels::cron::RoleSource::Fixed(jarvis_channels::cron::HostState::fixed(jarvis_channels::cron::Role::All)));
    *sch.clock.lock().unwrap() = chrono::DateTime::from_timestamp_millis(rome(6, 23, 30));
    let job = Job { id: "notte".into(), name: "Attriti dei turni".into(), paused: false, schedule: Schedule::Cron { expr: "40 3 * * *".into(), tz: None }, run: Run::Agent { prompt: "x".into(), agent: None, model: None }, deliver: None, host: None, host_reason: None };
    assert!(sch.fire(&job).await);
    q.idle().await;
    let said = |db: &Db| outbox(db).into_iter().filter(|(_, _, o)| o == "quota:topics").collect::<Vec<_>>();
    assert!(said(&db).is_empty(), "di notte niente");
    q.quota_tick(rome(7, 7, 59));
    assert!(said(&db).is_empty(), "alle 7:59 ancora notte");
    q.quota_tick(rome(7, 8, 0));
    q.quota_tick(rome(7, 8, 1));
    let lines = said(&db);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].1.contains("fino alle 10:00"), "{}", lines[0].1);
}

/// il proprietario prova sempre: se un suo messaggio passa prima dell'ora annunciata (il credito ricaricato, un account
/// liberato), il blocco finisce e quelli in attesa ripartono subito, nell'ordine.
#[tokio::test]
async fn a_message_that_gets_through_early_ends_the_block() {
    let db = store::open(":memory:").unwrap();
    let blocked = queue(&db, Some(FIVE_HOURS), rome(6, 17, 7));
    assert!(blocked.receive(&owner_dm("prima")));
    blocked.idle().await;
    let back = queue(&db, None, rome(6, 17, 40));
    assert!(back.receive(&owner_dm("ho ricaricato il credito")));
    back.idle().await;
    // un turno chiuso bene non tiene il testo: contano gli stati
    let st: Vec<String> = statuses(&db).into_iter().map(|(_, s)| s).collect();
    assert_eq!(st, ["done", "done"], "il messaggio fermo è ripartito senza aspettare le 19:00");
    assert!(jarvis_channels::quota::active(&db, jarvis_channels::quota::TOPICS, rome(6, 17, 41)).is_none(), "il blocco è finito");
}

/// Il turno fermo è nato all'ora finta `at`, non a quella del Mac: `created` e `held_since` li scrive l'orologio vero.
fn held_at(db: &Db, at: i64) {
    db.lock().unwrap().execute("UPDATE turns SET created = ?1, meta = json_set(meta, '$.held_since', ?1) WHERE status = 'held' AND key NOT LIKE 'cron:%'", [at]).unwrap();
}

/// Il guasto del 07-08/11: il credito API restava finito per giorni, la domanda del proprietario (privato) veniva lasciata dopo
/// tre rilanci, un'ora e mezza, e nessuno glielo diceva. Ora i rilanci durano finché dura la mezza giornata di attesa e,
/// quando la domanda si lascia, una riga nella sua chat dice quale e perché, una volta sola.
#[tokio::test]
async fn a_question_held_for_credit_is_retried_for_half_a_day_and_when_left_the_chat_is_told_once() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some(CREDIT), t0);
    assert!(q.receive(&owner_dm("qualche alternativa economica ma potentissima per il sito")));
    q.idle().await;
    assert_eq!(statuses(&db)[0].1, "held");
    held_at(&db, t0);
    // il credito non torna: ogni mezz'ora (il blocco senza ora dura mezz'ora) un rilancio che fallisce di nuovo
    let mut t = t0;
    for _ in 0..8 {
        t += 31 * 60_000;
        let q = queue(&db, Some(CREDIT), t);
        q.set_clock(Some(t));
        q.quota_tick(t);
        q.idle().await;
    }
    assert_eq!(statuses(&db)[0].1, "held", "dopo 4 ore e mezza la domanda aspetta ancora: {:?}", outbox(&db));
    assert!(outbox(&db).iter().all(|(_, _, o)| !o.starts_with("quota:lasciato")), "niente è stato lasciato: {:?}", outbox(&db));
    // oltre mezza giornata la risposta non serve più: si lascia, e chi l'ha scritta lo sa
    let late = t0 + 13 * 3_600_000;
    let q = queue(&db, Some(CREDIT), late);
    q.set_clock(Some(late));
    assert_eq!(q.quota_tick(late), 0);
    assert_eq!(statuses(&db)[0].1, "quota");
    let said: Vec<_> = outbox(&db).into_iter().filter(|(_, _, o)| o.starts_with("quota:lasciato")).collect();
    assert_eq!(said.len(), 1, "{said:?}");
    assert_eq!(said[0].0, "dm7", "nella chat di chi ha scritto");
    assert!(said[0].1.contains("«qualche alternativa economica ma potentissima per il sito»") && said[0].1.contains("mezza giornata"), "{}", said[0].1);
    q.quota_tick(late + 60_000);
    q.quota_tick(late + 3_600_000);
    assert_eq!(outbox(&db).iter().filter(|(_, _, o)| o.starts_with("quota:lasciato")).count(), 1, "una volta sola");
}

/// Un messaggio di un gruppo si lascia nel gruppo, con le prime parole accorciate; un giro di cron resta in silenzio.
#[tokio::test]
async fn a_message_left_in_a_group_is_told_in_that_group_and_a_cron_round_stays_silent() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 10, 0);
    let q = queue(&db, Some(FIVE_HOURS), t0);
    assert!(q.receive(&in_group("7", "Fai il controllo completo di tutte le fatture del mese e dimmi quali mancano all'appello, per favore")));
    q.idle().await;
    held_at(&db, t0);
    let cron_meta = serde_json::json!({"agent": "main", "owner": true}).to_string();
    db.lock().unwrap().execute(
        "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('cron:abc', 'f', 'owner', NULL, 'cron', 'giro notturno', 'held', ?1, ?2)",
        (t0, cron_meta),
    ).unwrap();
    let late = t0 + 20 * 3_600_000;
    let q = queue(&db, None, late);
    q.quota_tick(late);
    q.idle().await;
    let said: Vec<_> = outbox(&db).into_iter().filter(|(_, _, o)| o.starts_with("quota:lasciato")).collect();
    assert_eq!(said.len(), 1, "solo il messaggio della persona: {said:?}");
    assert_eq!(said[0].0, "g");
    assert!(said[0].1.contains("«Fai il controllo completo di tutte le fatture del mese e…»"), "{}", said[0].1);
    assert_eq!(db.lock().unwrap().query_row("SELECT status FROM turns WHERE key = 'cron:abc'", [], |r| r.get::<_, String>(0)).unwrap(), "quota");
}

/// Un Topics che non risponde: il tick non ha niente da leggere, il richiamo dell'agente non ne ha bisogno.
struct NoTopics;
impl Probe for NoTopics {
    fn topic_for(&self, _: &str) -> Option<String> {
        None
    }
    fn scripts(&self) -> Result<serde_json::Value, String> {
        Err("giù".into())
    }
    fn live_work(&self, _: &str) -> Result<serde_json::Value, String> {
        Err("giù".into())
    }
}

/// Un lavoro staccato del proprietario già finito: il tick richiama l'agente con un turno di sistema.
fn ended_detached_job(db: &Db, at: i64) {
    let meta = serde_json::to_string(&Meta { agent: "main".into(), owner: true, ..Default::default() }).unwrap();
    let id = bg::register(
        db,
        &NewJob { turn_id: 1, key: "f:dm7", channel: "f", chat: "dm7", thread: None, chat_type: "dm", topic_id: "", kind: "pid", reference: "4242", label: "copia dei siti", eta_min: None, meta: &meta, wakes: true, started: at },
    )
    .unwrap();
    bg::settle(db, id, "ended", Some(0), at);
}

const SYSTEM_TURN: &str = "(lavoro finito: copia dei siti. Leggi log e codice e scrivi l'esito.)";

/// Difetto 4: il turno con cui il tick richiama l'agente a lavoro finito non è un messaggio di una persona. Lasciato per la
/// quota non genera «Non ho risposto a «(lavoro finito: …»; e finché la mezza giornata non è passata viene ripreso.
#[tokio::test]
async fn a_system_turn_left_for_quota_is_not_told_as_the_persons_request_and_is_resumed_when_quota_returns() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    ended_detached_job(&db, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    assert_eq!(statuses(&db), [(SYSTEM_TURN.to_string(), "held".to_string())]);
    held_at(&db, t0);
    // la quota torna: il richiamo riparte da solo
    let back = t0 + 2 * 3_600_000;
    let q2 = queue(&db, None, back);
    q2.set_clock(Some(back));
    assert_eq!(q2.quota_tick(back), 1);
    q2.idle().await;
    assert_eq!(statuses(&db)[0].1, "done", "{:?}", outbox(&db));
    // il credito non torna: dopo mezza giornata il turno si lascia, e nessuno riceve «Non ho risposto a …»
    let db = store::open(":memory:").unwrap();
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    ended_detached_job(&db, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    held_at(&db, t0);
    let late = t0 + 13 * 3_600_000;
    let q = queue(&db, Some(CREDIT), late);
    q.set_clock(Some(late));
    assert_eq!(q.quota_tick(late), 0);
    assert_eq!(statuses(&db)[0].1, "quota");
    let out = outbox(&db);
    assert!(out.iter().all(|(_, t, o)| !t.contains("Non ho risposto") && !t.contains("lavoro finito") && !o.starts_with("quota:lasciato")), "{out:?}");
}

/// Difetto 4: il richiamo a lavoro finito per un lavoro lanciato da Jarvis per un gruppo (`jarvis:`, non del proprietario).
/// Senza quota nessuno ha scritto: nel gruppo non va «Ora non riesco a rispondere… Riscrivimi», il turno si trattiene come
/// gli altri e riparte al ritorno; alla chat principale del proprietario arriva la riga del blocco.
#[tokio::test]
async fn a_system_turn_for_a_group_job_under_quota_says_nothing_in_the_group_and_resumes_when_quota_returns() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    let meta = serde_json::to_string(&Meta { agent: "main".into(), owner: false, chat_title: "Gruppo".into(), ..Default::default() }).unwrap();
    let id = bg::register(
        &db,
        &NewJob { turn_id: 1, key: "jarvis:f:g", channel: "f", chat: "g", thread: None, chat_type: "group", topic_id: "", kind: "pid", reference: "4243", label: "copia dei siti", eta_min: None, meta: &meta, wakes: true, started: t0 },
    )
    .unwrap();
    bg::settle(&db, id, "ended", Some(0), t0);
    q.bg_tick(t0).await;
    q.idle().await;
    assert_eq!(statuses(&db), [(SYSTEM_TURN.to_string(), "held".to_string())]);
    let out = outbox(&db);
    assert!(out.iter().all(|(c, _, _)| c != "g"), "agli ospiti, che non hanno scritto niente, niente: {out:?}");
    assert!(out.iter().any(|(c, t, _)| c == "owner" && t.contains("senza quota")), "la riga del blocco va al proprietario: {out:?}");
    // la quota torna: il richiamo riparte da solo
    held_at(&db, t0);
    let back = t0 + 2 * 3_600_000;
    let q2 = queue(&db, None, back);
    q2.set_clock(Some(back));
    assert_eq!(q2.quota_tick(back), 1);
    q2.idle().await;
    assert_eq!(statuses(&db)[0].1, "done", "{:?}", outbox(&db));
    // il credito non torna: dopo mezza giornata il turno si lascia, e nel gruppo resta muto
    let db = store::open(":memory:").unwrap();
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    let id = bg::register(
        &db,
        &NewJob { turn_id: 1, key: "jarvis:f:g", channel: "f", chat: "g", thread: None, chat_type: "group", topic_id: "", kind: "pid", reference: "4243", label: "copia dei siti", eta_min: None, meta: &meta, wakes: true, started: t0 },
    )
    .unwrap();
    bg::settle(&db, id, "ended", Some(0), t0);
    q.bg_tick(t0).await;
    q.idle().await;
    held_at(&db, t0);
    let late = t0 + 13 * 3_600_000;
    let q = queue(&db, Some(CREDIT), late);
    q.set_clock(Some(late));
    assert_eq!(q.quota_tick(late), 0);
    assert_eq!(statuses(&db)[0].1, "quota");
    let out = outbox(&db);
    assert!(out.iter().all(|(c, t, o)| c != "g" && !t.contains("Non ho risposto") && !o.starts_with("quota:lasciato")), "{out:?}");
    assert_eq!(db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = 'quota:lasciato_di_sistema'", [], |r| r.get::<_, i64>(0)).unwrap(), 1, "la nota nel log c'è");
}

// ======================= turni di sistema sotto quota: nessuna riga agli ospiti =======================

/// Un lavoro staccato finito con quel Meta e quella chat: il tick ne fa un turno di sistema (internal).
fn ended_pid_job(db: &Db, key: &str, chat: &str, chat_type: &str, meta: &Meta, at: i64) {
    let meta = serde_json::to_string(meta).unwrap();
    let id = bg::register(
        db,
        &NewJob { turn_id: 1, key, channel: "f", chat, thread: None, chat_type, topic_id: "", kind: "pid", reference: "4250", label: "copia dei siti", eta_min: None, meta: &meta, wakes: true, started: at },
    )
    .unwrap();
    bg::settle(db, id, "ended", Some(0), at);
}

fn internal_statuses(db: &Db) -> Vec<(String, String, bool)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text, status, COALESCE(json_extract(meta, '$.internal'), 0) FROM turns ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? == 1))).unwrap().filter_map(Result::ok).collect()
}

/// Turno di sistema per un lavoro del proprietario nel gruppo con ospiti (a invio esplicito): sotto quota nel gruppo niente.
#[tokio::test]
async fn system_turn_in_the_owner_group_with_guests() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    let meta = Meta { agent: "main".into(), owner: true, explicit_send_only: true, chat_title: "Famiglia".into(), ..Default::default() };
    ended_pid_job(&db, "f:g", "g", "group", &meta, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[q-a] {:?} {out:?}", internal_statuses(&db));
    assert_eq!(statuses(&db)[0].1, "held");
    assert!(out.iter().all(|(c, _, _)| c != "g"), "nel gruppo con ospiti una riga di quota per un turno di sistema: {out:?}");
    assert!(out.iter().any(|(c, _, _)| c == "owner"), "{out:?}");
}

/// Turno di sistema per un lavoro di un ospite nel gruppo murato (percorso muro): sotto quota nel gruppo niente.
#[tokio::test]
async fn system_turn_in_a_walled_guest_group() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some("You've hit your weekly limit · resets Nov 11 at 5am (Europe/Rome) "), t0);
    q.set_probe(Arc::new(NoTopics));
    let meta = Meta { agent: "main".into(), owner: false, walled: true, explicit_send_only: true, chat_title: "Clienti".into(), ..Default::default() };
    ended_pid_job(&db, "f:g", "g", "group", &meta, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[q-b] {:?} {out:?}", internal_statuses(&db));
    assert_eq!(statuses(&db)[0].1, "held");
    assert!(out.iter().all(|(c, _, _)| c != "g"), "{out:?}");
}

/// Il blocco è già noto (un messaggio del proprietario l'ha trovato): il turno di sistema `jarvis:` del gruppo non parte nemmeno
/// (controllo prima del motore) e nel gruppo non va niente.
#[tokio::test]
async fn system_turn_when_the_block_is_already_known() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    assert!(q.receive(&owner_dm("mandami il riepilogo")));
    q.idle().await;
    let meta = Meta { agent: "main".into(), owner: false, chat_title: "Gruppo".into(), ..Default::default() };
    ended_pid_job(&db, "jarvis:f:g", "g", "group", &meta, t0);
    q.bg_tick(t0 + 60_000).await;
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[q-c] {:?} {out:?}", internal_statuses(&db));
    let st = internal_statuses(&db);
    assert!(st.iter().any(|(_, s, internal)| *internal && s == "held"), "{st:?}");
    assert!(out.iter().all(|(c, _, _)| c != "g"), "{out:?}");
}

/// Il turno di sistema del gruppo ripreso e respinto di nuovo per otto mezz'ore, poi lasciato: nel gruppo mai niente.
#[tokio::test]
async fn system_turn_held_released_and_held_again_then_left() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 10, 0);
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    let meta = Meta { agent: "main".into(), owner: false, chat_title: "Gruppo".into(), ..Default::default() };
    ended_pid_job(&db, "jarvis:f:g", "g", "group", &meta, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    held_at(&db, t0);
    let mut t = t0;
    let mut released = 0;
    for _ in 0..8 {
        t += 31 * 60_000;
        let q = queue(&db, Some(CREDIT), t);
        q.set_clock(Some(t));
        released += q.quota_tick(t);
        q.idle().await;
    }
    let out = outbox(&db);
    eprintln!("[q-d] ripresi={released} {:?} {out:?}", internal_statuses(&db));
    assert!(released >= 1, "il turno di sistema non è mai ripartito");
    assert_eq!(statuses(&db)[0].1, "held");
    assert!(out.iter().all(|(c, _, _)| c != "g"), "{out:?}");
    let late = t0 + 13 * 3_600_000;
    let q = queue(&db, Some(CREDIT), late);
    q.set_clock(Some(late));
    q.quota_tick(late);
    q.idle().await;
    let out = outbox(&db);
    assert_eq!(statuses(&db)[0].1, "quota");
    assert!(out.iter().all(|(c, _, _)| c != "g"), "{out:?}");
}

/// Controllo: i turni NON di sistema nello stesso gruppo sotto quota scrivono come prima (l'ospite riceve la sua riga,
/// il proprietario che scrive nel gruppo riceve la riga del blocco lì). Serve a vedere che i test sopra guardano la chat giusta.
#[tokio::test]
async fn control_person_turns_in_the_group_still_get_their_line() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some(CREDIT), t0);
    assert!(q.receive(&in_group("9", "ci sei?")));
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[q-e] {:?} {out:?}", internal_statuses(&db));
    assert!(out.iter().any(|(c, _, _)| c == "g"), "l'ospite ha scritto e deve sapere: {out:?}");
}

/// Turno di sistema per un lavoro del privato del proprietario quando la chat principale è proprio quel privato.
#[tokio::test]
async fn system_turn_in_the_private_chat_that_is_also_the_main_chat() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 19, 24);
    let q = queue(&db, Some(CREDIT), t0);
    q.set_main_chat(Some(Deliver { channel: "f".into(), chat: "dm7".into(), thread: None }));
    q.set_probe(Arc::new(NoTopics));
    ended_detached_job(&db, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[q-f] {:?} {out:?}", internal_statuses(&db));
    assert_eq!(statuses(&db)[0].1, "held");
}

// ======================= il guasto, la catena e il ripiego (giro 4 della verifica) =======================

/// Turno di sistema per un lavoro del privato del proprietario, blocco non ancora noto, errore delle 5 ore: si trattiene, nel
/// privato niente, la riga del blocco alla chat principale.
#[tokio::test]
async fn internal_owner_dm_five_hours() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 17, 7);
    let q = queue(&db, Some(FIVE_HOURS), t0);
    q.set_probe(Arc::new(NoTopics));
    ended_detached_job(&db, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[g4-q-a] {:?} {out:?}", internal_statuses(&db));
    assert_eq!(statuses(&db)[0].1, "held");
    assert!(out.iter().all(|(c, _, _)| c != "dm7"), "{out:?}");
    assert!(out.iter().any(|(c, _, _)| c == "owner"), "{out:?}");
}

/// Di notte: turno di sistema del privato sotto quota, poi il giro delle 8. Nel privato mai niente.
#[tokio::test]
async fn internal_at_night_then_morning() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 23, 30);
    let q = queue(&db, Some(CREDIT), t0);
    q.set_probe(Arc::new(NoTopics));
    ended_detached_job(&db, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    let morning = rome(8, 8, 1);
    let q = queue(&db, Some(CREDIT), morning);
    q.set_probe(Arc::new(NoTopics));
    q.quota_tick(morning);
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[g4-q-b] {:?} {out:?}", internal_statuses(&db));
    assert!(out.iter().all(|(c, _, _)| c != "dm7"), "{out:?}");
}

/// Controllo, non interno: il proprietario scrive nel privato sotto quota e riceve lì la riga del blocco (il test guarda la chat giusta).
#[tokio::test]
async fn person_turn_in_the_dm() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 17, 7);
    let q = queue(&db, Some(FIVE_HOURS), t0);
    assert!(q.receive(&owner_dm("mandami il riepilogo")));
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[g4-q-ctl] {:?} {out:?}", internal_statuses(&db));
    assert!(out.iter().any(|(c, t, _)| c == "dm7" && t.contains("senza quota")), "{out:?}");
}

/// Turno di sistema per un lavoro `jarvis:` del gruppo, blocco del muro già noto (un ospite l'ha trovato): il percorso Topics
/// è libero, il turno parte, e l'errore delle 5 ore arriva dal motore. Nel gruppo niente oltre alla riga dell'ospite.
#[tokio::test]
async fn internal_group_after_a_guest_block_on_the_wall() {
    let db = store::open(":memory:").unwrap();
    let t0 = rome(7, 17, 7);
    let q = queue(&db, Some(FIVE_HOURS), t0);
    q.set_probe(Arc::new(NoTopics));
    let meta = Meta { agent: "main".into(), owner: false, chat_title: "Gruppo".into(), ..Default::default() };
    ended_pid_job(&db, "jarvis:f:g", "g", "group", &meta, t0);
    q.bg_tick(t0).await;
    q.idle().await;
    let out = outbox(&db);
    eprintln!("[g4-q-c] {:?} {out:?}", internal_statuses(&db));
    assert!(out.iter().all(|(c, _, _)| c != "g"), "{out:?}");
}

/// L'errore vero del 19/11 (18:22): solo la riserva, senza la coda `resets_at` che Switchboard ha aggiunto alle 19:33.
const RESERVE: &str = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). Every other account is out until 09:00. Confirm to continue on the reserve (POST /api/reserve-confirm), or wait."}} "#;

/// 19/11, 18:22-21:27: lo stop sulla riserva non era riconosciuto (nessun blocco, nessun avviso, messaggi persi) e il proprietario
/// scriveva «come va?». Ora è un blocco di quota: il messaggio aspetta, una riga dice che è la riserva e fino a quando
/// (le 9:00 del giorno dopo, dall'«out until 09:00» dell'errore), e alla fine riparte da solo.
#[tokio::test]
async fn the_reserve_stop_blocks_holds_the_message_and_tells_owner_it_is_the_reserve() {
    let db = store::open(":memory:").unwrap();
    let now = rome(19, 18, 22);
    let q = queue(&db, Some(RESERVE), now);
    assert!(q.receive(&owner_dm("come va la copia?")));
    q.idle().await;
    assert_eq!(statuses(&db), [("come va la copia?".to_string(), "held".to_string())], "il messaggio aspetta, non è un guasto");
    let b = jarvis_channels::quota::active(&db, jarvis_channels::quota::TOPICS, now).expect("blocco aperto");
    assert!(b.reserve && b.known && b.until == rome(20, 9, 0), "{b:?}");
    let lines: Vec<_> = outbox(&db).into_iter().filter(|(_, _, o)| o == "quota:topics").collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].1.contains("riserva") && lines[0].1.contains("domani alle 9:00"), "{}", lines[0].1);
    assert!(outbox(&db).iter().all(|(_, t, _)| !t.contains("riprova tra qualche minuto")));
    // un blocco che finisce alle 20:00 (fra un'ora e mezza): alle 20:02 lo stesso messaggio riparte da solo
    let db = store::open(":memory:").unwrap();
    let q = queue(&db, Some(&RESERVE.replace("out until 09:00", "out until 20:00")), now);
    assert!(q.receive(&owner_dm("ci sei?")));
    q.idle().await;
    assert_eq!(statuses(&db)[0].1, "held");
    let back = queue(&db, None, rome(19, 20, 2));
    assert_eq!(back.quota_tick(rome(19, 20, 2)), 1, "alle 20:02 il messaggio riparte");
}

/// 22/12 22:53-22:57: Claude refused the account. The real texts of the failed turns, from engine.log.
const ACCESS_TOPICS: &str = "Topics: turno chiuso come error: Accesso al servizio non autorizzato. ";
const ACCESS_WALL: &str = "errore di Claude: Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly) ";

/// @covers CHANNELS-ACCESS-01
#[tokio::test]
async fn lost_access_holds_the_owners_message_and_resumes_without_a_nudge() {
    let db = store::open(":memory:").unwrap();
    let now = rome(22, 17, 7);
    let q = queue(&db, Some(ACCESS_TOPICS), now);
    assert!(q.receive(&owner_dm("a che punto siamo?")));
    q.idle().await;
    assert_eq!(statuses(&db)[0].1, "held", "the message waits, it is not a failure");
    let lines: Vec<_> = outbox(&db).into_iter().filter(|(_, _, o)| o == "quota:topics").collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].1.contains("accesso") && !lines[0].1.contains("quota"), "{}", lines[0].1);
    // access is back four minutes later: the held message is the probe, nobody writes again
    let back = queue(&db, None, now + 4 * 60_000);
    assert_eq!(back.probe_held(now + 4 * 60_000), 1);
    back.idle().await;
    assert_eq!(statuses(&db)[0].1, "done");
    assert!(outbox(&db).iter().any(|(_, t, _)| t.contains("risposta: ")), "{:?}", outbox(&db));
    assert!(jarvis_channels::quota::active(&db, jarvis_channels::quota::TOPICS, now + 4 * 60_000).is_none());
}

/// The hub's window times say nothing about a refused account: the block stays short and estimated, so it is probed.
#[tokio::test]
async fn lost_access_never_waits_for_the_hubs_reset_time() {
    let db = store::open(":memory:").unwrap();
    let now = rome(22, 17, 7);
    let q = queue(&db, Some(ACCESS_WALL), now);
    let rows = serde_json::json!([{"provider": "claude", "account": "hi@example.org", "login": "ok", "used": 100, "resetsAt": rome(25, 10, 0), "fiveHour": null, "status": "esaurito"}]);
    q.set_pace_url(&fake_hub(rows.to_string()));
    assert!(q.receive(&in_group("9", "gli ultimi due bilanci?")));
    q.idle().await;
    let b = jarvis_channels::quota::active(&db, jarvis_channels::quota::WALL, now).expect("open block");
    assert!(b.access && !b.known && b.until == now + jarvis_channels::quota::ACCESS_WAIT_MS, "{b:?}");
    assert!(outbox(&db).iter().any(|(c, t, _)| c == "g" && t.contains("decina di minuti")), "{:?}", outbox(&db));
}
