//! Il tick dei lavori in background: ogni 30 secondi, solo se ci sono lavori aperti, guarda Topics e riferisce nella
//! chat d'origine con righe a template (chat del proprietario) o con un giro in più all'agente (tutte le altre).
//! Nessun LLM nel tick e nessun processo nuovo: le righe sono testo fisso, il giro in più è lo stesso del turno.
//!
//! Un risveglio è un turno di quella chat: dove il testo finale di un turno non parte (invio esplicito) o la chat non è
//! del proprietario, nemmeno qui parte una riga con le parole del sistema; l'agente riceve un giro per mandare l'esito.
//!
//! Le regole degli avvisi di avanzamento sono sei, scelte dal proprietario (09/11), più una (19/11):
//! 1. Avvisi a 15, 45 e 90 minuti. Dopo il 90, se Topics vede il lavoro vivo, una riga ogni 60 minuti col passo nuovo; se il
//!    passo non è cambiato la riga si dirada: 60, 120, 240 minuti dall'avviso prima, e poi ogni 240. Nessun caso speciale per
//!    server, agenti in attesa o porte: un server vivo dà righe diradate come qualunque lavoro.
//! 2. Il tetto delle sei ore (`CAP_MS`) vale solo per ciò che Topics non vede (un processo staccato, un lavoro a mano, un
//!    comando sparito dall'elenco che solo il pid tiene in vita). Visto vivo = mai perso.
//! 3. Di notte le righe partono solo nelle chat dove il proprietario ha scritto negli ultimi 60 minuti (è sveglio); nelle
//!    altre tacciono e alle 8 parte la più alta.
//! 4. Uno strumento (`bash`, `glob`, `Bash`…) non è un passo, e il testo di un passo non si altera: `src/**/*.rs` resta com'è.
//! 5. La salute non conta fra i «lavori aperti da oltre 3 ore» quelli che Topics vede vivi e che hanno dato un passo nelle
//!    ultime 3 ore (`alive_at`, `last_step_at`, o la chat scritta: `activity_at`).
//! 6. Un lavoro già dato per perso che Topics vede ancora in corso torna in corso al primo giro dopo l'avvio, senza la
//!    finestra di mezz'ora (`lost_forgotten`).
//! 7. Un impegno che Jarvis prende a parole («te lo scrivo qui», «ti aggiorno a…», «lancio… ti dico»), con il proprietario
//!    o con le persone di un gruppo, fuori da un lavoro registrato (sottoagenti, cron, attese di altri agenti) è una promessa
//!    (`promises.rs`; nei gruppi il giro parla alla chat, non al proprietario, e può non scrivere se non c'è niente di nuovo):
//!    se l'ultimo testo di Jarvis in quella chat ha più di 30 minuti (90 se c'è un lavoro aperto, che dopo il 90 può tacere
//!    per ore: 20/11), a 30, 90 e 180 minuti dalla
//!    promessa e poi ogni 240 l'agente di quella chat riceve un giro in più (mai una riga a template) per guardare lo stato
//!    vero e scrivere una riga; di notte vale la regola 3; dopo 24 ore la promessa si chiude come «scaduta» (`chat_beat.rs`).
use crate::launch::{End, GENERIC_LABEL, Probe, end_of, launches_from, script_row};
use crate::outbox::Message;
use crate::store::{Db, note};
use crate::turn::{Meta, TurnQueue};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

/// Ogni quanto gira il tick.
pub const TICK_SECS: u64 = 30;
/// I primi avvisi di avanzamento, in minuti dalla partenza.
const MARKS: [i64; 3] = [15, 45, 90];
/// Dopo il 90, a un comando o a un agente che Topics vede lavorare un avviso ogni `EVERY_MIN` dall'avviso precedente (150,
/// 210, 270…): il 08/11 il lavoro 53 è andato avanti per ore dopo il 90 senza una riga, e chi aspettava l'ha creduto morto.
/// Si conta dall'ultima riga davvero partita, non dalla partenza: dopo la notte la prima riga va alle 8 e la seguente alle
/// 9, non due in mezz'ora. Niente cadenza per i processi staccati e i lavori a mano, che Topics non vede.
const EVERY_MIN: i64 = 60;
/// Oltre questo un lavoro che Topics non vede (un processo staccato, un lavoro a mano, un comando sparito dall'elenco e
/// tenuto in vita dal solo pid) si dà per perso. Non vale per ciò che Topics vede lavorare: il lavoro 53 (08/11), vivo,
/// sarebbe diventato «non ne ho più notizie» alla sesta ora.
pub(crate) const CAP_MS: i64 = 6 * 3_600_000;

/// Il pezzo della chiave di idempotenza di Topics che distingue i giri di un lavoro (`TurnQueue::ask_job`). Cambia solo
/// quando un giro è fallito sulla quota (nota `giro_quota:N`): rifatto con la chiave di prima, Topics risponde 409 e il
/// turno rilegge la risposta morta, che riapre il blocco di quota a ogni giro (22/11). Ripreso dopo un riavvio, un giro
/// in volo tiene la sua chiave e Topics non lo rifà.
pub fn round_tag(db: &Db, job: i64) -> String {
    let n: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_notes WHERE job_id = ?1 AND mark LIKE 'giro_quota:%'", [job], |r| r.get(0)).unwrap_or(0);
    if n == 0 { format!("lavoro {job}") } else { format!("lavoro {job} quota {n}") }
}
/// Quanto prima Topics deve aver visto un lavoro in corso perché la salute lo dica vivo (`alive_at`): il tick lo scrive ogni
/// 30 secondi, quindi un Topics fermo da più di così non lo vede più nessuno.
pub const ALIVE_FRESH_MS: i64 = 15 * 60_000;
/// Il più lungo silenzio fra due avvisi di un lavoro vivo il cui passo non cambia.
const STALE_MAX_MIN: i64 = 240;
/// Da quanto un agente che Topics dà vivo deve restare sullo stesso passo per essere chiuso come fermo (`TurnQueue::stale`).
/// Non è `CAP_MS`: quello resta il tetto di ciò che Topics non vede. Il 23/11 i lavori 1177 e 1259 erano fermi da 9 ore.
pub(crate) const STALE_STEP_MS: i64 = 6 * 3_600_000;
/// Un messaggio entro questo tempo dalla chiusura per fermo è il giro di ripresa stesso (`stale_prompt`), non un agente
/// che era vivo: non vale come rientro (card 6653ccd5: 5 rientri su 24 a meno di un minuto dalla chiusura).
pub(crate) const BACK_GRACE_MS: i64 = 2 * 60_000;
/// Ogni quanto si rilegge un agente chiuso per fermo per vedere se è vivo (`TurnQueue::stale_back`).
const BACK_EVERY_MS: i64 = 5 * 60_000;
/// La nota di un agente chiuso perché fermo da `STALE_STEP_MS` sullo stesso passo (`close_stale`): l'esito è quel passo.
pub(crate) const STALE: &str = "fermo";
/// Il segno del giro che chiede al padre di riprendere un agente chiuso perché fermo (`stale_prompt`), in `bg_rounds.mark`.
pub(crate) const STALE_ROUND: &str = "fermo";
/// Di notte il proprietario che ha scritto da meno di così è sveglio: gli esiti partono (`owner_awake`), gli avvisi solo
/// nella chat dove ha scritto (`owner_awake_here`).
const AWAKE_MS: i64 = 60 * 60_000;
/// Un lavoro dato per perso (o un agente dato per finito per assenza) può ancora tornare per questo tempo da quando lo si
/// è deciso, anche oltre il tetto: un lavoro di 13 ore che Topics non elenca per qualche minuto non è perso per sempre.
pub(crate) const RETURN_MS: i64 = 30 * 60_000;

/// Un lavoro dato per perso o per finito per assenza che può ancora ricomparire: entro il tetto dalla partenza, o da poco.
pub(crate) fn may_return(j: &Job, now: i64) -> bool {
    now - j.started < CAP_MS || j.ended.is_some_and(|e| now - e < RETURN_MS)
}
/// Un comando che Topics non elenca si dà per perso solo dopo tante letture di fila senza trovarlo e questo tempo dalla
/// prima: una lettura sola mancante (Topics appena riavviato, una risposta in cache, un figlio che ascolta) non è una fine.
/// L'8/11 il lavoro 8, ancora vivo, è stato dichiarato perso a una lettura e l'utente ha dovuto sollecitare tre volte.
pub(crate) const GONE_READS: u32 = 3;
pub(crate) const GONE_AFTER_MS: i64 = 3 * 60_000;

/// Un lavoro aperto, com'è in bg_jobs: destinazione e Meta sono quelli del turno che l'ha lanciato.
#[derive(Debug, Clone)]
pub struct Job {
    pub id: i64,
    pub turn_id: i64,
    pub key: String,
    pub channel: String,
    pub chat: String,
    pub thread: Option<String>,
    pub chat_type: String,
    pub topic_id: String,
    pub kind: String,
    pub reference: String,
    pub label: String,
    pub eta_min: Option<i64>,
    pub meta: Meta,
    pub wakes: bool,
    pub started: i64,
    pub state: String,
    pub exit_code: Option<i64>,
    /// 1 = il lavoro è finito male (o perso) e l'avviso è ancora dovuto; 2 = dato.
    pub notified: i64,
    pub ended: Option<i64>,
    /// Quando è entrato nel registro: la fine del turno che l'ha lanciato. Vuoto nelle righe vecchie.
    pub registered: Option<i64>,
    /// Il pid del comando, quando Topics l'ha detto: serve a non dare per perso un processo che è ancora vivo.
    pub pid: Option<i64>,
    /// La radice della catena dei ritentativi: il lavoro stesso, o la radice di quello che l'agente ha rilanciato dopo un guasto.
    pub root: i64,
    /// Il numero d'ordine nella catena: 1 il primo lancio, 2 il rilancio di un guasto, 3 il rilancio del rilancio.
    pub attempt: i64,
    /// Il risveglio già letto per questo lavoro. Per un agente ancora al lavoro dopo un risveglio d'avanzamento (vedi
    /// `wake::Wake::progress`) conta solo ciò che viene dopo.
    pub wake_msg: Option<String>,
}

impl Job {
    /// Le righe a template vanno solo nella chat del proprietario dove il testo finale parte da solo.
    /// Un Meta illeggibile non è del proprietario: nel dubbio niente righe in una chat che non si conosce.
    pub(crate) fn speaks(&self) -> bool {
        self.meta.owner && !self.meta.explicit_send_only
    }

    /// Guasto ed esito non aspettano la mattina solo nel privato del proprietario.
    pub(crate) fn urgent(&self) -> bool {
        self.meta.owner && self.chat_type == "dm"
    }

    /// Di notte guasto, esito e richiamo dell'agente aspettano le 8, salvo nel privato del proprietario e salvo che il
    /// proprietario sia sveglio (`owner_awake`). Una regola sola per i tre giri che consegnano e per la salute che li
    /// controlla. Prima valeva l'ora sola: il 17-18/11 32 esiti nei gruppi sono partiti alle 08:00 o alle 11:51, uno dopo
    /// 13,8 ore, col proprietario che aveva scritto alle 21:51 (lavoro 900).
    pub(crate) fn waits_for_day(&self, db: &Db, now: i64) -> bool {
        self.night_hold(now) && !owner_awake(db, now)
    }

    /// La sola parte d'orario di `waits_for_day`: fuori dal privato del proprietario, fra le 22 e le 8.
    fn night_hold(&self, now: i64) -> bool {
        !self.urgent() && chrono::DateTime::from_timestamp_millis(now).is_some_and(crate::cron::is_night)
    }

    /// Entro quando la chat deve avere ciò che le spetta: mezz'ora dopo la fine o, se a quell'ora aspetta il giorno,
    /// mezz'ora dopo che il giorno comincia. Ciò che di notte aspetta le 8 non è in ritardo: i lavori del 06/11 erano
    /// tutti in gruppi, dove l'esito di notte aspetta.
    /// `awake` = il proprietario è sveglio adesso: allora di notte non si aspetta il giorno (`waits_for_day`).
    pub(crate) fn due_by(&self, awake: bool) -> i64 {
        // prima della registrazione, a fine turno, il lavoro non è nel registro e il tick non gli deve niente: un comando
        // finito dentro un turno lungo si conta da lì, come fa il giro degli esiti, che poi lo chiude in silenzio
        let at = self.ended.unwrap_or(self.started).max(self.registered.unwrap_or(0)) + LATE_MS;
        let mut morning = at;
        // la notte finisce a un'ora piena (cron::is_night) e i fusi stanno quasi sempre a ore intere da UTC: bastano passi di un'ora
        while !awake && self.night_hold(morning) {
            morning = (morning / 3_600_000 + 1) * 3_600_000;
        }
        if morning == at { at } else { morning + LATE_MS }
    }
}

/// Ciò che Topics dice di un lavoro aperto.
#[derive(Debug, Clone, PartialEq)]
pub enum Seen {
    Running,
    Done(End),
    /// Non c'è più nell'elenco: Topics tiene solo gli ultimi finiti.
    Gone,
}

// Ciò che il tick deve ancora a una chat per un lavoro finito: una clausola per ciascuno dei tre giri che lo consegnano.
// Dato quello, il lavoro esce da qui da solo: `closed` (esito, richiamo) o `notified = 2` (avviso). Un lavoro a mano
// (`manual`) non c'è mai: lo chiude `jc bg done|fail` e l'esito lo dà l'agente che l'ha registrato.
/// Avviso di guasto o di lavoro perso ancora da dare (`bg_progress`).
const WARNING_OWED: &str = "notified = 1";
/// Esito di un comando o di un agente ancora da consegnare (`bg_wakes`): l'avviso di guasto, se dovuto, va prima.
const OUTCOME_OWED: &str = "state IN ('ended', 'failed') AND kind IN ('command', 'agent') AND notified <> 1";
/// Processo staccato finito e agente non ancora richiamato (`bg_returns`).
const RETURN_OWED: &str = "kind = 'pid' AND state = 'ended'";

/// Oltre questo, ciò che il tick deve a una chat e non ha dato è un buco: la salute lo conta come «senza esito».
pub const LATE_MS: i64 = 30 * 60_000;

/// I lavori che il tick deve guardare: quelli in corso e quelli finiti male il cui avviso è ancora dovuto.
pub fn open_jobs(db: &Db) -> Vec<Job> {
    jobs_where(db, &format!("state = 'running' OR {WARNING_OWED}"))
}

/// I lavori finiti di cui manca l'esito in chat: Topics li ha svegliati (o dovrebbe) e il tick deve ancora riferire.
/// Un avviso di guasto ancora dovuto va prima (lo dà il giro dei template), poi tocca all'esito.
pub fn finished_jobs(db: &Db) -> Vec<Job> {
    jobs_where(db, OUTCOME_OWED)
}

/// I lavori staccati (pid) finiti: il processo non c'è più e l'agente non è ancora stato richiamato.
pub(crate) fn ended_pids(db: &Db) -> Vec<Job> {
    jobs_where(db, RETURN_OWED)
}

/// I lavori per cui uno dei tre giri deve ancora qualcosa alla chat oltre il tempo in cui doveva darlo (`Job::due_by`):
/// per la salute sono «senza esito». Contava ogni lavoro finito di qualunque tipo, e un lavoro a mano chiuso con
/// `jc bg done` restava «senza esito» per sempre (06/11, lavoro 1, sei avvisi uguali in una sera).
pub fn late_jobs(c: &rusqlite::Connection, now: i64) -> Vec<Job> {
    let mut jobs = jobs_in(c, &format!("({WARNING_OWED}) OR ({OUTCOME_OWED}) OR ({RETURN_OWED})"));
    let awake = owner_awake_in(c, now);
    // un agente dato per finito per assenza e che può ancora ricomparire (vedi `wake::awaiting_return`) non è «senza esito»
    jobs.retain(|j| {
        let waiting = j.kind == "agent"
            && j.state == "ended"
            && may_return(j, now)
            && c.query_row("SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark = 'gone'", [j.id], |_| Ok(())).is_ok()
            && c.query_row("SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark = 'avanzamento'", [j.id], |_| Ok(())).is_err();
        now >= j.due_by(awake) && !waiting
    });
    jobs
}

pub(crate) fn jobs_where(db: &Db, clause: &str) -> Vec<Job> {
    jobs_in(&db.lock().unwrap(), clause)
}

fn jobs_in(c: &rusqlite::Connection, clause: &str) -> Vec<Job> {
    let Ok(mut q) = c.prepare(&format!(
        "SELECT id, turn_id, key, channel, chat, thread, chat_type, topic_id, kind, ref, label, eta_min, meta, wakes, started, state, exit_code, notified, ended, registered, pid, COALESCE(root_job_id, id), attempt, wake_msg
         FROM bg_jobs WHERE {clause} ORDER BY id"
    )) else {
        return vec![];
    };
    let rows = q.query_map([], |r| {
        let meta: String = r.get(12)?;
        Ok(Job {
            id: r.get(0)?,
            turn_id: r.get(1)?,
            key: r.get(2)?,
            channel: r.get(3)?,
            chat: r.get(4)?,
            thread: r.get(5)?,
            chat_type: r.get(6)?,
            topic_id: r.get(7)?,
            kind: r.get(8)?,
            reference: r.get(9)?,
            // un nome tagliato a 60 caratteri nei lavori registrati prima dell'08/11 porta ancora lo spazio in coda
            label: r.get::<_, String>(10)?.trim().to_string(),
            eta_min: r.get(11)?,
            meta: serde_json::from_str(&meta).unwrap_or_default(),
            wakes: r.get(13)?,
            started: r.get(14)?,
            state: r.get(15)?,
            exit_code: r.get(16)?,
            notified: r.get(17)?,
            ended: r.get(18)?,
            registered: r.get(19)?,
            pid: r.get(20)?,
            root: r.get(21)?,
            attempt: r.get(22)?,
            wake_msg: r.get(23)?,
        })
    });
    rows.into_iter().flatten().flatten().collect()
}

/// Ciò che una lettura di Topics dice dei lavori in corso.
#[derive(Debug, Default)]
pub struct Observed {
    /// Lo stato di ogni lavoro letto. Un lavoro la cui lettura è fallita non compare.
    pub seen: HashMap<i64, Seen>,
    /// Il pid dei comandi che Topics elenca, da conservare.
    pub pids: HashMap<i64, u32>,
    /// Il nome vero di un agente registrato quando non ne aveva ancora uno (`GENERIC_LABEL`): Topics lo dà dopo.
    pub labels: HashMap<i64, String>,
}

