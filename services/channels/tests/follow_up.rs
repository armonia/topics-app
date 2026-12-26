// Un gruppo a invio esplicito: se il turno finisce con un testo e senza `jc s`, l'agente ha UN giro in più.
// I turni girano per la coda vera (TurnQueue) con un motore finto `sh -c`, che sul secondo giro può chiamare il
// binario vero (`s`) contro lo stesso channels.sqlite: è il percorso di produzione, non una funzione chiamata a mano.
use jarvis_channels::channel::Inbound;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue, owner_reminder, send_reminder};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
/// Il testo finale del primo giro: interno, non deve comparire in nessuna riga della coda.
const INTERNAL: &str = "resoconto interno del lavoro";
const FINAL: &str = "printf '%s' 'resoconto interno del lavoro'";

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    dir: PathBuf,
}

impl Harness {
    /// `first` e `second` sono gli script (sh) del primo giro e del giro in più.
    fn new(name: &str, first: &str, second: &str) -> Harness {
        let dir = std::env::temp_dir().join(format!("jc-followup-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        // ogni chiamata lascia il suo stdin in call.N: da lì si conta e si legge cosa ha ricevuto
        let script = format!(
            "export JARVIS_CHANNELS_HOME='{d}' BIN='{b}'; n=$(ls '{d}'/call.* 2>/dev/null | wc -l | tr -d ' '); cat > '{d}'/call.$n; \
             if [ \"$n\" = 0 ]; then {first}; else {second}; fi",
            d = dir.display(),
            b = BIN
        );
        let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
        let rules = Rules {
            groups: vec![Group { channel: "f".into(), chat: "g".into(), active: true, ..Default::default() }],
            dm: HashMap::from([("f".to_string(), vec!["7".to_string()])]),
            ..Default::default()
        };
        let cfg = TurnConfig { cmd: vec!["/bin/sh".into(), "-c".into(), script], max_seconds: 20 };
        Harness { queue: TurnQueue::new(db.clone(), outbox, cfg, rules), db, dir }
    }

    fn guest(&self, text: &str) {
        let m = Inbound { channel: "f".into(), account: "default".into(), chat: "g".into(), user: "9".into(), chat_type: "group", text: text.into(), ..Default::default() };
        assert!(self.queue.receive(&m));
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
        self.db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = ?1", [what], |r| r.get(0)).unwrap()
    }

    /// Cosa è finito nella coda di uscita: (origine, testo).
    fn outbox(&self) -> Vec<(String, String)> {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare("SELECT origin, text FROM outbox ORDER BY id").unwrap();
        q.query_map([], |r| Ok((r.get(0).unwrap(), r.get(1).unwrap()))).unwrap().map(Result::unwrap).collect()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Il testo interno non parte mai: è nel registro e basta.
fn assert_internal_stays_private(h: &Harness) {
    for (origin, text) in h.outbox() {
        assert!(!text.contains(INTERNAL), "il testo interno è in coda ({origin})");
    }
}

#[tokio::test]
async fn a_guest_group_turn_without_a_send_gets_one_more_round_and_the_agent_sends() {
    let h = Harness::new("sends", FINAL, "\"$BIN\" s 'risposta per chi ha scritto'");
    h.guest("mi serve una cosa");
    h.queue.idle().await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "un giro in più, non di più");
    assert!(calls[1].contains(send_reminder()), "il giro in più porta il testo fisso: {}", calls[1]);
    assert!(calls[1].contains("jc s") && calls[1].contains("NO_REPLY"));
    let turn: i64 = h.count("SELECT id FROM turns");
    assert_eq!(h.outbox(), [(format!("invio:{turn}"), "risposta per chi ha scritto".to_string())], "parte solo ciò che l'agente ha mandato");
    assert_eq!(h.logged("ospite_senza_risposta"), 0);
    assert_eq!(h.logged("testo_finale_privato"), 1);
    assert_eq!(h.count("SELECT COUNT(*) FROM turns WHERE status = 'done'"), 1);
    h.done();
}

#[tokio::test]
async fn a_no_reply_after_the_extra_round_is_a_private_final_text_and_nothing_goes_out() {
    let h = Harness::new("noreply", FINAL, "printf NO_REPLY");
    h.guest("grazie mille");
    h.queue.idle().await;
    assert_eq!(h.calls().len(), 2);
    assert!(h.outbox().is_empty(), "{:?}", h.outbox());
    assert_eq!((h.logged("testo_finale_privato"), h.logged("ospite_senza_risposta")), (1, 0));
    h.done();
}

#[tokio::test]
async fn nothing_after_the_extra_round_is_still_a_gap_and_the_round_is_never_chained() {
    // il secondo giro risponde col testo interno e senza `jc s`: nessuna terza chiamata, nessun invio, il buco resta contato
    let h = Harness::new("gap", FINAL, "printf '%s' 'ci penso io, ti scrivo'");
    h.guest("mi serve una cosa");
    h.queue.idle().await;
    assert_eq!(h.calls().len(), 2, "mai a catena");
    assert!(h.outbox().is_empty(), "il testo del giro in più non è un messaggio: {:?}", h.outbox());
    assert_eq!((h.logged("ospite_senza_risposta"), h.logged("testo_finale_privato")), (1, 0));
    assert_internal_stays_private(&h);
    h.done();
}

#[tokio::test]
async fn an_agent_that_already_sent_gets_no_extra_round_and_neither_does_a_no_reply() {
    let sent = Harness::new("already", "\"$BIN\" s 'già detto'; printf '%s' 'resoconto interno del lavoro'", "printf 'non deve girare'");
    sent.guest("mi serve una cosa");
    sent.queue.idle().await;
    assert_eq!(sent.calls().len(), 1, "ha già mandato: niente giro in più");
    assert_eq!(sent.outbox().len(), 1);
    sent.done();
    let silent = Harness::new("silent", "printf NO_REPLY", "printf 'non deve girare'");
    silent.guest("grazie");
    silent.queue.idle().await;
    assert_eq!(silent.calls().len(), 1, "NO_REPLY è già una scelta");
    assert_eq!(silent.logged("testo_finale_privato"), 1);
    silent.done();
}

#[tokio::test]
async fn a_failed_turn_a_retry_and_a_cron_turn_get_no_extra_round() {
    // il guasto del motore lo dice già l'avviso di errore: un giro in più sul motore rotto non serve
    let failing = Harness::new("failing", "printf boom; exit 1", "printf mai");
    failing.guest("mi serve una cosa");
    failing.queue.idle().await;
    assert_eq!(failing.calls().len(), 1);
    assert!(failing.outbox().iter().any(|(_, t)| t.contains("Non riesco")), "{:?}", failing.outbox());
    failing.done();
    let broken = Harness::new("broken", "printf x", "printf mai");
    let m = Meta { agent: "main".into(), explicit_send_only: true, ..Default::default() };
    let submit = |h: &Harness, key: &str, retry: u32| {
        h.queue.submit(Submit { key: key.into(), channel: "f", chat: "g", thread: None, chat_type: "group", text: "fai", meta: Meta { retry, ..m.clone() } });
    };
    // ripresa (retry 1): il turno è già stato rifatto una volta
    submit(&broken, "f:g:", 1);
    broken.queue.idle().await;
    assert_eq!(broken.calls().len(), 1, "una ripresa non chiede un altro giro");
    assert_eq!(broken.logged("ospite_senza_risposta"), 1, "il buco resta contato come prima");
    broken.done();
    // un lavoro programmato non ha un ospite a cui rispondere
    let cron = Harness::new("cron", "printf x", "printf mai");
    submit(&cron, "cron:lavoro", 0);
    cron.queue.idle().await;
    assert_eq!(cron.calls().len(), 1, "un turno cron non chiede un altro giro");
    cron.done();
}

#[tokio::test]
async fn a_private_chat_that_replies_by_itself_gets_no_extra_round() {
    // chat senza invio esplicito: il testo finale parte da solo, non c'è niente da sollecitare
    let h = Harness::new("dm", "printf 'ecco fatto'", "printf mai");
    let m = Inbound { channel: "f".into(), account: "default".into(), chat: "1".into(), user: "7".into(), chat_type: "dm", text: "ciao".into(), ..Default::default() };
    assert!(h.queue.receive(&m));
    h.queue.idle().await;
    assert_eq!(h.calls().len(), 1);
    assert_eq!(h.outbox().len(), 1);
    h.done();
}

// 11/11: il proprietario chiede in un gruppo («che modello stai usando?») e il turno finisce in NO_REPLY senza un invio. Per un ospite
// NO_REPLY è una scelta; per una domanda del proprietario no: un giro in più che chiede la risposta, e il suo testo parte.
fn owner(h: &Harness, key: &str, chat_type: &str, text: &str) {
    let m = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    let thread = (chat_type != "dm" && !key.ends_with(':')).then_some("th");
    h.queue.submit(Submit { key: key.into(), channel: "f", chat: "g", thread, chat_type, text, meta: m });
}

#[tokio::test]
async fn an_owner_question_answered_with_no_reply_gets_one_round_and_its_answer_goes_out() {
    let h = Harness::new("owner", "printf NO_REPLY", "printf '%s' 'Opus, e non mi sto perdendo niente.'");
    owner(&h, "f:g:th", "group", "che modello stai usando?");
    h.queue.idle().await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "un giro in più, non di più");
    assert!(calls[1].contains(owner_reminder()), "{}", calls[1]);
    let turn: i64 = h.count("SELECT id FROM turns");
    assert_eq!(h.outbox(), [(format!("turno:{turn}"), "Opus, e non mi sto perdendo niente.".to_string())]);
    assert_eq!(h.logged("proprietario_senza_risposta"), 1);
    h.done();
    // risponde con `jc s`: parte quello e basta, il testo finale del giro non si aggiunge
    let s = Harness::new("owner-send", "printf NO_REPLY", "\"$BIN\" s 'Opus.'; printf '%s' 'mandato'");
    owner(&s, "f:g:th", "group", "che modello stai usando?");
    s.queue.idle().await;
    let turn: i64 = s.count("SELECT id FROM turns");
    assert_eq!(s.outbox(), [(format!("invio:{turn}"), "Opus.".to_string())]);
    s.done();
}

#[tokio::test]
async fn an_owner_round_that_stays_silent_is_counted_and_never_chained() {
    let h = Harness::new("owner-still", "printf NO_REPLY", "printf NO_REPLY");
    owner(&h, "f:g:", "group", "jarvis a che punto sei?");
    h.queue.idle().await;
    assert_eq!(h.calls().len(), 2, "mai a catena");
    assert!(h.outbox().is_empty(), "{:?}", h.outbox());
    assert_eq!(h.logged("proprietario_ancora_senza_risposta"), 1);
    h.done();
}

#[tokio::test]
async fn an_owner_ack_a_cron_turn_and_an_answered_question_get_no_extra_round() {
    for (name, key, chat_type, text, first) in [
        ("ack-group", "f:g:th", "group", "ok perfetto", "printf NO_REPLY"),
        ("ack-dm-long", "f:7:", "dm", "perfetto grazie mille a domani", "printf NO_REPLY"),
        ("ack-dm", "f:7:", "dm", "grazie", "printf NO_REPLY"),
        ("owner-cron", "cron:giro:th", "group", "come va?", "printf NO_REPLY"),
        ("answered", "f:g:th", "group", "come va?", "printf 'Bene.'"),
    ] {
        let h = Harness::new(name, first, "printf 'non deve girare'");
        owner(&h, key, chat_type, text);
        h.queue.idle().await;
        assert_eq!(h.calls().len(), 1, "{name}: niente giro in più");
        assert_eq!(h.logged("proprietario_senza_risposta"), 0, "{name}");
        h.done();
    }
}

// 11/11: un giro con agente che chiude con AUTOMATION_FAILED risultava riuscito: l'avviso dei tre giri di fila non partiva mai.
#[tokio::test]
async fn a_cron_round_that_says_automation_failed_is_a_failed_round_and_the_third_one_warns() {
    // il formato del prompt dei job: il token da solo sulla prima riga, il motivo sotto
    let h = Harness::new("auto-failed", "printf 'AUTOMATION_FAILED\\n\\nil sito non risponde\\n'", "printf mai");
    {
        let c = h.db.lock().unwrap();
        for _ in 0..2 {
            c.execute("INSERT INTO cron_runs (job, start, end, status, error) VALUES ('pmi', 1, 2, 'error', 'x')", []).unwrap();
        }
        c.execute("INSERT INTO cron_runs (job, start, status) VALUES ('pmi', 3, 'running')", []).unwrap();
    }
    h.queue.set_main_chat(Some(jarvis_channels::cron::Deliver { channel: "f".into(), chat: "7".into(), thread: None }));
    let m = Meta { agent: "main".into(), owner: true, chat_title: "Giro PMI".into(), ..Default::default() };
    h.queue.submit(Submit { key: "cron:pmi".into(), channel: "-", chat: "-", thread: None, chat_type: "cron", text: "fai il giro", meta: m });
    h.queue.idle().await;
    let status: String = h.db.lock().unwrap().query_row("SELECT status FROM cron_runs WHERE job = 'pmi' ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "error");
    let warned = h.outbox().iter().any(|(o, t)| o == "cron-guasto:pmi" && t.contains("«Giro PMI»") && t.contains("il sito non risponde"));
    let night = jarvis_channels::cron::is_night(chrono::Utc::now());
    assert_eq!(warned, !night, "{:?}", h.outbox());
    // di notte l'avviso non si perde: aspetta il mattino, una volta sola
    if night {
        assert_eq!(h.logged("avviso_guasto_notte"), 1);
        let out = jarvis_channels::outbox::Outbox::new(h.db.clone(), HashMap::new(), None);
        let main = || Some(jarvis_channels::cron::Deliver { channel: "f".into(), chat: "7".into(), thread: None });
        let morning = chrono::DateTime::parse_from_rfc3339("2026-11-12T09:00:00+01:00").unwrap().with_timezone(&chrono::Utc);
        jarvis_channels::cron::morning_alerts(&h.db, &out, main(), morning);
        jarvis_channels::cron::morning_alerts(&h.db, &out, main(), morning);
        let sent: Vec<_> = h.outbox().into_iter().filter(|(o, _)| o == "cron-guasto:pmi").collect();
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(sent[0].1.contains("«Giro PMI»") && sent[0].1.contains("il sito non risponde"), "{sent:?}");
    }
    h.done();
}

// Revisione del 12/11: in una chat dove scrive anche un cliente, una domanda del proprietario può essere per lui. Lì il silenzio
// dell'agente resta una scelta, anche in un thread e anche se nomina Jarvis.
#[tokio::test]
async fn an_owner_question_in_a_chat_where_a_client_writes_too_gets_no_extra_round() {
    let h = Harness::new("with-client", "printf NO_REPLY", "printf 'non deve girare'");
    h.db.lock().unwrap().execute(
        "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('f:g:th', 'f', 'g', 'th', 'group', 'ciao', 'done', ?1, '{\"agent\":\"main\",\"sender_id\":\"9\"}')",
        [jarvis_channels::store::now_ms() - 3_600_000],
    ).unwrap();
    owner(&h, "f:g:th", "group", "Giuseppe, la mail di Jarvis ti è arrivata?");
    h.queue.idle().await;
    assert_eq!(h.calls().len(), 1, "niente giro in più");
    assert_eq!(h.logged("proprietario_senza_risposta"), 0);
    h.done();
}

// 12/11, #zeno-development: un turno di un altro nella radice del canale non rende «di un cliente» i thread: lì la domanda
// del proprietario aspetta risposta (tre «?» rimasti in silenzio).
#[tokio::test]
async fn an_owner_question_in_a_thread_is_not_blocked_by_a_client_writing_in_another_thread() {
    let h = Harness::new("other-thread", "printf NO_REPLY", "printf '%s' 'Ci sono.'");
    h.db.lock().unwrap().execute(
        "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('f:g:', 'f', 'g', NULL, 'group', 'ciao', 'done', ?1, '{\"agent\":\"main\",\"sender_id\":\"9\"}')",
        [jarvis_channels::store::now_ms() - 3_600_000],
    ).unwrap();
    owner(&h, "f:g:th", "group", "?");
    h.queue.idle().await;
    assert_eq!(h.calls().len(), 2, "un giro in più");
    assert_eq!(h.logged("proprietario_senza_risposta"), 1);
    h.done();
}

// Revisione del 12/11: la risposta mandata con `send-to` (origine manda:<turno>) è una risposta: niente giro in più.
#[tokio::test]
async fn an_owner_question_answered_with_send_to_gets_no_extra_round() {
    let h = Harness::new("owner-send-to", "\"$BIN\" send-to discord 1564 'Opus.'; printf NO_REPLY", "printf 'non deve girare'");
    let m = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() };
    h.queue.submit(Submit { key: "discord:1564:th".into(), channel: "discord", chat: "1564", thread: Some("th"), chat_type: "group", text: "che modello stai usando?", meta: m });
    h.queue.idle().await;
    let turn: i64 = h.count("SELECT id FROM turns");
    assert!(h.outbox().iter().any(|(o, t)| o == &format!("manda:{turn}") && t == "Opus."), "{:?}", h.outbox());
    assert_eq!(h.calls().len(), 1, "ha già risposto: {:?}", h.outbox());
    h.done();
}

// 01/12, 997493 e 997454: il proprietario scrive «rifai…» (nessun «?») in un suo thread, il turno lavora minuti e chiude in NO_REPLY
// con l'avanzamento tolto. Dopo il lavoro il silenzio non è una scelta: un giro in più, e la sua risposta parte. In una chat
// dove scrive anche un cliente resta una scelta, ma la salute lo conta. Senza lavoro resta tutto come prima (test sopra).
#[tokio::test]
async fn an_owner_message_closed_in_silence_after_work_gets_one_round_even_without_a_question() {
    async fn run(h: &Harness) {
        let t0 = jarvis_channels::store::now_ms();
        h.queue.set_clock(Some(t0));
        owner(h, "f:g:th", "group", "rifai la tabella dei costi");
        // il turno parte con l'orologio a t0 e, mentre il motore lavora, passa più di un minuto
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        h.queue.set_clock(Some(t0 + jarvis_channels::turn::OWNER_WORKED_MS + 1_000));
        h.queue.idle().await;
    }
    let h = Harness::new("owner-worked", "sleep 1; printf NO_REPLY", "printf '%s' 'Rifatta: è nel drive.'");
    run(&h).await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "un giro in più, non di più");
    assert!(calls[1].contains(owner_reminder()), "{}", calls[1]);
    let turn: i64 = h.count("SELECT id FROM turns");
    assert_eq!(h.outbox(), [(format!("turno:{turn}"), "Rifatta: è nel drive.".to_string())]);
    assert_eq!(h.logged("proprietario_senza_risposta"), 1);
    h.done();

    let s = Harness::new("owner-worked-shared", "sleep 1; printf NO_REPLY", "printf 'non deve girare'");
    s.db.lock().unwrap().execute(
        "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('f:g:th', 'f', 'g', 'th', 'group', 'ciao', 'done', ?1, '{\"agent\":\"main\",\"sender_id\":\"9\"}')",
        [jarvis_channels::store::now_ms() - 3_600_000],
    ).unwrap();
    run(&s).await;
    assert_eq!(s.calls().len(), 1, "niente giro in più in una chat con un cliente");
    assert!(s.outbox().is_empty(), "{:?}", s.outbox());
    assert_eq!((s.logged("proprietario_senza_risposta"), s.logged("proprietario_silenzio_condiviso")), (0, 1));
    s.done();
}

/// An instance check that refuses the reply (exit 2, reason on stderr) and keeps what it was given in `check.in`.
fn refusing(h: &Harness, exit: i32) {
    use std::os::unix::fs::PermissionsExt;
    let path = h.dir.join("reply-check");
    let script = format!("#!/bin/sh\ncat > '{}/check.in'\necho 'the code is already in the keychain' >&2\nexit {exit}\n", h.dir.display());
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    h.queue.set_reply_check(&path);
}

// 25/12/2026, Dance Room: «Mi serve solo che metti il codice del telefono», and the code was in the keychain. The reply was on
// Discord before any `turn-end` hook could read it.
#[tokio::test]
async fn a_reply_the_check_refuses_goes_back_to_the_agent_and_only_the_new_one_leaves() {
    let h = Harness::new("refused", "printf '%s' 'Mi serve il codice del telefono.'", "printf '%s' 'Il codice ce l abbiamo: lo metto io.'");
    refusing(&h, 2);
    owner(&h, "f:g:th", "group", "che ti serve?");
    h.queue.idle().await;
    let calls = h.calls();
    assert_eq!(calls.len(), 2, "one more round, no more");
    assert!(calls[1].contains("the code is already in the keychain"), "{}", calls[1]);
    let turn: i64 = h.count("SELECT id FROM turns");
    assert_eq!(h.outbox(), [(format!("turno:{turn}"), "Il codice ce l abbiamo: lo metto io.".to_string())]);
    let given: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(h.dir.join("check.in")).unwrap()).unwrap();
    assert_eq!((given["hook_event_name"].as_str(), given["turn_id"].as_i64(), given["text"].as_str()), (Some("channel-reply"), Some(turn), Some("Mi serve il codice del telefono.")));
    assert_eq!((h.logged("risposta_trattenuta"), h.logged("ospite_senza_risposta")), (1, 0));
    h.done();
}

