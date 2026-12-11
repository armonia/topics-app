// Il battito per chat (regola 7 di tick.rs, chat_beat.rs): un impegno che Jarvis prende col proprietario a parole, fuori da un
// lavoro registrato, riceve un giro in più all'agente di quella chat a 30, 90, 180 minuti e poi ogni 240; mai una riga a
// template. Tutto passa da TurnQueue::bg_tick con l'orologio come argomento; il motore è un `sh -c` che registra ciò che riceve.
// Mai testi veri né nomi di persone.
use chrono::{TimeZone, Utc};
use jarvis_channels::bg::{self, NewJob};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::promises;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

const MIN: i64 = 60_000;
const PROMISE: &str = "Ho lanciato la verifica sui tre sottoagenti, te lo scrivo qui appena chiudono";

/// Le 11:00 di Roma, di giorno.
fn day() -> i64 {
    Utc.with_ymd_and_hms(2026, 11, 4, 10, 0, 0).unwrap().timestamp_millis()
}

/// Le 23:00 di Roma, di notte.
fn night() -> i64 {
    Utc.with_ymd_and_hms(2026, 11, 4, 22, 0, 0).unwrap().timestamp_millis()
}

struct H {
    db: Db,
    queue: Arc<TurnQueue>,
    dir: PathBuf,
}

fn owner() -> Meta {
    Meta { agent: "main".into(), owner: true, ..Default::default() }
}

impl H {
    fn new(name: &str) -> H {
        H::with_engine(name, "printf mai")
    }