/// Cosa dice Topics dei lavori in corso: una GET di /api/scripts per tutti, live-work solo per le chat con agenti aperti.
/// Un lavoro la cui lettura è fallita non compare: Topics giù non cambia lo stato di niente.
pub fn observe(probe: &dyn Probe, jobs: &[Job]) -> Observed {
    let running: Vec<&Job> = jobs.iter().filter(|j| j.state == "running" && matches!(j.kind.as_str(), "command" | "agent")).collect();
    let mut o = Observed::default();
    let (out, pids) = (&mut o.seen, &mut o.pids);
    // un lavoro staccato non lo vede Topics: basta sapere se il processo c'è ancora («Gone» = finito)
    for j in jobs.iter().filter(|j| j.state == "running" && j.kind == "pid") {
        let alive = j.reference.parse::<u32>().is_ok_and(crate::bg::pid_alive);
        out.insert(j.id, if alive { Seen::Running } else { Seen::Gone });
    }
    if running.is_empty() {
        return o;
    }
    let scripts = running.iter().any(|j| j.kind == "command").then(|| probe.scripts());
    let mut topics: Vec<&str> = running.iter().map(|j| j.topic_id.as_str()).collect();
    topics.sort_unstable();
    topics.dedup();
    let null = Value::Null;
    let scripts_ok = scripts.as_ref().and_then(|r| r.as_ref().ok()).unwrap_or(&null);
    for topic in topics {
        let mine: Vec<&&Job> = running.iter().filter(|j| j.topic_id == topic).collect();
        let live = mine.iter().any(|j| j.kind == "agent").then(|| probe.live_work(topic));
        let found = launches_from(scripts_ok, live.as_ref().and_then(|r| r.as_ref().ok()).unwrap_or(&null), topic, 0, None);
        for j in mine {
            let read = if j.kind == "command" { scripts.as_ref().is_some_and(Result::is_ok) } else { live.as_ref().is_some_and(Result::is_ok) };
            if !read {
                continue;
            }
            let seen = if j.kind == "command" {
                // un comando già registrato si cerca per processId nella riga grezza: i filtri di `launches_from` (porte
                // aperte, `listen`) decidono cosa registrare, e fatti qui nascondevano un lavoro vivo
                match script_row(scripts_ok, &j.reference) {
                    None => Seen::Gone,
                    Some(row) => {
                        if let Some(p) = row.pid {
                            pids.insert(j.id, p);
                        }
                        row.end.map_or(Seen::Running, Seen::Done)
                    }
                }
            } else {
                match found.iter().find(|l| l.kind == j.kind && l.reference == j.reference) {
                    None => Seen::Gone,
                    Some(l) => {
                        // il 13/11 un agente nato senza nome è uscito come «il lavoro lanciato» in tutti i ⏳ di due ore
                        if is_weak_label(&j.label) && !is_weak_label(&l.label) {
                            o.labels.insert(j.id, l.label.clone());
                        }
                        l.end.clone().map_or(Seen::Running, Seen::Done)
                    }
                }
            };
            o.seen.insert(j.id, seen);
        }
    }
    o
}

/// A label that says nothing about the work: the generic one, or one with no letter in it (a list marker like «12)»).
pub(crate) fn is_weak_label(label: &str) -> bool {
    label == GENERIC_LABEL || !label.chars().any(char::is_alphabetic)
}

/// A che punto è l'assenza di un comando o di un agente dall'elenco di Topics.
#[derive(Debug, PartialEq)]
enum Absence {
    /// Non ancora `GONE_READS` letture di fila o `GONE_AFTER_MS` dalla prima: una lettura mancante non dice niente, il
    /// lavoro è in corso come prima e Topics lo vede ancora vivo (il tetto non vale per lui).
    Pending,
    /// Assenza confermata, ma il pid risponde: lo si tiene in corso, e siccome nessuno lo vede più vale il tetto.
    HeldByPid,
    /// Perso (comando) o finito (agente).
    Confirmed,
}

/// Un lavoro mancante dall'elenco di Topics. È davvero assente solo dopo `GONE_READS` letture di fila senza trovarlo,
/// almeno `GONE_AFTER_MS` dalla prima, e se il suo pid (quando si conosce) non risponde più. Una lettura che lo ritrova
/// azzera il conto. Dopo la sesta ora una lettura mancante (Topics riavviato) dava subito per perso un lavoro vivo.
fn absence(absent: &Mutex<HashMap<i64, (u32, i64)>>, j: &Job, now: i64) -> Absence {
    let (reads, since) = {
        let mut m = absent.lock().unwrap();
        let e = m.entry(j.id).or_insert((0, now));
        e.0 += 1;
        *e
    };
    if reads < GONE_READS || now - since < GONE_AFTER_MS {
        return Absence::Pending;
    }
    // il pid è l'ultima parola: un processo che vive non è perso, qualunque cosa dica l'elenco
    if j.pid.and_then(|p| u32::try_from(p).ok()).is_some_and(crate::bg::pid_alive) { Absence::HeldByPid } else { Absence::Confirmed }
}

fn set_state(db: &Db, id: i64, state: &str, exit_code: Option<i64>, at: i64, owed: bool) {
    let _ = db.lock().unwrap().execute(
        "UPDATE bg_jobs SET state = ?2, exit_code = ?3, ended = ?4, notified = ?5 WHERE id = ?1 AND state = 'running'",
        rusqlite::params![id, state, exit_code, at, i64::from(owed)],
    );
}

/// I lavori dati per persi o per finiti solo perché mancavano dall'elenco di Topics (o per il tetto), che possono ancora
/// tornare (`may_return`): se il processo era vivo, Topics li rielenca. Un comando o un agente perso (`lost`), o un agente
/// dato per finito (`ended`, con la nota «gone») di cui nessuno ha ancora consegnato l'esito: dopo la consegna il lavoro è
/// `closed` e non si riapre.
fn lost_recent(db: &Db, now: i64) -> Vec<Job> {
    let mut jobs = jobs_where(db, "(state = 'lost' AND kind IN ('command', 'agent')) OR (state = 'ended' AND kind = 'agent' AND id IN (SELECT job_id FROM bg_notes WHERE mark = 'gone'))");
    jobs.retain(|j| may_return(j, now));
    jobs
}

/// I giri di recupero dei persi da tempo prima di smettere, se Topics non risponde mai per qualcuno (15 minuti a 30 secondi).
const LOST_RECOVERY_TRIES: u32 = 10;

/// I lavori dati per persi da oltre la finestra del ritorno (`may_return`), per esempio dal tetto delle sei ore di un
/// binario che dava per perso anche un lavoro vivo (il 53, 08/11). Si rileggono una volta per avvio, al primo giro: se
/// Topics li vede ancora in corso tornano in corso (regola 6), e dopo non costano più niente.
fn lost_forgotten(db: &Db, now: i64) -> Vec<Job> {
    let mut jobs = jobs_where(db, "state = 'lost' AND kind IN ('command', 'agent')");
    jobs.retain(|j| !may_return(j, now));
    jobs
}

/// Un lavoro dato per perso (o un agente dato per finito per assenza) torna in corso. Falso se nel frattempo non lo era più.
fn revive(db: &Db, id: i64) -> bool {
    let c = db.lock().unwrap();
    let n = c
        .execute(
            "UPDATE bg_jobs SET state = 'running', ended = NULL, exit_code = NULL, notified = 0 WHERE id = ?1 AND (state = 'lost' OR (state = 'ended' AND kind = 'agent'))",
            [id],
        )
        .unwrap_or(0);
    if n == 1 {
        let _ = c.execute("DELETE FROM bg_notes WHERE job_id = ?1 AND mark = 'gone'", [id]);
    }
    n == 1
}

/// Chiude un agente fermo (vedi `TurnQueue::stale`): finito adesso, con la nota `STALE`, nessun avviso dovuto. Da lì il giro
/// degli esiti lo trova fra i finiti senza risveglio e, senza aspettare i dieci minuti del silenzio (un risveglio non
/// arriverà), dà il giro di ripresa a chi l'aveva lanciato (`wake::without_wake`, `stale_prompt`) o, se non può, la riga ⏸️
/// (`wake::stale_pause_line`). Topics continua a elencarlo in corso, ma un lavoro `ended` senza la
/// nota «gone» non torna in corso.
pub(crate) fn close_stale(db: &Db, j: &mut Job, now: i64) {
    set_state(db, j.id, "ended", None, now, false);
    add_note(db, j.id, STALE);
    note(db, "bg_fermo", &format!("lavoro:{} {}", j.id, j.label));
    j.state = "ended".into();
    j.notified = 0;
    j.ended = Some(now);
}

pub(crate) fn set_notified(db: &Db, id: i64) {
    let _ = db.lock().unwrap().execute("UPDATE bg_jobs SET notified = 2 WHERE id = ?1", [id]);
}

pub(crate) fn has_note(db: &Db, id: i64, mark: &str) -> bool {
    db.lock().unwrap().query_row("SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark = ?2", (id, mark), |_| Ok(())).is_ok()
}

/// Tutte le note di un lavoro in una lettura: con un avviso all'ora i mark crescono col lavoro, e il tick gira ogni 30 s.
fn notes_of(db: &Db, id: i64) -> std::collections::HashSet<String> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare("SELECT mark FROM bg_notes WHERE job_id = ?1") else { return Default::default() };
    q.query_map([id], |r| r.get::<_, String>(0)).map(|rows| rows.flatten().collect()).unwrap_or_default()
}

pub(crate) fn add_note(db: &Db, id: i64, mark: &str) {
    let _ = db.lock().unwrap().execute("INSERT OR IGNORE INTO bg_notes (job_id, mark) VALUES (?1, ?2)", (id, mark));
}

/// Porta il lavoro allo stato che Topics dice. Falso se non si può decidere (lettura fallita): il lavoro resta com'è.
/// Un guasto o un lavoro perso lascia l'avviso dovuto (`notified = 1`) finché non è dato, anche di notte.
/// `capped` = Topics non lo vede più, anche se lo si dà in corso: l'assenza è confermata e lo tiene vivo solo il pid. Per
/// lui, come per i lavori che Topics non conosce (pid, a mano), vale il tetto delle sei ore.
fn apply(db: &Db, j: &mut Job, seen: Option<&Seen>, capped: bool, now: i64) -> bool {
    let from_topics = matches!(j.kind.as_str(), "command" | "agent");
    if j.state != "running" {
        return true;
    }
    match seen {
        None if from_topics => return false,
        Some(Seen::Done(e)) => {
            // «closed» = fermato da una persona: nessun risveglio e niente da dire
            let (state, owed) = match e.state {
                "failed" => ("failed", true),
                "closed" => ("closed", false),
                _ => ("ended", false),
            };
            set_state(db, j.id, state, e.exit_code, e.at, owed);
            if state == "closed" {
                add_note(db, j.id, "fermato");
            }
            j.state = state.into();
            j.exit_code = e.exit_code;
            j.notified = i64::from(owed);
            j.ended = Some(e.at);
            return true;
        }
        Some(Seen::Gone) => {
            // un agente che non si vede più è finito (il suo esito è nel risveglio); un comando sparito è perso.
            // Un processo staccato che non c'è più è finito: a richiamare l'agente pensa `bg_returns`
            let (state, owed) = if matches!(j.kind.as_str(), "agent" | "pid") { ("ended", false) } else { ("lost", true) };
            set_state(db, j.id, state, None, now, owed);
            // l'assenza di un agente si è decisa dall'elenco, non da Topics: se ricompare in corso, torna in corso
            if j.kind == "agent" {
                add_note(db, j.id, "gone");
            }
            j.state = state.into();
            j.notified = i64::from(owed);
            j.ended = Some(now);
            return true;
        }
        _ => {}
    }
    // un comando o un agente che Topics vede lavorare è vivo, a qualunque ora: continua con gli avvisi a cadenza
    let alive_in_topics = from_topics && matches!(seen, Some(Seen::Running)) && !capped;
    if alive_in_topics {
        let _ = db.lock().unwrap().execute("UPDATE bg_jobs SET alive_at = ?2 WHERE id = ?1", rusqlite::params![j.id, now]);
    }
    if !alive_in_topics && now - j.started >= CAP_MS {
        set_state(db, j.id, "lost", None, now, true);
        j.state = "lost".into();
        j.notified = 1;
        j.ended = Some(now);
    }
    true
}

/// Cosa il tick deve fare di un lavoro, deciso senza toccare niente.
#[derive(Debug, PartialEq)]
enum Due {
    /// Una riga a template: l'avviso `mark`, più i mark più bassi saltati (non si diranno mai).
    Line { mark: String, text: String, skipped: Vec<String> },
    /// Un avviso di avanzamento: il testo si fa all'ultimo (`progress_text`), dopo aver letto l'ultimo passo del lavoro.
    /// `last_notice` = il minuto dell'avviso precedente, per quelli a cadenza dopo il 90: un passo fermo può non partire.
    Progress { mark: String, elapsed: i64, skipped: Vec<String>, last_notice: Option<i64> },
    /// Un avviso che non serve più (la partenza quando il turno ha già scritto): si annota e basta.
    Quiet { mark: String },
    /// Un giro in più all'agente, che manda l'esito con `jc s` o risponde NO_REPLY.
    Ask { mark: String, prompt: Prompt },
}

/// Cosa dire all'agente in un giro in più: un testo già fatto, o il giro del guasto di un lavoro del proprietario, il cui
/// testo si decide solo all'ultimo (`failure_prompt`), dopo aver collegato ciò che l'agente ha già rilanciato.
#[derive(Debug, PartialEq)]
pub(crate) enum Prompt {
    Text(String),
    Failure,
}

pub(crate) fn failure_text(j: &Job) -> String {
    // perso vuol dire senza notizie, non finito: può girare ancora (una copia oltre le 6 ore, Topics riavviato)
    if j.state == "lost" {
        return "senza notizie: non so se gira ancora, controlla prima di rilanciarlo".into();
    }
    match j.exit_code {
        Some(c) if c != -1 => format!("fallito (codice {c})"),
        _ => "interrotto".into(),
    }
}

/// Note mark of a lost job whose line the code already wrote (`tell_lost`). Set once on the lost jobs the code before
/// the self-relaunch had already handled (`store::open`, `lost_told_backfill`).
const LOST_TOLD: &str = "lost_told";
/// Safety net: how long after the loss the round may stay unwritten before the code writes the line by itself.
const LOST_GRACE_MS: i64 = 30 * 60_000;
/// A loss older than this is history, not something to announce now.
const LOST_WINDOW_MS: i64 = 7 * 86_400_000;

/// What happened to a lost job, as the chat reads it in the one line of the code.
#[derive(Debug, PartialEq, Clone, Copy)]
pub(crate) enum LostOutcome {
    /// The agent relaunched it once (`retry_of`, or its answer says RILANCIATO).
    Relaunched,
    /// The agent found it had already done its work (answer starting with FATTO): no line, the outcome is the agent's.
    Done,
    /// The agent found it still running (answer starting with ANCORA IN CORSO): not lost, no line.
    StillRunning,
    /// No relaunch and no sign of the work: the round was silent or failed.
    NotRelaunched,
    /// The relaunch got lost too: the final notice, no other relaunch.
    RelaunchLost,
}

/// The device time (HH:MM) a job was given up at.
fn lost_at(ended: Option<i64>) -> String {
    chrono::DateTime::from_timestamp_millis(ended.unwrap_or(0)).map(|t| crate::fuso::Zone::Device.format(t, "%H:%M")).unwrap_or_default()
}

/// The one line written to the origin chat for a lost job. A relaunch is named by the label of the first job of its
/// chain: that is the job the person knows. `None` = nothing to say about a loss: the job had its effect or is still running.
pub(crate) fn lost_notice(db: &Db, j: &Job, outcome: LostOutcome) -> Option<String> {
    let at = lost_at(j.ended);
    Some(match outcome {
        LostOutcome::Done | LostOutcome::StillRunning => return None,
        LostOutcome::Relaunched => format!("⚠️ «{}» si era perso dalle {at}: l'ho rilanciato.", j.label),
        LostOutcome::NotRelaunched => format!("⚠️ «{}» si era perso dalle {at}: non sono riuscito a rilanciarlo.", j.label),
        LostOutcome::RelaunchLost => {
            let label = db.lock().unwrap().query_row("SELECT label FROM bg_jobs WHERE id = ?1", [j.root], |r| r.get::<_, String>(0)).unwrap_or_else(|_| j.label.clone());
            format!("⚠️ «{label}» si è perso di nuovo dalle {at}: non sono riuscito a rilanciarlo.")
        }
    })
}

/// What the round on a lost job achieved: the agent's own word (FATTO, ANCORA IN CORSO, RILANCIATO) or a relaunch in its
/// chain. FATTO comes first: an agent spawned only to check joins the chain like a relaunch.
pub(crate) fn lost_outcome(db: &Db, j: &Job, answer: Option<&str>) -> LostOutcome {
    let word = answer.map(|a| a.trim_start().to_uppercase()).unwrap_or_default();
    if word.starts_with("FATTO") {
        LostOutcome::Done
    } else if word.starts_with("ANCORA IN CORSO") {
        LostOutcome::StillRunning
    } else if j.attempt >= 2 {
        LostOutcome::RelaunchLost
    } else if relaunch_of(db, j).is_some() || word.starts_with("RILANCIATO") {
        LostOutcome::Relaunched
    } else {
        LostOutcome::NotRelaunched
    }
}

