//! 10-12/11, tre cron a data unica della migrazione dei siti di Giuseppe finiti con «Non riesco a rispondere ora: riprova
//! tra qualche minuto» dopo ore di lavoro: il credito API finito alle 02:07, Switchboard irraggiungibile per 10 minuti,
//! un riavvio di Topics. Un cron a data unica non ha un prossimo orario: se si ferma per un guasto che passa, il lavoro
//! si perdeva. Ora aspetta e riparte da solo, e quando si arrende dice la causa vera.
use chrono::TimeZone;
use jarvis_channels::cron::{Deliver, Job, Run, Schedule, Scheduler};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::sync::Arc;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
/// Il testo vero del turno del 11/11 alle 02:07: la causa sta nel blocco d'errore, il resto è l'ultima frase dell'agente.
const CREDIT: &str = "Topics: turno chiuso come error: API 400: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Your credit balance is too low to access the Anthropic API.\"}} ";
/// Il turno del 11/11 alle 23:07: Topics ha riprovato 27 volte in 578 secondi e ha chiuso.
const UNREACHABLE: &str = "Topics: turno chiuso come error: API unreachable at http://127.0.0.1:3336/v1/messages: Was there a typo in the url or port? (retried 27 times over 578s without success) ";
const RESTART_CUT: &str = "Topics: turno chiuso come cut-by-restart: ";

fn rome(d: u32, h: u32, m: u32) -> i64 {
    chrono_tz::Europe::Rome.with_ymd_and_hms(2026, 11, d, h, m, 0).unwrap().timestamp_millis()
}

/// Il motore finto: con `why` fallisce con quel testo davanti dopo `secs` secondi, senza risponde «risposta: <messaggio>».
fn engine(why: Option<&str>, secs: u64, max_seconds: u64) -> TurnConfig {
    let cmd = match why {
        Some(w) => vec![BIN.into(), "fake-engine".into(), w.into(), secs.to_string(), "1".into()],
        None => vec![BIN.into(), "fake-engine".into(), "risposta: ".into()],
    };
    TurnConfig { cmd, max_seconds }
}

fn queue(db: &Db, cfg: TurnConfig, now: i64) -> Arc<TurnQueue> {
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let q = TurnQueue::new(db.clone(), outbox, cfg, Rules::default());
    q.set_clock(Some(now));
    q.set_main_chat(Some(Deliver { channel: "f".into(), chat: "owner".into(), thread: None }));
    q.set_pace_url("http://127.0.0.1:9/api/pace");
    q
}

fn scheduler(db: &Db, q: &Arc<TurnQueue>, now: i64) -> Arc<Scheduler> {
    let sch = Scheduler::new(db.clone(), Arc::new(Outbox::new(db.clone(), HashMap::new(), None)), Arc::clone(q));
    sch.set_role(jarvis_channels::cron::RoleSource::Fixed(jarvis_channels::cron::HostState::fixed(jarvis_channels::cron::Role::All)));
    *sch.clock.lock().unwrap() = chrono::DateTime::from_timestamp_millis(now);
    sch
}

fn job(id: &str, schedule: Schedule) -> Job {
    Job {
        id: id.into(),
        name: "Posta Giuseppe: controllo backup solo posta".into(),
        paused: false,
        schedule,
        run: Run::Agent { prompt: "controlla il backup".into(), agent: None, model: None },
        deliver: Some(Deliver { channel: "f".into(), chat: "migrazione".into(), thread: Some("t1".into()) }),
        host: None,
    host_reason: None,
    }
}

fn at() -> Schedule {
    Schedule::At { at: "2026-11-12T00:30:00+01:00".into() }
}

/// Le righe in uscita nel thread del lavoro: (testo, origine).
fn said(db: &Db) -> Vec<(String, String)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text, origin FROM outbox WHERE chat = 'migrazione' ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect()
}