    /// `engine` è il corpo dello script del motore dopo che ha registrato la chiamata.
    fn with_engine(name: &str, engine: &str) -> H {
        let dir = std::env::temp_dir().join(format!("jc-battito-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let script = format!("export JARVIS_CHANNELS_HOME='{d}'; n=$(ls '{d}'/call.* 2>/dev/null | wc -l | tr -d ' '); cat > '{d}'/call.$n; {engine}", d = dir.display());
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 };
        let queue = TurnQueue::new(db.clone(), outbox, cfg, Rules::default());
        H { db, queue, dir }
    }

    /// Un turno chiuso del proprietario in quella chat (thread vuoto), nato a `at`.
    fn turn_at(&self, chat: &str, status: &str, meta: &Meta, at: i64) -> i64 {
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'whatsapp', ?2, NULL, 'dm', '', ?3, ?4, ?5)",
            (format!("whatsapp:{chat}"), chat, status, at, serde_json::to_string(meta).unwrap()),
        )
        .unwrap();
        c.last_insert_rowid()
    }

    /// Una promessa verso il proprietario aperta a `created`.
    fn promise(&self, chat: &str, text: &str, created: i64) -> i64 {
        let c = self.db.lock().unwrap();
        c.execute("INSERT INTO promises (channel, chat, thread, text, created, owner) VALUES ('whatsapp', ?1, NULL, ?2, ?3, 1)", (chat, text, created)).unwrap();
        c.last_insert_rowid()
    }

    async fn tick(&self, now: i64) {
        self.queue.bg_tick(now).await;
        self.queue.idle().await;
    }

    fn calls(&self) -> Vec<String> {
        let mut out = vec![];
        let mut n = 0;
        while let Ok(s) = std::fs::read_to_string(self.dir.join(format!("call.{n}"))) {
            out.push(s);
            n += 1;
        }
        out
    }

    fn closed(&self, id: i64) -> Option<String> {
        self.db.lock().unwrap().query_row("SELECT closed_text FROM promises WHERE id = ?1 AND closed IS NOT NULL", [id], |r| r.get(0)).ok()
    }

    fn logged(&self, what: &str) -> i64 {
        self.db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = ?1", [what], |r| r.get(0)).unwrap()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn an_open_promise_with_no_text_for_31_minutes_gets_a_round_that_quotes_it() {
    let h = H::new("giro");
    h.turn_at("1", "done", &owner(), day() - 5 * MIN);
    h.promise("1", PROMISE, day());
    h.tick(day() + 29 * MIN).await;
    assert!(h.calls().is_empty(), "prima dei 30 minuti niente");
    h.tick(day() + 31 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("Sono passati 31 min da quando hai detto"), "{}", calls[0]);
    assert!(calls[0].contains("te lo scrivo qui appena chiudono"), "{}", calls[0]);
    assert!(calls[0].contains("UNA riga") && calls[0].contains("Fatto:"), "{}", calls[0]);
    // lo stesso tick di nuovo, e il successivo: lo stesso battito non si ripete
    h.tick(day() + 32 * MIN).await;
    h.tick(day() + 60 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    assert_eq!(h.logged("promessa_battito"), 1);
    h.done();
}

#[tokio::test]
async fn the_beats_come_at_30_90_180_and_then_every_240_minutes_and_a_gap_gives_only_one() {
    let h = H::new("cadenza");
    h.turn_at("1", "done", &owner(), day() - MIN);
    h.promise("1", PROMISE, day());
    for (at, expected) in [(31, 1), (89, 1), (91, 2), (181, 3), (419, 3), (421, 4)] {
        h.tick(day() + at * MIN).await;
        assert_eq!(h.calls().len(), expected, "a {at} min");
    }
    // un salto lungo (una notte, un riavvio) fa un giro solo, non uno per ogni battito arretrato
    let h2 = H::new("salto");
    h2.turn_at("1", "done", &owner(), day() - MIN);
    h2.promise("1", PROMISE, day());
    h2.tick(day() + 400 * MIN).await;
    assert_eq!(h2.calls().len(), 1);
    h2.tick(day() + 401 * MIN).await;
    assert_eq!(h2.calls().len(), 1);
    h2.done();
    h.done();
}

#[tokio::test]
async fn an_open_job_in_the_same_chat_means_no_round() {
    let h = H::new("job");
    let turn = h.turn_at("1", "done", &owner(), day() - MIN);
    h.promise("1", PROMISE, day());
    bg::register(
        &h.db,
        &NewJob { turn_id: turn, key: "whatsapp:1", channel: "whatsapp", chat: "1", thread: None, chat_type: "dm", topic_id: "T1", kind: "agent", reference: "a1", label: "verifica", eta_min: None, meta: &serde_json::to_string(&owner()).unwrap(), wakes: true, started: day() },
    )
    .unwrap();
    h.tick(day() + 31 * MIN).await;
    assert!(h.calls().is_empty(), "il lavoro aperto lo seguono già gli avvisi 15/45/90");
    // un lavoro di un'altra chat non conta
    let h2 = H::new("job-altra-chat");
    let t = h2.turn_at("2", "done", &owner(), day() - MIN);
    h2.turn_at("1", "done", &owner(), day() - MIN);
    h2.promise("1", PROMISE, day());
    bg::register(
        &h2.db,
        &NewJob { turn_id: t, key: "whatsapp:2", channel: "whatsapp", chat: "2", thread: None, chat_type: "dm", topic_id: "T1", kind: "agent", reference: "a2", label: "altro", eta_min: None, meta: &serde_json::to_string(&owner()).unwrap(), wakes: true, started: day() },
    )
    .unwrap();
    h2.tick(day() + 31 * MIN).await;
    assert_eq!(h2.calls().len(), 1);
    h2.done();
    h.done();
}

#[tokio::test]
async fn an_open_job_that_went_silent_after_its_90_minute_line_no_longer_holds_the_round_back() {
    // il 20/11 un lavoro `manual` ha detto 15/45/90 e poi niente per sei ore: la promessa nella stessa chat non batteva
    let h = H::new("job-muto");
    let turn = h.turn_at("1", "done", &owner(), day() - MIN);
    h.promise("1", PROMISE, day());
    bg::register(
        &h.db,
        &NewJob { turn_id: turn, key: "whatsapp:1", channel: "whatsapp", chat: "1", thread: None, chat_type: "dm", topic_id: "T1", kind: "manual", reference: "manual:1:verifica", label: "verifica", eta_min: None, meta: &serde_json::to_string(&owner()).unwrap(), wakes: true, started: day() },
    )
    .unwrap();
    // le righe 15/45/90 del lavoro, partite davvero (qui l'outbox non ha canali e non le segnerebbe inviate)
    for m in [15, 45, 90] {
        h.db.lock().unwrap().execute("INSERT INTO outbox (channel, chat, thread, text, origin, status, created, sent_at, next_at, attempts) VALUES ('whatsapp', '1', NULL, '', ?1, 'sent', ?2, ?2, 0, 1)", (format!("bg:1:{m}"), day() + m * MIN)).unwrap();
    }
    for at in [31, 91, 120, 179] {
        h.tick(day() + at * MIN).await;
        assert!(h.calls().is_empty(), "a {at} min il lavoro ha parlato da meno di 90 minuti");
    }
    h.tick(day() + 182 * MIN).await;
    assert_eq!(h.calls().len(), 1, "a 182 min il lavoro tace da 92 minuti: il battito parte");
    h.done();
}

#[tokio::test]
async fn at_night_with_the_owner_away_nothing_goes_and_with_him_awake_it_does() {
    let h = H::new("notte");
    // l'ultima volta che ha scritto è di ore prima: dorme
    h.turn_at("1", "done", &owner(), night() - 5 * 3_600_000);
    h.promise("1", PROMISE, night() - 40 * MIN);
    h.tick(night()).await;
    assert!(h.calls().is_empty(), "di notte e proprietario assente: muto");
    // ha scritto in quella chat da meno di un'ora: è sveglio, il battito parte
    h.turn_at("1", "done", &owner(), night() + 10 * MIN);
    h.tick(night() + 20 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    h.done();
}

#[tokio::test]
async fn a_long_text_after_the_promise_closes_it_and_no_round_follows() {
    let h = H::new("esito");
    h.turn_at("1", "done", &owner(), day() - MIN);
    let id = h.promise("1", PROMISE, day());
    let result = "Le tre verifiche sono finite: due passano, una ha un test rosso sul calcolo dei contributi per le assunzioni di ottobre. \
                  Ho aperto la correzione e la CI è partita: il link è nella card, il resto delle verifiche non ha toccato altri file del progetto.";
    assert!(result.chars().count() > promises::RESULT_CHARS);
    promises::record_sent(&h.db, "whatsapp", "1", None, result, "invio:1", day() + MIN, day() + 20 * MIN);
    assert_eq!(h.closed(id).as_deref(), Some(result), "il testo lungo chiude la promessa");
    h.tick(day() + 40 * MIN).await;
    assert!(h.calls().is_empty());
    h.done();
}

#[tokio::test]
async fn a_short_status_or_a_tick_line_does_not_close_it_and_a_done_line_does() {
    let h = H::new("breve");
    h.turn_at("1", "done", &owner(), day() - MIN);
    let id = h.promise("1", PROMISE, day());
    promises::record_sent(&h.db, "whatsapp", "1", None, "Sto ancora aspettando i sottoagenti", "invio:1", day() + MIN, day() + MIN);
    let tick_line = format!("⏳ verifica: è ancora in corso, 90 min, stima non data. Ultimo passo: {}", "x".repeat(220));
    promises::record_sent(&h.db, "whatsapp", "1", None, &tick_line, "bg:5:90", day() + 2 * MIN, day() + 2 * MIN);
    assert_eq!(h.closed(id), None);
    promises::record_sent(&h.db, "whatsapp", "1", None, "Fatto: tutte e tre passano", "invio:1", day() + 3 * MIN, day() + 3 * MIN);
    assert!(h.closed(id).is_some());
    h.done();
}

#[tokio::test]
async fn after_24_hours_the_promise_closes_as_expired_without_a_round() {
    let h = H::new("scaduta");
    h.turn_at("1", "done", &owner(), day() - MIN);
    let id = h.promise("1", PROMISE, day());
    h.tick(day() + 24 * 60 * MIN + MIN).await;
    assert_eq!(h.closed(id).as_deref(), Some("scaduta"));
    assert!(h.calls().is_empty());
    assert_eq!(h.logged("promessa_scaduta"), 1);
    h.done();
}

#[tokio::test]
async fn one_round_per_chat_even_with_two_promises_and_not_while_a_turn_is_running() {
    let h = H::new("una-chat");
    h.turn_at("1", "done", &owner(), day() - MIN);
    h.promise("1", PROMISE, day());
    h.promise("1", "Ti aggiorno a fine verifica del secondo gruppo", day() + MIN);
    h.tick(day() + 35 * MIN).await;
    assert_eq!(h.calls().len(), 1, "due promesse nella stessa chat, un giro");
    assert!(h.calls()[0].contains("te lo scrivo qui"), "guida la più vecchia: {}", h.calls()[0]);
    // un turno in corso in quella chat: il giro aspetta
    let h2 = H::new("turno-in-corso");
    h2.turn_at("1", "pending", &owner(), day() - MIN);
    h2.promise("1", PROMISE, day());
    h2.tick(day() + 35 * MIN).await;
    assert!(h2.calls().is_empty());
    h2.done();
    h.done();
}

/// Un ospite di un gruppo, nel muro.
fn guest() -> Meta {
    Meta { agent: "main".into(), owner: false, walled: true, sender_id: "g1".into(), ..Default::default() }
}

const GROUP: &str = "1@g.us";
const GROUP_PROMISE: &str = "Ricevuto, controllo la posta del dominio e ti scrivo qui l'esito.";

impl H {
    /// Un turno chiuso di un ospite in un gruppo, nato a `at`.
    fn group_turn_at(&self, chat: &str, at: i64) -> i64 {
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'whatsapp', ?2, NULL, 'group', '', 'done', ?3, ?4)",
            (format!("whatsapp:{chat}"), chat, at, serde_json::to_string(&guest()).unwrap()),
        )
        .unwrap();
        c.last_insert_rowid()
    }

    /// Una promessa alle persone di un gruppo (`owner = 0`), aperta a `created`.
    fn group_promise(&self, chat: &str, text: &str, created: i64) -> i64 {
        let c = self.db.lock().unwrap();
        c.execute("INSERT INTO promises (channel, chat, thread, text, created, owner) VALUES ('whatsapp', ?1, NULL, ?2, ?3, 0)", (chat, text, created)).unwrap();
        c.last_insert_rowid()
    }
}

