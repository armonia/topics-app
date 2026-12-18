//! Il battito per chat: un impegno che Jarvis prende col proprietario a parole («te lo scrivo qui», «ti aggiorno a…») fuori
//! da un lavoro registrato non aveva nessun avviso (12-19/11: 107 messaggi «?» e «come va?» del proprietario, 47 con lavoro o
//! attesa aperti e nessun aggiornamento). Qui il registro delle promesse (`promises.rs`) diventa un battito: non una riga a
//! template, ma un giro in più all'agente di quella chat, che guarda lo stato vero e scrive.
//!
//! Vale per ogni promessa, anche per quelle fatte alle persone di un gruppo (`owner = 0`): fino al 22/11 il battito leggeva
//! solo `owner = 1`, e 31 promesse a clienti e colleghi («ti scrivo qui l'esito») sono rimaste aperte da 1 a 13 giorni senza
//! un richiamo né una scadenza. Nei gruppi il giro parla alla chat, non al proprietario, e gira col Meta dell'ultimo turno di
//! quella chat (il muro per gli ospiti), come i giri in più dei lavori; di notte vale la regola 3 di `tick.rs`.
//!
//! Regola 7 dell'header di `tick.rs`. Cadenza 30, 90, 180 minuti dalla promessa, poi ogni 240; dopo 24 ore la promessa si
//! chiude come «scaduta». La risposta del giro può chiudere le promesse già mantenute con la riga «CHIUSE: #id»
//! (`promises::closed_in_answer`), senza riscrivere l'esito a chi l'ha già avuto. Un giro per chat alla volta. Il battito segnato prima di partire: un crash perde il giro, mai lo
//! ripete due volte (stesso compromesso di `TurnQueue::ask_with`, ma senza riga di recupero: il prossimo scatta fra ore).
//!
//! A message of the owner left with no answer and no artifact (no promise, no job, no «?») is not a promise: it has its
//! own beat in `owner_beat.rs`, called by the same tick right after this one and sharing `chat_beating`.
use crate::promises::{self, Open};
use crate::store::note;
use crate::tick::owner_awake_chat;
use crate::turn::{Meta, TurnQueue};
use std::sync::Arc;

/// Se l'ultimo testo visibile di Jarvis in quella chat è più recente di così, l'agente sta già parlando: niente battito.
const QUIET_MS: i64 = 30 * 60_000;
/// Con un lavoro registrato aperto nella chat il battito aspetta di più: un lavoro che Topics vede dà una riga ogni 60 minuti
/// dopo il 90 (`tick.rs`), e il giro in più accanto a lui sarebbe un doppione. Ma un lavoro che tace non copre la promessa:
/// il 20/11 un lavoro `manual` ha detto 15/45/90 e poi è rimasto «in corso» muto per sei ore (fino al tetto, `lost`), e
/// finché era aperto il battito della promessa 67 non partiva; il proprietario ha scritto «? che succede» alle 18:42.
const JOB_QUIET_MS: i64 = 90 * 60_000;

/// L'ultima cosa che Jarvis ha detto in quella chat (e thread), o la promessa stessa se non risulta altro.
/// The progress lines of the jobs (`bg:` origin) are templates, not Jarvis talking: they count only while a job is open in
/// the chat (`job_lines`), where they are that job's own updates and `JOB_QUIET_MS` waits on them. On 10/12 they held back
/// the beat of promises nobody was keeping.
fn last_said(db: &crate::store::Db, p: &Open, job_lines: bool) -> i64 {
    let last: Option<i64> = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT MAX(COALESCE(sent_at, created)) FROM outbox WHERE channel = ?1 AND chat = ?2 AND thread IS ?3 AND status = 'sent' AND (?4 OR origin NOT LIKE 'bg:%')",
            rusqlite::params![p.channel, p.chat, p.thread, job_lines],
            |r| r.get(0),
        )
        .ok()
        .flatten();
    last.unwrap_or(0).max(p.created)
}

/// How long after the promised time its round goes: a message sent right at that time is the promise kept.
const DUE_GRACE_MS: i64 = 2 * 60_000;

/// Where the age of a promise counts from: the promised time when it has one (no beat before it, the cadence after it),
/// otherwise the moment it was made.
fn anchor(p: &Open) -> i64 {
    p.due_at.unwrap_or(p.created)
}

/// The round owed at the promised time: past it by `DUE_GRACE_MS` and not run yet.
fn due_round(p: &Open, now: i64) -> bool {
    !p.due_beaten && p.due_at.is_some_and(|d| now >= d + DUE_GRACE_MS)
}