fn turn_status(db: &Db) -> String {
    db.lock().unwrap().query_row("SELECT status FROM turns ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap()
}

/// (stato, chiuso?, errore) dell'ultimo giro del cron.
fn run_state(db: &Db) -> (String, bool, Option<String>) {
    db.lock().unwrap().query_row("SELECT status, end IS NOT NULL, error FROM cron_runs ORDER BY id DESC LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
}

/// Il turno fermo è nato all'ora finta `at`: `created` e `held_since` li scrive l'orologio vero.
fn held_at(db: &Db, at: i64) {
    db.lock().unwrap().execute("UPDATE turns SET created = ?1, meta = json_set(meta, '$.held_since', ?1) WHERE status = 'held'", [at]).unwrap();
}

/// 11/11 alle 02:07: il credito finisce dopo 2 ore e mezza di lavoro. Il lavoro non si perde: aspetta il ritorno e riparte,
/// e nel thread una riga dice cosa è successo e quando riparte. Il giro resta aperto, non è un errore del job.
#[tokio::test]
async fn a_one_shot_cron_that_runs_out_of_credit_waits_and_resumes_when_the_quota_returns() {
    let db = store::open(":memory:").unwrap();
    let now = rome(11, 2, 7);
    let q = queue(&db, engine(Some(CREDIT), 0, 20), now);
    let sch = scheduler(&db, &q, now);
    assert!(sch.fire(&job("once", at())).await);
    q.idle().await;
    assert_eq!(turn_status(&db), "held", "il lavoro aspetta la quota, non è fallito");
    assert_eq!(run_state(&db), ("running".to_string(), false, None), "il giro resta aperto: riparte da solo");
    let lines = said(&db);
    assert_eq!(lines.len(), 1, "una riga sola: {lines:?}");
    assert!(lines[0].0.contains("senza quota") && lines[0].0.contains("da solo") && lines[0].0.contains("Posta Giuseppe"), "dice cosa è successo e che riparte: {}", lines[0].0);
    assert!(!lines[0].0.contains("riprova tra qualche minuto"), "{}", lines[0].0);
    held_at(&db, now);
    // la quota torna (qui dopo 31 minuti, il blocco senza ora dura mezz'ora): il lavoro riparte e chiude il suo giro
    let back = queue(&db, engine(None, 0, 20), now + 31 * 60_000);
    assert_eq!(back.quota_tick(now + 31 * 60_000), 1);
    back.idle().await;
    assert_eq!(turn_status(&db), "done");
    assert_eq!(run_state(&db), ("ok".to_string(), true, None), "il giro riparte e si chiude bene");
    assert!(said(&db).iter().any(|(t, _)| t.starts_with("risposta: ")), "l'esito arriva nel thread: {:?}", said(&db));
}

/// Un blocco che dura oltre mezza giornata: il lavoro si lascia, e il thread lo sa (un cron a data unica non ha un altro giro).
#[tokio::test]
async fn a_one_shot_cron_left_after_half_a_day_without_quota_says_so_in_its_thread() {
    let db = store::open(":memory:").unwrap();
    let now = rome(11, 2, 7);
    let q = queue(&db, engine(Some(CREDIT), 0, 20), now);
    assert!(scheduler(&db, &q, now).fire(&job("once", at())).await);
    q.idle().await;
    held_at(&db, now);
    let late = now + 13 * 3_600_000;
    let q = queue(&db, engine(Some(CREDIT), 0, 20), late);
    q.quota_tick(late);
    q.idle().await;
    assert_eq!(turn_status(&db), "quota");
    let (status, closed, error) = run_state(&db);
    assert!((status.as_str(), closed) == ("error", true) && error.as_deref().is_some_and(|e| e.contains("mezza giornata")), "il giro non resta aperto per sempre: {status} {closed} {error:?}");
    let left: Vec<_> = said(&db).into_iter().filter(|(_, o)| o.starts_with("quota:lasciato")).collect();
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(left[0].0.contains("Posta Giuseppe") && left[0].0.contains("mezza giornata"), "{}", left[0].0);
}

/// 11/11 alle 23:07: Switchboard irraggiungibile per 10 minuti. Il lavoro riparte dopo una pausa, al più tre volte; poi si
/// arrende e dice la causa vera, non «riprova tra qualche minuto».
#[tokio::test]
async fn a_one_shot_cron_hit_by_a_passing_failure_is_retried_three_times_and_then_names_the_cause() {
    let db = store::open(":memory:").unwrap();
    let mut t = rome(11, 23, 7);
    let q = queue(&db, engine(Some(UNREACHABLE), 0, 20), t);
    assert!(scheduler(&db, &q, t).fire(&job("once", at())).await);
    q.idle().await;
    assert_eq!(turn_status(&db), "held", "il guasto passa: il lavoro non si perde");
    assert_eq!(run_state(&db).1, false, "giro ancora aperto");
    let first = said(&db);
    assert_eq!(first.len(), 1, "{first:?}");
    assert!(first[0].0.contains("non era raggiungibile") && first[0].0.contains("Riparto"), "{}", first[0].0);
    held_at(&db, t);
    // prima della pausa non riparte niente
    let early = queue(&db, engine(Some(UNREACHABLE), 0, 20), t + 60_000);
    assert_eq!(early.quota_tick(t + 60_000), 0, "la pausa è di qualche minuto");
    // tre riprese, tutte fallite: la pausa cresce (5, 15, 45 minuti), si aspetta un minuto in più di ciascuna
    for (n, wait) in [(1, 6), (2, 16), (3, 46)] {
        t += wait * 60_000;
        let again = queue(&db, engine(Some(UNREACHABLE), 0, 20), t);
        assert_eq!(again.quota_tick(t), 1, "ripresa {n}");
        again.idle().await;
        let expected = if n < 3 { "held" } else { "failed" };
        assert_eq!(turn_status(&db), expected, "dopo la ripresa {n}");
    }
    let (status, closed, error) = run_state(&db);
    assert_eq!((status.as_str(), closed), ("error", true), "il giro si chiude solo a ripreso tre volte");
    assert!(error.as_deref().is_some_and(|e| e.contains("non era raggiungibile")), "{error:?}");
    let last = said(&db).pop().unwrap().0;
    assert!(last.contains("non era raggiungibile") && !last.contains("riprova tra qualche minuto"), "la causa, non il generico: {last}");
    let after = queue(&db, engine(None, 0, 20), t + 3_600_000);
    assert_eq!(after.quota_tick(t + 3_600_000), 0, "arreso: non riparte più");
}

/// Il tetto del turno (2 ore) su un cron a data unica: il lavoro ha un'altra finestra, una sola, nella stessa chat.
#[tokio::test]
async fn a_one_shot_cron_over_the_turn_cap_gets_one_more_window() {
    let db = store::open(":memory:").unwrap();
    let t = rome(11, 22, 0);
    // il motore finto dorme 3 secondi, il tetto è 1
    let q = queue(&db, engine(Some("lento "), 3, 1), t);
    assert!(scheduler(&db, &q, t).fire(&job("once", at())).await);
    q.idle().await;
    assert_eq!(turn_status(&db), "held", "il tetto non butta il lavoro");
    held_at(&db, t);
    let again = queue(&db, engine(Some("lento "), 3, 1), t + 6 * 60_000);
    assert_eq!(again.quota_tick(t + 6 * 60_000), 1);
    again.idle().await;
    assert_eq!(turn_status(&db), "failed", "una finestra in più, non infinite");
    assert!(said(&db).pop().unwrap().0.contains("troppo"), "{:?}", said(&db));
}

/// L'ora di un test che usa gli orari a intervallo: il giro aperto nasce con l'orologio vero, quindi `now` lo è anch'esso.
fn real_now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Quando riparte il turno fermo (`wake_at` del suo meta).
fn wake_at(db: &Db) -> Option<i64> {
    db.lock().unwrap().query_row("SELECT json_extract(meta, '$.wake_at') FROM turns WHERE status = 'held' ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap()
}

/// Un cron ricorrente il cui giro successivo cade prima della ripresa fallisce subito, come prima: la ripresa lo
/// scavalcherebbe. La frase dice la causa.
#[tokio::test]
async fn a_recurring_cron_whose_next_run_comes_first_fails_at_once_but_the_text_names_the_cause() {
    for (why, needle) in [(UNREACHABLE, "non era raggiungibile"), (RESTART_CUT, "riavviato")] {
        let db = store::open(":memory:").unwrap();
        let t = rome(11, 23, 7);
        let q = queue(&db, engine(Some(why), 0, 20), t);
        // ogni 10 minuti: il prossimo giro è alle 23:10, la prima ripresa (5 minuti) ci passerebbe davanti
        let recurring = job("ricorrente", Schedule::Cron { expr: "*/10 * * * *".into(), tz: None });
        assert!(scheduler(&db, &q, t).fire(&recurring).await);
        q.idle().await;
        assert_eq!(turn_status(&db), "failed", "{why}");
        let text = said(&db).pop().unwrap().0;
        assert!(text.contains(needle) && !text.contains("riprova tra qualche minuto"), "{why}: {text}");
        assert!(q.quota_tick(t + 3_600_000) == 0, "niente ripresa che scavalca il giro successivo");
    }
}

/// 17/11: un lavoro ricorrente fermato da un guasto che passa riparte da solo, dopo 5, 15 e 45 minuti, al più tre volte;
/// poi si arrende dicendo la causa e il prossimo giro parte al suo orario.
#[tokio::test]
async fn a_recurring_cron_hit_by_a_passing_failure_is_retried_after_5_15_and_45_minutes() {
    let db = store::open(":memory:").unwrap();
    let min = 60_000;
    let mut t = rome(11, 23, 7);
    let q = queue(&db, engine(Some(UNREACHABLE), 0, 20), t);
    // ogni notte alle 3: tutte le riprese stanno prima
    assert!(scheduler(&db, &q, t).fire(&job("ricorrente", Schedule::Cron { expr: "0 3 * * *".into(), tz: None })).await);
    q.idle().await;
    assert_eq!(turn_status(&db), "held", "il guasto passa: il giro non si perde");
    assert_eq!(run_state(&db).1, false, "giro ancora aperto");
    assert_eq!(wake_at(&db), Some(t + 5 * min));
    held_at(&db, t);
    assert_eq!(queue(&db, engine(Some(UNREACHABLE), 0, 20), t + 4 * min).quota_tick(t + 4 * min), 0, "prima dei 5 minuti non riparte");
    for (n, pause) in [(1, 15), (2, 45)] {
        t += (5 + 1) * min * if n == 1 { 1 } else { 3 };
        // la ripresa n parte alla fine della pausa di prima e fallisce ancora: la prossima attesa è cresciuta
        let again = queue(&db, engine(Some(UNREACHABLE), 0, 20), t);
        assert_eq!(again.quota_tick(t), 1, "ripresa {n}");
        again.idle().await;
        assert_eq!(turn_status(&db), "held", "dopo la ripresa {n}");
        assert_eq!(wake_at(&db), Some(t + pause * min), "ripresa {n}: la pausa dopo è di {pause} minuti");
    }
    t += 46 * min;
    let last = queue(&db, engine(Some(UNREACHABLE), 0, 20), t);
    assert_eq!(last.quota_tick(t), 1, "terza ripresa");
    last.idle().await;
    assert_eq!(turn_status(&db), "failed", "tre riprese bastano");
    let (status, closed, error) = run_state(&db);
    assert_eq!((status.as_str(), closed), ("error", true));
    assert!(error.as_deref().is_some_and(|e| e.contains("non era raggiungibile") && e.contains("prossimo giro")), "{error:?}");
    assert_eq!(queue(&db, engine(None, 0, 20), t + 3_600_000).quota_tick(t + 3_600_000), 0, "arreso: non riparte più");
}

/// Un ricorrente ogni 10 minuti: la prima ripresa (5) sta prima del giro successivo, la seconda (15) lo scavalcherebbe e non
/// si fa: il giro dopo parte al suo orario.
#[tokio::test]
async fn a_retry_never_runs_past_the_next_run_of_a_recurring_cron() {
    let db = store::open(":memory:").unwrap();
    let t = real_now();
    let min = 60_000;
    let q = queue(&db, engine(Some(UNREACHABLE), 0, 20), t);
    assert!(scheduler(&db, &q, t).fire(&job("ogni-dieci", Schedule::Every { minutes: 10 })).await);
    q.idle().await;
    assert_eq!(turn_status(&db), "held", "5 minuti stanno prima del giro successivo");
    held_at(&db, t);
    let again = queue(&db, engine(Some(UNREACHABLE), 0, 20), t + 6 * min);
    assert_eq!(again.quota_tick(t + 6 * min), 1);
    again.idle().await;
    assert_eq!(turn_status(&db), "failed", "la pausa di 15 minuti passerebbe il giro successivo");
    assert_eq!(run_state(&db).1, true);
}

/// AUTOMATION_FAILED è l'esito vero del lavoro («non ci sono riuscito»): non si riprova, né un ricorrente né un `at`.
#[tokio::test]
async fn an_automation_failed_outcome_is_never_retried() {
    for schedule in [Schedule::Cron { expr: "0 3 * * *".into(), tz: None }, at()] {
        let db = store::open(":memory:").unwrap();
        let t = rome(11, 23, 7);
        let cfg = TurnConfig { cmd: vec![BIN.into(), "fake-engine".into(), "AUTOMATION_FAILED\nPostiz giù: ".into()], max_seconds: 20 };
        let q = queue(&db, cfg, t);
        assert!(scheduler(&db, &q, t).fire(&job("fallisce", schedule)).await);
        q.idle().await;
        assert_eq!(turn_status(&db), "done", "il motore ha risposto: nessun guasto da riprovare");
        let (status, closed, error) = run_state(&db);
        assert_eq!((status.as_str(), closed), ("error", true), "il giro conta come fallito");
        assert!(error.as_deref().is_some_and(|e| e.starts_with("AUTOMATION_FAILED")), "{error:?}");
        assert_eq!(q.quota_tick(t + 3_600_000), 0, "niente ripresa");
    }
}

/// Un riavvio del servizio non chiude come interrotto un giro che aspetta la quota: lo riprende il turno fermo.
#[tokio::test]
async fn a_restart_does_not_close_a_run_that_is_waiting_for_the_quota() {
    let db = store::open(":memory:").unwrap();
    let now = rome(11, 2, 7);
    let q = queue(&db, engine(Some(CREDIT), 0, 20), now);
    assert!(scheduler(&db, &q, now).fire(&job("once", at())).await);
    q.idle().await;
    assert_eq!(turn_status(&db), "held");
    assert!(jarvis_channels::cron::close_interrupted(&db).is_empty(), "il giro in attesa non è interrotto");
    assert_eq!(run_state(&db).1, false);
}