/// 22/11: 31 promesse a clienti e colleghi («ti scrivo qui l'esito») aperte da 1 a 13 giorni, nessun richiamo: il battito
/// leggeva solo `owner = 1`. Una promessa di un gruppo batte come quella del proprietario, ma il giro parla alla chat.
#[tokio::test]
async fn a_group_promise_gets_a_round_that_speaks_to_the_chat() {
    let h = H::new("gruppo");
    h.group_turn_at(GROUP, day() - 5 * MIN);
    let id = h.group_promise(GROUP, GROUP_PROMISE, day());
    h.tick(day() + 29 * MIN).await;
    assert!(h.calls().is_empty(), "prima dei 30 minuti niente");
    h.tick(day() + 31 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "la promessa del gruppo batte: {calls:?}");
    assert!(calls[0].contains("in questa chat hai scritto") && calls[0].contains(&format!("#{id} «{GROUP_PROMISE}»")), "{}", calls[0]);
    assert!(calls[0].contains("manda qui l'esito") && calls[0].contains("CHIUSE: #id"), "{}", calls[0]);
    assert!(!calls[0].contains("proprietario"), "nel gruppo il giro non parla al proprietario: {}", calls[0]);
    assert_eq!(nudges(&h, id), 1);
    // la cadenza è la stessa del proprietario
    h.tick(day() + 91 * MIN).await;
    assert_eq!(h.calls().len(), 2);
    h.done();
}