#[tokio::test]
async fn a_refused_reply_still_leaves_when_the_agent_has_nothing_better() {
    let h = Harness::new("refused-silent", "printf '%s' 'Mi serve il codice.'", "printf NO_REPLY");
    refusing(&h, 2);
    owner(&h, "f:g:th", "group", "che ti serve?");
    h.queue.idle().await;
    let texts: Vec<String> = h.outbox().into_iter().map(|(_, t)| t).collect();
    assert_eq!(texts, ["Mi serve il codice."], "a check never costs a lost reply");
    h.done();
}

#[tokio::test]
async fn a_check_that_breaks_and_a_guest_turn_let_the_reply_leave() {
    let h = Harness::new("check-broken", "printf '%s' 'Fatto.'", FINAL);
    refusing(&h, 1);
    owner(&h, "f:g:th", "group", "a che punto è?");
    h.queue.idle().await;
    assert_eq!((h.calls().len(), h.outbox().len()), (1, 1), "only exit 2 sends it back");
    h.done();
    let g = Harness::new("check-guest", "\"$BIN\" s 'ciao'", FINAL);
    refusing(&g, 2);
    g.guest("mi serve una cosa");
    g.queue.idle().await;
    assert!(!g.dir.join("check.in").exists(), "the check is for the owner's turns");
    g.done();
}