/// The round on a lost job: the agent checks whether the job already had its effect and, if not, relaunches it once: a
/// command with `retry_of`, an agent with a single `spawn_agent`. A lost relaunch is only checked. The agent writes in the
/// chat only the outcome of a job that had its effect; the line about a loss is the code's (`lost_outcome`).
fn lost_prompt(db: &Db, j: &Job) -> String {
    let head = format!("Del lavoro «{}» che avevi lanciato non ho più notizie dalle {}: {}.", j.label, lost_at(j.ended), failure_text(j));
    let second = j.attempt >= 2;
    if !second && relaunch_of(db, j).is_some() {
        return format!("{head} L'hai già rilanciato: non rilanciarlo di nuovo e non scrivere in chat. Rispondi esattamente RILANCIATO.");
    }
    let running = if j.kind == "agent" { "list_agents" } else { "list_processes" };
    let check = format!(
        "{head} Guarda se ha già avuto effetto (il suo log, il risultato visibile: file, pagina, commit, messaggio). Se sì, manda con \
         `jc s` l'esito a chi l'ha chiesto, come per un lavoro finito e senza dire che si era perso (se l'ha già avuto non mandare niente), \
         poi rispondi con una riga che comincia con FATTO: e dice cosa hai visto. Controlla anche con {running} che non giri ancora: \
         in quel caso rispondi esattamente ANCORA IN CORSO."
    );
    let notice = "Dell'eventuale perdita non scrivere in chat: la riga per chi l'ha chiesto la scrive il sistema.";
    if second {
        return format!(
            "{check} Se no, non rilanciarlo (era già il {} tentativo) e rispondi esattamente NON FATTO. {notice}",
            nth_attempt(j.attempt)
        );
    }
    // `spawn_agent` has no `retry_of`: an agent is linked as the only new agent of this answer (`launch::attach_lone_agent`)
    let how = if j.kind == "agent" {
        "rilancialo ora, una volta sola, con un solo spawn_agent con lo stesso incarico (il sistema lo lega a questo lavoro: non lanciare \
         altri agenti in questa risposta)"
            .to_string()
    } else {
        format!("rilancialo ora, una volta sola, con run_command passando `retry_of={}` (l'id del lavoro perso: lega il rilancio a questo lavoro)", j.reference)
    };
    format!("{check} Se no, {how}, poi rispondi esattamente RILANCIATO. {notice}")
}

/// Lost jobs whose line is still unwritten and due now: only as a safety net, once the grace period is over and no round
/// is in flight (it never ran: a restart, a deleted round).
pub(crate) fn lost_unannounced(db: &Db, now: i64) -> Vec<Job> {
    let mut jobs = jobs_where(db, "state = 'lost' AND ended IS NOT NULL");
    jobs.retain(|j| {
        let at = j.ended.unwrap_or(0);
        now - at >= LOST_GRACE_MS
            && now - at <= LOST_WINDOW_MS
            && !has_note(db, j.id, LOST_TOLD)
            && !db.lock().unwrap().query_row("SELECT 1 FROM bg_rounds WHERE job_id = ?1", [j.id], |_| Ok(())).is_ok()
    });
    jobs
}

/// Il tentativo `n` a parole: «secondo», «terzo», poi «4°».
fn nth_attempt(n: i64) -> String {
    match n {
        2 => "secondo".into(),
        3 => "terzo".into(),
        n => format!("{n}°"),
    }
}

/// Com'è andato il rilancio dichiarato (`retry_of`) di un guasto.
#[derive(Debug, PartialEq, Clone, Copy)]
enum Relaunch {
    /// Ancora in corso: l'agente ha già rilanciato e aspetta.
    Running,
    /// Finito male (fallito, perso): l'agente ha già avuto il suo ritentativo.
    Failed,
    /// Finito senza errori.
    Done,
    /// Fermato da una persona (Stop in Topics): non è andato a buon fine né fallito, e non si rilancia da sé.
    Stopped,
}

/// Il rilancio di questo guasto nella sua catena, se c'è: uno vivo vale più di un finito, poi il più recente. Un lavoro finito
/// e consegnato è `closed` anche se era fallito (`wake::close`): per distinguerlo c'è la nota «fallito» che `close` lascia.
/// Un `closed` senza quella nota non è un guasto: è fermato dalla persona se ha la nota «fermato», altrimenti finito bene.
fn relaunch_of(db: &Db, j: &Job) -> Option<Relaunch> {
    let (state, failed_note, stopped_note): (String, bool, bool) = db
        .lock()
        .unwrap()
        .query_row(
            "SELECT state, EXISTS (SELECT 1 FROM bg_notes n WHERE n.job_id = bg_jobs.id AND n.mark = 'fallito'),
             EXISTS (SELECT 1 FROM bg_notes n WHERE n.job_id = bg_jobs.id AND n.mark = 'fermato') FROM bg_jobs
             WHERE COALESCE(root_job_id, id) = ?1 AND attempt > ?2 ORDER BY (state = 'running') DESC, attempt DESC LIMIT 1",
            rusqlite::params![j.root, j.attempt],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()?;
    Some(match state.as_str() {
        "running" => Relaunch::Running,
        "failed" | "lost" => Relaunch::Failed,
        _ if failed_note => Relaunch::Failed,
        _ if stopped_note => Relaunch::Stopped,
        _ => Relaunch::Done,
    })
}

/// Il giro in più all'agente quando un lavoro chiesto dal proprietario è fallito: l'UNICO posto dove si decide cosa dirgli,
/// per il privato come per i gruppi. Niente NO_REPLY: il 08/11 una copia di siti uscita con 255 «Connection reset by peer»
/// dopo 2h45 ha avuto come risposta NO_REPLY, nessun nuovo tentativo, e l'utente ha dovuto chiedere «come va?» due ore
/// dopo. Il guasto passeggero si ritenta una volta per catena, il resto si dice. Va chiamata dopo aver registrato ciò che
/// l'agente ha già lanciato (`TurnQueue::register_wake_launches`): guarda se c'è un rilancio vivo nella catena e il numero
/// d'ordine. Il legame fra un guasto e il suo rilancio lo fa `retry_of`: il testo dà all'agente l'id da passare.
pub(crate) fn failure_prompt(db: &Db, j: &Job) -> String {
    if j.state == "lost" {
        return lost_prompt(db, j);
    }
    let head = format!("Il lavoro «{}» che avevi lanciato è {}. L'ha chiesto il proprietario: NO_REPLY qui non è ammesso.", j.label, failure_text(j));
    let second = j.attempt >= 2;
    let earlier = if second { format!(" Questo era già il {} tentativo: non ne servono altri.", nth_attempt(j.attempt)) } else { String::new() };
    match relaunch_of(db, j) {
        Some(Relaunch::Running) => {
            return format!(
                "{head} Hai già rilanciato un lavoro rispondendo a questo guasto: non rilanciarlo di nuovo, aspetta che finisca.{earlier} \
                 Di' in chat con `jc s` cosa è fallito e che l'hai già rilanciato."
            );
        }
        Some(Relaunch::Failed) => {
            return format!(
                "{head} L'avevi già rilanciato e anche il rilancio è fallito: non rilanciarlo di nuovo. \
                 Guarda l'errore e di' in chat con `jc s` cosa è fallito e cosa fai adesso."
            );
        }
        Some(Relaunch::Done) => {
            return format!(
                "{head} L'avevi già rilanciato e il rilancio è finito senza errori: non rilanciarlo di nuovo.{earlier} \
                 Di' in chat con `jc s` che il primo tentativo era fallito e che il rilancio è andato a buon fine."
            );
        }
        Some(Relaunch::Stopped) => {
            return format!(
                "{head} L'avevi già rilanciato, ma il rilancio l'ha fermato una persona: non rilanciarlo di nuovo.{earlier} \
                 Di' in chat con `jc s` che il primo tentativo era fallito e che il rilancio è stato fermato."
            );
        }
        None => {}
    }
    if second {
        // il ritentativo automatico è uno per catena: il guasto del rilancio si dice, non si rilancia di nuovo
        return format!(
            "{head} È già il {} tentativo (il precedente non era riuscito e l'hai rilanciato): non rilanciarlo di nuovo. \
             Guarda l'errore e di' in chat con `jc s` cosa è fallito e cosa fai adesso.",
            nth_attempt(j.attempt)
        );
    }
    format!(
        "{head} Guarda l'errore. Se è passeggero (rete, connessione interrotta, timeout) e il lavoro si può riprendere da dove era arrivato \
         (rsync, download, un comando idempotente), rilancialo ora con run_command passando `retry_of={}` (l'id del lavoro fallito: è ciò che lega il rilancio a questo \
         guasto), una volta sola, e dillo in chat con `jc s` (cosa è fallito e che l'hai rilanciato). Prima controlla con list_processes che non \
         l'avessi già rilanciato rispondendo alla notifica di Topics (la stessa operazione ancora in corso): in quel caso non rilanciarlo di nuovo. \
         Se non è passeggero, di' in chat con `jc s` cosa è fallito e cosa fai adesso.",
        j.reference
    )
}

/// Il turno ha già scritto qualcosa in quella chat (il testo finale o un `jc s`)? Allora la partenza non serve.
fn turn_wrote(db: &Db, j: &Job) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM outbox WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '')
             AND origin IN (?4, ?5) AND status <> 'revocato'",
            rusqlite::params![j.channel, j.chat, j.thread, format!("turno:{}", j.turn_id), format!("invio:{}", j.turn_id)],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        > 0
}

/// Un passo fermo si ridice a intervalli che raddoppiano: 60, 120 e poi 240 minuti dall'avviso prima, e ogni 240 finché non
/// cambia. Ogni riga che ripete un passo già detto lascia la nota `r<minuto>`; `first_said` è il minuto in cui il passo è
/// stato detto la prima volta: contano le ripetizioni dopo di lui (e dopo il 90, se il passo era già stato detto prima).
/// Il passo si rilegge ogni ora, quindi la riga parte alla prima lettura dopo quel tempo. Un lavoro che avanza dà una riga
/// all'ora; uno fermo, invece di 14 righe uguali al giorno, ne dà quattro. Un passo nuovo parte alla lettura dopo, senza
/// aspettare.
pub(crate) fn stale_gap(notes: &std::collections::HashSet<String>, first_said: Option<i64>) -> i64 {
    let base = first_said.unwrap_or(0).max(MARKS[MARKS.len() - 1]);
    let repeats = notes.iter().filter_map(|m| m.strip_prefix('r')?.parse::<i64>().ok()).filter(|m| *m > base).count().min(8) as u32;
    (EVERY_MIN << repeats).min(STALE_MAX_MIN)
}

fn step_checked(db: &Db, id: i64) -> Option<i64> {
    db.lock().unwrap().query_row("SELECT step_checked FROM bg_jobs WHERE id = ?1", [id], |r| r.get::<_, Option<i64>>(0)).ok().flatten()
}

/// Il proprietario ha scritto in questa chat da meno di `AWAKE_MS`: gli avvisi di avanzamento di notte partono solo lì.
/// Un avviso è rumore per gli altri della chat (colleghi, clienti): basta che il proprietario sia sveglio altrove per l'esito,
/// non per un «⏳ ancora in corso». I turni del sistema (i richiami a lavoro finito) non contano, e nemmeno quelli di chi
/// non è il proprietario.
fn owner_awake_here(db: &Db, j: &Job, now: i64) -> bool {
    owner_awake_chat(db, &j.channel, &j.chat, now)
}

/// La stessa regola per una chat qualunque (i battiti per chat di `chat_beat.rs` non hanno un lavoro).
pub(crate) fn owner_awake_chat(db: &Db, channel: &str, chat: &str, now: i64) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM turns WHERE channel = ?1 AND chat = ?2 AND created > ?3 AND created <= ?4
             AND COALESCE(json_extract(meta, '$.owner'), 0) = 1 AND COALESCE(json_extract(meta, '$.internal'), 0) = 0",
            rusqlite::params![channel, chat, now - AWAKE_MS, now],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        > 0
}

/// Il proprietario ha scritto da meno di `AWAKE_MS`, in una chat qualunque: è sveglio, anche di notte. Sveglio è la persona,
/// non la chat: il 19/11 alle 00:38 il proprietario scriveva nel privato mentre gli esiti di due gruppi aspettavano le 8. Non
/// contano i turni del sistema (i richiami a lavoro finito, `internal`), quelli dei cron (girano da soli, col Meta del
/// proprietario) né quelli di chi non è il proprietario.
pub(crate) fn owner_awake(db: &Db, now: i64) -> bool {
    owner_awake_in(&db.lock().unwrap(), now)
}