#[tokio::test]
async fn a_group_promise_left_open_expires_after_24_hours_and_the_health_says_so() {
    let h = H::new("gruppo-scaduta");
    h.group_turn_at(GROUP, day() - MIN);
    let id = h.group_promise(GROUP, GROUP_PROMISE, day() - 13 * 24 * 60 * MIN);
    h.tick(day()).await;
    assert_eq!(h.closed(id).as_deref(), Some("scaduta"), "tredici giorni aperta: scade, non resta lì");
    assert!(h.calls().is_empty(), "una promessa scaduta non fa giri");
    let problems = jarvis_channels::health::problems(&h.dir, store::now_ms()).unwrap();
    assert!(problems.iter().any(|p| p.starts_with("1 promesse scadute senza esito")), "{problems:?}");
    h.done();
}

/// L'esito era già arrivato con altre parole: la riga «CHIUSE: #id» della risposta chiude senza un messaggio in chat, e
/// solo le promesse aperte di quella conversazione (un id di un'altra chat non si tocca).
#[tokio::test]
async fn a_round_that_answers_closed_ids_closes_those_promises_without_writing() {
    let h = H::with_engine("chiuse", "printf 'Ho controllato: era già stato detto.\\n**CHIUSE:** #1 #2 #3'");
    h.group_turn_at(GROUP, day() - MIN);
    h.group_turn_at("2@g.us", day() - MIN);
    let a = h.group_promise(GROUP, GROUP_PROMISE, day());
    let b = h.group_promise(GROUP, "Ok, guardo i log e ti scrivo qui.", day() + MIN);
    let other = h.group_promise("2@g.us", GROUP_PROMISE, day() + 10 * 60 * MIN);
    assert_eq!((a, b, other), (1, 2, 3));
    h.tick(day() + 35 * MIN).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains(&format!("Aperti in questa chat anche: #{b} «")), "il giro elenca le altre aperte: {}", calls[0]);
    assert!(h.closed(a).is_some_and(|t| t.starts_with("chiusa dal battito")), "{:?}", h.closed(a));
    assert!(h.closed(b).is_some());
    assert_eq!(h.closed(other), None, "la promessa di un'altra chat resta aperta");
    assert_eq!(h.logged("promessa_battito_muto"), 0, "chiudere è un esito, non un giro muto");
    let written: i64 = h.db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0)).unwrap();
    assert_eq!(written, 0, "niente in chat");
    h.done();
}

