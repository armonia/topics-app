// La salute dei canali (`health`, job «salute-canali» ogni 5 minuti): quali lavori sono «senza esito», quando una riga
// porta un fatto nuovo (un messaggio perso, un lavoro, una caduta, un fermo della coda) e la strada di ogni riga (ad
// il proprietario solo «WhatsApp scollegato» e il suo ✅, il resto nel diario dell'hub, che ricorda un'ora). Ogni prova ha la sua
// cartella e un diario finto, mai quello vero. Mai testi veri né nomi di persone.
mod common;
use common::device_in_rome;
use chrono::{TimeZone, Utc};
use jarvis_channels::health::{self, ALL_CLEAR, BACK_ONLINE, FORGET_MS};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::Meta;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
const MIN: i64 = 60_000;
const STUCK: &str = "⚠️ Canali: messaggi fermi in coda su whatsapp da oltre 15 minuti";

/// Un'ora UTC di novembre 2026 (Roma = UTC+1).
fn utc(d: u32, h: u32, m: u32) -> i64 {
    device_in_rome(); // gli orari di questo file sono scritti a Roma
    Utc.with_ymd_and_hms(2026, 11, d, h, m, 0).unwrap().timestamp_millis()
}

/// Le 11:00 di Roma del 04/11: di giorno.
fn day() -> i64 {
    utc(4, 10, 0)
}

struct Home {
    dir: PathBuf,
    db: Db,
}

