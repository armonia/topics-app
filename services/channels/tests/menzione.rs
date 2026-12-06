// 11/11: su Discord un messaggio senza menzione non suona. In quattro giorni 50 esiti di lavori su 174 sono partiti così e
// il proprietario non sapeva che erano finiti. La coda menziona chi ha chiesto sull'esito di un lavoro e su ciò che un turno manda
// dopo qualche minuto; mai sugli avanzamenti, nei privati, in un'altra chat o se il testo menziona già qualcuno.
// Mai testi veri né nomi di persone.
use jarvis_channels::outbox::{Message, Outbox, PING_AFTER_MS};
use jarvis_channels::store::{self, Db};
use std::collections::HashMap;

struct H {
    db: Db,
    outbox: Outbox,
    dir: std::path::PathBuf,
}

fn h(name: &str) -> H {
    let dir = std::env::temp_dir().join(format!("jc-menzione-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let outbox = Outbox::new(db.clone(), HashMap::new(), None);
    H { db, outbox, dir }
}

impl H {
    /// Un turno in quella chat, aperto `ago` ms fa da `sender`.
    fn turn(&self, chat: &str, chat_type: &str, sender: &str, ago: i64) -> i64 {
        let meta = serde_json::json!({"agent": "main", "owner": true, "sender_id": sender}).to_string();
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'discord', ?2, 'th', ?3, '', 'done', ?4, ?5)",
            (format!("discord:{chat}:th"), chat, chat_type, store::now_ms() - ago, meta),
        )
        .unwrap();
        c.last_insert_rowid()
    }

    /// Un turno di un ospite (non il proprietario) in quella chat.
    fn guest_turn(&self, chat: &str, chat_type: &str, sender: &str, ago: i64) -> i64 {
        let meta = serde_json::json!({"agent": "main", "owner": false, "sender_id": sender}).to_string();
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'discord', ?2, 'th', ?3, '', 'done', ?4, ?5)",
            (format!("discord:{chat}:th"), chat, chat_type, store::now_ms() - ago, meta),
        )
        .unwrap();
        c.last_insert_rowid()
    }

    /// Un lavoro lanciato da quel turno.
    fn job(&self, turn: i64, chat: &str, chat_type: &str, sender: &str) -> i64 {
        let meta = serde_json::json!({"agent": "main", "owner": true, "sender_id": sender}).to_string();
        let c = self.db.lock().unwrap();
        c.execute(
            "INSERT INTO bg_jobs (turn_id, key, channel, chat, thread, chat_type, topic_id, kind, ref, label, meta, started) VALUES (?1, 'k', 'discord', ?2, 'th', ?3, 'T', 'agent', ?4, 'lavoro', ?5, 0)",
            (turn, chat, chat_type, format!("r{turn}"), meta),
        )
        .unwrap();
        c.last_insert_rowid()
    }

    fn send(&self, channel: &str, chat: &str, origin: &str, text: &str) -> String {
        let id = self.outbox.enqueue(Message { channel, chat, thread: Some("th"), text, origin, media: None }).unwrap();
        self.db.lock().unwrap().query_row("SELECT text FROM outbox WHERE id = ?1", [id], |r| r.get(0)).unwrap()
    }

    fn done(self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn the_outcome_of_a_job_mentions_who_asked_and_progress_lines_do_not() {
    let h = h("bg");
    let t = h.turn("100", "group", "42", 2 * PING_AFTER_MS);
    let j = h.job(t, "100", "group", "42");
    assert_eq!(h.send("discord", "100", &format!("bg:{j}:esito"), "Fatto, il sito è online."), "<@42> Fatto, il sito è online.");
    assert_eq!(h.send("discord", "100", &format!("bg:{j}:fail"), "❌ lavoro: fallito"), "<@42> ❌ lavoro: fallito");
    // gli avanzamenti (15, 45, 90 minuti) no: suonerebbero a ogni quarto d'ora
    assert_eq!(h.send("discord", "100", &format!("bg:{j}:15"), "⏳ lavoro: in corso"), "⏳ lavoro: in corso");
    // il testo che menziona già qualcuno resta com'è
    assert_eq!(h.send("discord", "100", &format!("bg:{j}:esito"), "<@7> fatto"), "<@7> fatto");
    h.done();
}

#[test]
fn a_turn_mentions_who_asked_only_once_minutes_have_passed() {
    // per il proprietario resta l'attesa: nei suoi thread risponde dal vivo, e un tag su ogni risposta terrebbe il thread 🟢
    let h = h("turn");
    let fresh = h.turn("100", "group", "42", 30_000);
    assert_eq!(h.send("discord", "100", &format!("invio:{fresh}"), "Parto."), "Parto.");
    assert_eq!(h.send("discord", "100", &format!("turno:{fresh}"), "Ecco."), "Ecco.");
    let old = h.turn("100", "group", "42", PING_AFTER_MS + 60_000);
    assert_eq!(h.send("discord", "100", &format!("invio:{old}"), "Finito."), "<@42> Finito.");
    assert_eq!(h.send("discord", "100", &format!("turno:{old}"), "Finito."), "<@42> Finito.");
    h.done();
}

// 16/11: la risposta a un ospite (un ospite) partita senza tag non gli ha suonato. Chi non è il proprietario si menziona sempre, anche
// subito, e anche se il testo nomina già un altro; non se nomina già lui.
#[test]
fn a_guest_is_always_mentioned() {
    let h = h("ospite");
    let t = h.guest_turn("100", "group", "77", 10_000);
    assert_eq!(h.send("discord", "100", &format!("invio:{t}"), "Ci lavoro."), "<@77> Ci lavoro.");
    assert_eq!(h.send("discord", "100", &format!("invio:{t}"), "Chiedo a <@9>."), "<@77> Chiedo a <@9>.");
    assert_eq!(h.send("discord", "100", &format!("invio:{t}"), "<@77> fatto"), "<@77> fatto");
    h.done();
}

#[test]
fn no_mention_in_private_chats_other_chats_other_channels_or_without_a_real_sender() {
    let h = h("no");
    let dm = h.turn("200", "dm", "42", 2 * PING_AFTER_MS);
    assert_eq!(h.send("discord", "200", &format!("turno:{dm}"), "Finito."), "Finito.");
    // un turno di un gruppo che scrive in un altro gruppo non menziona chi l'ha chiesto là
    let t = h.turn("100", "group", "42", 2 * PING_AFTER_MS);
    assert_eq!(h.send("discord", "300", &format!("invio:{t}"), "Messaggio."), "Messaggio.");
    // WhatsApp e i cron non c'entrano
    assert_eq!(h.send("whatsapp", "100@g.us", &format!("turno:{t}"), "Finito."), "Finito.");
    assert_eq!(h.send("discord", "100", "cron:abc", "Giro."), "Giro.");
    // un mittente che non è un id Discord
    let odd = h.turn("100", "group", "", 2 * PING_AFTER_MS);
    assert_eq!(h.send("discord", "100", &format!("turno:{odd}"), "Finito."), "Finito.");
    h.done();
}