/// C'è un lavoro registrato in corso in quella chat (e thread)? Allora il silenzio che conta è `JOB_QUIET_MS`, non `QUIET_MS`.
fn has_open_job(db: &crate::store::Db, p: &Open) -> bool {
    db.lock()
        .unwrap()
        .query_row("SELECT 1 FROM bg_jobs WHERE channel = ?1 AND chat = ?2 AND thread IS ?3 AND state = 'running' LIMIT 1", rusqlite::params![p.channel, p.chat, p.thread], |_| Ok(()))
        .is_ok()
}

/// Un turno di quella chat è in corso: il giro in più accanto a lui si pesterebbe con la sua risposta.
fn turn_running(db: &crate::store::Db, p: &Open) -> bool {
    db.lock()
        .unwrap()
        .query_row("SELECT 1 FROM turns WHERE channel = ?1 AND chat = ?2 AND thread IS ?3 AND status = 'pending' LIMIT 1", rusqlite::params![p.channel, p.chat, p.thread], |_| Ok(()))
        .is_ok()
}

/// L'ultimo turno di una persona in quella chat: il giro in più ne riprende sessione e Meta, come fa quello di un lavoro.
fn last_turn(db: &crate::store::Db, p: &Open) -> Option<(i64, String, String, Meta)> {
    let (id, key, chat_type, meta): (i64, String, String, String) = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT id, key, chat_type, COALESCE(meta, '{}') FROM turns WHERE channel = ?1 AND chat = ?2 AND thread IS ?3
             AND chat_type <> 'cron' AND COALESCE(json_extract(meta, '$.internal'), 0) = 0 ORDER BY id DESC LIMIT 1",
            rusqlite::params![p.channel, p.chat, p.thread],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .ok()?;
    Some((id, key, chat_type, serde_json::from_str(&meta).ok()?))
}

/// Quante altre promesse aperte della stessa chat il giro elenca: oltre, solo il numero.
const LISTED: usize = 5;

/// Il testo del giro: breve, con la promessa citata e il suo numero, le altre aperte nella stessa chat, e le due strade per
/// chiudere: «Fatto:» in chat (`is_closure`) o la riga «CHIUSE: #id» nella risposta, che non parte (`closed_in_answer`).
/// Verso il proprietario NO_REPLY non è ammesso (le sue 107 domande); nei gruppi sì, se non c'è niente di nuovo da dire: un cliente
/// non riceve «ci sto lavorando» ogni volta che batte.
pub(crate) fn beat_prompt(minutes: i64, lead: &Open, others: &[&Open], now: i64) -> String {
    let quote = |o: &Open| format!("#{} «{}»", o.id, crate::tick::fit(o.text.trim(), 160));
    let mut also = String::new();
    if !others.is_empty() {
        let listed: Vec<String> = others.iter().take(LISTED).map(|o| quote(o)).collect();
        let more = others.len().saturating_sub(LISTED);
        also = format!(" Aperti in questa chat anche: {}{}.", listed.join("; "), if more > 0 { format!(" e altri {more}") } else { String::new() });
    }
    // once a promised time in this chat is past the round says it plainly, with the time promised and the time now
    let due = match std::iter::once(lead).chain(others.iter().copied()).find_map(|o| o.due_at.filter(|d| now >= *d)) {
        Some(d) => {
            let zone = crate::fuso::Zone::Device;
            format!(" Avevi promesso per le {}, sono le {}: l'orario è passato.", zone.format_ms(d, "%H:%M"), zone.format_ms(now, "%H:%M"))
        }
        None => String::new(),
    };
    let closing = "Se l'esito è già arrivato con altre parole o l'impegno non vale più, non riscriverlo: chiudi la risposta con la riga \
                   «CHIUSE: #id» (gli impegni a posto, separati da spazi).";
    if lead.owner {
        format!(
            "(impegno aperto) Sono passati {minutes} min da quando hai detto: {}.{due}{also} Controlla lo stato vero (sotto-agenti, card, processi) e \
             scrivi al proprietario con `jc s` UNA riga: a che punto è e quanto manca, oppure l'esito se è finito (apri la riga con «Fatto:»); \
             se è fallito dillo col motivo; se si è fermato e nessuno ci lavora, riprendilo e dillo. Niente «è ancora in corso» senza un dato. \
             {closing} Altrimenti NO_REPLY qui non è ammesso.",
            quote(lead)
        )
    } else {
        format!(
            "(impegno aperto) Sono passati {minutes} min da quando in questa chat hai scritto: {}.{due}{also} Controlla lo stato vero (sotto-agenti, \
             card, processi). Se è finito, manda qui l'esito con `jc s` (apri la riga con «Fatto:»). Se non lo è, manda UNA riga con a che \
             punto è e cosa manca, con un dato, a meno che tu l'abbia già detta e non sia cambiato niente; se si è fermato e nessuno ci \
             lavora, riprendilo. Se è fallito o non si fa più, dillo qui col motivo. {closing} Se non hai niente da mandare, rispondi NO_REPLY.",
            quote(lead)
        )
    }
}