#[test]
fn the_closed_line_is_read_with_or_without_markdown_and_nowhere_else() {
    assert_eq!(promises::closed_in_answer("CHIUSE: #4 #9"), vec![4, 9]);
    assert_eq!(promises::closed_in_answer("Fatto il controllo.\n- **Chiuse**: #12"), vec![12]);
    assert!(promises::closed_in_answer("Ho chiuse le porte #3 del server").is_empty(), "solo la riga che apre con CHIUSE");
    assert!(promises::closed_in_answer("NO_REPLY").is_empty());
}

#[tokio::test]
async fn the_last_visible_text_of_jarvis_under_30_minutes_old_holds_the_round_back() {
    let h = H::new("parla");
    h.turn_at("1", "done", &owner(), day() - MIN);
    h.promise("1", PROMISE, day());
    // Jarvis ha scritto in chat a +20 minuti: a +31 non è passato abbastanza dall'ultimo testo
    h.db.lock().unwrap().execute("INSERT INTO outbox (channel, chat, thread, text, origin, status, created, sent_at, next_at, attempts) VALUES ('whatsapp', '1', NULL, '', 'invio:1', 'sent', ?1, ?1, 0, 1)", [day() + 20 * MIN]).unwrap();
    h.tick(day() + 31 * MIN).await;
    assert!(h.calls().is_empty());
    h.tick(day() + 51 * MIN).await;
    assert_eq!(h.calls().len(), 1);
    h.done();
}