pub(crate) fn owner_awake_in(c: &rusqlite::Connection, now: i64) -> bool {
    c.query_row(
        "SELECT COUNT(*) FROM turns WHERE created > ?1 AND created <= ?2 AND chat_type <> 'cron'
         AND COALESCE(json_extract(meta, '$.owner'), 0) = 1 AND COALESCE(json_extract(meta, '$.internal'), 0) = 0",
        rusqlite::params![now - AWAKE_MS, now],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
        > 0
}

/// `advancing` = Topics vede il lavoro in corso (vedi `bg_progress`): solo per lui la cadenza dopo il 90.
fn due(db: &Db, j: &Job, now: i64, advancing: bool) -> Option<Due> {
    let night = chrono::DateTime::from_timestamp_millis(now).is_some_and(crate::cron::is_night);
    if j.state == "running" {
        // il testo di sistema in una chat che non è del proprietario (o dove si manda solo a mano) non parte mai; di notte
        // parte solo dove il proprietario è sveglio
        if !j.speaks() || (night && !owner_awake_here(db, j, now)) {
            return None;
        }
        let elapsed = (now - j.started) / 60_000;
        let said = notes_of(db, j.id);
        let fresh: Vec<String> = MARKS.iter().filter(|m| **m <= elapsed).map(i64::to_string).filter(|m| !said.contains(m)).collect();
        if let Some((top, lower)) = fresh.split_last() {
            return Some(Due::Progress { mark: top.clone(), elapsed, skipped: lower.to_vec(), last_notice: None });
        }
        // dopo il 90 il passo si rilegge `EVERY_MIN` dopo l'ultima lettura (o l'ultimo avviso partito): le note numeriche sono
        // i minuti in cui gli avvisi sono partiti. Se l'avviso parte lo decide chi legge il passo (`stale_gap`)
        let last = MARKS[MARKS.len() - 1];
        if advancing && said.contains(&last.to_string()) {
            let since = said.iter().filter_map(|m| m.parse::<i64>().ok()).max().unwrap_or(last);
            let checked = step_checked(db, j.id).map_or(since, |t| (t - j.started) / 60_000).max(since);
            if elapsed >= checked + EVERY_MIN {
                return Some(Due::Progress { mark: elapsed.to_string(), elapsed, skipped: vec![], last_notice: Some(since) });
            }
        }
        // la partenza vale solo prima del primo avviso: dopo non dice niente che il 15 non dica meglio
        if elapsed < MARKS[0] && !has_note(db, j.id, "start") {
            // a job that joined a work already under way is a step of that work, not a new start to announce
            if turn_wrote(db, j) || work_of(db, j).started < j.started {
                return Some(Due::Quiet { mark: "start".into() });
            }
            let end = if j.wakes { "e alla fine" } else { "e se qualcosa va storto" };
            return Some(Due::Line { mark: "start".into(), text: format!("⏳ {}: partito, ti scrivo a {} minuti {end}", j.label, MARKS[0]), skipped: vec![] });
        }
        return None;
    }
    if j.notified != 1 || j.waits_for_day(db, now) {
        return None;
    }
    // A lost job relaunches itself (decision of 21/12), in every chat: one round where the agent checks and relaunches it
    // once (`lost_prompt`), and the code writes the line (`tell_lost`). A lost relaunch gets its round too, to check only:
    // one relaunch per lost job, but no loss is told before someone looked whether the job had its effect.
    if j.state == "lost" {
        return Some(Due::Ask { mark: "lost".into(), prompt: Prompt::Failure });
    }
    if j.state != "failed" {
        return None;
    }
    let what = failure_text(j);
    if j.speaks() {
        return Some(Due::Line { mark: "fail".into(), text: format!("❌ {}: {what}", j.label), skipped: vec![] });
    }
    // qui le parole del sistema non partono: l'agente sa cosa ha lanciato e decide cosa dire a chi ha scritto
    if j.meta.owner {
        return Some(Due::Ask { mark: "fail".into(), prompt: Prompt::Failure });
    }
    let text = format!("Il lavoro «{}» che avevi lanciato è {what}. Se chi ha scritto deve saperlo, mandagli l'esito ora con `jc s`; altrimenti rispondi esattamente NO_REPLY.", j.label);
    Some(Due::Ask { mark: "fail".into(), prompt: Prompt::Text(text) })
}

/// Cosa ricorda il giro di «sta scrivendo» tra una chiamata e l'altra.
#[derive(Default)]
pub struct TypingState {
    last: std::collections::HashMap<(String, String, Option<String>), i64>,
    marked: std::collections::HashMap<i64, Job>,
}

/// Ogni quanti secondi gira il giro di «sta scrivendo» dei lavori in background.
pub const TYPING_SECS: u64 = 8;

impl TurnQueue {
    /// «Sta scrivendo» finché in una chat c'è un lavoro `command` o `agent` in corso: al massimo uno per chat a ogni giro,
    /// mai per i `pid` (restano a Topics fino al richiamo) né per i cron. Dove il canale reagisce (`Capabilities::reacts`)
    /// anche ⏳ sul messaggio d'origine, poi ✅ o ❌ quando il lavoro si chiude. `now` in millisecondi.
    pub fn bg_typing(&self, now: i64) {
        use crate::channel::Activity;
        let running = jobs_where(&self.db, "state = 'running' AND kind IN ('command', 'agent')");
        let mut st = self.bg_typing.lock().unwrap();
        let min_gap = (TYPING_SECS as i64 - 1) * 1000;
        for j in running.iter().filter(|j| j.channel != "-" && !j.key.starts_with("cron:")) {
            let chat = (j.channel.clone(), j.chat.clone(), j.thread.clone());
            if st.last.get(&chat).is_none_or(|t| now - t >= min_gap) {
                st.last.insert(chat, now);
                self.outbox.show_activity(&j.channel, &j.chat, j.thread.as_deref(), None, Activity::Typing);
            }
            // ⏳ sul messaggio d'origine dove il canale reagisce; mai nelle chat a invio esplicito (lì l'ospite non riceve
            // avanzamenti: restano le regole di prima, che non hanno mai avuto lavori di quel tipo)
            if self.outbox.capabilities(&j.channel).reacts && !j.meta.explicit_send_only && j.meta.msg_id.is_some() && !st.marked.contains_key(&j.id) {
                self.outbox.show_activity(&j.channel, &j.chat, j.thread.as_deref(), j.meta.msg_id.as_deref(), Activity::Working);
                st.marked.insert(j.id, j.clone());
            }
        }
        let live: std::collections::HashSet<i64> = running.iter().map(|j| j.id).collect();
        let closed: Vec<i64> = st.marked.keys().filter(|id| !live.contains(id)).copied().collect();
        for id in closed {
            let Some(j) = st.marked.remove(&id) else { continue };
            let state: Option<(String, Option<i64>)> = self.db.lock().unwrap().query_row("SELECT state, exit_code FROM bg_jobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).ok();
            let ok = matches!(state, Some((ref s, c)) if s == "ended" && c.unwrap_or(0) == 0);
            self.outbox.show_activity(&j.channel, &j.chat, j.thread.as_deref(), j.meta.msg_id.as_deref(), if ok { Activity::Done } else { Activity::Failed });
        }
        // le chat senza più lavori si dimenticano
        let chats: std::collections::HashSet<_> = running.iter().map(|j| (j.channel.clone(), j.chat.clone(), j.thread.clone())).collect();
        st.last.retain(|k, _| chats.contains(k));
    }

    /// Topics could not cool its computer for ten minutes: the owner reads it once, in their latest private chat with the
    /// choice, or, without one, where they last wrote, with no reason.
    async fn heat_alert(self: &Arc<Self>, now: i64) {
        let home = crate::home_dir();
        let Ok(Some(heat)) = tokio::task::spawn_blocking(move || crate::heat::read(&home)).await else { return };
        let Some(since) = heat.stuck_since else { return };
        let owner: Option<(String, String, String)> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT channel, chat, chat_type FROM turns WHERE COALESCE(json_extract(meta, '$.owner'), 0) = 1
                 AND COALESCE(json_extract(meta, '$.internal'), 0) = 0 ORDER BY (chat_type = 'dm') DESC, created DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
        let Some((channel, chat, chat_type)) = owner else { return };
        let text = if chat_type == "dm" { crate::heat::owner_alert(&heat, now) } else { crate::heat::owner_call(&heat, crate::texts::owner_name()) };
        let Some(text) = text else { return };
        self.outbox.enqueue_keyed(Message { channel: &channel, chat: &chat, thread: None, text: &text, origin: "heat", media: None }, &format!("heat:stuck:{since}"));
    }

    /// Un giro del tick. `now` in millisecondi: l'orologio lo dà chi chiama (il servizio, le prove).
    /// Senza lavori aperti non legge niente. Un errore qui non tocca mai i turni.
    pub async fn bg_tick(self: &Arc<Self>, now: i64) {
        // gli impegni verso il proprietario fuori da un lavoro registrato non hanno bisogno di Topics per essere guardati
        self.chat_beats(now);
        // a message of the owner left without any answer, with no artifact of the agent behind it (owner_beat.rs)
        self.owner_beats(now);
        self.heat_alert(now).await;
        let Some(probe) = self.probe.lock().unwrap().clone() else { return };
        self.stale_back(&probe, now).await;
        self.bg_progress(&probe, now).await;
        self.announce_lost(now);
        self.bg_wakes(&probe, now).await;
        self.bg_returns(now);
    }

    /// Avvisi di partenza, avanzamento, guasto e tetto dei lavori ancora aperti (o con un avviso dovuto).
    /// Un comando dato per perso da meno del tetto si rilegge: se Topics lo elenca ancora in corso torna `running`, in silenzio.
    async fn bg_progress(self: &Arc<Self>, probe: &Arc<dyn Probe>, now: i64) {
        let mut jobs = open_jobs(&self.db);
        let mut lost = lost_recent(&self.db, now);
        // al primo giro dopo l'avvio si rileggono anche i lavori persi da tempo: se Topics li vede ancora in corso, tornano
        let first = !self.lost_checked.load(Ordering::Relaxed);
        let forgotten = if first { lost_forgotten(&self.db, now) } else { vec![] };
        if first && forgotten.is_empty() {
            self.lost_checked.store(true, Ordering::Relaxed);
        }
        if first && !forgotten.is_empty() && self.lost_tries.fetch_add(1, Ordering::Relaxed) + 1 >= LOST_RECOVERY_TRIES {
            self.lost_checked.store(true, Ordering::Relaxed);
        }
        let forgotten_ids: std::collections::HashSet<i64> = forgotten.iter().map(|j| j.id).collect();
        lost.extend(forgotten);
        if jobs.is_empty() && lost.is_empty() {
            return;
        }
        // i «perduti» si osservano come in corso (`observe` guarda solo quelli)
        let snapshot: Vec<Job> = jobs.iter().cloned().chain(lost.iter().cloned().map(|j| Job { state: "running".into(), ..j })).collect();
        let p = Arc::clone(probe);
        let Observed { mut seen, pids, labels } = match tokio::task::spawn_blocking(move || observe(p.as_ref(), &snapshot)).await {
            Ok(s) => s,
            Err(_) => {
                note(&self.db, "bg_tick_errore", "lettura di Topics");
                return;
            }
        };
        self.keep_pids(&jobs, &lost, &pids);
        for j in jobs.iter_mut() {
            if let Some(l) = labels.get(&j.id) {
                let _ = self.db.lock().unwrap().execute("UPDATE bg_jobs SET label = ?2 WHERE id = ?1", rusqlite::params![j.id, l]);
                j.label = l.clone();
            }
        }
        // il recupero è finito quando Topics ha risposto per ciascuno dei persi da tempo (anche «non c'è»): se era giù si riprova
        if first && forgotten_ids.iter().all(|id| seen.contains_key(id)) {
            self.lost_checked.store(true, Ordering::Relaxed);
        }
        // un lavoro dato per perso che Topics elenca di nuovo (in corso o finito) torna in corso, senza una riga
        for j in lost {
            // un agente dato per finito per assenza torna solo se Topics lo dà in corso: se lo dà finito, è finito. Un
            // lavoro perso da tempo torna solo se è ancora in corso: se è finito da ore, il suo esito non si rimanda
            let back = match seen.get(&j.id) {
                Some(Seen::Running) => true,
                Some(Seen::Done(_)) => j.kind == "command" && !forgotten_ids.contains(&j.id),
                _ => false,
            };
            if back && revive(&self.db, j.id) {
                note(&self.db, "bg_ritrovato", &format!("lavoro:{}", j.id));
                jobs.retain(|o| o.id != j.id);
                jobs.push(Job { state: "running".into(), notified: 0, ended: None, exit_code: None, ..j });
            } else {
                seen.remove(&j.id);
            }
        }
        // un comando o un agente che manca dall'elenco non è perso (o finito) alla prima lettura mancante: resta in corso
        // com'era. Solo quello tenuto in corso dal pid, ad assenza confermata, non è più «visto» e per lui vale il tetto
        let mut unseen = std::collections::HashSet::new();
        // commands confirmed absent from the list: Topics is asked how they ended before they are called lost
        let mut vanished: Vec<(i64, String)> = Vec::new();
        for j in jobs.iter().filter(|j| matches!(j.kind.as_str(), "command" | "agent") && j.state == "running") {
            match seen.get(&j.id) {
                Some(Seen::Gone) => match absence(&self.absent, j, now) {
                    Absence::Pending => {
                        seen.insert(j.id, Seen::Running);
                    }
                    Absence::HeldByPid => {
                        seen.insert(j.id, Seen::Running);
                        unseen.insert(j.id);
                    }
                    Absence::Confirmed => {
                        if j.kind == "command" {
                            vanished.push((j.id, j.reference.clone()));
                        }
                    }
                },
                Some(_) => {
                    self.absent.lock().unwrap().remove(&j.id);
                }
                None => {}
            }
        }
        // the list keeps only the latest finished commands (`MAX_RECENT` in Topics): one that ran to its end may be gone
        // from it before a tick read the outcome (22/12, job 3425: exit 0 and page online, told as lost)
        if !vanished.is_empty() {
            let p = Arc::clone(probe);
            let ends = tokio::task::spawn_blocking(move || vanished.into_iter().filter_map(|(id, r)| Some((id, end_of(&p.script_end(&r).ok()?)?))).collect::<Vec<_>>()).await;
            for (id, end) in ends.unwrap_or_default() {
                note(&self.db, "bg_fine_ritrovata", &format!("lavoro:{id} codice {:?}", end.exit_code));
                seen.insert(id, Seen::Done(end));
            }
        }
        // the ⏳ lines of this round, sent together at the end: one message per chat (`flush_progress`)
        let mut pending: Vec<Pending> = Vec::new();
        for j in jobs.iter_mut() {
            if !apply(&self.db, j, seen.get(&j.id), unseen.contains(&j.id), now) {
                continue;
            }
            // il perso già detto non si ridice (un lavoro ritrovato e poi perso di nuovo)
            if j.state == "lost" && j.notified == 1 && has_note(&self.db, j.id, "lost") {
                set_notified(&self.db, j.id);
                continue;
            }
            // la cadenza dopo il 90 è per ciò che Topics vede in corso: comandi e agenti, non i processi staccati né i lavori a
            // mano, né un comando di cui solo il pid dice che vive
            let advancing = matches!(j.kind.as_str(), "command" | "agent") && j.state == "running" && matches!(seen.get(&j.id), Some(Seen::Running)) && !unseen.contains(&j.id);
            // un agente che Topics dà in corso ma che da due ore non fa un passo nuovo si chiude: chi l'ha lanciato riceve il
            // giro per riprenderlo (`stale_prompt`, dalla consegna degli esiti), con la regola della notte (`waits_for_day`)
            if advancing && j.kind == "agent" && self.stale(probe, j, now).await {
                continue;
            }
            match due(&self.db, j, now, advancing) {
                Some(Due::Line { mark, text, skipped }) => self.say(j, &mark, &text, &skipped),
                Some(Due::Progress { mark, elapsed, skipped, last_notice }) => {
                    let (p, job) = (Arc::clone(probe), j.clone());
                    let (step, log_at, media) = tokio::task::spawn_blocking(move || read_step(p.as_ref(), &job)).await.unwrap_or((None, None, None));
                    // an agent with no readable step in live-work still delivers results to its parent: the latest one is the step,
                    // otherwise a busy agent looks stuck and the hourly line thins out to 4 hours of silence
                    let result = if j.kind == "agent" { result_text(&self.db, j.id) } else { None };
                    let step = step.or_else(|| result.as_deref().and_then(result_step));
                    let media = media.or_else(|| result.as_deref().and_then(step_media));
                    // a log or result that says `fine exit=N` is a job that already ended, even if Topics still lists it
                    if let Some(code) = step.as_deref().and_then(exit_of_step) {
                        let (state, owed) = if code == 0 { ("ended", false) } else { ("failed", true) };
                        set_state(&self.db, j.id, state, Some(code), now, owed);
                        note(&self.db, "bg_fine_exit", &format!("lavoro:{} {} codice {code}", j.id, j.label));
                        continue;
                    }
                    // only what a person can read is a step: paths, timestamps, tool names and the load of other apps go, an
                    // error that stops the work is kept as read and told as «fermo: …» (`human_step`, `blocker`)
                    let step = step.and_then(|s: String| human_step(&s, now));
                    // in un gruppo (colleghi, clienti) un passo in inglese è la narrazione che il filtro d'uscita ferma: si tace
                    let step = step.filter(|s| j.chat_type == "dm" || !crate::policy::is_english(s));
                    let before = said_step(&self.db, j.id);
                    let fresh = step.as_ref().is_some_and(|s| before.as_ref().is_none_or(|(b, _)| b != s));
                    let _ = self.db.lock().unwrap().execute("UPDATE bg_jobs SET step_checked = ?2 WHERE id = ?1", rusqlite::params![j.id, now]);
                    // fermo da troppo sullo stesso passo: un giro all'agente che l'ha lanciato, una volta (vedi `stuck_prompt`)
                    if let Some((said, at)) = before.as_ref().filter(|b| !fresh && step.is_some() && j.meta.owner && now - b.1 >= STUCK_MS) {
                        // senza quota il giro non può partire (`ask_with`): niente riga di registro a ogni tick, si ripropone dopo il blocco
                        if !has_note(&self.db, j.id, "appeso") && crate::quota::active(&self.db, crate::quota::path_of(j.meta.walled), self.now()).is_none() {
                            note(&self.db, "bg_appeso", &format!("lavoro:{} {}", j.id, j.label));
                            self.ask(j.clone(), "appeso", stuck_prompt(j, said, &since(*at, now)));
                        }
                    }
                    if let Some(last_notice) = last_notice.filter(|_| !fresh) {
                        // fermo: la riga si dirada 60, 120, 240 minuti (vedi `stale_gap`)
                        let first_said = before.as_ref().map(|(_, at)| (at - j.started) / 60_000);
                        if elapsed < last_notice + stale_gap(&notes_of(&self.db, j.id), first_said) {
                            continue;
                        }
                    }
                    // una stima detta dall'agente nel passo nuovo («circa 20 min») diventa quella del lavoro: è la più fresca, anche
                    // sopra quella data al via o letta in un passo di prima
                    let mut work = work_of(&self.db, j);
                    work.eta = step.as_deref().filter(|_| fresh).and_then(|s| learn_eta(&self.db, j, &work, s, now)).or(work.eta);
                    let text = progress_text(&work, &Step { now: step.as_deref(), before: before.as_ref(), log_at }, now);
                    pending.push(Pending { job: j.clone(), mark: mark.clone(), skipped: skipped.clone(), work, text, media, fresh });
                    // la cadenza conta dall'ultima riga partita: un 90 detto la mattina alle 8 fa partire la prossima alle 9
                    if elapsed >= MARKS[MARKS.len() - 1] {
                        add_note(&self.db, j.id, &elapsed.to_string());
                    }
                    // una riga che ripete un passo già detto allarga l'intervallo della prossima
                    if last_notice.is_some() && !fresh {
                        add_note(&self.db, j.id, &format!("r{elapsed}"));
                    }
                    // un passo nuovo si ricorda con l'ora in cui è stato detto; uno uguale tiene l'ora di prima
                    if let Some(s) = step.filter(|s| before.as_ref().is_none_or(|(b, _)| b != s)) {
                        let _ = self.db.lock().unwrap().execute("UPDATE bg_jobs SET last_step = ?2, last_step_at = ?3 WHERE id = ?1", rusqlite::params![j.id, s, now]);
                    }
                }
                Some(Due::Quiet { mark }) => add_note(&self.db, j.id, &mark),
                Some(Due::Ask { mark, prompt }) => {
                    // l'agente sta ancora rispondendo al risveglio del guasto: il giro in più aspetta la fine della risposta
                    if matches!(prompt, Prompt::Failure) && self.wake_in_flight(j, now).await {
                        continue;
                    }
                    self.ask_with(j.clone(), &mark, prompt);
                }
                None => {}
            }
        }
        self.flush_progress(pending, now);
    }

    /// The ⏳ lines of one round, one message per chat (18/12: three sub-jobs of the same thread gave three lines in a few
    /// minutes). Jobs of the same work make one line under the work's name that names them; two works of the same chat are
    /// two lines of one message. A work told less than `WORK_QUIET_MS` ago stays quiet: a sibling that reaches its 15 minutes
    /// right after the work's line adds nothing. The latest image or video an agent produced since goes as the attachment,
    /// once per chat. Every job's marks are noted either way, so nothing is said twice.
    fn flush_progress(&self, pending: Vec<Pending>, now: i64) {
        let mut chats: Vec<Vec<Pending>> = Vec::new();
        for p in pending {
            match chats.iter_mut().find(|g| g[0].job.channel == p.job.channel && g[0].job.chat == p.job.chat && g[0].job.thread == p.job.thread) {
                Some(g) => g.push(p),
                None => chats.push(vec![p]),
            }
        }
        for group in chats {
            let mut works: Vec<Vec<&Pending>> = Vec::new();
            for p in &group {
                match works.iter_mut().find(|w| w[0].work.started == p.work.started && w[0].work.label == p.work.label) {
                    Some(w) => w.push(p),
                    None => works.push(vec![p]),
                }
            }
            let mut lines: Vec<String> = Vec::new();
            let mut media: Option<String> = None;
            let mut said: Vec<&Pending> = Vec::new();
            for w in works {
                if w[0].work.said_at.is_some_and(|t| now - t < WORK_QUIET_MS) {
                    continue;
                }
                let main: &Pending = w.iter().copied().find(|p| p.fresh).unwrap_or(w[0]);
                // the other jobs of the work due now, by name: the line is under the work's name already
                let mut names: Vec<&str> = Vec::new();
                for p in &w {
                    if p.job.label != p.work.label && !names.contains(&p.job.label.as_str()) {
                        names.push(&p.job.label);
                    }
                }
                let line = if w.len() > 1 && !names.is_empty() {
                    let lead = if main.text.ends_with('.') { " Al lavoro anche: " } else { ". Al lavoro anche: " };
                    let room = LINE_CHARS.saturating_sub(main.text.chars().count() + lead.chars().count());
                    format!("{}{lead}{}", main.text, fit(&names.join(", "), room.max(20)))
                } else {
                    main.text.clone()
                };
                lines.push(line);
                if media.is_none() {
                    media = w.iter().filter_map(|p| p.media.clone()).find(|m| !self.media_sent(&main.job, m));
                }
                said.push(main);
            }
            let first = group.iter().find(|p| said.iter().any(|s| s.work.started == p.work.started && s.work.label == p.work.label));
            if let Some(f) = first {
                let j = &f.job;
                self.outbox.enqueue_once(Message { channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), text: &lines.join("\n"), origin: &format!("bg:{}:{}", j.id, f.mark), media: media.as_deref() });
                for s in &said {
                    remember_said(&self.db, &s.job, &s.work, now);
                }
            }
            for p in &group {
                add_note(&self.db, p.job.id, &p.mark);
                for m in &p.skipped {
                    add_note(&self.db, p.job.id, m);
                }
                if p.job.notified == 1 {
                    set_notified(&self.db, p.job.id);
                }
            }
        }
    }

    /// The file already went to this chat (an earlier ⏳ line or the agent's own message): it is not attached again.
    fn media_sent(&self, j: &Job, path: &str) -> bool {
        self.db
            .lock()
            .unwrap()
            .query_row("SELECT 1 FROM outbox WHERE channel = ?1 AND chat = ?2 AND media = ?3 LIMIT 1", rusqlite::params![j.channel, j.chat, path], |_| Ok(()))
            .is_ok()
    }

    /// Un agente vivo per Topics che non dà segni di vita da `STALE_STEP_MS`: il 19/11 i lavori 853, 866, 920 e 922 erano
    /// «in corso» da 8 a 30 ore, con un avviso ogni quattro ore e nessun esito, perché si chiudeva solo quando Topics lo
    /// diceva finito. Torna vero se l'ha chiuso (`close_stale`).
    ///
    /// Il segno di vita è l'ora dell'ultimo messaggio della sua chat (o un suo comando in corso: `Probe::agent_last_activity`),
    /// non la frase di live-work. Fino al 24/11 si decideva dalla frase (`preview`), e un orchestratore vivo da giorni ripete
    /// la stessa («ok / ok ma 2 no») o non ne ha una leggibile: 5 chiusure su 6 dal 23/11 erano agenti con turni nelle due ore
    /// prima e dopo, e con la frase vuota l'agente non si controllava mai. «Fermato con stop_agent» nella frase dice un turno
    /// interrotto, non l'agente fermato (il lavoro 1279 ha fatto 74 turni dopo): a dire «fermato» resta Topics, con lo stato
    /// di live-work (`apply`). Un passo nuovo detto in chat (`last_step_at`) conta anch'esso come vita.
    ///
    /// La chat si rilegge solo quando anche l'ultima attività letta (`activity_at`) ha più di due ore: un agente che scrive
    /// ogni mezz'ora costa una lettura ogni due ore, non una ogni 30 secondi. Attività illeggibile = non si sa: non si chiude.
    async fn stale(&self, probe: &Arc<dyn Probe>, j: &mut Job, now: i64) -> bool {
        let known = self
            .db
            .lock()
            .unwrap()
            .query_row("SELECT MAX(started, COALESCE(last_step_at, 0), COALESCE(activity_at, 0)) FROM bg_jobs WHERE id = ?1", [j.id], |r| r.get::<_, i64>(0))
            .unwrap_or(j.started);
        if now - known < STALE_STEP_MS {
            return false;
        }
        let (p, agent) = (Arc::clone(probe), j.reference.clone());
        let Ok(Ok(last)) = tokio::task::spawn_blocking(move || p.agent_last_activity(&agent)).await else { return false };
        let last = last.unwrap_or(0).max(known);
        let _ = self.db.lock().unwrap().execute("UPDATE bg_jobs SET activity_at = ?2 WHERE id = ?1", rusqlite::params![j.id, last]);
        if now - last < STALE_STEP_MS {
            return false;
        }
        close_stale(&self.db, j, now);
        true
    }

    /// Un agente chiuso perché fermo (nota `STALE`) o fermato (nota «fermato») che dopo la chiusura ha dato un segno di vita
    /// (un messaggio nella sua chat, un comando in corso) non era fermo: torna in corso, senza note di chiusura, con l'attività
    /// letta come ultimo segno. Si guarda per `CAP_MS` dalla chiusura, al più ogni cinque minuti per lavoro
    /// (`step_checked`, che dopo la chiusura non usa nessuno). Il lavoro 1279, chiuso per «fermato con stop_agent», ha poi fatto
    /// 74 turni senza che nessuno lo seguisse.
    async fn stale_back(&self, probe: &Arc<dyn Probe>, now: i64) {
        let jobs = jobs_where(
            &self.db,
            &format!("kind = 'agent' AND state IN ('ended', 'closed') AND id IN (SELECT job_id FROM bg_notes WHERE mark IN ('{STALE}', 'fermato'))"),
        );
        for j in jobs {
            let Some(ended) = j.ended.filter(|e| now - e < CAP_MS) else { continue };
            if step_checked(&self.db, j.id).is_some_and(|c| c > ended && now - c < BACK_EVERY_MS) {
                continue;
            }
            let _ = self.db.lock().unwrap().execute("UPDATE bg_jobs SET step_checked = ?2 WHERE id = ?1", rusqlite::params![j.id, now]);
            let (p, agent) = (Arc::clone(probe), j.reference.clone());
            let Ok(Ok(Some(last))) = tokio::task::spawn_blocking(move || p.agent_last_activity(&agent)).await else { continue };
            if last <= ended + BACK_GRACE_MS {
                continue;
            }
            let c = self.db.lock().unwrap();
            let n = c
                .execute(
                    "UPDATE bg_jobs SET state = 'running', ended = NULL, exit_code = NULL, notified = 0, activity_at = ?2 WHERE id = ?1 AND state IN ('ended', 'closed')",
                    rusqlite::params![j.id, last],
                )
                .unwrap_or(0);
            if n == 1 {
                let _ = c.execute("DELETE FROM bg_notes WHERE job_id = ?1 AND mark IN (?2, 'fermato', 'gone')", rusqlite::params![j.id, STALE]);
                drop(c);
                note(&self.db, "bg_vivo_dopo_fermo", &format!("lavoro:{} {}", j.id, j.label));
            }
        }
    }

    /// Il pid che Topics ha detto di un comando si conserva: se poi il comando sparisce dall'elenco, serve a sapere se il
    /// processo c'è ancora.
    fn keep_pids(&self, jobs: &[Job], lost: &[Job], pids: &HashMap<i64, u32>) {
        for j in jobs.iter().chain(lost) {
            if let Some(p) = pids.get(&j.id).filter(|p| j.pid != Some(i64::from(**p))) {
                let _ = self.db.lock().unwrap().execute("UPDATE bg_jobs SET pid = ?2 WHERE id = ?1", rusqlite::params![j.id, i64::from(*p)]);
            }
        }
    }

    /// Una riga in coda e poi la nota: un crash in mezzo non dà né un buco né un doppione (la riga si accoda una volta per origine).
    fn say(&self, j: &Job, mark: &str, text: &str, skipped: &[String]) {
        self.outbox.enqueue_once(Message { channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), text, origin: &format!("bg:{}:{mark}", j.id), media: None });
        add_note(&self.db, j.id, mark);
        for m in skipped {
            add_note(&self.db, j.id, m);
        }
        if j.notified == 1 {
            set_notified(&self.db, j.id);
        }
    }

    /// La risposta al giro di un lavoro appeso scritta come testo: parte nella chat del lavoro con un'origine del giro
    /// (`enqueue_once`: ripreso dopo un riavvio, il giro non la manda due volte). `false` se il filtro d'uscita la ferma.
    fn hand_stuck_answer(&self, j: &Job, round: i64, mark: &str, answer: &str) -> bool {
        let text = match crate::policy::decide(answer) {
            crate::policy::Verdict::Pass(t) | crate::policy::Verdict::Change(t) => t,
            crate::policy::Verdict::Cancel(_) => return false,
        };
        if text.trim().is_empty() {
            return false;
        }
        self.outbox.enqueue_once(Message { channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), text: &text, origin: &format!("bg:{}:{mark}:{round}", j.id), media: None });
        note(&self.db, "giro_appeso_in_chat", &format!("lavoro:{} turno:{}", j.id, j.turn_id));
        true
    }

    /// Il giro in più parte in un task suo: dura minuti e non deve fermare gli altri lavori. Si segna prima di partire,
    /// così un tick che arriva nel frattempo non lo ripete; un crash perde il giro, mai il turno.
    /// `false` = il giro non è partito (quota ferma): chi lo chiede non deve darlo per fatto.
    pub(crate) fn ask(self: &Arc<Self>, j: Job, mark: &str, text: String) -> bool {
        self.ask_with(j, mark, Prompt::Text(text))
    }

    pub(crate) fn ask_with(self: &Arc<Self>, j: Job, mark: &str, prompt: Prompt) -> bool {
        // Claude senza quota (19/11, stop sulla riserva): il giro fallirebbe in silenzio e la nota lo darebbe per fatto. Senza
        // nota il tick lo ripropone, e riparte da solo al primo giro dopo la fine del blocco
        if crate::quota::active(&self.db, crate::quota::path_of(j.meta.walled), self.now()).is_some() {
            return false;
        }
        let (failure, text) = match prompt {
            Prompt::Text(t) => (false, Some(t)),
            Prompt::Failure => (true, None),
        };
        // la nota, il «detto» e la riga del giro in una transazione: prima la nota si scriveva da sola, e un SIGKILL fra le
        // due lasciava il giro segnato fatto e mai partito (09/11, revisione)
        let round = {
            let c = self.db.lock().unwrap();
            let tx = c.unchecked_transaction().ok();
            let _ = c.execute("INSERT OR IGNORE INTO bg_notes (job_id, mark) VALUES (?1, ?2)", (j.id, mark));
            let _ = c.execute("UPDATE bg_jobs SET notified = 2 WHERE id = ?1", [j.id]);
            let _ = c.execute("INSERT INTO bg_rounds (job_id, mark, failure, text, created) VALUES (?1, ?2, ?3, ?4, ?5)", rusqlite::params![j.id, mark, failure, text, crate::store::now_ms()]);
            let id = c.last_insert_rowid();
            if let Some(tx) = tx {
                let _ = tx.commit();
            }
            id
        };
        self.run_round(Round { id: round, job: j, failure, text, before: None, started: None });
        true
    }

    /// I giri in più che un riavvio ha lasciato a metà ripartono, con lo stesso testo: su Topics la chiave del giro è la
    /// stessa e il turno già fatto non si rifà, nel muro ci si riaggancia al giro staccato (engine.rs).
    pub fn resume_rounds(self: &Arc<Self>) -> usize {
        let rows: Vec<(i64, i64, bool, Option<String>, Option<i64>, Option<i64>)> = {
            let c = self.db.lock().unwrap();
            // un giro fermo da ore (un binario di prima in servizio nel frattempo) non riparte: l'esito di un lavoro detto
            // giorni dopo è peggio del silenzio, e la nota lo lascia vedere (09/11, revisione)
            let cut = crate::store::now_ms() - crate::turn::AFTER_MAX_MS;
            let stale: Vec<i64> = c.prepare("SELECT job_id FROM bg_rounds WHERE created < ?1").and_then(|mut q| q.query_map([cut], |r| r.get(0)).map(|m| m.flatten().collect())).unwrap_or_default();
            if !stale.is_empty() {
                let _ = c.execute("DELETE FROM bg_rounds WHERE created < ?1", [cut]);
            }
            drop(c);
            for job in stale {
                note(&self.db, "bg_giro_scaduto", &format!("lavoro:{job}"));
            }
            let c = self.db.lock().unwrap();
            let Ok(mut q) = c.prepare("SELECT id, job_id, failure, text, before_id, started FROM bg_rounds ORDER BY id") else { return 0 };
            q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))).map(|m| m.filter_map(Result::ok).collect()).unwrap_or_default()
        };
        let mut n = 0;
        for (id, job, failure, text, before, started) in rows {
            match jobs_where(&self.db, &format!("id = {job}")).pop() {
                Some(j) => {
                    note(&self.db, "bg_giro_ripreso", &format!("lavoro:{job}"));
                    self.run_round(Round { id, job: j, failure, text, before, started });
                    n += 1;
                }
                None => {
                    let _ = self.db.lock().unwrap().execute("DELETE FROM bg_rounds WHERE id = ?1", [id]);
                }
            }
        }
        n
    }

    fn run_round(self: &Arc<Self>, round: Round) {
        let me = Arc::clone(self);
        self.spawn_counted(async move {
            let Round { id: round, job: j, failure, text, before, started } = round;
            // a ritorno indietro già deciso (`staccati`) il giro resta scritto e non parte: il binario di prima lo perderebbe
            crate::detach_run::wait_hold_all(&crate::home_dir().join("runs")).await;
            // un giro alla volta per turno: i `jc s` partono sotto il numero del turno, e con due giri insieme (il guasto di un
            // lavoro, l'esito di un altro) non si saprebbe di quale è ciò che è partito
            let lane = Arc::clone(me.rounds.lock().unwrap().entry(j.turn_id).or_default());
            let _lane = lane.lock().await;
            // la finestra della risposta alla sveglia serve a sapere cosa l'agente ha già detto del guasto
            let mut window = None;
            if failure {
                // prima si registra ciò che l'agente ha già lanciato rispondendo alla sveglia, poi si decide il testo
                window = me.register_wake_launches(&j).await;
            }
            // il testo del giro del guasto si decide una volta: ripreso dopo un riavvio è lo stesso, e Topics lo riconosce
            let text = match text {
                Some(t) => t,
                None => failure_prompt(&me.db, &j),
            };
            let before = before.unwrap_or_else(|| me.db.lock().unwrap().query_row("SELECT COALESCE(MAX(id), 0) FROM outbox", [], |r| r.get(0)).unwrap_or(0));
            let started = started.unwrap_or_else(crate::store::now_ms);
            let _ = me.db.lock().unwrap().execute("UPDATE bg_rounds SET text = ?2, before_id = ?3, started = ?4 WHERE id = ?1", rusqlite::params![round, text, before, started]);
            let answer = me.ask_job(&j, &text).await;
            // fallito per la quota (il blocco l'ha aperto `follow_up`): il giro non è stato fatto, si toglie la nota e la riga
            // perché il tick lo riproponga dopo la fine del blocco, e niente ripiego «ospite senza risposta»
            if let Some(e) = answer.as_ref().err().filter(|e| crate::quota::is_quota_error(e)) {
                {
                    let c = me.db.lock().unwrap();
                    // Il giro ha già mandato qualcosa in chat prima di morire: è stato fatto, e rifatto l'esito arriverebbe due
                    // volte. La sua nota resta, così il tick non lo ripropone. Lo stato si legge dalla riga, non dalla copia del
                    // lavoro: ripreso dopo un riavvio il giro lo trova già chiuso
                    let sent = c
                        .query_row("SELECT COUNT(*) FROM outbox WHERE origin = ?1 AND id > ?2", (format!("invio:{}", j.turn_id), before), |r| r.get::<_, i64>(0))
                        .unwrap_or(0)
                        > 0;
                    // Topics promette di riprendere da sé questo turno appena il limite si libera («Riprende da solo»): lo
                    // rimanda lui, con la sua chiave. Rifatto anche da qui con una chiave nuova, il padre avrebbe due volte
                    // l'ordine di mandare l'esito (verifica della cura, 22/11): resta com'era prima, il tick lo ripropone con
                    // la stessa chiave e Topics risponde 409
                    let promised = crate::wake::promises_resume(e);
                    if !sent {
                        let stale_round = c.query_row("SELECT mark FROM bg_rounds WHERE id = ?1", [round], |r| r.get::<_, String>(0)).is_ok_and(|m| m == STALE_ROUND);
                        let _ = c.execute("DELETE FROM bg_notes WHERE job_id = ?1 AND mark = (SELECT mark FROM bg_rounds WHERE id = ?2)", (j.id, round));
                        // il giro sul lavoro fermo non è stato fatto: il lavoro, chiuso al momento di chiederlo, torna da consegnare
                        // (il tick lo ripropone a blocco finito) e non conta come ripreso
                        if stale_round {
                            let _ = c.execute("UPDATE bg_jobs SET state = 'ended' WHERE id = ?1 AND state = 'closed'", [j.id]);
                            let _ = c.execute("DELETE FROM bg_stale_asked WHERE topic_id = ?1 AND ref = ?2", (&j.topic_id, &j.reference));
                        }
                    }
                    if !sent && !promised {
                        // il giro rifatto deve essere un messaggio nuovo per Topics (`round_tag`): con la chiave di prima Topics
                        // risponde 409 e il turno rilegge la risposta morta sulla quota, che riapre il blocco a ogni giro (22/11)
                        let _ = c.execute(
                            "INSERT OR IGNORE INTO bg_notes (job_id, mark) SELECT ?1, 'giro_quota:' || (COUNT(*) + 1) FROM bg_notes WHERE job_id = ?1 AND mark LIKE 'giro_quota:%'",
                            [j.id],
                        );
                        // l'esito che il padre non ha letto (`hand_over_orphan`) torna da consegnare: chiuso, il tick non lo
                        // riproponeva più e la conversazione restava ferma anche a quota tornata (22/11)
                        if c.execute("DELETE FROM bg_notes WHERE job_id = ?1 AND mark IN ('esito_orfano', 'esito_incompleto', 'esito_forse_detto')", [j.id]).unwrap_or(0) > 0 {
                            let _ = c.execute(
                                "UPDATE bg_jobs SET state = CASE WHEN EXISTS (SELECT 1 FROM bg_notes WHERE job_id = ?1 AND mark = 'fallito') THEN 'failed' ELSE 'ended' END
                                 WHERE id = ?1 AND state = 'closed'",
                                [j.id],
                            );
                        }
                    }
                    let _ = c.execute("DELETE FROM bg_rounds WHERE id = ?1", [round]);
                }
                note(&me.db, "bg_giro_quota", &format!("lavoro:{}", j.id));
                return;
            }
            // ciò che l'agente ha rilanciato in questo giro va seguito come ogni altro lavoro: senza, il suo esito non
            // arriverebbe a chi l'aveva chiesto. Se è il rilancio di un guasto lo dice con `retry_of`
            let probe = me.probe.lock().unwrap().clone();
            if let Some(probe) = probe.filter(|_| !j.topic_id.is_empty()) {
                me.chain(&probe, &j.topic_id, started, crate::store::now_ms() + 10_000, &j).await;
            }
            // conta solo ciò che l'agente ha mandato da questo giro in poi
            let sent = me.db.lock().unwrap()
                .query_row("SELECT COUNT(*) FROM outbox WHERE origin = ?1 AND id > ?2", (format!("invio:{}", j.turn_id), before), |r| r.get::<_, i64>(0))
                .unwrap_or(0) > 0;
            let mark = round_mark(&me.db, round);
            // the round on a lost job ends with the code's own line, chosen from what happened (decision of 21/12)
            let lost_round = j.state == "lost" && mark.as_deref() == Some("lost");
            if lost_round {
                me.tell_lost(&j, lost_outcome(&me.db, &j, answer.as_deref().ok()));
            }
            // su un guasto di un lavoro del proprietario NO_REPLY non è una scelta: è un buco, e la salute lo conta
            let owner_failure = j.meta.owner && j.state == "failed";
            let silent = lost_round || (!owner_failure && answer.as_ref().is_ok_and(|a| matches!(crate::policy::decide(a), crate::policy::Verdict::Cancel(_))));
            let appeso = mark.as_deref() == Some("appeso");
            let fermo = mark.as_deref() == Some(STALE_ROUND);
            let stuck = appeso || fermo;
            // la stima data rispondendo al lavoro appeso («circa 2-3 ore») diventa quella del lavoro: è la più fresca
            if let (true, Ok(a)) = (appeso, &answer) {
                learn_eta(&me.db, &j, &work_of(&me.db, &j), a, me.now());
            }
            // il giro del lavoro appeso chiede «di' qui a che punto è e quanto manca», e la risposta scritta come testo, senza
            // `jc s`, restava nel registro: il 22/11 alle 20:15 «circa 2-3 ore… ti mando qui il link» non è mai arrivato, e alle
            // 23:56 il proprietario chiedeva «quanto manca?» (16 giri appesi su 18 dal 15/11). Ora parte nella chat del lavoro, una
            // volta per giro, e passa dalla consegna come ogni messaggio: lì si registra anche la promessa. Non nei gruppi a
            // invio esplicito, dove il testo del sistema non entra
            // lo stesso per il giro sull'esito orfano di un agente che non ha scritto niente (fermato dal padre, morto senza
            // testo): il ripiego direbbe solo «⏸️ non ho l'esito», mentre il padre sa perché e l'ha scritto. 27/11 19:52, thread
            // AboutPharma: «Il giro lento sulle riviste l'ho fermato io. Le rifà l'agente su Opus» restava nel registro, e ad
            // il proprietario arrivava «non so se il lavoro è stato fatto». Con un esito dell'agente resta la riga col suo esito
            // (casi del 16-17/11: lì il testo del padre era «ok, letto»)
            // Un guasto del servizio scritto come testo («API Error: 529 …») non è la parola del padre: lì resta il ripiego.
            // Un invio d'altri nella stessa chat durante il giro non conta (`agent_wrote_since` non sa di chi è: un cron, un
            // ospite, un lavoro fratello), quindi non zittisce niente: lo dice la revisione del 27/11
            let blank_orphan = mark.as_deref() == Some("esito") && crate::wake::speaks_for(&j) && has_note(&me.db, j.id, "esito_orfano") && !has_note(&me.db, j.id, "esito_orfano_detto") && {
                let told: Option<String> = me.db.lock().unwrap().query_row("SELECT result FROM bg_jobs WHERE id = ?1", [j.id], |r| r.get::<_, Option<String>>(0)).ok().flatten();
                told.is_none_or(|t| t.trim().is_empty())
            } && answer.as_ref().is_ok_and(|a| !crate::engine::service_failure(a));
            let handed = (stuck || blank_orphan) && !sent && !silent && !j.meta.explicit_send_only && answer.as_ref().is_ok_and(|a| me.hand_stuck_answer(&j, round, mark.as_deref().unwrap_or("appeso"), a));
            if handed && blank_orphan {
                add_note(&me.db, j.id, "esito_orfano_detto");
            }
            // il giro sul lavoro fermo non ha portato niente in chat: la chat non resta muta, ma la riga non dice «finito»
            // (il lavoro non è finito: era fermo) e non finge una ripresa che non c'è stata
            if fermo && !(sent || handed) && crate::wake::speaks_for(&j) {
                let text = crate::wake::stale_pause_line(&me.db, &j);
                me.outbox.enqueue_once(Message { channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), text: &text, origin: &format!("bg:{}:fermo", j.id), media: None });
            }
            // niente è partito e l'agente non ha scelto il silenzio: chi ha scritto non sa niente, e la salute lo conta
            let what = if sent || silent || handed { "testo_finale_privato" } else { "ospite_senza_risposta" };
            note(&me.db, what, &format!("lavoro:{} turno:{}", j.id, j.turn_id));
            // il proprietario non resta senza una parola: se nessuno gli ha detto del guasto, lo dice il codice. Copre solo un
            // invio di questo giro, non quello della risposta alla sveglia di un lavoro fratello arrivato mentre il giro aspettava
            if owner_failure && !(sent && me.round_sent(&j, before).await) && !told_failure(&me.db, &j, window) && !has_note(&me.db, j.id, "guasto_detto") {
                add_note(&me.db, j.id, "guasto_detto");
                me.failure_fallback(&j).await;
            }
            // l'esito di un agente che il padre non ha letto non si perde se il giro non dice niente (`orphan_fallback`). Non
            // dove il padre ha già mandato qualcosa nella risposta tagliata e, saputolo, ha scelto il silenzio: era l'esito
            if !(sent && me.round_sent(&j, before).await) && !(silent && has_note(&me.db, j.id, "esito_forse_detto")) {
                me.orphan_fallback(&j);
            }
            let _ = me.db.lock().unwrap().execute("DELETE FROM bg_rounds WHERE id = ?1", [round]);
        });
    }
}