/// How often the model-free watcher reads a waited state.
const WATCH_EVERY_MS: i64 = 5 * 60_000;
/// A watcher command that runs longer than this counts as no reading.
const WATCH_TIMEOUT_SECS: u64 = 30;

/// The round for a waited state that changed: the agent gets the new reading, not a «how is it going» check.
pub(crate) fn watch_prompt(minutes: i64, lead: &Open, change: &str) -> String {
    let quote = format!("#{} «{}»", lead.id, crate::tick::fit(lead.text.trim(), 160));
    format!(
        "(attesa cambiata) Dopo {minutes} min lo stato che aspettavi per: {quote} è cambiato. Lettura ora:\n{}\n\
         Scrivi qui con `jc s` UNA riga con l'esito (apri con «Fatto:» se è finito). Se non è ancora l'esito che aspettavi, \
         chiudi la risposta con NO_REPLY e si continua ad aspettare; se l'impegno non vale più, la riga «CHIUSE: #{}».",
        crate::tick::fit(change.trim(), 800),
        lead.id
    )
}

impl TurnQueue {
    /// Reads the waited state of every watched promise, without any model: the command runs in a shell, and only a different
    /// output is kept as `watch_change` for the beat to hand to the agent.
    fn watch_reads(self: &Arc<Self>, now: i64, open: &[Open]) {
        for p in open {
            let Some(cmd) = p.watch.clone() else { continue };
            if now - p.watch_checked < WATCH_EVERY_MS {
                continue;
            }
            promises::mark_watch_checked(&self.db, p.id, now);
            let (db, id) = (self.db.clone(), p.id);
            self.spawn_counted(async move {
                let run = tokio::process::Command::new("/bin/sh").arg("-c").arg(&cmd).kill_on_drop(true).output();
                match tokio::time::timeout(std::time::Duration::from_secs(WATCH_TIMEOUT_SECS), run).await {
                    Ok(Ok(o)) if o.status.success() => promises::record_watch(&db, id, String::from_utf8_lossy(&o.stdout).trim()),
                    other => note(&db, "attesa_lettura_fallita", &format!("promessa:{id} {}", other.map_or("tempo scaduto".to_string(), |r| r.map_or_else(|e| e.to_string(), |o| format!("{}", o.status))))),
                }
            });
        }
    }