/// L'errore vero di Switchboard del 19/11 con solo la riserva rimasta (coda `resets_at` dalle 19:33).
const RESERVE: &str = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). Every other account is out until 09:00. Confirm to continue on the reserve (POST /api/reserve-confirm), or wait. (resets_at: 2026-11-04T13:00:00Z)"}}"#;

fn nudges(h: &H, id: i64) -> i64 {
    h.db.lock().unwrap().query_row("SELECT nudges FROM promises WHERE id = ?1", [id], |r| r.get(0)).unwrap()
}

/// 19/11, 18:22-21:27: lo stop sulla riserva durava ore e il battito partiva lo stesso, falliva in silenzio e si segnava fatto
/// (il prossimo arrivava ore dopo). Con un blocco di quota aperto il giro non parte e il battito non si consuma; finito il
/// blocco parte al primo tick.
#[tokio::test]
async fn a_beat_does_not_start_while_claude_has_no_quota_and_starts_when_it_is_back() {
    let h = H::new("quota-ferma");
    h.turn_at("1", "done", &owner(), day() - MIN);
    let pid = h.promise("1", PROMISE, day());
    // blocco con l'ora vera: fino alle 13:00 UTC (14:00 a Roma), +1 minuto di margine
    let until = Utc.with_ymd_and_hms(2026, 11, 4, 13, 0, 0).unwrap().timestamp_millis();
    jarvis_channels::quota::record(&h.db, jarvis_channels::quota::TOPICS, Some(until), RESERVE, day());
    for at in [31, 90, 91, 150] {
        h.tick(day() + at * MIN).await;
    }
    assert!(h.calls().is_empty(), "senza quota nessun giro: {:?}", h.calls());
    assert_eq!(nudges(&h, pid), 0, "il battito non si consuma");
    assert_eq!(h.logged("promessa_battito"), 0);
    h.tick(until + 2 * MIN).await;
    assert_eq!(h.calls().len(), 1, "finito il blocco il battito dovuto parte");
    assert_eq!(nudges(&h, pid), 3, "a 3h02 sono dovuti tre battiti, se ne dà uno solo");
    h.done();
}