/// Un giro in più com'è scritto in `bg_rounds`.
struct Round {
    id: i64,
    job: Job,
    failure: bool,
    text: Option<String>,
    before: Option<i64>,
    started: Option<i64>,
}


/// Dopo il guasto, in quella chat, è arrivato qualcosa di questo lavoro: un `jc s` mandato rispondendo al suo risveglio
/// (`window`, vedi `wake::wrote_about`) o una riga del tick. Il `jc s` del giro del guasto lo conta il chiamante (`sent`: i
/// giri dello stesso turno non si sovrappongono). Un `jc s` del turno che ha lanciato il lavoro non conta: può parlare d'altro.
pub(crate) fn told_failure(db: &Db, j: &Job, window: Option<(i64, i64)>) -> bool {
    let after = j.ended.unwrap_or(0);
    crate::wake::wrote_about(db, j, after, window)
        || db
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM outbox WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '') AND created >= ?4
                 AND status <> 'revocato' AND origin LIKE ?5",
                rusqlite::params![j.channel, j.chat, j.thread, after, format!("bg:{}:%", j.id)],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            > 0
}

/// Le ultime righe utili di ciò che un comando ha stampato: tre, senza vuoti né caratteri di controllo, accorciate.
fn output_tail(output: &str) -> String {
    let lines: Vec<String> = output.lines().map(readable).filter(|l| !l.is_empty()).collect();
    let from = lines.len().saturating_sub(3);
    lines[from..].iter().map(|l| mask_secrets(&l.chars().take(120).collect::<String>())).collect::<Vec<_>>().join(" / ")
}