impl Home {
    fn new(name: &str) -> Home {
    device_in_rome(); // gli orari di questo file sono scritti a Roma
        let dir = std::env::temp_dir().join(format!("jc-health-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        Home { dir, db }
    }

    /// Un giro con stdout e diario finti: (detto al proprietario, righe del diario).
    fn round(&self, now: i64) -> (Vec<String>, Vec<String>) {
        let (mut said, mut diary) = (Vec::new(), Vec::new());
        let ok = health::round(&self.dir, now, &mut |t| said.push(t.to_string()), &mut |t, _| {
            diary.push(t.to_string());
            true
        });
        assert!(ok, "il giro deve riuscire");
        (said, diary)
    }

    fn diary(&self, now: i64) -> Vec<String> {
        let (said, diary) = self.round(now);
        assert!(said.is_empty(), "al proprietario non va niente: {said:?}");
        diary
    }

    /// Un lavoro finito alle `ended` in una chat del proprietario: privato («dm», l'esito non aspetta) o gruppo
    /// (di notte l'esito aspetta le 8).
    fn job(&self, kind: &str, state: &str, notified: i64, ended: i64, chat_type: &str) -> i64 {
        static N: AtomicI64 = AtomicI64::new(0);
        let meta = serde_json::to_string(&Meta { agent: "main".into(), owner: true, ..Default::default() }).unwrap();
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO bg_jobs (turn_id, key, channel, chat, chat_type, topic_id, kind, ref, label, meta, started, ended, state, notified)
             VALUES (1, 'discord:c1', 'discord', 'c1', ?1, 'T1', ?2, ?3, 'prova', ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![chat_type, kind, format!("r{}", N.fetch_add(1, Ordering::Relaxed)), meta, ended - 10 * MIN, ended, state, notified],
        )
        .unwrap();
        c.last_insert_rowid()
    }

    /// Un messaggio per WhatsApp in coda da venti minuti, alle `now`.
    fn stuck(&self, now: i64) -> i64 {
        let c = self.db.lock().unwrap();
        c.execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', '1', 'x', 't', 'pending', ?1, ?1)", [now - 20 * MIN])
            .unwrap();
        c.last_insert_rowid()
    }

    /// Lo stato di un messaggio in coda: `sending` durante un tentativo, di nuovo `pending` se va ritentato, `sent`.
    fn set(&self, id: i64, status: &str) {
        self.db.lock().unwrap().execute("UPDATE outbox SET status = ?2 WHERE id = ?1", rusqlite::params![id, status]).unwrap();
    }

    fn unstuck(&self) {
        self.db.lock().unwrap().execute("UPDATE outbox SET status = 'sent' WHERE status = 'pending'", []).unwrap();
    }

    /// Un messaggio per WhatsApp chiuso come fallito alle `at`: next_at di una riga fallita è l'ora in cui si è chiusa.
    fn lost(&self, at: i64) {
        self.db
            .lock()
            .unwrap()
            .execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', '2', 'x', 't', 'failed', ?1, ?2)", [at, at - 5 * MIN])
            .unwrap();
    }

    fn failed_turn(&self, created: i64) {
        self.db
            .lock()
            .unwrap()
            .execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES ('k', 'discord', 'c1', 'dm', '', 'failed', ?1)", [created])
            .unwrap();
    }

    /// WhatsApp caduto alle `at`, come lo scrive il servizio (`whatsapp-disconnected`).
    fn fell(&self, at: i64) {
        self.whatsapp(false);
        std::fs::write(self.dir.join("whatsapp-disconnected"), at.to_string()).unwrap();
    }

    fn whatsapp(&self, connected: bool) {
        std::fs::write(self.dir.join("whatsapp.db"), "").unwrap();
        let flag = self.dir.join("whatsapp-connected");
        if connected {
            std::fs::write(flag, "").unwrap();
        } else {
            let _ = std::fs::remove_file(flag);
        }
    }

    /// Il programma del diario per il binario intero (`JARVIS_CHANNELS_DIARIO`): annota gli argomenti, uno per campo, in
    /// un file che nasce alla prima chiamata. (programma, file delle chiamate)
    fn fake_diary(&self) -> (PathBuf, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let calls = self.dir.join("diario.calls");
        let fake = self.dir.join("diario-finto");
        std::fs::write(&fake, format!("#!/bin/sh\nfor a in \"$@\"; do printf '%s|' \"$a\"; done >> '{c}'\necho >> '{c}'\n", c = calls.display())).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        (fake, calls)
    }

    /// I job che legge lo scheduler: la salute come quella vera, e il Punto come quello vero, un job a comando dietro
    /// cron-clean che sveglia un agente.
    fn jobs(&self) {
        self.write_jobs(&[("salute-canali", &[BIN, "health"]), ("punto", &["cron-clean", "Punto per Owner", "python3", "-I", "punto", "giro"])]);
    }

    /// jobs.json con dei job a comando: (id, argv).
    fn write_jobs(&self, jobs: &[(&str, &[&str])]) {
        let jobs: Vec<serde_json::Value> = jobs
            .iter()
            .map(|(id, argv)| serde_json::json!({"id": id, "name": id, "paused": false, "schedule": {"kind": "every", "minutes": 5}, "run": {"kind": "command", "argv": argv}, "deliver": null}))
            .collect();
        std::fs::write(self.dir.join("jobs.json"), serde_json::Value::from(jobs).to_string()).unwrap();
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn a_manual_job_closed_by_hand_is_never_without_an_outcome() {
    // il caso del 06/11: un lavoro a mano chiuso con `jc bg done`, l'esito l'ha già dato chi l'aveva registrato
    let h = Home::new("manual");
    let id = h.job("manual", "ended", 0, day() - 3 * 60 * MIN, "group");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET result = 'prova finita' WHERE id = ?1", [id]).unwrap();
    h.job("manual", "failed", 0, day() - 3 * 60 * MIN, "dm");
    assert_eq!(h.diary(day()), Vec::<String>::new());
    h.done();
}

#[test]
fn a_finished_command_whose_outcome_is_still_owed_is_without_an_outcome() {
    let h = Home::new("command");
    h.job("command", "ended", 0, day() - 31 * MIN, "group");
    assert_eq!(h.diary(day()), ["⚠️ Canali: 1 lavori senza esito"]);
    h.done();
}

#[test]
fn a_command_finished_inside_a_long_turn_counts_from_when_the_turn_registered_it() {
    // finito alle 10:20, registrato a fine turno alle 10:59: il turno l'ha visto, e il giro degli esiti lo chiude in
    // silenzio dieci minuti dopo la registrazione. Contato dalla fine, era «senza esito» un minuto dopo essere nato
    let h = Home::new("turno-lungo");
    let id = h.job("command", "ended", 0, day() - 40 * MIN, "dm");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET registered = ?2 WHERE id = ?1", [id, day() - MIN]).unwrap();
    assert_eq!(h.diary(day()), Vec::<String>::new());
    assert_eq!(h.diary(day() + 25 * MIN), Vec::<String>::new());
    // se il giro non lo chiude, mezz'ora dopo la registrazione manca davvero
    assert_eq!(h.diary(day() + 29 * MIN), ["⚠️ Canali: 1 lavori senza esito"]);
    h.done();
}

#[test]
fn without_an_outcome_is_what_the_tick_still_owes_a_chat_after_half_an_hour() {
    let h = Home::new("dovuti");
    let old = day() - 40 * MIN;
    // dovuti: esito di un comando e di un agente (anche dopo il ❌ già dato), avviso di guasto e di lavoro perso
    // ancora da dare (anche di un lavoro a mano), richiamo dell'agente per un processo staccato
    h.job("command", "ended", 0, old, "group");
    h.job("agent", "failed", 2, old, "group");
    h.job("command", "failed", 1, old, "group");
    h.job("manual", "lost", 1, old, "group");
    h.job("pid", "ended", 0, old, "group");
    // dati o non ancora in ritardo: chiuso dal risveglio, perso con l'avviso già dato, finito da venti minuti
    h.job("command", "closed", 0, old, "group");
    h.job("command", "lost", 2, old, "group");
    h.job("pid", "closed", 0, old, "group");
    h.job("command", "ended", 0, day() - 20 * MIN, "group");
    assert_eq!(h.diary(day()), ["⚠️ Canali: 5 lavori senza esito"]);
    h.done();
}

#[test]
fn what_waits_for_eight_at_night_is_not_late_and_what_was_late_stays_late() {
    // in un gruppo, finito alle 22:40 di Roma: l'esito aspetta le 8 e diventa in ritardo alle 8:30
    let h = Home::new("notte");
    h.job("command", "ended", 0, utc(4, 21, 40), "group");
    assert_eq!(h.diary(utc(4, 23, 30)), Vec::<String>::new(), "di notte aspetta, non è in ritardo");
    assert_eq!(h.diary(utc(5, 7, 20)), Vec::<String>::new(), "alle 8:20 il giorno è cominciato da poco");
    assert_eq!(h.diary(utc(5, 7, 31)), ["⚠️ Canali: 1 lavori senza esito"]);
    h.done();
    // nel privato del proprietario l'esito non aspetta la mattina: in ritardo anche di notte
    let h = Home::new("notte-dm");
    h.job("command", "ended", 0, utc(4, 21, 40), "dm");
    assert_eq!(h.diary(utc(4, 22, 15)), ["⚠️ Canali: 1 lavori senza esito"]);
    h.done();
    // in ritardo dalle 21:30: di notte resta in ritardo, niente «di nuovo a posto» e nessun secondo avviso alle 8:30
    let h = Home::new("notte-tardi");
    h.job("command", "ended", 0, utc(4, 20, 0), "group");
    assert_eq!(h.diary(utc(4, 20, 35)), ["⚠️ Canali: 1 lavori senza esito"]);
    for t in [utc(4, 23, 0), utc(5, 2, 0), utc(5, 7, 35)] {
        assert_eq!(h.diary(t), Vec::<String>::new());
    }
    h.done();
}

#[test]
fn a_message_that_comes_and_goes_from_the_queue_is_said_once_until_it_has_been_gone_for_an_hour() {
    // il 06/11 il messaggio 1222 tornava in coda a ogni tentativo, e ogni ritorno rifaceva partire l'avviso
    let h = Home::new("oscilla");
    let t0 = day();
    let m = h.stuck(t0);
    assert_eq!(h.diary(t0), [STUCK]);
    h.set(m, "sending");
    assert_eq!(h.diary(t0 + 5 * MIN), Vec::<String>::new());
    h.set(m, "pending");
    assert_eq!(h.diary(t0 + 10 * MIN), Vec::<String>::new(), "tornato dopo cinque minuti: già detto");
    h.set(m, "sending");
    assert_eq!(h.diary(t0 + 15 * MIN), Vec::<String>::new());
    h.set(m, "pending");
    assert_eq!(h.diary(t0 + 15 * MIN + FORGET_MS - MIN), Vec::<String>::new(), "tornato dopo 59 minuti: ancora ricordato");
    h.set(m, "sending");
    let gone = t0 + 80 * MIN;
    assert_eq!(h.diary(gone), Vec::<String>::new());
    assert_eq!(h.diary(gone + FORGET_MS - MIN), Vec::<String>::new(), "il «di nuovo a posto» aspetta un'ora pulita");
    assert_eq!(h.diary(gone + FORGET_MS), [ALL_CLEAR], "detto una volta, nel diario dove era andato l'avviso");
    assert_eq!(h.diary(gone + FORGET_MS + 5 * MIN), Vec::<String>::new());
    h.set(m, "pending");
    assert_eq!(h.diary(gone + FORGET_MS + 10 * MIN), [STUCK], "dopo un'ora di assenza è un avviso nuovo");
    h.done();
}

#[test]
fn a_queue_that_grows_or_drains_is_the_same_stoppage_and_one_with_only_new_messages_is_a_new_one() {
    let h = Home::new("coda");
    let t0 = day();
    let first = h.stuck(t0);
    assert_eq!(h.diary(t0), [STUCK]);
    // la coda cresce dietro il messaggio fermo, poi si svuota a metà: è lo stesso fermo
    let second = h.stuck(t0 + 10 * MIN);
    assert_eq!(h.diary(t0 + 10 * MIN), Vec::<String>::new(), "la coda cresce");
    h.set(first, "sent");
    assert_eq!(h.diary(t0 + 15 * MIN), Vec::<String>::new(), "si svuota a metà");
    h.set(second, "sent");
    assert_eq!(h.diary(t0 + 20 * MIN), Vec::<String>::new());
    // venti minuti dopo si ferma un altro messaggio, entro l'ora: è un fermo nuovo, e chi ha curato il primo non lo sa
    h.stuck(t0 + 40 * MIN);
    assert_eq!(h.diary(t0 + 40 * MIN), [STUCK]);
    assert_eq!(h.diary(t0 + 45 * MIN), Vec::<String>::new());
    h.done();
}

#[test]
fn every_new_lost_message_is_said_even_while_the_line_is_still_there() {
    // un messaggio perso alle 11, poi uno nuovo verso un'altra persona ogni 50 minuti per 5 ore: la riga non manca mai
    // per un'ora, e col solo testo le sei consegne perse dopo la prima non arrivavano a nessuno
    let h = Home::new("persi");
    let t0 = day();
    h.lost(t0);
    let mut diary = h.diary(t0);
    for m in (5..=300).step_by(5) {
        if m % 50 == 0 {
            h.lost(t0 + m * MIN);
        }
        diary.extend(h.diary(t0 + m * MIN));
    }
    let again = "⚠️ Canali: 2 messaggi non consegnati su whatsapp nell'ultima ora";
    assert_eq!(diary, ["⚠️ Canali: 1 messaggi non consegnati su whatsapp nell'ultima ora", again, again, again, again, again, again]);
    h.done();
}

#[test]
fn discord_messages_that_enter_late_are_said_once_per_stretch() {
    let h = Home::new("late-inbound");
    let t0 = day();
    // (account, written, entered): the id is the real Discord one, which carries the time of writing
    let enter = |channel: &str, written: i64, delay: i64| {
        let id = (written - jarvis_channels::channel::discord_snowflake_ms(0)) << 22;
        h.db.lock().unwrap().execute("INSERT INTO seen (channel, msg_id, t) VALUES (?1, ?2, ?3)", (channel, id.to_string(), written + delay)).unwrap();
    };
    enter("discord", t0 - 10 * MIN, 1_000);
    enter("discord", t0 - 9 * MIN, 20_000);
    enter("discord", t0 - 90 * MIN, 76_000);
    h.db.lock().unwrap().execute("INSERT INTO seen (channel, msg_id, t) VALUES ('whatsapp', '3EB0', ?1), ('discord', 'x1', ?1)", [t0]).unwrap();
    assert_eq!(h.diary(t0), Vec::<String>::new(), "on time, at the threshold, over an hour ago, or with no time of writing");

    enter("discord", t0 - 5 * MIN, 76_000);
    enter("discord#agenti", t0 - 5 * MIN, 76_000);
    enter("discord:visione", t0 - 4 * MIN, 20_001);
    let line = "messaggi Discord entrati con oltre 20 secondi di ritardo nell'ultima ora";
    assert_eq!(health::problems(&h.dir, t0).unwrap(), [format!("2 {line}")]);
    assert_eq!(h.diary(t0), [format!("⚠️ Canali: 2 {line}")]);
    enter("discord", t0 + MIN, 76_000);
    assert_eq!(h.diary(t0 + 5 * MIN), Vec::<String>::new(), "the same stretch: already said");
    h.done();
}

#[test]
fn a_new_late_job_behind_one_already_said_is_said() {
    // il comando A è in ritardo alle 11 e va nel diario; B finisce alle 11:10 ed è in ritardo dalle 11:40; alle 11:45 un
    // agente sistema A. Col solo testo la riga non spariva mai, B restava nascosto fino a sera e chi aveva sistemato A
    // credeva di aver finito
    let h = Home::new("dietro");
    let t0 = day();
    let a = h.job("command", "ended", 0, t0 - 30 * MIN, "group");
    assert_eq!(h.diary(t0), ["⚠️ Canali: 1 lavori senza esito"]);
    h.job("command", "ended", 0, t0 + 10 * MIN, "group");
    let mut diary = Vec::new();
    for m in (5..=240).step_by(5) {
        if m == 45 {
            h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed' WHERE id = ?1", [a]).unwrap();
        }
        let got = h.diary(t0 + m * MIN);
        if !got.is_empty() {
            assert_eq!(m, 40, "B si dice quando è in ritardo: {got:?}");
        }
        diary.extend(got);
    }
    assert_eq!(diary, ["⚠️ Canali: 2 lavori senza esito"], "una volta");
    h.done();
}

#[test]
fn whatsapp_going_down_again_after_coming_back_reaches_owner_again() {
    // scollegato alle 11, di nuovo collegato alle 11:05, giù alle 11:40 e per ore: la riga restava detta per sempre, e
    // il proprietario non sapeva che il Punto non gli arrivava. È lui che ricollega: sa subito che è tornato e che è ricaduto
    let h = Home::new("ricade");
    let t0 = day();
    let offline = || (vec!["⚠️ Canali: WhatsApp scollegato".to_string()], Vec::<String>::new());
    h.whatsapp(false);
    assert_eq!(h.round(t0), offline());
    h.whatsapp(true);
    assert_eq!(h.round(t0 + 5 * MIN), (vec![BACK_ONLINE.to_string()], vec![]));
    for m in [10, 20, 35] {
        assert_eq!(h.round(t0 + m * MIN), (vec![], vec![]));
    }
    h.whatsapp(false);
    assert_eq!(h.round(t0 + 40 * MIN), offline());
    for m in (45..=600).step_by(5) {
        assert_eq!(h.round(t0 + m * MIN), (vec![], vec![]), "giù da {} minuti: già detto", m - 40);
    }
    h.done();
}

#[test]
fn a_new_fall_between_two_rounds_reaches_owner_even_if_the_line_never_went_away() {
    // giù dalle 10:50; il proprietario ricollega alle 11:01 e WhatsApp ricade alle 11:02: il giro delle 11:05 lo trova giù come
    // quello delle 11, ma la caduta è un'altra
    let h = Home::new("ricade-fra-due-giri");
    let t0 = day();
    let offline = || (vec!["⚠️ Canali: WhatsApp scollegato".to_string()], Vec::<String>::new());
    h.fell(t0 - 10 * MIN);
    assert_eq!(h.round(t0), offline());
    h.fell(t0 + 2 * MIN);
    assert_eq!(h.round(t0 + 5 * MIN), offline());
    assert_eq!(h.round(t0 + 10 * MIN), (vec![], vec![]), "la stessa caduta: già detta");
    h.done();
}

#[test]
fn a_count_that_goes_down_is_the_same_line_and_a_new_failure_is_news() {
    // il 06/11 il conto dei turni falliti scendeva da 9 a 6 e ogni numero era un avviso nuovo
    let h = Home::new("conto");
    for m in [50, 40, 30] {
        h.failed_turn(day() - m * MIN);
    }
    assert_eq!(h.diary(day()), ["⚠️ Canali: 3 turni falliti nell'ultima ora (perché: engine.log)"]);
    assert_eq!(h.diary(day() + 15 * MIN), Vec::<String>::new(), "2 turni falliti: la stessa riga");
    assert_eq!(h.diary(day() + 25 * MIN), Vec::<String>::new(), "1 turno fallito: la stessa riga");
    // un turno che fallisce adesso è un fatto nuovo, anche se il conto non sale
    h.failed_turn(day() + 26 * MIN);
    assert_eq!(h.diary(day() + 28 * MIN), ["⚠️ Canali: 2 turni falliti nell'ultima ora (perché: engine.log)"]);
    assert_eq!(h.diary(day() + 31 * MIN), Vec::<String>::new(), "1 turno fallito, già detto");
    h.done();
}

#[test]
fn only_whatsapp_offline_goes_to_owner_and_what_an_agent_can_fix_goes_to_the_diary() {
    let h = Home::new("strade");
    h.whatsapp(false);
    h.stuck(day());
    h.failed_turn(day() - 10 * MIN);
    store::note(&h.db, "ospite_senza_risposta", "turno:1");
    h.job("command", "ended", 0, day() - 40 * MIN, "group");
    let (said, diary) = h.round(day());
    assert_eq!(said, ["⚠️ Canali: WhatsApp scollegato"]);
    assert_eq!(
        diary,
        [
            STUCK,
            "⚠️ Canali: 1 turni falliti nell'ultima ora (perché: engine.log)",
            "⚠️ Canali: 1 turni di ospiti finiti senza nessun messaggio partito nell'ultima ora",
            "⚠️ Canali: 1 lavori senza esito",
        ]
    );
    // ricollegato: «WhatsApp di nuovo collegato» arriva al proprietario al primo giro, una volta; la coda ferma resta nel
    // diario e non lo trattiene
    h.whatsapp(true);
    assert_eq!(h.round(day() + 5 * MIN), (vec![BACK_ONLINE.to_string()], vec![]));
    assert_eq!(h.round(day() + 10 * MIN), (vec![], vec![]), "una volta sola");
    h.done();
}

#[test]
fn whatsapp_back_with_a_diary_fault_still_open_tells_owner_only_that_whatsapp_is_back() {
    // il suo ✅ diceva «Canali di nuovo a posto» appena WhatsApp tornava, con la coda ancora ferma nel diario: lui la
    // credeva sistemata. Il «di nuovo a posto» del diario arriva un'ora dopo che la coda si è svuotata, e solo lì
    let h = Home::new("ricollegato-coda-ferma");
    let t0 = day();
    h.whatsapp(false);
    h.stuck(t0);
    let (mut said, mut diary) = h.round(t0);
    h.whatsapp(true);
    for m in (5..=120).step_by(5) {
        if m == 30 {
            h.unstuck();
        }
        let (s, d) = h.round(t0 + m * MIN);
        said.extend(s);
        diary.extend(d);
    }
    assert_eq!(said, ["⚠️ Canali: WhatsApp scollegato", BACK_ONLINE]);
    assert_eq!(diary, [STUCK, ALL_CLEAR]);
    h.done();
}

#[test]
fn an_old_health_txt_is_news_for_the_diary_which_never_heard_it() {
    // il file del binario di prima: l'ultimo avviso, una riga per problema, tutto arrivato al proprietario su Discord e niente
    // nel diario. Quello del 06/11 diceva «1 lavori senza esito», il lavoro a mano chiuso con `jc bg done` che adesso non
    // conta; sulla copia dei dati un lavoro perso alle 20 con l'avviso ancora dovuto, sotto la stessa chiave, contava già
    // detto: dieci ore di giri senza una riga nel diario
    let h = Home::new("vecchio");
    std::fs::write(h.dir.join("health.txt"), "messaggi fermi in coda su whatsapp da oltre 15 minuti\n1 lavori senza esito").unwrap();
    let manual = h.job("manual", "ended", 0, utc(6, 18, 4), "group");
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET result = 'prova finita' WHERE id = ?1", [manual]).unwrap();
    h.job("command", "lost", 1, utc(6, 19, 0), "group");
    // l'installazione, all'1:30 di Roma
    let install = utc(7, 0, 30);
    h.stuck(install);
    // da adesso quelle righe sono del diario; al proprietario niente, nel file non c'era WhatsApp, l'unica riga che il suo ✅
    // chiude
    let first = (vec![], vec![STUCK.to_string(), "⚠️ Canali: 1 lavori senza esito".to_string()]);
    assert_eq!(h.round(install), first, "al primo giro ciò che c'è adesso va nel diario");
    for m in (5..=600).step_by(5) {
        assert_eq!(h.round(install + m * MIN), (vec![], vec![]), "{m} minuti dopo: già detto");
    }
    // un lavoro nuovo in ritardo è un fatto nuovo
    let morning = install + 600 * MIN;
    h.job("command", "ended", 0, morning - 35 * MIN, "group");
    assert_eq!(h.round(morning + 5 * MIN), (vec![], vec!["⚠️ Canali: 2 lavori senza esito".to_string()]));
    // tutto a posto: nel diario dopo un'ora pulita, una volta; al proprietario niente
    h.unstuck();
    h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed', notified = 2", []).unwrap();
    let clean = morning + 10 * MIN;
    assert_eq!(h.round(clean), (vec![], vec![]));
    assert_eq!(h.round(clean + FORGET_MS - MIN), (vec![], vec![]));
    assert_eq!(h.round(clean + FORGET_MS), (vec![], vec![ALL_CLEAR.to_string()]));
    assert_eq!(h.round(clean + FORGET_MS + 5 * MIN), (vec![], vec![]));
    h.done();
}

#[test]
fn whatsapp_offline_in_an_old_health_txt_is_not_said_again_to_owner() {
    // la sola riga del file di prima che è ancora del proprietario: l'ha appena avuta, e col passaggio non gli si ridice; il
    // suo ✅ aspetta che WhatsApp torni. Il lavoro in ritardo il diario non l'ha mai sentito
    let h = Home::new("vecchio-scollegato");
    std::fs::write(h.dir.join("health.txt"), "WhatsApp scollegato\n1 lavori senza esito").unwrap();
    h.fell(day() - 30 * MIN);
    h.job("command", "ended", 0, day() - 40 * MIN, "group");
    assert_eq!(h.round(day()), (vec![], vec!["⚠️ Canali: 1 lavori senza esito".to_string()]));
    assert_eq!(h.round(day() + 5 * MIN), (vec![], vec![]));
    h.whatsapp(true);
    assert_eq!(h.round(day() + 10 * MIN), (vec![BACK_ONLINE.to_string()], vec![]));
    assert_eq!(h.round(day() + 15 * MIN), (vec![], vec![]));
    h.done();
}

#[test]
fn an_old_health_txt_without_whatsapp_owes_owner_nothing() {
    // il file del binario di prima la notte del 07/11: solo «1 lavori senza esito». Al primo giro dopo l'installazione
    // al proprietario arrivava «✅ Canali di nuovo a posto.» (la prova sui dati veri), per un avviso che il suo ✅ non chiude
    let h = Home::new("vecchio-senza-whatsapp");
    std::fs::write(h.dir.join("health.txt"), "1 lavori senza esito").unwrap();
    h.whatsapp(true);
    h.job("command", "ended", 0, day() - 40 * MIN, "group");
    let (mut said, mut diary) = (Vec::new(), Vec::new());
    for m in (0..=120).step_by(5) {
        if m == 20 {
            h.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed'", []).unwrap();
        }
        let (s, d) = h.round(day() + m * MIN);
        said.extend(s);
        diary.extend(d);
    }
    assert_eq!(said, Vec::<String>::new(), "stdout vuoto al primo giro e dopo: il cron non manda niente");
    assert_eq!(diary, ["⚠️ Canali: 1 lavori senza esito", ALL_CLEAR]);
    h.done();
}

#[test]
fn an_old_health_txt_with_whatsapp_offline_closes_it_once_when_whatsapp_is_already_back() {
    // l'avviso del file di prima è arrivato al proprietario, e WhatsApp è tornato prima dell'installazione: un ✅ solo, quello
    // di WhatsApp
    let h = Home::new("vecchio-ricollegato");
    std::fs::write(h.dir.join("health.txt"), "WhatsApp scollegato\n1 lavori senza esito").unwrap();
    h.whatsapp(true);
    let mut said = Vec::new();
    for m in (0..=60).step_by(5) {
        let (s, d) = h.round(day() + m * MIN);
        assert_eq!(d, Vec::<String>::new(), "il diario non ha niente da chiudere");
        said.extend(s);
    }
    assert_eq!(said, [BACK_ONLINE]);
    h.done();
}

#[test]
fn a_line_the_diary_did_not_take_fails_the_run_and_is_tried_again() {
    let h = Home::new("diario-giu");
    h.stuck(day());
    let mut said = Vec::new();
    let ok = health::round(&h.dir, day(), &mut |t| said.push(t.to_string()), &mut |_, _| false);
    assert!(!ok, "il job esce con errore: tre giri di fila li dice il cron");
    assert!(said.is_empty(), "la riga non passa al proprietario per un'altra strada");
    assert_eq!(h.diary(day() + 5 * MIN), [STUCK], "riprovata al giro dopo");
    h.done();
}

#[test]
fn guests_left_without_a_reply_and_a_queue_stuck_on_one_channel_only() {
    // dai controlli di prima: un ospite senza risposta, e 14 minuti di coda non sono ancora fermi
    let h = Home::new("ospiti");
    store::note(&h.db, "ospite_senza_risposta", "turno:1 testo");
    let now = store::now_ms();
    {
        let c = h.db.lock().unwrap();
        let ins = "INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES (?1, '1', 'x', 't', 'pending', ?2, ?2)";
        c.execute(ins, ("whatsapp", now - 16 * MIN)).unwrap();
        c.execute(ins, ("whatsapp", now - 20 * MIN)).unwrap();
        c.execute(ins, ("discord", now - 14 * MIN)).unwrap();
    }
    let diary = h.diary(now);
    assert_eq!(diary.len(), 2, "{diary:?}");
    assert!(diary.iter().any(|l| l.contains("senza nessun messaggio partito")), "{diary:?}");
    assert!(diary.iter().any(|l| l.contains("messaggi fermi in coda su whatsapp")) && !diary.iter().any(|l| l.contains("discord")), "{diary:?}");
    h.done();
}

#[test]
fn the_job_prints_only_what_is_for_owner_and_hands_the_rest_to_the_diary_program() {
    let h = Home::new("binario");
    h.whatsapp(false);
    h.stuck(store::now_ms());
    h.jobs();
    let (fake, calls) = h.fake_diary();
    // come lo lancia lo scheduler: `JARVIS_CRON_JOB` nomina il job, che in jobs.json lancia `health`
    let health = || {
        std::process::Command::new(BIN)
            .arg("health")
            .env("JARVIS_CHANNELS_HOME", &h.dir)
            .env("JARVIS_CHANNELS_DIARIO", &fake)
            .env("JARVIS_CRON_JOB", "salute-canali")
            .output()
            .unwrap()
    };
    let out = health();
    assert!(out.status.success());
    assert_eq!(String::from_utf8_lossy(&out.stdout), "⚠️ Canali: WhatsApp scollegato\n");
    assert_eq!(std::fs::read_to_string(&calls).unwrap(), format!("{STUCK}|--source|salute-canali|--outcome|error|\n"));
    // il giro dopo non ha niente di nuovo: stdout vuoto, e il cron non manda niente
    let out = health();
    assert!(out.status.success() && out.stdout.is_empty(), "{}", String::from_utf8_lossy(&out.stdout));
    assert_eq!(std::fs::read_to_string(&calls).unwrap().lines().count(), 1);
    // lo stato si legge: le righe dette, la loro strada e quella che aspetta il «di nuovo a posto»
    let state: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(h.dir.join("health.txt")).unwrap()).unwrap();
    assert_eq!(state["lines"]["WhatsApp scollegato"]["road"], "owner");
    assert_eq!(state["lines"]["messaggi fermi in coda su whatsapp da oltre 15 minuti"]["road"], "diary");
    h.done();
}

#[test]
fn openclaw_health_outside_the_job_only_reads() {
    // il vecchio nome è un collegamento al binario, che parla la lingua di OpenClaw. Il 07/11 `openclaw health` faceva
    // sempre il giro del job: un agente al battito (le istruzioni di OPS-OWNER_ID.md) si prendeva il «WhatsApp
    // scollegato» del proprietario, che il job poi non mandava più, e scriveva nel diario vero
    let h = Home::new("openclaw");
    h.whatsapp(false);
    h.stuck(store::now_ms());
    h.jobs();
    let (fake, calls) = h.fake_diary();
    let link = h.dir.join("openclaw");
    std::os::unix::fs::symlink(BIN, &link).unwrap();
    let openclaw = |args: &[&str], job: Option<&str>| {
        let mut c = std::process::Command::new(&link);
        c.args(args).env("JARVIS_CHANNELS_HOME", &h.dir).env("JARVIS_CHANNELS_DIARIO", &fake).env_remove("JARVIS_CRON_JOB");
        if let Some(j) = job {
            c.env("JARVIS_CRON_JOB", j);
        }
        c.output().unwrap()
    };
    // a mano, e da un agente svegliato dal Punto, che ne eredita la variabile
    for job in [None, Some("punto")] {
        let out = openclaw(&["health"], job);
        assert_eq!(out.status.code(), Some(1), "c'è un problema: lo dice l'uscita");
        assert_eq!(String::from_utf8_lossy(&out.stdout), "⚠️ Canali: WhatsApp scollegato; messaggi fermi in coda su whatsapp da oltre 15 minuti\n");
    }
    // il JSON di OpenClaw qui non si calcola: un errore che lo dice, non un testo su cui jq si rompe
    let out = openclaw(&["health", "--json"], None);
    assert_eq!((out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned()), (Some(1), String::new()));
    assert!(String::from_utf8_lossy(&out.stderr).contains("spento"), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(!h.dir.join("health.txt").exists(), "la memoria del job non si tocca");
    assert!(!calls.exists(), "il diario non si chiama");
    // lanciato dallo scheduler, lo stesso comando fa il giro del job
    let out = openclaw(&["health"], Some("salute-canali"));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "⚠️ Canali: WhatsApp scollegato\n");
    assert!(h.dir.join("health.txt").exists() && calls.exists());
    h.done();
}

#[test]
fn the_variable_does_the_round_only_for_the_job_that_runs_health() {
    // lo scheduler dà `JARVIS_CRON_JOB` al comando di ogni job, e la ereditano gli agenti che quel comando sveglia. Il
    // 07/11 il `jc health` del coordinatore del Punto faceva il giro, si prendeva il «WhatsApp scollegato» del proprietario, e
    // il job poi non glielo mandava più
    let h = Home::new("variabile");
    h.whatsapp(false);
    h.stuck(store::now_ms());
    h.jobs();
    let (fake, calls) = h.fake_diary();
    let health = |job: &str| {
        let o = std::process::Command::new(BIN).arg("health").env("JARVIS_CHANNELS_HOME", &h.dir).env("JARVIS_CHANNELS_DIARIO", &fake).env("JARVIS_CRON_JOB", job).output().unwrap();
        (o.status.code(), String::from_utf8_lossy(&o.stdout).into_owned())
    };
    // un job che sveglia agenti, e uno che jobs.json non ha più: il quadro di adesso, come a mano
    for job in ["punto", "tolto"] {
        assert_eq!(health(job), (Some(1), "⚠️ Canali: WhatsApp scollegato; messaggi fermi in coda su whatsapp da oltre 15 minuti\n".into()), "{job}");
    }
    assert!(!h.dir.join("health.txt").exists() && !calls.exists(), "né la memoria del job né il diario");
    // il job si legge dove lo legge lo scheduler: jobs.json scritto a metà da uno script, vale l'ultima copia buona
    std::fs::rename(h.dir.join("jobs.json"), h.dir.join("jobs.last-good.json")).unwrap();
    std::fs::write(h.dir.join("jobs.json"), "[{\"id\": \"salute-can").unwrap();
    assert_eq!(health("salute-canali"), (Some(0), "⚠️ Canali: WhatsApp scollegato\n".into()));
    // dietro cron-clean è sempre il job della salute: fa il giro, e non ha niente di nuovo da dire
    h.write_jobs(&[("salute-canali", &["cron-clean", "Salute dei canali", BIN, "health"])]);
    assert_eq!(health("salute-canali"), (Some(0), String::new()));
    assert_eq!(std::fs::read_to_string(&calls).unwrap(), format!("{STUCK}|--source|salute-canali|--outcome|error|\n"));
    h.done();
}

/// 09/11, 991478: un turno in coda da mezz'ora la cui chat di Topics sta ancora rispondendo non è «fermo»; lo è se Topics
/// non lo vede in volo. Topics finto su una porta locale, in chiaro.
#[test]
fn a_turn_still_answering_on_topics_is_not_stuck() {
    use std::io::{Read, Write};
    let h = Home::new("turno-vivo");
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let mut s = s;
            let mut b = [0u8; 2048];
            let _ = s.read(&mut b);
            let body = r#"{"sessions":[{"topicId":"T-vivo","state":"streaming"}]}"#;
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        }
    });
    std::fs::write(h.dir.join("engine.json"), format!(r#"{{"topics":"http://127.0.0.1:{port}"}}"#)).unwrap();
    std::fs::write(h.dir.join("topics.json"), r#"{"discord:vivo:":{"id":"T-vivo","sessionKey":"topic:T-vivo"},"discord:fermo:":{"id":"T-fermo","sessionKey":"topic:T-fermo"}}"#).unwrap();
    let now = day();
    for key in ["discord:vivo:", "discord:fermo:"] {
        h.db.lock().unwrap().execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES (?1, 'discord', 'c', 'group', '', 'pending', ?2)", rusqlite::params![key, now - 40 * MIN]).unwrap();
    }
    let p = health::problems(&h.dir, now).unwrap();
    assert!(p.iter().any(|l| l == "1 turni fermi in coda da oltre mezz'ora"), "solo quello che Topics non vede: {p:?}");
}

/// 01/12, 997414: tre messaggi del proprietario dietro un turno che ha lavorato due ore. Il turno vivo non è «fermo», ma chi aspetta
/// dietro di lui sì: una riga sua. E ciò che la fine del turno non riprende (giro in più rimasto muto, silenzio dopo il lavoro
/// in una chat con altre persone) si conta nell'ora in cui succede.
#[test]
fn an_owner_message_behind_a_live_turn_and_a_silence_not_taken_back_are_shown() {
    use std::io::{Read, Write};
    let h = Home::new("dietro-vivo");
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let mut s = s;
            let mut b = [0u8; 2048];
            let _ = s.read(&mut b);
            let body = r#"{"sessions":[{"topicId":"T-vivo","state":"streaming"}]}"#;
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        }
    });
    std::fs::write(h.dir.join("engine.json"), format!(r#"{{"topics":"http://127.0.0.1:{port}"}}"#)).unwrap();
    std::fs::write(h.dir.join("topics.json"), r#"{"discord:vivo:":{"id":"T-vivo","sessionKey":"topic:T-vivo"}}"#).unwrap();
    let now = day();
    let owner = serde_json::to_string(&Meta { agent: "main".into(), owner: true, ..Default::default() }).unwrap();
    {
        let c = h.db.lock().unwrap();
        // il turno al lavoro da due ore, poi un messaggio suo dietro da 40 minuti
        c.execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES ('discord:vivo:', 'discord', 'c', 'group', '', 'pending', ?1, ?2)", rusqlite::params![now - 120 * MIN, owner]).unwrap();
        c.execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created, meta) VALUES ('discord:vivo:', 'discord', 'c', 'group', '', 'pending', ?1, ?2)", rusqlite::params![now - 40 * MIN, owner]).unwrap();
        c.execute("INSERT INTO log (t, what, detail) VALUES (?1, 'proprietario_ancora_senza_risposta', 'turno:5 ')", [now - 10 * MIN]).unwrap();
        c.execute("INSERT INTO log (t, what, detail) VALUES (?1, 'proprietario_silenzio_condiviso', 'turno:6 ')", [now - 10 * MIN]).unwrap();
    }
    let p = health::problems(&h.dir, now).unwrap();
    assert!(!p.iter().any(|l| l.contains("turni fermi in coda")), "il turno vivo non è fermo: {p:?}");
    for line in [
        "1 messaggi del proprietario in coda da oltre mezz'ora dietro un turno ancora al lavoro",
        "1 messaggi del proprietario rimasti senza risposta anche dopo il giro in più nell'ultima ora",
        "1 messaggi del proprietario chiusi in silenzio dopo il lavoro in una chat con altre persone nell'ultima ora",
    ] {
        assert!(p.iter().any(|l| l == line), "{line}: {p:?}");
    }
    h.done();
}

#[test]
fn a_whatsapp_message_without_a_delivery_receipt_after_an_hour_goes_to_the_diary() {
    // 26/11 18:06-18:33: sette messaggi «sent» senza ricevuta, mai più guardati; la ricevuta arriva di solito in 0,6 s
    let h = Home::new("ricevuta");
    let t0 = day();
    let sent = |id: i64, delivered: Option<i64>| {
        h.db.lock()
            .unwrap()
            .execute(
                "INSERT INTO outbox (id, channel, chat, text, origin, status, next_at, created, remote_id, sent_at, delivered_at) VALUES (?1, 'whatsapp', '2', '', 'turno:1', 'sent', ?2, ?2, ?3, ?2, ?4)",
                (id, t0, format!("3EB0{id}"), delivered),
            )
            .unwrap();
    };
    sent(1, Some(t0 + 600));
    sent(2, None);
    assert_eq!(h.diary(t0 + 59 * MIN), Vec::<String>::new(), "entro l'ora può essere un telefono spento");
    assert_eq!(h.diary(t0 + 61 * MIN), ["⚠️ Canali: 1 messaggi WhatsApp partiti senza ricevuta di consegna da oltre un'ora"]);
    h.done();
}

#[test]
fn a_discord_recovery_that_left_something_out_goes_to_the_diary() {
    // 26 e 30/11: due blackout di 7 ore, quasi due ore mai rilette e nessun avviso
    let h = Home::new("recupero");
    let now = store::now_ms();
    assert_eq!(h.diary(now), Vec::<String>::new());
    store::note(&h.db, "recupero_buco", "discord recupero del buco dal x: 4 messaggi ripassati");
    assert_eq!(h.diary(now), Vec::<String>::new(), "un recupero intero non è un problema");
    store::note(&h.db, "recupero_incompleto", "discord tagliato dal x al y: 2 messaggi di persone");
    store::note(&h.db, "recupero_incompleto", &format!("{}dal x al y: 3 canali", store::unread_prefix("discord")));
    let line = "recuperi Discord incompleti nell'ultimo giorno (registro: recupero_incompleto)";
    // il Mac si riaddormenta subito dopo: la riga si vede anche ore dopo, una volta sola, e mai al proprietario
    let later = now + 5 * 60 * MIN;
    assert_eq!(h.diary(later), [format!("⚠️ Canali: 2 {line}")]);
    assert_eq!(h.diary(later + 5 * MIN), Vec::<String>::new());
    assert_eq!(health::problems(&h.dir, later).unwrap(), [format!("2 {line}")], "jc health a mano");
    // un recupero dopo legge i canali rimasti: resta solo il pezzo perso davvero
    store::read_through(&h.db, "discord");
    assert_eq!(health::problems(&h.dir, later).unwrap(), [format!("1 {line}")]);
    assert!(health::problems(&h.dir, now + 25 * 60 * MIN).unwrap().is_empty());
    h.done();
}

/// A finished turn with no outbox row and no chosen silence is lost; a chosen silence or a reply keeps it out; a first reply
/// past the threshold raises the slow warning (card 260bfab0).
#[test]
fn a_turn_ended_without_reply_or_chosen_silence_is_lost_and_a_slow_one_warns() {
    let h = Home::new("lost-turns");
    let now = day();
    let c = h.db.lock().unwrap();
    let t = now - 10 * MIN;
    for (id, silence) in [(1, None), (2, Some("voluto")), (3, None), (4, None)] {
        c.execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, silence) VALUES (?1, 'k', 'discord', 'g', 'group', '', 'done', ?2, ?3)", rusqlite::params![id, t, silence]).unwrap();
    }
    // 3 answered at once, 4 answered after the slow threshold
    c.execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('discord', 'g', 'x', 'turno:3', 'sent', 0, ?1)", [t + 1000]).unwrap();
    c.execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('discord', 'g', 'x', 'turno:4', 'sent', 0, ?1)", [t + health::SLOW_REPLY_MS + 1000]).unwrap();
    drop(c);
    let p = health::problems(&h.dir, now).unwrap();
    assert!(p.iter().any(|l| l.starts_with("1 turni chiusi senza risposta e senza silenzio voluto")), "{p:?}");
    assert!(p.iter().any(|l| l.starts_with("1 turni con la prima risposta oltre la soglia")), "{p:?}");
}

/// Cron and Jarvis work turns are slow by nature: the slow warning leaves them out (card 260bfab0).
#[test]
fn the_slow_warning_skips_cron_and_jarvis_work_turns() {
    let h = Home::new("slow-skip");
    let now = day();
    let c = h.db.lock().unwrap();
    let t = now - 10 * MIN;
    for (id, key) in [(1, "cron:daily"), (2, "jarvis:discord:g")] {
        c.execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, silence) VALUES (?1, ?2, 'discord', 'g', 'group', '', 'done', ?3, 'voluto')", rusqlite::params![id, key, t]).unwrap();
        c.execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('discord', 'g', 'x', ?1, 'sent', 0, ?2)", rusqlite::params![format!("turno:{id}"), t + health::SLOW_REPLY_MS + 1000]).unwrap();
    }
    drop(c);
    let p = health::problems(&h.dir, now).unwrap();
    assert!(!p.iter().any(|l| l.contains("soglia di lentezza")), "{p:?}");
}