/// Il giro parte ma il motore risponde con lo stop sulla riserva (nessun blocco ancora aperto: è il primo errore): il blocco
/// si apre, il proprietario lo sa con una riga, e il battito non è consumato né bruciato: ripete dopo la fine del blocco.
#[tokio::test]
async fn a_beat_that_hits_the_reserve_stop_opens_the_block_and_keeps_its_turn() {
    let h = H::with_engine("quota-primo-errore", &format!("if [ -f \"$JARVIS_CHANNELS_HOME/quota\" ]; then printf '%s' '{RESERVE}'; exit 1; fi; printf mai"));
    std::fs::write(h.dir.join("quota"), "").unwrap();
    h.queue.set_main_chat(Some(jarvis_channels::cron::Deliver { channel: "whatsapp".into(), chat: "1".into(), thread: None }));
    h.turn_at("1", "done", &owner(), day() - MIN);
    let pid = h.promise("1", PROMISE, day());
    let t = day() + 31 * MIN;
    h.queue.set_clock(Some(t));
    h.tick(t).await;
    assert_eq!(h.calls().len(), 1, "il primo giro parte e trova lo stop");
    let b = jarvis_channels::quota::active(&h.db, jarvis_channels::quota::TOPICS, t).expect("il blocco è aperto");
    assert!(b.reserve && b.known, "{b:?}");
    assert_eq!(nudges(&h, pid), 0, "lo stop non brucia il battito");
    let said: Vec<String> = {
        let c = h.db.lock().unwrap();
        let mut q = c.prepare("SELECT text FROM outbox WHERE origin = 'quota:topics'").unwrap();
        q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(said.len(), 1, "una riga al proprietario: {said:?}");
    assert!(said[0].contains("riserva"), "{}", said[0]);
    // durante il blocco niente altri giri, anche se i tick continuano
    for at in [32, 60, 120] {
        h.queue.set_clock(Some(day() + at * MIN));
        h.tick(day() + at * MIN).await;
    }
    assert_eq!(h.calls().len(), 1);
    // il blocco finisce (13:00 UTC), la quota c'è: il battito riparte
    std::fs::remove_file(h.dir.join("quota")).unwrap();
    let after = Utc.with_ymd_and_hms(2026, 11, 4, 13, 2, 0).unwrap().timestamp_millis();
    h.queue.set_clock(Some(after));
    h.tick(after).await;
    assert_eq!(h.calls().len(), 2, "dopo il blocco il battito torna");
    assert_eq!(nudges(&h, pid), 3, "a 3h02 sono dovuti tre battiti, se ne dà uno solo");
    h.done();
}

// 02/12, thread di Zeno: le righe del tick con «manca circa 105 min» aprivano promesse che nessun messaggio dopo chiudeva
#[tokio::test]
async fn a_tick_line_never_opens_a_promise() {
    let h = H::new("riga-tick");
    h.turn_at("1", "done", &owner(), day() - MIN);
    let tick = "⏳ verifica: è ancora in corso, 15 min, manca circa 105 min";
    assert!(promises::is_promise(tick), "il testo da solo ha la forma di una promessa");
    promises::record_sent(&h.db, "whatsapp", "1", None, tick, "bg:5:15", day(), day());
    assert!(promises::open(&h.db).is_empty(), "la riga del tick non apre una promessa");
    promises::record_sent(&h.db, "whatsapp", "1", None, tick, "invio:1", day() + MIN, day() + MIN);
    assert_eq!(promises::open(&h.db).len(), 1, "detta dall'agente sì");
    h.done();
}

// 02/12, thread di Zeno: l'invio mette la menzione davanti a ogni messaggio al proprietario su Discord, e «<@id> Fatto: …»
// delle 18:35 ha lasciato aperte nove promesse già mantenute
#[tokio::test]
async fn a_done_line_behind_the_discord_mention_closes_the_promises_before_it() {
    let h = H::new("fatto-menzione");
    h.turn_at("1", "done", &owner(), day() - MIN);
    let id = h.promise("1", PROMISE, day());
    let done = "<@921> Fatto: le anteprime si aprono in 0,4 s la prima volta. Resta aperto: aspetto il tuo occhio.";
    promises::record_sent(&h.db, "whatsapp", "1", None, done, "invio:1", day() + 20 * MIN, day() + 20 * MIN);
    assert!(h.closed(id).is_some(), "il «Fatto:» dietro la menzione chiude");
    for t in ["<@!921> Fatto!", "<@921> <@&7>, ecco il link", "@owner fatto: è su"] {
        assert!(promises::is_closure(t), "{t}");
    }
    assert!(!promises::is_closure("<@921> Non l'ho ancora fatto"), "la menzione non scavalca il no");
    h.done();
}

/// Bar of the card: a watched wait with no state change for 60 minutes costs 0 model turns, and the change costs exactly 1.
#[tokio::test]
async fn a_watched_wait_costs_no_model_turn_until_its_state_changes() {
    let h = H::new("attesa");
    h.turn_at("1", "done", &owner(), day() - 5 * MIN);
    let id = h.promise("1", PROMISE, day());
    let state = h.dir.join("state");
    std::fs::write(&state, "open").unwrap();
    assert!(promises::set_watch(&h.db, id, &format!("cat '{}'", state.display())));
    for m in (1..=60).step_by(3) {
        h.tick(day() + m * MIN).await;
    }
    assert!(h.calls().is_empty(), "no change in 60 minutes, no turn: {:?}", h.calls());
    std::fs::write(&state, "merged").unwrap();
    for m in [61, 67, 68, 75, 90] {
        h.tick(day() + m * MIN).await;
    }
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("merged") && calls[0].contains("è cambiato"), "{}", calls[0]);
    h.done();
}