/// Una riga di output com'è leggibile in chat: senza sequenze ANSI (colori, cursore, titoli), solo l'ultimo pezzo dopo un
/// ritorno carrello (le barre di avanzamento ridisegnano la riga), senza caratteri di controllo.
fn readable(line: &str) -> String {
    let mut out = String::new();
    let mut it = line.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            match it.next() {
                // CSI: fino alla lettera finale
                Some('[') => {
                    for c in it.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC: fino a BEL o ESC \
                Some(']') => {
                    while let Some(c) = it.next() {
                        if c == '\u{7}' || (c == '\u{1b}' && it.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if c == '\r' {
            // ciò che viene dopo ridisegna la riga; un ritorno carrello in coda non la cancella
            if it.peek().is_some() {
                out.clear();
            }
        } else if !c.is_control() {
            out.push(c);
        }
    }
    out.trim().to_string()
}

/// Una parola che ha la forma di una credenziale: un prefisso noto (chiavi Anthropic/OpenAI, GitHub, Slack, AWS, Google) o
/// una stringa lunga di lettere e cifre. Un id lungo (uuid, hash) cade qui anche lui: in chat non serve.
fn looks_like_secret(w: &str) -> bool {
    let t = w.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-');
    const PREFIXES: [&str; 8] = ["sk-", "ghp_", "gho_", "github_pat_", "xoxb-", "xoxp-", "AKIA", "AIza"];
    if PREFIXES.iter().any(|p| t.starts_with(p) && t.len() >= p.len() + 12) {
        return true;
    }
    t.len() >= 32
        && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && t.chars().any(|c| c.is_ascii_digit())
        && t.chars().any(|c| c.is_ascii_alphabetic())
}

/// Le forme di un segreto dentro una riga, con ciò che resta visibile (`$1`) e il valore che diventa «[…]».
static SECRET_FORMS: std::sync::LazyLock<Vec<regex::Regex>> = std::sync::LazyLock::new(|| {
    [
        // `password: x`, `API_KEY=x`, `{"token": "x"}`, `?access_token=x`, `Authorization: Bearer x`: il nome resta, il valore no
        r#"(?i)([\w.-]*?(?:password|passwd|pwd|token|secret|apikey|api[_-]key|access[_-]key|private[_-]key|authorization|credentials?|(?:\b|[_-])key)["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?)[^\s"'&,;}]+"#,
        // `--password x`, `--token x`
        r"(?i)(--?[\w-]*(?:password|passwd|pwd|token|secret|api[_-]?key)\s+)[^\s-][^\s]*",
        // `Bearer x` da solo
        r"(?i)(\b(?:bearer|basic)\s+)[\w.~+/=-]{8,}",
        // la password dentro un indirizzo: `postgres://admin:x@host`
        r"(?i)(\b[a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s@/]+(@)",
        // un JWT: tre pezzi in base64 separati da punti
        r"()\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*",
    ]
    .iter()
    .map(|p| regex::Regex::new(p).unwrap())
    .collect()
});

/// L'output di un lavoro va in chat, e la chat può essere un gruppo: ciò che ha la forma di un segreto diventa «[…]». Il
/// valore dopo un nome di credenziale (`token=…`, `password: …`, `Bearer …`, `--token …`, `user:…@` in un indirizzo, un
/// JWT) si nasconde lasciando il nome; una parola che è una credenziale riconoscibile si nasconde tutta.
pub(crate) fn mask_secrets(s: &str) -> String {
    const HIDE: &str = "[…]";
    let mut out = s.to_string();
    for (i, re) in SECRET_FORMS.iter().enumerate() {
        // l'indirizzo tiene anche la chiocciola dopo la password
        let with = if i == 3 { format!("${{1}}{HIDE}${{2}}") } else { format!("${{1}}{HIDE}") };
        out = re.replace_all(&out, with.as_str()).into_owned();
    }
    out.split(' ').map(|w| if looks_like_secret(w) { HIDE } else { w }).collect::<Vec<_>>().join(" ")
}

/// The exit code of a step like `fine exit=5` (what a wrapper prints when the command is over), if it is one.
fn exit_of_step(step: &str) -> Option<i64> {
    let rest = step.trim().strip_prefix("fine exit=")?;
    let end = rest.char_indices().find(|(i, c)| !(c.is_ascii_digit() || (*i == 0 && *c == '-'))).map_or(rest.len(), |(i, _)| i);
    rest[..end].parse().ok()
}

/// The latest result of an agent job (`bg_jobs.result`, written when it hands progress to its parent).
fn result_text(db: &Db, id: i64) -> Option<String> {
    db.lock().unwrap().query_row("SELECT result FROM bg_jobs WHERE id = ?1", [id], |r| r.get::<_, Option<String>>(0)).ok().flatten()
}

/// The step of an agent job from its latest result: the first line, cleaned like any outcome. Used only when live-work
/// shows no step.
fn result_step(text: &str) -> Option<String> {
    let line = text.lines().map(|l| l.trim().trim_start_matches(['⏳', '\u{fe0f}', ' '])).find(|l| l.chars().any(char::is_alphanumeric))?;
    if exit_of_step(line).is_some() {
        return Some(line.to_string());
    }
    shorten(&crate::wake::outcome_text(line)?)
}

/// L'ultimo passo vero di un lavoro, da ciò che ha stampato: la riga «⏳ …» più in basso, sennò l'ultima riga con delle
/// lettere. Vale la posizione, non l'ora scritta nel diario: Topics segue il file per offset e aggiunge in coda ciò che
/// arriva, quindi più in basso = più nuovo. Il 08/11 la regola «vince la riga con l'ora più recente» sceglieva «23:05
/// Revisione visiva» sopra «Cancelli ancora in corso…», scritta dopo e senza ora, e la chat avrebbe detto per ore «nessun
/// passo nuovo dalle 23:05» mentre il lavoro andava avanti. Ripulita, senza segreti, breve. Vuoto se non c'è niente.
pub fn last_step(output: &str) -> Option<String> {
    let lines: Vec<String> = output.lines().map(readable).filter(|l| l.chars().any(char::is_alphanumeric)).collect();
    // a closing `fine exit=N` line wins over any earlier hourglass: the command is over
    let closing = lines.last().filter(|l| exit_of_step(l).is_some());
    let pick = closing.or_else(|| lines.iter().rev().find(|l| l.starts_with('⏳'))).or(lines.last())?;
    let body = strip_bold(pick.trim_start_matches(['⏳', '\u{fe0f}', ' '])).replace('`', "");
    shorten(&mask_secrets(body.trim()))
}

/// Il passo più lungo che si tiene in memoria: la riga in chat lo accorcia ancora (`fit`).
const STEP_CHARS: usize = 160;
/// Una riga di avanzamento sta sotto i 250 caratteri della regola dei canali.
const LINE_CHARS: usize = 240;

/// Un passo com'è leggibile in una riga: almeno una lettera o cifra, al massimo `STEP_CHARS` caratteri.
fn shorten(s: &str) -> Option<String> {
    if !s.chars().any(char::is_alphanumeric) {
        return None;
    }
    Some(fit(s, STEP_CHARS))
}

/// Un testo in `max` caratteri: se è più lungo si taglia all'ultima parola intera e finisce con «…» (il 08/11 una riga del
/// lavoro 53 finiva con «…poi cat…», a metà parola). Una parola sola più lunga di tutto si taglia dove capita.
pub(crate) fn fit(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let room: String = s.chars().take(max.saturating_sub(1)).collect();
    let cut = match room.rfind(' ') {
        Some(i) if i > 0 => &room[..i],
        _ => room.as_str(),
    };
    format!("{}…", cut.trim_end_matches([' ', ',', ';', ':', '.', '-', '(']))
}

/// L'ora con cui comincia un passo del diario, «21:21 Fase B…» → «21:21».
fn step_clock(step: &str) -> Option<&str> {
    let (h, rest) = step.split_once(':')?;
    let m = rest.get(..2)?;
    let ok = (1..=2).contains(&h.len()) && h.chars().all(|c| c.is_ascii_digit()) && m.chars().all(|c| c.is_ascii_digit()) && rest[2..].starts_with(' ');
    ok.then(|| &step[..h.len() + 3])
}

/// Gli strumenti con cui live-work dice cosa fa un agente («Bash: npm test», «glob: src/**/*.rs»): non sono un passo da
/// raccontare in chat. I primi sono quelli di Claude Code, gli altri i nativi di Topics (`server/providers/native/tools.ts`:
/// read_file, write_file, edit_file, bash, grep, glob, todo_write, web_fetch, skill) e le forme corte che si usano per
/// nominarli. Oltre a questi vale come strumento solo un nome che comincia con `mcp__` («mcp__topics__run_command»): una
/// sigla o un nome con la maiuscola seguiti da «: » («CI: verde su main», «iOS: build verde») sono un passo vero.
const TOOLS: &[&str] = &[
    // Claude Code
    "Bash", "BashOutput", "KillShell", "Read", "Edit", "MultiEdit", "Write", "Grep", "Glob", "LS", "Task", "TaskOutput", "TaskStop", "Agent", "WebFetch",
    "WebSearch", "TodoWrite", "NotebookEdit", "Skill", "Monitor", "Workflow", "ToolSearch", "AskUserQuestion", "ExitPlanMode", "EnterPlanMode",
    "SendMessage", "EnterWorktree", "ExitWorktree", "CronCreate", "CronDelete", "CronList", "ListMcpResourcesTool", "ReadMcpResourceTool", "LSP",
    // nativi di Topics e forme corte
    "bash", "grep", "glob", "skill", "read", "edit", "write", "read_file", "write_file", "edit_file", "todo_write", "web_fetch",
];

/// Un nome di strumento: una parola sola di lettere, cifre e «_», nell'elenco o con il prefisso `mcp__`.
fn is_tool_name(w: &str) -> bool {
    !w.is_empty()
        && w.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && (TOOLS.contains(&w) || w.starts_with("mcp__"))
}

/// Il grassetto di markdown (`**riepilogo**`) senza i suoi asterischi. Si tolgono solo le coppie che racchiudono una parola o
/// più, aperte dopo uno spazio o l'inizio e chiuse prima di uno spazio, una punteggiatura o la fine, che cominciano con una
/// lettera o una cifra e non finiscono con «/»: i due asterischi di un glob (`src/**/*.rs`, `**/dist/**`) non sono grassetto
/// e il testo di un passo non si altera.
fn strip_bold(s: &str) -> String {
    static BOLD: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(^|[\s(\[])\*\*([\p{L}\p{N}](?:[^*]*[^*\s/])?)\*\*($|[\s)\].,;:!?])").unwrap());
    let mut out = s.to_string();
    // una coppia vicina all'altra («**a** **b**») condivide lo spazio in mezzo: la seconda si toglie al giro dopo
    for _ in 0..4 {
        let next = BOLD.replace_all(&out, "${1}${2}${3}").into_owned();
        if next == out {
            break;
        }
        out = next;
    }
    out
}

/// Il passo di un agente da ciò che live-work dice di lui (`preview`, con il suo `runtime`). Per un agente CLI la riga è
/// sempre lo strumento che sta usando (`toolLine` in live-work.ts), mai un passo; per uno nativo è lo strumento o l'ultima
/// riga del suo ultimo messaggio, presa dall'inizio e tagliata a 199 caratteri, con i blocchi di testo incollati senza
/// spazio («…sicurezza.Build verde…»). Uno strumento non è un passo; del testo vale l'ultima frase intera.
pub fn agent_step(preview: &str, runtime: &str) -> Option<String> {
    if runtime == "cli" {
        return None;
    }
    let p = readable(preview);
    let head = p.split_once(": ").map_or(p.as_str(), |(h, _)| h);
    if is_tool_name(head) {
        return None;
    }
    // le frasi: un punto (o ! ?) seguito da una maiuscola, con o senza spazio
    let mut sentences: Vec<String> = vec![String::new()];
    let chars: Vec<char> = p.chars().collect();
    for (i, c) in chars.iter().enumerate() {
        sentences.last_mut().unwrap().push(*c);
        let next = chars[i + 1..].iter().find(|n| **n != ' ');
        if matches!(c, '.' | '!' | '?') && next.is_some_and(|n| n.is_uppercase()) {
            sentences.push(String::new());
        }
    }
    let mut sentences: Vec<String> = sentences.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    if sentences.len() > 1 && sentences.last().is_some_and(|s| s.ends_with('…')) {
        sentences.pop();
    }
    // le righe di servizio del resoconto non sono un passo: «Non chiuderla: aspetta…» è stato l'«Ultimo passo» di ogni riga
    // di Zeno fase 1 per 10 ore (22/11), «È chiaro?» quello di Acme. Vale l'ultima frase che dice qualcosa
    sentences.retain(|s| !is_service_sentence(s));
    shorten(&mask_secrets(&strip_bold(sentences.last()?).replace('`', "")))
}

/// Una frase di chiusura del resoconto (AGENTS.md: «puoi chiuderla» / «non chiuderla: <cosa aspetta>», «È chiaro?»).
fn is_service_sentence(s: &str) -> bool {
    let s = strip_bold(s).trim_start_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
    ["non chiuderla", "puoi chiuderla", "è chiaro"].iter().any(|k| s.starts_with(k))
}

/// Una durata in parole: «45 min» fino a due ore, poi «2 h 30 min», «5 h».
fn duration(min: i64) -> String {
    match (min / 60, min % 60) {
        _ if min < 120 => format!("{min} min"),
        (h, 0) => format!("{h} h"),
        (h, m) => format!("{h} h {m} min"),
    }
}

/// L'ora locale del dispositivo di un istante, «21:25».
fn clock(ms: i64) -> String {
    clock_label(ms)
}

/// Come `clock`, visibile al test dei fusi.
pub(crate) fn clock_label(ms: i64) -> String {
    crate::fuso::Zone::Device.format_ms(ms, "%H:%M")
}

/// «dalle 21:25», «da ieri alle 21:25» o «dal 07/11 alle 21:25»: dopo la notte «dalle 20:41» sembrerebbe di oggi.
fn since(ms: i64, now: i64) -> String {
    let day = |t: i64| chrono::DateTime::from_timestamp_millis(t).map(|d| crate::fuso::Zone::Device.date(d));
    match (day(ms), day(now)) {
        (Some(a), Some(b)) if a == b => format!("dalle {}", clock(ms)),
        (Some(a), Some(b)) if a.succ_opt() == Some(b) => format!("da ieri alle {}", clock(ms)),
        (Some(a), _) => format!("dal {} alle {}", a.format("%d/%m"), clock(ms)),
        _ => String::new(),
    }
}

/// Un lavoro che resta su un passo già detto per almeno questo tempo è appeso, non lento: chi l'ha lanciato deve guardarlo.
/// 11/11: un sottoagente della CI di topics-app fermo 22 ore su «ok / ok ma 2 no», una domanda che nessuno gli portava,
/// mentre la chat riceveva solo «è ancora in corso».
pub const STUCK_MS: i64 = 90 * 60_000;

/// Il passo fermo chiede qualcosa a una persona: una domanda, una scelta da approvare.
pub fn asks_someone(step: &str) -> bool {
    let s = step.to_lowercase();
    s.trim_end().ends_with('?') || ["ok / ok ma", "da decidere", "consigliat", "aspetto il tuo", "aspetto la tua", "mi confermi", "dimmi tu", "serve il tuo"].iter().any(|k| s.contains(k))
}

/// Il giro per l'agente che ha lanciato un lavoro appeso. NO_REPLY non è una risposta: o lo sblocca, o lo ferma e lo dice.
/// Chiede `jc s` come gli altri giri: il testo del giro non è un messaggio (`follow_up`), e se l'agente risponde lo stesso
/// col testo lo porta in chat `hand_stuck_answer`.
pub fn stuck_prompt(j: &Job, step: &str, since: &str) -> String {
    let what = if asks_someone(step) {
        format!(
            "Il suo ultimo passo è una domanda che resta senza risposta: «{step}». Un sottoagente non può farsi rispondere dal proprietario. \
             Se è una scelta tecnica, decidila tu e mandagli la risposta (send_message all'agente), poi di' qui con `jc s` in una riga cosa hai deciso. \
             Se è del proprietario (spesa, pubblico, persone vere, irreversibile, login), chiedigliela qui con `jc s` in una riga, con la consigliata per prima."
        )
    } else {
        format!(
            "Il suo ultimo passo è «{step}». Guardalo (list_agents o l'output del comando). Se è bloccato o gira a vuoto, fermalo e di' qui \
             con `jc s` in una riga cosa è successo e cosa fai adesso; se va davvero avanti, di' qui con `jc s` a che punto è e \
             quanto manca, con una stima («circa 20 min», «2-3 ore»)."
        )
    };
    format!("(lavoro appeso) «{}» non fa un passo nuovo {since}. {what} NO_REPLY qui non è ammesso.", j.label)
}

/// Un agente chiuso perché fermo (`close_stale`) è già stato ripreso una volta per catena? Tre segni: è un rilancio (`attempt`),
/// la catena ha già un rilancio (`relaunch_of`, un `spawn_agent` con `retry_of`), oppure questo stesso agente ha già avuto un
/// giro di ripresa (`bg_stale_asked`: un `send_to_agent` rimette lo stesso agente in registro con la riga nuova e le note
/// azzerate, e senza questo segno ogni fermo darebbe un altro rilancio per sempre).
pub(crate) fn stale_relaunched(db: &Db, j: &Job) -> bool {
    j.attempt >= 2 || relaunch_of(db, j).is_some() || db.lock().unwrap().query_row("SELECT 1 FROM bg_stale_asked WHERE topic_id = ?1 AND ref = ?2", (&j.topic_id, &j.reference), |_| Ok(())).is_ok()
}

pub(crate) fn set_stale_asked(db: &Db, j: &Job) {
    let _ = db.lock().unwrap().execute("INSERT INTO bg_stale_asked (topic_id, ref, at) VALUES (?1, ?2, ?3)", rusqlite::params![j.topic_id, j.reference, crate::store::now_ms()]);
}

/// Il giro per l'agente che ha lanciato un lavoro chiuso perché fermo da `hours` ore sullo stesso passo. Prima la chiusura
/// diceva «✅ … lo chiudo» sopra un lavoro non finito e nessuno lo riprendeva (23/11, lavori 1177 e 1259, fermi da 9 ore).
/// Una sola ripresa per catena (`stale_relaunched`): la seconda volta si dice cosa è successo, senza rilanciare. Niente
/// NO_REPLY: chi ha chiesto il lavoro aspetta una parola.
pub fn stale_prompt(db: &Db, j: &Job, step: &str, hours: i64) -> String {
    let head = format!("(lavoro fermo) «{}» non fa un passo nuovo da {hours} ore, ultimo passo «{step}».", j.label);
    if stale_relaunched(db, j) {
        return format!(
            "{head} È già stato ripreso una volta: NON rilanciarlo di nuovo. Di' in chat con `jc s` in una riga cosa è successo e a che punto è; \
             se è finito, manda l'esito; se aspetta una decisione di una persona, chiedila in chat. NO_REPLY qui non è ammesso."
        );
    }
    format!(
        "{head} Se il lavoro non è finito riprendilo ora: send_to_agent a quell'agente (agent_id={r}, lo riprende da dove era) o, se non risponde, \
         spawn_agent passando `retry_of={r}` (è ciò che lega il rilancio a questo lavoro); una volta sola, e dillo in chat con `jc s` in una riga. \
         Se è finito, manda l'esito con `jc s`. Se aspetta una decisione di una persona, chiedila in chat con `jc s`. NO_REPLY qui non è ammesso.",
        r = j.reference
    )
}

/// Un log fermo da almeno questo tempo si dice: il passo che si legge non è di adesso.
const STALE_LOG_MS: i64 = 15 * 60_000;
/// Da quanto sullo stesso passo la riga di avanzamento dice «fermo» invece di «è ancora in corso» (`progress_text`).
const FROZEN_MS: i64 = 3 * 3_600_000;

/// Quanto manca, nella riga di avanzamento: la domanda che il proprietario faceva dopo ogni «⏳ … è ancora in corso» (22/11: 11
/// domande di stato su 24 nei thread arrivavano dopo una di queste righe, 8 entro un'ora). The estimate counts from the
/// start of the work (`Work::eta`); without one the line says so. An estimate that moved the end later by at least
/// `REVISED_MIN` is told as revised, with the figure the chat saw last (18/12: «manca circa 25 min» and then «manca circa
/// 45 min» with no word). Once the line has said the work is past its estimate it does not say it again every hour
/// (`told_over`): what follows is why, the step or the block.
fn eta_part(w: &Work, elapsed: i64) -> String {
    match w.eta {
        _ if told_over(w, elapsed) => String::new(),
        Some(e) if e > elapsed => {
            let left = duration(e - elapsed);
            match (w.said_eta, w.said_left.filter(|l| *l > 0)) {
                (Some(p), Some(was)) if e >= p + REVISED_MIN => format!(", stima rivista: manca circa {left}, era {}", duration(was)),
                (Some(p), None) if e >= p + REVISED_MIN => format!(", stima rivista: manca circa {left}"),
                _ => format!(", manca circa {left}"),
            }
        }
        Some(e) => format!(", oltre la stima di {}", duration(e)),
        None => ", stima non data".into(),
    }
}

/// How much later the end must move for the line to call the estimate revised.
const REVISED_MIN: i64 = 5;

/// The work is past its estimate and the last line already said so, with the same estimate.
fn told_over(w: &Work, elapsed: i64) -> bool {
    w.eta.is_some_and(|e| e <= elapsed) && w.said_eta == w.eta && w.said_left.is_some_and(|l| l <= 0)
}

/// Una stima di quanto manca scritta in italiano («circa 2-3 ore», «mancano 20 min», «ancora un'ora»), in minuti; di un
/// intervallo, come di più stime nello stesso testo («circa 10 min, poi… circa 2 ore»), vale la più lunga. Solo subito dopo una parola che guarda avanti e mai con «fa» dopo: «l'ultimo commit è di
/// 14 minuti fa» e «è ancora in corso, 2 h» non sono stime.
pub fn eta_from_text(text: &str) -> Option<i64> {
    static ETA: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)\b(?:circa|manca(?:no)?|ancora|tra|fra|entro|stima|servono|ci\s+vogliono|ci\s+vorranno|altri|altre)\b(?:\s*[:,]?\s*(?:circa|altri|altre|ancora|tipo))*\s*[:,]?\s*(?:(\d+)(?:\s*(?:-|–|o)\s*(\d+))?\s*(minuti|minuto|min|ore|ora|h)\b|(un['’]?\s?ora|un\s+paio\s+d['’]ore|mezz['’]?\s?ora))",
        )
        .unwrap()
    });
    ETA.captures_iter(text).filter_map(|c| {
        let rest = text[c.get(0)?.end()..].trim_start();
        if rest.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("fa")) && !rest[2..].starts_with(char::is_alphabetic) {
            return None;
        }
        let min = match (c.get(1), c.get(4)) {
            (Some(n), _) => {
                let n = c.get(2).unwrap_or(n).as_str().parse::<i64>().ok()?.max(n.as_str().parse().ok()?);
                if c.get(3)?.as_str().to_lowercase().starts_with("min") { n } else { n * 60 }
            }
            (None, Some(w)) => match w.as_str().to_lowercase() {
                w if w.starts_with("mezz") => 30,
                w if w.contains("paio") => 120,
                _ => 60,
            },
            _ => return None,
        };
        (1..=10_000).contains(&min).then_some(min)
    })
    .max()
}

/// The estimate `text` gives of the sender's own work, in minutes: a time counts only in a sentence that speaks of the
/// work or opens on the estimate itself. «la riunione è tra 10 minuti» is not one.
pub fn work_estimate(text: &str) -> Option<i64> {
    static WORK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)^\W*(?:circa|stima|ancora|manca(?:no)?|servono|altri|altre)\b|\b(?:lavoro|lavorando|ci\s+vogliono|ci\s+vorr(?:à|anno)|ci\s+metto|ci\s+metterò|mi\s+serv(?:e|ono)|mi\s+ci\s+vogliono|stima|finisco|finirò|pronto|pronta)\b",
        )
        .unwrap()
    });
    text.split(['.', '!', '?', ';', '\n']).filter(|s| WORK.is_match(s)).filter_map(eta_from_text).max()
}