    /// Un giro del battito per chat. `now` in millisecondi, come `bg_tick`.
    pub(crate) fn chat_beats(self: &Arc<Self>, now: i64) {
        let night = chrono::DateTime::from_timestamp_millis(now).is_some_and(crate::cron::is_night);
        // dopo 24 ore la promessa non è più un impegno che qualcuno sta tenendo
        let mut open = vec![];
        for p in promises::open(&self.db) {
            if now - anchor(&p) >= promises::EXPIRE_MS {
                promises::expire(&self.db, &p, now);
            } else {
                open.push(p);
            }
        }
        self.watch_reads(now, &open);
        // un giro per chat: guida la più vecchia fra quelle dovute, e il battito vale per tutte le dovute di quella chat
        let mut done: Vec<(String, String, Option<String>)> = vec![];
        for p in &open {
            let chat = (p.channel.clone(), p.chat.clone(), p.thread.clone());
            let due = promises::beats_due(now - anchor(p));
            // the promised time is past: this round goes even if the chat is not quiet (a progress line a minute ago does not
            // keep the promise)
            let deadline = due_round(p, now);
            // a watched wait costs no model turn until its state changes: the cadence beat does not apply to it
            let changed = p.watch_change.clone();
            if p.watch.is_some() && changed.is_none() && !deadline {
                continue;
            }
            if (changed.is_none() && !deadline && due <= p.nudges) || done.contains(&chat) || turn_running(&self.db, p) {
                continue;
            }
            let job = has_open_job(&self.db, p);
            let quiet = if job { JOB_QUIET_MS } else { QUIET_MS };
            if (changed.is_none() && !deadline && now - last_said(&self.db, p, job) < quiet) || (night && !owner_awake_chat(&self.db, &p.channel, &p.chat, now)) {
                continue;
            }
            let Some((turn_id, key, chat_type, meta)) = last_turn(&self.db, p) else { continue };
            // Claude senza quota (19/11, stop sulla riserva): il giro fallirebbe in silenzio e il battito si segnerebbe fatto, il
            // prossimo arriverebbe ore dopo. Niente giro e niente `nudges`: riparte al primo tick dopo la fine del blocco
            if crate::quota::active(&self.db, crate::quota::path_of(meta.walled), now).is_some() {
                continue;
            }
            if !self.chat_beating.lock().unwrap().insert(chat.clone()) {
                continue;
            }
            done.push(chat.clone());
            // le promesse della chat già dovute battono insieme, e si segnano prima di partire
            let mut before_nudges: Vec<(i64, i64)> = vec![];
            let same: Vec<&Open> = open.iter().filter(|o| o.same_chat(p)).collect();
            let others: Vec<&Open> = same.iter().filter(|o| o.id != p.id).copied().collect();
            let prompt = match &changed {
                Some(c) => watch_prompt((now - p.created) / 60_000, p, c),
                None => beat_prompt((now - p.created) / 60_000, p, &others, now),
            };
            if changed.is_some() {
                promises::set_watch_change(&self.db, p.id, None);
            }
            for o in same.iter().filter(|o| o.watch.is_none()) {
                let d = promises::beats_due(now - anchor(o));
                if d > o.nudges {
                    before_nudges.push((o.id, o.nudges));
                    promises::mark_nudged(&self.db, &[o.id], d);
                }
            }
            let deadlines: Vec<i64> = same.iter().filter(|o| due_round(o, now)).map(|o| o.id).collect();
            for id in &deadlines {
                promises::mark_due_beaten(&self.db, *id, true);
            }
            let minutes = (now - p.created) / 60_000;
            note(&self.db, "promessa_battito", &format!("{}:{} promessa:{} {minutes} min", p.channel, p.chat, p.id));
            let (me, p) = (Arc::clone(self), p.clone());
            self.spawn_counted(async move {
                // un giro alla volta per turno, come quelli dei lavori: chi manda con `jc s` lo fa sotto il numero del turno
                let lane = Arc::clone(me.rounds.lock().unwrap().entry(turn_id).or_default());
                let _lane = lane.lock().await;
                let before: i64 = me.db.lock().unwrap().query_row("SELECT COALESCE(MAX(id), 0) FROM outbox", [], |r| r.get(0)).unwrap_or(0);
                let tag = format!("battito {} n{}", p.id, promises::beats_due(now - anchor(&p)));
                let answer = me.ask_turn(turn_id, &key, &p.channel, &p.chat, p.thread.as_deref(), &chat_type, meta, &tag, &prompt).await;
                let sent = me.db.lock().unwrap()
                    .query_row("SELECT COUNT(*) FROM outbox WHERE origin = ?1 AND id > ?2", (format!("invio:{turn_id}"), before), |r| r.get::<_, i64>(0))
                    .unwrap_or(0) > 0;
                // le promesse che l'agente dà per mantenute: chiuse qui, senza un messaggio in chat
                let closed = answer.as_deref().map_or(0, |a| promises::close_named(&me.db, &p, &promises::closed_in_answer(a), a, now));
                // il giro è fallito per la quota (il blocco l'ha aperto `follow_up`): non ha consumato il battito
                if answer.as_ref().is_err_and(|e| crate::quota::is_quota_error(e)) {
                    for (id, n) in &before_nudges {
                        promises::mark_nudged(&me.db, &[*id], *n);
                    }
                    for id in &deadlines {
                        promises::mark_due_beaten(&me.db, *id, false);
                    }
                    if let Some(c) = &changed {
                        promises::set_watch_change(&me.db, p.id, Some(c));
                    }
                    note(&me.db, "promessa_battito_quota", &format!("{}:{} promessa:{}", p.channel, p.chat, p.id));
                } else if !sent && closed == 0 {
                    // il giro non ha portato niente in chat: si vede nel registro, e il battito dopo riprova
                    note(&me.db, "promessa_battito_muto", &format!("{}:{} promessa:{} {}", p.channel, p.chat, p.id, answer.err().unwrap_or_default()));
                }
                me.chat_beating.lock().unwrap().remove(&(p.channel.clone(), p.chat.clone(), p.thread.clone()));
            });
        }
    }
}