/// 10/12 at that wall time in the device zone, where the promised times are read.
fn dec10(h: u32, m: u32) -> i64 {
    chrono::Local.with_ymd_and_hms(2026, 12, 10, h, m, 0).unwrap().timestamp_millis()
}

/// A job progress line (`bg:`) sent in that chat at `at`.
fn tick_line(h: &H, at: i64) {
    h.db.lock().unwrap().execute("INSERT INTO outbox (channel, chat, thread, text, origin, status, created, sent_at, next_at, attempts) VALUES ('whatsapp', '1', NULL, '', 'bg:9:45', 'sent', ?1, ?1, 0, 1)", [at]).unwrap();
}

// 10/12: «te la porto qui entro le 15:40» and 15:40 passed in silence; a job progress line a minute before kept the chat
// «talking». The round owed at the promised time goes 2 minutes after it, not before, and says which time was promised.
#[tokio::test]
async fn a_promise_with_a_time_beats_two_minutes_after_it_even_after_a_progress_line() {
    let h = H::new("orario");
    h.turn_at("1", "done", &owner(), dec10(14, 55));
    promises::record_sent(&h.db, "whatsapp", "1", None, "Ho rifatto il modello: te la porto qui entro le 15:40.", "invio:1", dec10(15, 0), dec10(15, 0));
    for (hh, mm) in [(15, 31), (15, 39), (15, 41)] {
        h.tick(dec10(hh, mm)).await;
        assert!(h.calls().is_empty(), "before 15:42 no round: {hh}:{mm}");
    }
    tick_line(&h, dec10(15, 41));
    h.tick(dec10(15, 42)).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].contains("Avevi promesso per le 15:40, sono le 15:42"), "{}", calls[0]);
    // the same deadline does not beat twice; the cadence restarts from 15:40
    h.tick(dec10(15, 50)).await;
    assert_eq!(h.calls().len(), 1);
    h.tick(dec10(16, 11)).await;
    assert_eq!(h.calls().len(), 2, "30 minutes after the promised time");
    h.done();
}

// a job progress line is a template, not Jarvis talking: with no job open it does not hold the beat back
#[tokio::test]
async fn a_progress_line_with_no_open_job_does_not_hold_the_round_back() {
    let h = H::new("riga-bg");
    h.turn_at("1", "done", &owner(), day() - MIN);
    h.promise("1", PROMISE, day());
    tick_line(&h, day() + 20 * MIN);
    h.tick(day() + 31 * MIN).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    h.done();
}

// a round for another promise cannot close one whose promised time is still ahead: the deadline round must still come
#[tokio::test]
async fn a_closed_line_does_not_close_a_promise_whose_time_is_still_ahead() {
    let h = H::with_engine("chiuse-orario", "printf 'Non ancora finito, un passo avanti.\\n**CHIUSE:** #1 #2'");
    h.turn_at("1", "done", &owner(), dec10(7, 55));
    let plain = h.promise("1", PROMISE, dec10(8, 0));
    promises::record_sent(&h.db, "whatsapp", "1", None, "Il quarto giro è in corso: te lo porto qui entro le 10:30.", "invio:2", dec10(8, 10), dec10(8, 10));
    h.tick(dec10(9, 10)).await;
    assert_eq!(h.calls().len(), 1, "{:?}", h.calls());
    assert!(h.closed(plain).is_some(), "the promise with no time is closed by the line");
    assert_eq!(h.closed(2), None, "the 10:30 promise stays open until its time");
    h.tick(dec10(10, 32)).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert!(calls[1].contains("Avevi promesso per le 10:30"), "{}", calls[1]);
    h.done();
}