/// A message that only says to wait: an estimate, a delivery time, a work announced or a holding phrase. It does not
/// answer a question. In doubt it is one: the cost is one more round, the other error loses the question.
pub fn is_wait_notice(text: &str) -> bool {
    static HOLD: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)\b(?:ci\s+lavoro|ci\s+sto\s+(?:lavorando|guardando)|sto\s+(?:guardando|controllando|verificando|lavorando)|un\s+(?:attimo|momento)|preso\s+in\s+carico|appena\s+(?:finisco|ho\s+finito)|ti\s+(?:rispondo|scrivo|dico|aggiorno)\s+(?:dopo|appena|tra|fra|poi))\b|(?:^|[.!?\n]\s*)(?:ora\s+|adesso\s+)?(?:guardo|controllo|verifico)(?:\s+(?:subito|ora|adesso))?\s*(?:[.!…,:]|$)",
        )
        .unwrap()
    });
    eta_from_text(text).is_some()
        || crate::promises::delivery_time(text, crate::store::now_ms()).is_some()
        || crate::launch::announces_work(text)
        || HOLD.is_match(text)
}

/// Una stima letta in un testo dell'agente diventa quella del lavoro, contata dal via del lavoro (`Work::started`): l'ultima
/// detta vale più di quella data al via, che invecchia con il lavoro. It is the work's: every running job of it takes it,
/// or a sibling's next line would go back to the older one.
fn learn_eta(db: &Db, j: &Job, w: &Work, text: &str, now: i64) -> Option<i64> {
    // a delivery time told to the person stands: the duration of one step does not replace it
    if crate::launch::delivery_due(db, &j.channel, &j.chat, j.thread.as_deref(), w.started).is_some() {
        return None;
    }
    let eta = (now - w.started).max(0) / 60_000 + eta_from_text(text)?;
    let _ = db.lock().unwrap().execute(
        &format!("UPDATE bg_jobs SET eta_min = ?5 WHERE id = ?6 OR ({SAME_WORK} AND state = 'running')"),
        rusqlite::params![j.channel, j.chat, j.thread, w.started, eta, j.id],
    );
    Some(eta)
}

/// The jobs of one work: same chat, same work start (`?1`-`?4`: channel, chat, thread, start).
const SAME_WORK: &str = "channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = COALESCE(?3, '') AND COALESCE(work_started, started) = ?4";

/// A work told less than this ago gets no other ⏳ line from a sibling job (`flush_progress`).
const WORK_QUIET_MS: i64 = 15 * 60_000;

/// The work a job belongs to, as the person sees it (`bg::register_in_chain`): when it started, its name, its estimate in
/// minutes from that start, and what the last ⏳ line of the work told the chat.
#[derive(Debug, Clone, Default)]
pub(crate) struct Work {
    pub started: i64,
    pub label: String,
    pub eta: Option<i64>,
    pub said_eta: Option<i64>,
    pub said_left: Option<i64>,
    pub said_at: Option<i64>,
}

pub(crate) fn work_of(db: &Db, j: &Job) -> Work {
    let row = db.lock().unwrap().query_row(
        "SELECT COALESCE(work_started, started), work_label, COALESCE(eta_min, eta_inherited), said_eta, said_left, said_at FROM bg_jobs WHERE id = ?1",
        [j.id],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    );
    match row {
        Ok((started, label, mut eta, said_eta, said_left, said_at)) => {
            // 19/12, Practice Flows: a job that joined the work 8 h after its sibling ended carried no estimate of its own, and
            // eleven ⏳ lines said «stima non data» on a work the chat had been given «manca circa 5 min» for. The work's
            // estimate lives on any sibling of the same work: the latest one given counts.
            if eta.is_none() {
                eta = db
                    .lock()
                    .unwrap()
                    .query_row(
                        &format!(
                            "SELECT COALESCE(eta_min, eta_inherited) FROM bg_jobs
                             WHERE {SAME_WORK} AND COALESCE(eta_min, eta_inherited) IS NOT NULL ORDER BY id DESC LIMIT 1"
                        ),
                        rusqlite::params![j.channel, j.chat, j.thread, started],
                        |r| r.get(0),
                    )
                    .ok();
            }
            // the last delivery time told in the conversation is the estimate, over any duration given before
            if let Some(due) = crate::launch::delivery_due(db, &j.channel, &j.chat, j.thread.as_deref(), started) {
                eta = Some((due - started).max(0) / 60_000);
            }
            let label = label.map(|l| l.trim().to_string()).filter(|l| !is_weak_label(l)).unwrap_or_else(|| j.label.clone());
            Work { started, label, eta, said_eta, said_left, said_at }
        }
        Err(_) => Work { started: j.started, label: j.label.clone(), eta: j.eta_min, ..Work::default() },
    }
}

/// What the ⏳ line just told the chat about a work, on every running job of it (a sibling's next line reads it).
fn remember_said(db: &Db, j: &Job, w: &Work, now: i64) {
    let elapsed = (now - w.started).max(0) / 60_000;
    let _ = db.lock().unwrap().execute(
        &format!("UPDATE bg_jobs SET said_eta = ?5, said_left = ?6, said_at = ?7 WHERE id = ?8 OR ({SAME_WORK} AND state = 'running')"),
        rusqlite::params![j.channel, j.chat, j.thread, w.started, w.eta, w.eta.map(|e| e - elapsed), now, j.id],
    );
}

/// A ⏳ line waiting for the end of the round (`TurnQueue::flush_progress`).
struct Pending {
    job: Job,
    mark: String,
    skipped: Vec<String>,
    work: Work,
    text: String,
    media: Option<String>,
    /// The step is new since the last line.
    fresh: bool,
}

/// A quota or a limit that stops a job, from a step that reports one: «quota Claude finita, riparte il 23/12 alle 05:00»
/// (local time). 17/12: «Ultimo passo: ⚠️ API 429: usage window exhausted, resets at 2026-12-23T04:00:00.000Z» told
/// nobody that the work was stopped for days. `None` if the step is not such an error or its reset is already past.
pub fn blocker(step: &str, now: i64) -> Option<String> {
    static QUOTA: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b429\b|usage\s+(?:window|limit)|rate[\s_-]?limit|quota\s+(?:exceeded|exhausted)|earliest\s+reset").unwrap()
    });
    static ISO: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?").unwrap());
    static CLOCK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)reset\D{0,12}(\d{1,2}:\d{2})\b").unwrap());
    if !QUOTA.is_match(step) {
        return None;
    }
    let low = step.to_lowercase();
    let who = if ["codex", "openai", "chatgpt"].iter().any(|k| low.contains(k)) { "Codex" } else { "Claude" };
    let when = if let Some(c) = ISO.captures(step) {
        let zone = c.get(3).map_or("Z", |z| z.as_str());
        let at = chrono::DateTime::parse_from_rfc3339(&format!("{}T{}:00{zone}", &c[1], &c[2])).ok()?.timestamp_millis();
        if at <= now {
            return None;
        }
        format!(", riparte {}", at_local(at, now))
    } else if let Some(c) = CLOCK.captures(step) {
        format!(", riparte alle {}", &c[1])
    } else {
        String::new()
    };
    Some(format!("quota {who} finita{when}"))
}

/// «alle 05:00» today, «domani alle 05:00», otherwise «il 23/12 alle 05:00», in the device's time.
fn at_local(ms: i64, now: i64) -> String {
    let day = |t: i64| chrono::DateTime::from_timestamp_millis(t).map(|d| crate::fuso::Zone::Device.date(d));
    match (day(ms), day(now)) {
        (Some(a), Some(b)) if a == b => format!("alle {}", clock(ms)),
        (Some(a), Some(b)) if b.succ_opt() == Some(a) => format!("domani alle {}", clock(ms)),
        (Some(a), _) => format!("il {} alle {}", a.format("%d/%m"), clock(ms)),
        _ => String::new(),
    }
}

/// A step as a person reads it, or `None` when nothing in it is about the work. 17-18/12, Consorzio thread, every one of
/// these went out as «Ultimo passo»: a raw API error with an ISO timestamp, the CPU of other apps on the Mac, a
/// `MEDIA:/Users/…png` path, «_(fermato prima di finire il turno: fermato con stop_agent)_». An error that stops the work
/// (`blocker`) is kept as read: the line tells it as «fermo: …» and, while it lasts, a later step without news keeps
/// saying it. What goes: notes of the system wrapped in `_(…)_`, the load of the machine, JSON or log fragments, local paths
/// and media file names, ISO timestamps, tool names (`stop_agent`, `mcp__…`).
pub fn human_step(step: &str, now: i64) -> Option<String> {
    static NOISE: std::sync::LazyLock<Vec<regex::Regex>> = std::sync::LazyLock::new(|| {
        [
            r"^_?\(.*\)_?$",
            r"(?i)\b\d+\s*%\s*(?:di\s+)?(?:cpu|ram|memoria)\b|\b(?:cpu|ram)\b[^.]{0,60}\d+\s*%",
            r#"\{"|"\}|":\s*""#,
            r"(?i)^(?:⚠️\s*)?api\s+(?:error\s+)?\d{3}\b|retried\s+\d+\s+times",
            r"(?i)fermato prima di finire il turno",
        ]
        .iter()
        .map(|p| regex::Regex::new(p).unwrap())
        .collect()
    });
    static STRIP: std::sync::LazyLock<Vec<regex::Regex>> = std::sync::LazyLock::new(|| {
        [
            r"MEDIA:\s*\S+",
            r"(?:~|/(?:Users|home|tmp|var|private|opt|Volumes))/\S*",
            r"(?i)\S*\.(?:png|jpe?g|webp|gif|webm|mp4|mov)\b",
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?",
            r"(?i:\b(?:con|col|via|tramite|usando|with|using)\s+)?(?:\bmcp__\S+|\b(?:stop_agent|send_to_agent|spawn_agent|list_agents|run_command|send_message|open_browser_pane|read_file|write_file|edit_file|todo_write|web_fetch)\b)",
        ]
        .iter()
        .map(|p| regex::Regex::new(p).unwrap())
        .collect()
    });
    static TIDY: std::sync::LazyLock<[(regex::Regex, &str); 4]> = std::sync::LazyLock::new(|| {
        [
            (regex::Regex::new(r"\s+").unwrap(), " "),
            // a list left without its items: «… spazio: e .» → «… spazio.»
            (regex::Regex::new(r"(?i)(?:\s*[:,;]?\s+(?:e|ed|o|and|or))+\s*([.;,!?]|$)").unwrap(), "$1"),
            (regex::Regex::new(r"\s*[:,;(]\s*([.;,!?)]|$)").unwrap(), "$1"),
            (regex::Regex::new(r"\s+([.;,!?)])").unwrap(), "$1"),
        ]
    });
    if exit_of_step(step).is_some() || blocker(step, now).is_some() {
        return Some(step.to_string());
    }
    let s = step.trim().trim_start_matches(['⏳', '→', '\u{fe0f}', ' ', '*']);
    if NOISE.iter().any(|re| re.is_match(s.trim_matches('*').trim())) {
        return None;
    }
    let mut out = s.replace("()", "");
    for re in STRIP.iter() {
        out = re.replace_all(&out, "").into_owned();
    }
    for (re, with) in TIDY.iter() {
        out = re.replace_all(&out, *with).into_owned();
    }
    let out = out.trim().trim_start_matches([':', ',', ';', '-', ' ']).trim_end_matches([':', ',', ';', '-', '(', ' ']);
    shorten(out)
}

/// The latest image or video a step points at, as a file that exists: a `MEDIA:<path>` line or a path in the media folder
/// (`~/.topics/media/…`). The ⏳ line attaches it instead of writing the path (18/12: «Ultimo passo: MEDIA:/Users/…png»).
pub fn step_media(text: &str) -> Option<String> {
    static MEDIA: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)MEDIA:\s*(\S+)|((?:~|/)\S*/\.topics/media/\S+?\.(?:png|jpe?g|webp|gif|webm|mp4|mov))(?:[\s.,;:)»]|$)").unwrap()
    });
    MEDIA
        .captures_iter(text)
        .filter_map(|c| c.get(1).or(c.get(2)).map(|m| m.as_str().trim_matches(['`', '"', '\'', ')', ',', ';']).to_string()))
        .filter_map(|p| std::fs::canonicalize(crate::engine::exp(&p)).ok().filter(|a| a.is_file()))
        .map(|a| a.to_string_lossy().into_owned())
        .last()
}

/// Il segno con cui è nato un giro in più (`bg_rounds.mark`): «appeso» per il lavoro fermo sullo stesso passo.
fn round_mark(db: &Db, round: i64) -> Option<String> {
    db.lock().unwrap().query_row("SELECT mark FROM bg_rounds WHERE id = ?1", [round], |r| r.get(0)).ok()
}

/// Ciò che si sa dell'ultimo passo al momento di un avviso.
pub(crate) struct Step<'a> {
    /// Il passo letto ora, già filtrato per la chat.
    pub now: Option<&'a str>,
    /// Il passo già detto in chat e quando è stato detto la prima volta.
    pub before: Option<&'a (String, i64)>,
    /// L'ultima scrittura del file che Topics segue per il comando: l'ora vera del passo, non quella dell'avviso.
    pub log_at: Option<i64>,
}

/// La riga di avanzamento: «⏳ <lavoro>: in corso da <tempo>, <manca circa X | stima rivista | fermo: motivo>. <passo>», in
/// meno di 250 caratteri. The name and the time are the work's (`Work`), not the sub-job's: 18/12, three sub-jobs of the
/// same thread each said «15 min». Un passo uguale a quello già detto non si ripete: si dice da quando non ne arrivano di
/// nuovi. L'ora è quella del passo quando si conosce (il diario la scrive, o il file del log è fermo da allora), sennò
/// quella dell'avviso che l'aveva portato: il 08/11 la riga delle 8 portava un passo della mezzanotte come se fosse di adesso.
/// A block (`blocker`) replaces the estimate: what stops the work and until when is what the person needs. Past an
/// estimate already told, the line says what it is still doing instead of the same «oltre la stima di 40 min» every hour.
/// The head carries Italian words on purpose («in corso da»): the exit filter (`policy::decide`) cancels as English
/// narration a line without any, and an English step («Fetching the latest changes») made it vanish.
fn progress_text(w: &Work, step: &Step, now: i64) -> String {
    let elapsed = (now - w.started).max(0) / 60_000;
    let head = format!("⏳ {}: in corso da {}", w.label, duration(elapsed));
    // a block read now, or the one already told when nothing new came after it, while it lasts
    let blocked = match step.now {
        Some(s) => blocker(s, now),
        None => step.before.and_then(|(b, _)| blocker(b, now)),
    };
    if let Some(why) = blocked {
        return format!("{head}, fermo: {why}");
    }
    let eta = eta_part(w, elapsed);
    let over = told_over(w, elapsed);
    let stale = step.log_at.filter(|t| now - t >= STALE_LOG_MS);
    // fermo sullo stesso passo da ore: «in corso» dice che va, e non va (19/11: i lavori 909, 866, 853, «12 h; nessun
    // passo nuovo»). Il tempo si conta dall'ultima scrittura del log se la conosciamo, sennò dall'ora in cui il passo è stato detto
    if let (Some(s), Some((b, at))) = (step.now, step.before) {
        let since_ms = step.log_at.unwrap_or(if *at > 0 { *at } else { w.started });
        if s == b.as_str() && now - since_ms >= FROZEN_MS {
            let tail = match (stale, step_clock(s)) {
                (Some(l), _) => format!(" (il log è fermo {})", since(l, now)),
                (None, Some(t)) => format!(" (ultimo passo delle {t})"),
                (None, None) => String::new(),
            };
            return format!("⏳ {}: fermo sullo stesso passo da {}, in corso da {}{eta}{tail}", w.label, duration((now - since_ms) / 60_000), duration(elapsed));
        }
    }
    let head = if over { format!("{head}, oltre la stima") } else { format!("{head}{eta}") };
    let room = |lead: &str| LINE_CHARS.saturating_sub(head.chars().count() + lead.chars().count());
    match (step.now, step.before) {
        (Some(s), Some((b, at))) if s == b.as_str() => match (step_clock(s), stale) {
            (Some(t), _) => format!("{head}; nessun passo nuovo dalle {t}"),
            (None, Some(l)) => format!("{head}; nessun passo nuovo, il log è fermo {}", since(l, now)),
            (None, None) => format!("{head}; nessun passo nuovo {}", since(*at, now)),
        },
        (Some(s), _) => {
            let body = match step_clock(s) {
                Some(t) => format!("{} (alle {t})", s[t.len()..].trim_start()),
                None => s.to_string(),
            };
            let tail = stale.map(|l| format!(" (il log è fermo {})", since(l, now))).unwrap_or_default();
            let (lead, body) = if over { (", sta ancora facendo: ", body) } else { (". ", capitalized(&body)) };
            format!("{head}{lead}{}{tail}", fit(&body, room(&format!("{lead}{tail}"))))
        }
        (None, _) => head,
    }
}

/// The first letter upper case: a step follows a full stop in the line.
fn capitalized(s: &str) -> String {
    let mut c = s.chars();
    c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
}

/// L'ultimo passo già detto in chat di un lavoro, con l'ora in cui è stato detto la prima volta.
fn said_step(db: &Db, id: i64) -> Option<(String, i64)> {
    db.lock()
        .unwrap()
        .query_row("SELECT last_step, last_step_at FROM bg_jobs WHERE id = ?1 AND last_step IS NOT NULL", [id], |r| Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0))))
        .ok()
}

/// L'ultimo passo di un lavoro, letto da Topics solo quando un avviso può essere dovuto (al più uno all'ora): per un
/// comando ciò che ha stampato (Topics segue anche il file su cui il comando ha rediretto lo stdout, `follows`, e di quel
/// file conta l'ora dell'ultima scrittura), per un agente la sua riga di live-work (`preview`). Una lettura che fallisce
/// non ferma l'avviso: parte la riga coi minuti.
fn read_step(probe: &dyn Probe, j: &Job) -> (Option<String>, Option<i64>, Option<String>) {
    match j.kind.as_str() {
        "command" => match probe.script_log(&j.reference) {
            Ok((out, follows)) => {
                let at = follows.and_then(|f| std::fs::metadata(crate::engine::exp(&f)).ok()?.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .and_then(|d| i64::try_from(d.as_millis()).ok());
                // the media a command printed lately, not one from the start of a long log
                let lines: Vec<&str> = out.lines().collect();
                let media = step_media(&lines[lines.len().saturating_sub(40)..].join("\n"));
                (last_step(&out), at, media)
            }
            Err(_) => (None, None, None),
        },
        "agent" => {
            let preview = probe.live_work(&j.topic_id).ok().and_then(|live| {
                let row = live["rows"].as_array()?.iter().find(|r| r["kind"] == "agent" && r["id"].as_str() == Some(j.reference.as_str()))?.clone();
                Some((row["preview"].as_str()?.to_string(), row["runtime"].as_str().unwrap_or("").to_string()))
            });
            match preview {
                Some((p, runtime)) => (agent_step(&p, &runtime), None, step_media(&p)),
                None => (None, None, None),
            }
        }
        _ => (None, None, None),
    }
}

impl TurnQueue {
    /// L'agente ha taciuto su un guasto di un lavoro del proprietario: una riga fatta dal codice, con cosa è fallito, il
    /// codice e le ultime righe del log. Dove il testo del sistema non entra (un gruppo a invio esplicito, ci sono anche gli
    /// ospiti) i dettagli vanno nella chat principale del proprietario; senza, resta nel gruppo una riga senza etichetta.
    /// A lost job never ends in silence (card 15b4404f), and nobody types a word to restart it (decision of 21/12): its
    /// round writes the line (`run_round`), this is the rest. A loss whose round never ran is told after the grace period,
    /// from what its chain shows. Never at night outside the owner's private chat (`waits_for_day`), never while a quota block keeps the round from running.
    pub(crate) fn announce_lost(&self, now: i64) {
        for j in lost_unannounced(&self.db, now) {
            if j.waits_for_day(&self.db, now) || crate::quota::active(&self.db, crate::quota::path_of(j.meta.walled), now).is_some() {
                continue;
            }
            self.tell_lost(&j, lost_outcome(&self.db, &j, None));
        }
    }

    /// The one line about a lost job in the chat it came from (`lost_told`).
    fn tell_lost(&self, j: &Job, outcome: LostOutcome) {
        if has_note(&self.db, j.id, LOST_TOLD) {
            return;
        }
        add_note(&self.db, j.id, LOST_TOLD);
        note(&self.db, "bg_perso_detto", &format!("lavoro:{} {} {outcome:?}", j.id, j.label));
        let Some(text) = lost_notice(&self.db, j, outcome) else { return };
        self.outbox.enqueue_once(Message { channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), text: &text, origin: &format!("bg:{}:perso_detto", j.id), media: None });
    }

    async fn failure_fallback(self: &Arc<Self>, j: &Job) {
        let what = failure_text(j);
        let main = self.main_chat.lock().unwrap().clone();
        let (channel, chat, thread, detailed, place) = match (j.meta.explicit_send_only, main) {
            (false, _) => (j.channel.clone(), j.chat.clone(), j.thread.clone(), true, String::new()),
            (true, Some(m)) if !(m.channel == j.channel && m.chat == j.chat) => {
                let place = if j.meta.chat_title.is_empty() { String::new() } else { format!(" (gruppo «{}»)", j.meta.chat_title) };
                (m.channel, m.chat, m.thread, true, place)
            }
            (true, _) => (j.channel.clone(), j.chat.clone(), j.thread.clone(), false, String::new()),
        };
        let text = if detailed {
            let probe = self.probe.lock().unwrap().clone();
            let tail = match (probe, j.kind.as_str()) {
                (Some(p), "command") => {
                    let id = j.reference.clone();
                    tokio::task::spawn_blocking(move || p.script_output(&id)).await.ok().and_then(Result::ok).map(|o| output_tail(&o)).filter(|t| !t.is_empty())
                }
                _ => None,
            };
            let tail = tail.map(|t| format!(" Ultime righe: {t}")).unwrap_or_default();
            format!("❌ {}{place}: {what}. Nessuno ha scritto altro in chat.{tail}", j.label)
        } else {
            format!("❌ Un lavoro che avevi chiesto è {what}.")
        };
        self.outbox.enqueue(Message { channel: &channel, chat: &chat, thread: thread.as_deref(), text: &text, origin: &format!("bg:{}:guasto", j.id), media: None });
    }
}

#[cfg(test)]
mod weak_label_tests {
    use super::{is_weak_label, observe, Job, Meta, GENERIC_LABEL};
    use crate::launch::Probe;
    use serde_json::{json, Value};

    struct LateName;
    impl Probe for LateName {
        fn topic_for(&self, _conv: &str) -> Option<String> {
            None
        }
        fn scripts(&self) -> Result<Value, String> {
            Ok(json!([]))
        }
        fn live_work(&self, _topic: &str) -> Result<Value, String> {
            Ok(json!({ "rows": [{ "kind": "agent", "id": "sub-1", "name": "Editorial changes for the forum", "state": "running", "startedAt": 1_000 }] }))
        }
    }

    fn agent_job(label: &str) -> Job {
        Job {
            id: 7, turn_id: 1, key: "k".into(), channel: "discord".into(), chat: "c".into(), thread: None, chat_type: "group".into(),
            topic_id: "t1".into(), kind: "agent".into(), reference: "sub-1".into(), label: label.into(), eta_min: None, meta: Meta::default(),
            wakes: true, started: 1_000, state: "running".into(), exit_code: None, notified: 0, ended: None, registered: None, pid: None,
            root: 7, attempt: 1, wake_msg: None,
        }
    }

    #[test]
    fn observe_renames_a_job_registered_without_a_name_once_the_subagent_has_one() {
        let o = observe(&LateName, &[agent_job(GENERIC_LABEL)]);
        assert_eq!(o.labels.get(&7).map(String::as_str), Some("Editorial changes for the forum"));
        let o = observe(&LateName, &[agent_job("12)")]);
        assert_eq!(o.labels.get(&7).map(String::as_str), Some("Editorial changes for the forum"));
        let o = observe(&LateName, &[agent_job("Already named")]);
        assert!(o.labels.is_empty());
    }

    #[test]
    fn generic_and_letterless_labels_are_replaced_by_a_real_name() {
        assert!(is_weak_label("il lavoro lanciato"));
        assert!(is_weak_label("12)"));
        assert!(!is_weak_label("Editorial changes for the forum"));
    }
}

#[cfg(test)]
mod work_estimate_tests {
    use super::{work_of, Job, Meta};

    fn row(db: &crate::store::Db, id: i64, started: i64, eta: Option<i64>) {
        db.lock()
            .unwrap()
            .execute(
                "INSERT INTO bg_jobs (id, turn_id, key, channel, chat, thread, chat_type, topic_id, kind, ref, label, eta_min, meta, started, work_started, state)
                 VALUES (?1, ?1, 'k', 'discord', 'c', 't', 'group', 'tp', 'agent', ?2, 'Practice Flows', ?3, '{}', ?4, 1000, 'running')",
                rusqlite::params![id, format!("r{id}"), eta, started],
            )
            .unwrap();
    }

    /// 19/12, Practice Flows: job 3176 had said «manca circa 5 min» (86 min), job 3182 joined the same work hours later
    /// without an estimate and every line said «stima non data».
    #[test]
    fn a_job_joining_a_work_without_an_estimate_reads_the_one_a_sibling_gave() {
        let dir = std::env::temp_dir().join(format!("work-eta-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&dir);
        let db = crate::store::open(dir.to_str().unwrap()).unwrap();
        row(&db, 1, 1_000, Some(86));
        row(&db, 2, 30_000_000, None);
        let j = Job {
            id: 2, turn_id: 2, key: "k".into(), channel: "discord".into(), chat: "c".into(), thread: Some("t".into()), chat_type: "group".into(),
            topic_id: "tp".into(), kind: "agent".into(), reference: "r2".into(), label: "Practice Flows".into(), eta_min: None, meta: Meta::default(),
            wakes: true, started: 30_000_000, state: "running".into(), exit_code: None, notified: 0, ended: None, registered: None, pid: None,
            root: 2, attempt: 1, wake_msg: None,
        };
        assert_eq!(work_of(&db, &j).eta, Some(86));
        let _ = std::fs::remove_file(&dir);
    }
}
