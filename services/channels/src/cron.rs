use crate::outbox::{Message, Outbox};
use crate::store::{Db, note, now_ms};
use crate::turn::{Meta, Submit, TurnQueue};
use crate::fuso::Zone;
use chrono::{DateTime, NaiveDateTime, Utc};
use croner::Cron;
use croner::parser::{CronParser, Seconds};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinHandle;
pub use crate::runlog::{adoptable_runs, close_interrupted, close_open_runs, Deliver, is_night, is_night_in, run_end, run_end_in, run_end_skipped, run_output, run_skipped, run_start};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Schedule {
    Cron {
        expr: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tz: Option<String>,
    },
    Every {
        minutes: u64,
    },
    At {
        at: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Run {
    Command {
        argv: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "HashMap::is_empty")]
        env: HashMap<String, String>,
        #[serde(rename = "timeoutSeconds", skip_serializing_if = "Option::is_none")]
        timeout_seconds: Option<u64>,
        // il testo passato su stdin, come `payload.input` di OpenClaw: per molti job è il prompt
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input: Option<String>,
    },
    Agent {
        prompt: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Job {
    pub id: String,
    pub name: String,
    pub paused: bool,
    pub schedule: Schedule,
    pub run: Run,
    // None = nessun annuncio: il job lavora e basta
    pub deliver: Option<Deliver>,
    /// Which machine runs the job: `principale` (the main node) or `mac` (jobs tied to the desktop: backups,
    /// health checks, Reminders, Beeper, the work phone). Absent = `principale`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Why the job is bound to its host (written by the migration for every `mac` job), for people reading the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_reason: Option<String>,
}

pub use crate::host_role::{Decision, HostState, Role, RoleSource};

/// Only the jobs the given state runs, in file order (listing, manual runs). The scheduler decides per occurrence.
pub fn for_role(jobs: Vec<Job>, state: &HostState) -> Vec<Job> {
    jobs.into_iter().filter(|j| state.lists(j.host.as_deref())).collect()
}

/// Expands the home of THIS machine in a command field: `${HOME}` and `$HOME` anywhere (not when `$HOME` is the
/// start of a longer name like `$HOMEBREW`), `~` only as the whole value or a leading `~/`. The scheduler applies
/// it to every argv element, cwd, env value (PATH included) and stdin input, the same set the migration rewrites,
/// so jobs.json carries no machine's home and a command run without a shell still sees a real path.
pub fn expand_home(s: &str) -> String {
    let Some(home) = std::env::var_os("HOME").map(|h| h.to_string_lossy().into_owned()).filter(|h| !h.is_empty()) else { return s.to_string() };
    expand_home_with(s, &home)
}

pub fn expand_home_with(s: &str, home: &str) -> String {
    let s = match s.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
        _ => s.to_string(),
    };
    let s = s.replace("${HOME}", home);
    let mut out = String::with_capacity(s.len());
    let mut rest = s.as_str();
    while let Some(i) = rest.find("$HOME") {
        let after = &rest[i + 5..];
        out.push_str(&rest[..i]);
        if after.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
            out.push_str("$HOME");
        } else {
            out.push_str(home);
        }
        rest = after;
    }
    out.push_str(rest);
    out
}

/// Un job «ogni N minuti»: N minuti dopo l'ultimo giro; mai girato qui, al più fra 5 minuti.
pub fn every_wait(db: &Db, job: &str, minutes: u64, now: DateTime<Utc>) -> Duration {
    let period = minutes.max(1) as i64 * 60_000;
    let last: Option<i64> = db.lock().unwrap().query_row("SELECT max(start) FROM cron_runs WHERE job = ?1", [job], |r| r.get(0)).ok().flatten();
    let due = match last {
        Some(l) => l + period - now.timestamp_millis(),
        None => period.min(5 * 60_000),
    };
    Duration::from_millis(due.max(0) as u64)
}

/// Un giro saltato mentre il servizio era fermo, da fare subito: un promemoria a data scaduto da meno di un giorno
/// e mai partito, o l'ultimo orario di un job a orario (entro 6 ore) senza un giro dopo di lui. Un job a orario
/// mai girato non recupera niente: aggiunto alle 9, il brief delle 7:30 non deve partire subito.
pub fn missed(db: &Db, job: &str, s: &Schedule, now: DateTime<Utc>) -> bool {
    missed_occurrence(db, job, s, now, None).is_some()
}

/// L'occorrenza che `missed` recupera. Per un job a orario vale solo se il servizio era fermo quando è caduta
/// (`was_down`) e se non l'ha già servita un giro sotto un altro fuso (`served_before`): un cambio di fuso, per una
/// migrazione o per un viaggio, non è un giro perso. `booted` è quando è partito questo processo (ms): la sua riga
/// «avvio» arriva dopo che i giri sono partiti, quindi all'avvio il log non la ha ancora.
pub fn missed_occurrence(db: &Db, job: &str, s: &Schedule, now: DateTime<Utc>, booted: Option<i64>) -> Option<DateTime<Utc>> {
    let runs_since = |t: DateTime<Utc>| -> i64 {
        db.lock().unwrap().query_row("SELECT count(*) FROM cron_runs WHERE job = ?1 AND start >= ?2", (job, t.timestamp_millis() - 60_000), |r| r.get(0)).unwrap_or(1)
    };
    // Un'ora caduta prima del nostro primo avvio vero (non in ombra) l'ha già servita OpenClaw: recuperarla la
    // rifarebbe (03/11, il controllo timbrature cliente delle 22:30 del 02/11 rilanciato alle 16:11 del 03/11).
    let live_since: Option<i64> = db
        .lock()
        .unwrap()
        .query_row("SELECT min(t) FROM log WHERE what = 'avvio' AND detail NOT LIKE '%ombra true%'", [], |r| r.get(0))
        .ok()
        .flatten();
    let after_live = |t: DateTime<Utc>| live_since.is_some_and(|l| t.timestamp_millis() >= l);
    match s {
        Schedule::At { at } => {
            let at = DateTime::parse_from_rfc3339(at).map(|a| a.with_timezone(&Utc)).ok()?;
            (at <= now && now - at < chrono::Duration::hours(24) && after_live(at) && runs_since(at - chrono::Duration::days(365)) == 0).then_some(at)
        }
        Schedule::Cron { expr, tz } => {
            let cron = parse_cron(expr).ok()?;
            // «local» e nessun fuso = quello del dispositivo, riletto a ogni giro
            let tz = crate::fuso::zone(tz.as_deref())?;
            let mut t = now - chrono::Duration::hours(6);
            let mut last = None;
            for _ in 0..400 {
                match tz.next_cron(&cron, t) {
                    Ok(n) if n <= now => {
                        last = Some(n);
                        t = n;
                    }
                    _ => break,
                }
            }
            let ever: i64 = db.lock().unwrap().query_row("SELECT count(*) FROM cron_runs WHERE job = ?1", [job], |r| r.get(0)).unwrap_or(0);
            let l = last?;
            let served = last_served_in(&db.lock().unwrap(), job);
            (ever > 0 && after_live(l) && runs_since(l + chrono::Duration::seconds(60)) == 0 && was_down(db, l, now, booted) && !served_before(served, tz, &cron, l))
                .then_some(l)
        }
        Schedule::Every { .. } => None,
    }
}

/// Quanto dura la finestra di un `jobs.json` riscritto: i giri si ricreano in un attimo, e un'occorrenza caduta proprio
/// lì si perderebbe senza il recupero.
const RELOAD_GRACE_MS: i64 = 120_000;
/// Il processo nuovo scrive qualcosa prima del suo «avvio» (WhatsApp ripreso, giri adottati): il minuto prima dell'avvio
/// è suo, non del processo di prima.
const BOOT_MS: i64 = 60_000;

/// Se il servizio era fermo quando è caduta l'occorrenza `l`: fermo vuol dire fra l'ultimo segno di vita dei giri del
/// processo di prima e il primo avvio dopo `l` (questo processo, `booted`, o uno di prima letto dal log), più gli ultimi due
/// minuti (un `jobs.json` riscritto). Il 28/11, ricaricando i job passati dal fuso di Roma a quello del Mac, le 20:20
/// «locali» sembravano saltate a servizio acceso: otto job sono ripartiti alle 22:59 e al proprietario sono arrivati due
/// WhatsApp doppi.
fn was_down(db: &Db, l: DateTime<Utc>, now: DateTime<Utc>, booted: Option<i64>) -> bool {
    let (l, now) = (l.timestamp_millis(), now.timestamp_millis());
    if now - l <= RELOAD_GRACE_MS {
        return true;
    }
    let c = db.lock().unwrap();
    let real_start = "what = 'avvio' AND detail NOT LIKE '%ombra true%'";
    let logged: Option<i64> = c.query_row(&format!("SELECT min(t) FROM log WHERE {real_start} AND t >= ?1 AND t <= ?2"), (l, now), |r| r.get(0)).ok().flatten();
    let (start, own) = match (booted.filter(|b| (l..=now).contains(b)), logged) {
        (Some(b), Some(a)) if a < b => (a, false),
        (Some(b), _) => (b, true),
        (None, Some(a)) => (a, false),
        (None, None) => return false,
    };
    // l'ultimo segno di vita dei giri di prima: il loro «arresto», scritto prima di fermarli; senza (un processo caduto, o
    // un binario di prima del 29/11) la sua «fine» o l'ultima riga prima dell'avvio. Un avvio letto dal log conta dal suo
    // minuto prima: il processo nuovo scrive qualcosa (WhatsApp ripreso) prima della riga «avvio»
    let prev_start: i64 = c.query_row(&format!("SELECT max(t) FROM log WHERE {real_start} AND t < ?1"), [start], |r| r.get::<_, Option<i64>>(0)).ok().flatten().unwrap_or(0);
    let stopped: Option<i64> = c.query_row("SELECT max(t) FROM log WHERE what = 'arresto' AND t > ?1 AND t < ?2", (prev_start, start), |r| r.get(0)).ok().flatten();
    let alive = stopped.or_else(|| {
        let edge = if own { start } else { start - BOOT_MS };
        c.query_row("SELECT max(t) FROM log WHERE (what = 'fine' AND t < ?1) OR t < ?2", (start, edge), |r| r.get(0)).ok().flatten()
    });
    alive.is_none_or(|a| a < l)
}

/// Il formato dell'ora a muro di un'occorrenza servita (`cron_runs.slot`).
const SLOT_FMT: &str = "%Y-%m-%dT%H:%M:%S";

/// L'occorrenza che un giro a orario serve: l'istante e la sua ora a muro nel fuso di quel momento.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Served {
    pub due: DateTime<Utc>,
    pub wall: NaiveDateTime,
}

impl Served {
    pub fn at(zone: Zone, due: DateTime<Utc>) -> Self {
        Self { due, wall: zone.wall(due) }
    }
}

fn parse_cron(expr: &str) -> Result<Cron, String> {
    CronParser::builder().seconds(Seconds::Optional).build().parse(expr).map_err(|e| e.to_string())
}

/// L'ultima occorrenza servita da un giro a orario di `job`: quando il giro è partito davvero (un recupero o un risveglio
/// partono dopo l'orario) in ms, e l'ora a muro dell'occorrenza nel fuso di allora.
fn last_served_in(c: &rusqlite::Connection, job: &str) -> Option<(i64, NaiveDateTime)> {
    let (due, slot): (i64, String) = c
        .query_row("SELECT max(due, start), slot FROM cron_runs WHERE job = ?1 AND due IS NOT NULL AND slot IS NOT NULL ORDER BY id DESC LIMIT 1", [job], |r| Ok((r.get(0)?, r.get(1)?)))
        .ok()?;
    NaiveDateTime::parse_from_str(&slot, SLOT_FMT).ok().map(|w| (due, w))
}

/// Scrive sul giro `run` l'occorrenza che serve.
fn mark_served(db: &Db, run: i64, s: Served) {
    let _ = db.lock().unwrap().execute("UPDATE cron_runs SET due = ?2, slot = ?3 WHERE id = ?1", (run, s.due.timestamp_millis(), s.wall.format(SLOT_FMT).to_string()));
}

/// Se l'occorrenza `n` l'ha già servita l'ultimo giro, sotto un altro fuso. Dopo un viaggio verso ovest la stessa ora a
/// muro torna più tardi (le 20:20 di Roma sono le 19:20 UTC, quelle di Casablanca le 20:20). È servita se la sua ora a
/// muro non supera quella dell'ultimo giro e l'ultimo giro è più vicino di un periodo del cron: così un job ogni 15
/// minuti non tace per le ore del viaggio, e verso est (ore a muro più avanti) non si salta niente.
fn served_before(last: Option<(i64, NaiveDateTime)>, zone: Zone, cron: &Cron, n: DateTime<Utc>) -> bool {
    let Some((due, wall)) = last else { return false };
    if zone.wall(n) > wall {
        return false;
    }
    let Ok(prev) = zone.prev_cron(cron, n) else { return false };
    n.timestamp_millis() - due < (n - prev).num_milliseconds() - 60_000
}

/// Il prossimo giro di un cron dopo `now`, saltando le occorrenze già servite sotto un altro fuso. Le occorrenze saltate
/// sono al più quelle di un periodo, quindi poche: il tetto è solo una cintura.
fn next_due_after(last: Option<(i64, NaiveDateTime)>, zone: Zone, cron: &Cron, now: DateTime<Utc>) -> Result<DateTime<Utc>, String> {
    let mut n = zone.next_cron(cron, now)?;
    for _ in 0..100 {
        if !served_before(last, zone, cron, n) {
            break;
        }
        n = zone.next_cron(cron, n)?;
    }
    Ok(n)
}

/// Il prossimo giro di un job a cron in ms, con la connessione già in mano (`listing`) o no (`next_fire_ms`).
fn cron_next_in(c: &rusqlite::Connection, job: &str, expr: &str, tz: Option<&str>, now: DateTime<Utc>) -> Option<i64> {
    let zone = crate::fuso::zone(tz)?;
    next_due_after(last_served_in(c, job), zone, &parse_cron(expr).ok()?, now).ok().map(|t| t.timestamp_millis())
}

/// Il giro che tocca a un cron dall'istante `since` in poi, con l'ora a muro letta insieme all'istante.
fn plan(last: Option<(i64, NaiveDateTime)>, zone: Zone, cron: &Cron, since: DateTime<Utc>) -> Result<Served, String> {
    next_due_after(last, zone, cron, since).map(|due| Served::at(zone, due))
}

/// Aspetta il prossimo giro di un job a cron e dice quale occorrenza serve. Col fuso del dispositivo il piano si rifà a
/// ogni passo di 30 s dall'inizio dell'attesa: un viaggio sposta l'orario nel fuso nuovo invece di farlo scattare all'ora
/// del fuso di prima e poi, alla stessa ora a muro, una seconda volta; e un giro caduto col Mac in stop parte al risveglio,
/// una volta, come prima. Si rifà dal piano, non dal nome del fuso: `chrono::Local` vede il cambio fino a un secondo dopo.
pub async fn sleep_cron(db: &Db, job: &str, expr: &str, tz: Option<&str>) -> Result<Served, String> {
    let cron = parse_cron(expr)?;
    let zone = crate::fuso::zone(tz).ok_or_else(|| "fuso sconosciuto".to_string())?;
    let last = last_served_in(&db.lock().unwrap(), job);
    let since = Utc::now();
    let mut next = plan(last, zone, &cron, since)?;
    loop {
        let left = (next.due - Utc::now()).to_std().unwrap_or_default();
        if left.is_zero() {
            return Ok(next);
        }
        tokio::time::sleep(left.min(Duration::from_secs(30))).await;
        if zone == Zone::Device {
            let again = plan(last, zone, &cron, since)?;
            if again.due != next.due {
                next = again;
            }
        }
    }
}

/// Un'attesa che segue l'orologio vero: il tempo dei timer si ferma col Mac in stop, e il brief delle 7:30
/// partiva in ritardo di tutto il sonno. A passi di 30 s si ricontrolla l'ora.
pub async fn sleep_wall(d: Duration) {
    let target = Utc::now() + chrono::Duration::from_std(d).unwrap_or_default();
    loop {
        let left = (target - Utc::now()).to_std().unwrap_or_default();
        if left.is_zero() {
            return;
        }
        tokio::time::sleep(left.min(Duration::from_secs(30))).await;
    }
}

/// Quanto aspettare prima del prossimo giro; None = non riparte più.
pub fn next_wait(s: &Schedule, now: DateTime<Utc>) -> Result<Option<Duration>, String> {
    match s {
        Schedule::Every { minutes } => Ok(Some(Duration::from_secs(minutes.max(&1) * 60))),
        Schedule::At { at } => {
            let at = DateTime::parse_from_rfc3339(at).map_err(|e| e.to_string())?.with_timezone(&Utc);
            Ok((at > now).then(|| (at - now).to_std().unwrap_or_default()))
        }
        Schedule::Cron { expr, tz } => {
            let cron = CronParser::builder().seconds(Seconds::Optional).build().parse(expr).map_err(|e| e.to_string())?;
            let tz = crate::fuso::zone(tz.as_deref()).ok_or_else(|| "fuso sconosciuto".to_string())?;
            let next = tz.next_cron(&cron, now)?;
            Ok(Some((next - now).to_std().unwrap_or_default()))
        }
    }
}

/// Quando parte il giro successivo di un job ricorrente, per sapere se una ripresa lo scavalcherebbe. Un `every` conta
/// dall'inizio dell'ultimo giro (come `every_wait`); un orario a cron dal suo prossimo istante; un `at` non ne ha.
pub fn next_fire_ms(db: &Db, job: &str, s: &Schedule, now: i64) -> Option<i64> {
    match s {
        Schedule::Every { minutes } => {
            let last: Option<i64> = db.lock().unwrap().query_row("SELECT max(start) FROM cron_runs WHERE job = ?1", [job], |r| r.get(0)).ok().flatten();
            Some(last.unwrap_or(now) + (*minutes).max(1) as i64 * 60_000)
        }
        Schedule::Cron { expr, tz } => cron_next_in(&db.lock().unwrap(), job, expr, tz.as_deref(), DateTime::from_timestamp_millis(now)?),
        Schedule::At { .. } => None,
    }
}

/// L'avviso di un job che fallisce: al più una volta al giorno per job, dopo tre giri falliti di fila e mai di notte, nella
/// chat principale. Lo usano i giri a comando (`outcome_at`) e quelli con agente che chiudono con AUTOMATION_FAILED (turn.rs).
pub fn alert_failure(db: &Db, outbox: &crate::outbox::Outbox, main: Option<Deliver>, id: &str, name: &str, why: &str, now: DateTime<Utc>) {
    if !alert_due(db, id) {
        return;
    }
    // di notte non si sveglia nessuno, ma l'avviso non si perde: lo manda il primo giro del mattino (`morning_alerts`).
    // Senza, un job che gira solo di notte non avvisava mai (revisione del 12/11)
    if is_night(now) {
        let detail = serde_json::json!({ "id": id, "name": name, "why": why }).to_string();
        let _ = db.lock().unwrap().execute(
            "INSERT INTO log (t, what, detail) SELECT ?1, 'avviso_guasto_notte', ?2 WHERE NOT EXISTS \
             (SELECT 1 FROM log WHERE what = 'avviso_guasto_notte' AND json_extract(detail, '$.id') = ?3 AND t > ?1 - 86400000)",
            (now.timestamp_millis(), &detail, id),
        );
        return;
    }
    // ahead of the message and apart from it: a daily job ending a second earlier than yesterday is not told again
    // (24 h window), yet it is its second day; and the card does not need a main chat
    failure_card(db, id, name, why, now);
    let Some(p) = main else { return };
    // controllo e scrittura in un'istruzione sola: il servizio e un `cron-run` insieme non avvisano due volte
    let t = now.timestamp_millis();
    let wrote = db.lock().unwrap().execute(
        "INSERT INTO log (t, what, detail) SELECT ?1, 'avviso_guasto', ?2 WHERE NOT EXISTS (SELECT 1 FROM log WHERE what = 'avviso_guasto' AND detail = ?2 AND t > ?1 - 86400000)",
        (t, id),
    );
    if wrote.unwrap_or(0) != 1 {
        return;
    }
    let text = format!("❌ Il lavoro programmato «{name}» non è andato per tre giri di fila: {why}. Te lo dico una volta al giorno al massimo.");
    outbox.enqueue(Message { channel: &p.channel, chat: &p.chat, thread: None, text: &text, origin: &format!("cron-guasto:{id}"), media: None });
}

/// Gli avvisi di guasto rimandati dalla notte, al primo giro del giorno: uno per job, con le stesse regole del giorno (una
/// volta al giorno, la riga `avviso_guasto` fa da prenotazione).
pub fn morning_alerts(db: &Db, outbox: &crate::outbox::Outbox, main: Option<Deliver>, now: DateTime<Utc>) {
    if is_night(now) {
        return;
    }
    let Some(p) = main else { return };
    let t = now.timestamp_millis();
    let rows: Vec<String> = {
        let c = db.lock().unwrap();
        let Ok(mut q) = c.prepare("SELECT detail FROM log WHERE what = 'avviso_guasto_notte' AND t > ?1 - 86400000 ORDER BY t") else { return };
        q.query_map([t], |r| r.get(0)).map(|r| r.flatten().collect()).unwrap_or_default()
    };
    for detail in rows {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&detail) else { continue };
        let (id, name, why) = (v["id"].as_str().unwrap_or(""), v["name"].as_str().unwrap_or(""), v["why"].as_str().unwrap_or(""));
        let wrote = db.lock().unwrap().execute(
            "INSERT INTO log (t, what, detail) SELECT ?1, 'avviso_guasto', ?2 WHERE NOT EXISTS (SELECT 1 FROM log WHERE what = 'avviso_guasto' AND detail = ?2 AND t > ?1 - 86400000)",
            (t, id),
        );
        if wrote.unwrap_or(0) != 1 {
            continue;
        }
        failure_card(db, id, name, why, now);
        let text = format!("❌ Il lavoro programmato «{name}» non è andato per tre giri di fila, stanotte l'ultimo: {why}. Te lo dico una volta al giorno al massimo.");
        outbox.enqueue(Message { channel: &p.channel, chat: &p.chat, thread: None, text: &text, origin: &format!("cron-guasto:{id}"), media: None });
    }
}

/// `failureCard` in config.json: the board where the card of a job that keeps failing is born, and the tool that opens it
/// once per key. Nothing set (the default) opens no card: both belong to one install, not to the code.
#[derive(serde::Deserialize, Default)]
pub struct FailureCard {
    #[serde(default)]
    pub board: String,
    #[serde(default)]
    pub tool: String,
}

static FAILURE_CARD: std::sync::OnceLock<(String, std::path::PathBuf)> = std::sync::OnceLock::new();

/// Set once at start by every process that runs jobs; a half-filled section counts as none.
pub fn set_failure_card(card: FailureCard, home: &std::path::Path) {
    if !card.board.is_empty() && !card.tool.is_empty() {
        let _ = FAILURE_CARD.set((card.board, expand_home_with(&card.tool, &home.to_string_lossy()).into()));
    }
}

/// The message alone reaches a person and no agent: from the second day in a row the failure also becomes a board card.
/// «avviso mail importanti» timed out about 1500 times from 20 to 28/12, told every day, and nobody took it.
/// One call a day per job (the `card_guasto` row books it); one card per job is the key's business.
fn failure_card(db: &Db, id: &str, name: &str, why: &str, now: DateTime<Utc>) {
    let Some((board, tool)) = FAILURE_CARD.get() else { return };
    let day = |t: DateTime<Utc>| crate::fuso::Zone::Device.wall(t).date();
    let today = day(now);
    let booking = format!("{id} {today}");
    let errors = {
        let c = db.lock().unwrap();
        let t = now.timestamp_millis();
        let told_yesterday = c
            .prepare("SELECT t FROM log WHERE what = 'avviso_guasto' AND detail = ?1 AND t > ?2 - 172800000 - 3600000")
            .and_then(|mut q| q.query_map((id, t), |r| r.get::<_, i64>(0))?.collect::<Result<Vec<_>, _>>())
            .unwrap_or_default()
            .into_iter()
            .any(|t| DateTime::from_timestamp_millis(t).is_some_and(|t| Some(day(t)) == today.pred_opt()));
        // or the card was asked yesterday: on a day whose message the window swallowed, the streak goes on
        let carded_yesterday = today.pred_opt().is_some_and(|y| {
            c.query_row("SELECT count(*) FROM log WHERE what = 'card_guasto' AND detail = ?1", [format!("{id} {y}")], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0
        });
        if !told_yesterday && !carded_yesterday {
            return;
        }
        let booked = c.execute(
            "INSERT INTO log (t, what, detail) SELECT ?1, 'card_guasto', ?2 WHERE NOT EXISTS (SELECT 1 FROM log WHERE what = 'card_guasto' AND detail = ?2)",
            (t, &booking),
        );
        if booked.unwrap_or(0) != 1 {
            return;
        }
        c.prepare("SELECT status FROM cron_runs WHERE job = ?1 AND end IS NOT NULL AND COALESCE(error, '') <> 'interrotto da un riavvio' ORDER BY id DESC")
            .and_then(|mut q| Ok(q.query_map([id], |r| r.get::<_, String>(0))?.map_while(Result::ok).take_while(|s| s == "error").count()))
            .unwrap_or_default()
    };
    let desc = format!(
        "Il lavoro programmato «{name}» (id {id}) è in avviso di guasto da almeno due giorni di fila.\nUltimo errore: {why}.\nGiri falliti di fila: {errors}.\nDa fare: trovare la causa (`jarvis-channels cron-runs {id} 5`), correggerla e vedere un giro riuscito."
    );
    let child = std::process::Command::new(tool)
        .args(["--key", &format!("cron-guasto:{id}"), "--board", board, "--cron", "jarvis-channels", "--aggiorna"])
        .args(["--title", &format!("Il lavoro programmato «{name}» continua a fallire"), "--desc", &desc])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    // a card that did not open frees the booking: the next failed run tries again
    let db = db.clone();
    let failed = move |how: String| {
        let _ = db.lock().unwrap().execute("DELETE FROM log WHERE what = 'card_guasto' AND detail = ?1", [&booking]);
        note(&db, "card_guasto_fallita", &format!("{booking}: {how}"));
    };
    match child {
        // the wait is on a thread of its own: the tool talks to Topics, and the scheduler does not stand still for it
        Ok(mut child) => drop(std::thread::spawn(move || match child.wait() {
            Ok(s) if s.success() => {}
            Ok(s) => failed(s.to_string()),
            Err(e) => failed(e.to_string()),
        })),
        Err(e) => failed(e.to_string()),
    }
}

/// Un job a data unica (`at`) che ha fatto il suo giro passa in pausa in jobs.json. Prima restava attivo per sempre: 58
/// promemoria scaduti il 17/11 contavano come vivi, e le loro chat in Topics non si archiviavano mai. Vero se l'ha messo
/// in pausa; un job ricorrente, già in pausa o che non c'è non si tocca.
pub fn pause_spent_at(home: &std::path::Path, job: &str) -> bool {
    let f = home.join("jobs.json");
    let Some(mut jobs) = read_jobs_value(&f) else { return false };
    let Some(j) = jobs.iter_mut().find(|j| j["id"].as_str() == Some(job)) else { return false };
    if j["schedule"]["kind"].as_str() != Some("at") || j["paused"].as_bool() == Some(true) {
        return false;
    }
    j["paused"] = serde_json::json!(true);
    write_jobs_value(&f, &jobs)
}

/// La pulizia una tantum dei job a data unica già eseguiti con successo e rimasti attivi (66 il 17/11): stessa regola di
/// `run_end_in`, applicata a ciò che c'è già. Si guarda l'ultimo giro chiuso di ogni job: ok = si spegne; fallito o mai
/// partito resta com'è. Gli id messi in pausa; una sola scrittura del file.
pub fn pause_all_spent_at(db: &Db, home: &std::path::Path) -> Vec<String> {
    let f = home.join("jobs.json");
    let Some(mut jobs) = read_jobs_value(&f) else { return Vec::new() };
    let last_ok = |id: &str| -> bool {
        db.lock().unwrap().query_row("SELECT status FROM cron_runs WHERE job = ?1 AND end IS NOT NULL ORDER BY id DESC LIMIT 1", [id], |r| r.get::<_, String>(0)).is_ok_and(|s| s == "ok")
    };
    let mut done = Vec::new();
    for j in jobs.iter_mut() {
        let Some(id) = j["id"].as_str().map(str::to_string) else { continue };
        if j["schedule"]["kind"].as_str() == Some("at") && j["paused"].as_bool() != Some(true) && last_ok(&id) {
            j["paused"] = serde_json::json!(true);
            done.push(id);
        }
    }
    if !done.is_empty() && !write_jobs_value(&f, &jobs) {
        return Vec::new();
    }
    done
}

fn read_jobs_value(f: &std::path::Path) -> Option<Vec<serde_json::Value>> {
    std::fs::read_to_string(f).ok().and_then(|s| serde_json::from_str(&s).ok())
}

/// Un nome a testa e poi rename: chi rilegge jobs.json (il ricaricamento ogni 30 s, `cron-list`) non lo trova mai a metà.
fn write_jobs_value(f: &std::path::Path, jobs: &[serde_json::Value]) -> bool {
    let tmp = f.with_extension(format!("tmp-at-{}-{}", std::process::id(), now_ms()));
    std::fs::write(&tmp, serde_json::to_string_pretty(jobs).unwrap_or_default()).is_ok() && std::fs::rename(&tmp, f).is_ok()
}

/// Il tetto di un giro adottato il cui job è stato tolto mentre girava: non c'è più un `timeoutSeconds` da leggere.
pub const REMOVED_JOB_LIMIT: Duration = Duration::from_secs(6 * 3600);

/// Il giro adottato di un job che non c'è più: si aspetta la sua uscita e si chiude, senza consegna.
/// Oltre `limit` il gruppo riceve SIGTERM (e SIGKILL dopo 5 s, come ogni giro scaduto) e il giro si chiude con una nota.
pub async fn close_removed_job_run(db: &Db, id: &str, dir: &std::path::Path, limit: Duration) {
    // il giro adottato è un temporaneo di questa istruzione: alla scadenza cade qui, e la sua `Drop` ferma il gruppo
    let res = tokio::time::timeout(limit, crate::detach_run::Run::adopt(dir).wait()).await;
    match res {
        Ok(o) => {
            run_output(db, id, String::from_utf8_lossy(&o.out).trim());
            run_end(db, id, (o.code != Some(0)).then_some("job tolto mentre girava"));
        }
        Err(_) => {
            note(db, "cron_scaduto", &format!("{id} (job tolto)"));
            run_end(db, id, Some("job tolto mentre girava: fermato alla scadenza"));
        }
    }
    crate::detach_run::forget(dir);
}

/// Il tetto di un giro a comando: il suo, o un'ora.
fn command_limit(j: &Job) -> Duration {
    match &j.run {
        Run::Command { timeout_seconds, .. } => Duration::from_secs(timeout_seconds.unwrap_or(3600)),
        Run::Agent { .. } => Duration::from_secs(3600),
    }
}

/// Un errore vale un avviso solo se non è un singhiozzo: tre giri falliti di fila. Il 04/11 mailwatch, che gira ogni
/// minuto e scade a intermittenza col Mac in swap, ha mandato 48 avvisi; un job che gira di rado e si rompe lo porta
/// il Punto (cron_rotti), non un messaggio per giro. Un giro interrotto da un riavvio non è un errore del job: non
/// conta e non spezza la serie (45 avvii dal 03/11, ciascuno chiudeva i giri aperti come errori).
pub fn alert_due(db: &Db, job: &str) -> bool {
    let c = db.lock().unwrap();
    let statuses: Vec<String> = c
        .prepare("SELECT status FROM cron_runs WHERE job = ?1 AND end IS NOT NULL AND COALESCE(error, '') <> 'interrotto da un riavvio' ORDER BY id DESC LIMIT 3")
        .and_then(|mut st| st.query_map([job], |r| r.get(0))?.collect())
        .unwrap_or_default();
    statuses.len() == 3 && statuses.iter().all(|s| s == "error")
}

fn ms(d: Duration) -> i64 {
    d.as_millis() as i64
}

/// I job nel formato di `openclaw cron list --json`: i controlli di salute e gli script lo leggono così.
pub fn listing(db: &Db, jobs: &[Job], now: DateTime<Utc>) -> serde_json::Value {
    let c = db.lock().unwrap();
    let list: Vec<_> = jobs
        .iter()
        .map(|j| {
            let runs: Vec<(i64, Option<i64>, String, Option<String>)> = c
                .prepare("SELECT start, end, status, error FROM cron_runs WHERE job = ?1 ORDER BY id DESC LIMIT 50")
                .and_then(|mut q| q.query_map([&j.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect())
                .unwrap_or_default();
            let last = runs.iter().find(|r| r.1.is_some());
            let errors = runs.iter().filter(|r| r.1.is_some()).take_while(|r| r.2 == "error").count();
            let running = runs.first().filter(|r| r.1.is_none()).map(|r| r.0);
            let schedule = match &j.schedule {
                Schedule::Cron { expr, tz } => serde_json::json!({"kind": "cron", "expr": expr, "tz": tz.as_deref().unwrap_or("local")}),
                Schedule::Every { minutes } => serde_json::json!({"kind": "every", "everyMs": minutes * 60_000}),
                Schedule::At { at } => serde_json::json!({"kind": "at", "at": at}),
            };
            let next = match &j.schedule {
                // come lo scheduler: dall'ultimo giro (qui il database è già in mano, every_wait lo riprenderebbe)
                Schedule::Every { minutes } => Some(runs.first().map_or(now.timestamp_millis() + 5 * 60_000, |r| r.0 + *minutes as i64 * 60_000).max(now.timestamp_millis())),
                Schedule::Cron { expr, tz } => cron_next_in(&c, &j.id, expr, tz.as_deref(), now),
                s => next_wait(s, now).ok().flatten().map(|d| now.timestamp_millis() + ms(d)),
            };
            serde_json::json!({
                "id": j.id, "name": j.name, "enabled": !j.paused, "schedule": schedule,
                "payload": {"kind": match j.run { Run::Command { .. } => "command", Run::Agent { .. } => "agentTurn" }},
                "delivery": j.deliver.as_ref().map_or(serde_json::json!({"mode": "none"}), |d| serde_json::json!({"mode": "announce", "channel": d.channel, "to": d.chat})),
                "state": {
                    "lastRunAtMs": last.map(|r| r.0), "lastStatus": last.map(|r| r.2.clone()), "lastError": last.and_then(|r| r.3.clone()),
                    "lastDurationMs": last.and_then(|r| r.1.map(|e| e - r.0)), "consecutiveErrors": errors,
                    "nextRunAtMs": if j.paused { None } else { next }, "runningAtMs": running,
                },
            })
        })
        .collect();
    serde_json::json!({ "jobs": list })
}

/// The one way a reference typed by a person becomes a job: the full id, a unique id prefix (the 8 characters
/// `cron list` shows) or the exact name. Nothing matching and more than one matching are errors, never a guess:
/// on 14/12 `cron runs 6bd671c6` looked for the literal prefix and answered an empty list, read as "never ran".
pub fn find_job(jobs: &[serde_json::Value], r: &str) -> Result<usize, String> {
    if r.is_empty() {
        return Err("id mancante".into());
    }
    // a full id wins even when it is also the start of a longer one
    if let Some(i) = jobs.iter().position(|j| j["id"] == r) {
        return Ok(i);
    }
    let m: Vec<usize> = jobs
        .iter()
        .enumerate()
        .filter(|(_, j)| j["id"].as_str().is_some_and(|id| id.starts_with(r)) || j["name"] == r)
        .map(|(i, _)| i)
        .collect();
    match m.as_slice() {
        [i] => Ok(*i),
        [] => Err(format!("id non trovato: {r}")),
        _ => Err(format!("id ambiguo: {r} (candidati: {})", m.iter().map(|&i| jobs[i]["id"].as_str().unwrap_or("?")).collect::<Vec<_>>().join(", "))),
    }
}

/// Every job that has a run in the registry, removed ones included: their history outlives their definition.
pub fn run_job_ids(db: &Db) -> Vec<String> {
    let c = db.lock().unwrap();
    c.prepare("SELECT DISTINCT job FROM cron_runs").and_then(|mut q| q.query_map([], |r| r.get(0))?.collect()).unwrap_or_default()
}

/// I giri di un job nel formato di `openclaw cron runs --json`, dal più recente.
pub fn runs_json(db: &Db, job: &str, limit: usize) -> serde_json::Value {
    let c = db.lock().unwrap();
    let entries: Vec<serde_json::Value> = c
        .prepare("SELECT start, end, status, error, output FROM cron_runs WHERE job = ?1 AND end IS NOT NULL ORDER BY id DESC LIMIT ?2")
        .and_then(|mut q| {
            q.query_map((job, limit as i64), |r| {
                let (start, end, status, error, output): (i64, i64, String, Option<String>, Option<String>) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?);
                Ok(serde_json::json!({"jobId": job, "action": "finished", "runAtMs": start, "ts": end, "durationMs": end - start, "status": status, "error": error, "output": output}))
            })?
            .collect()
        })
        .unwrap_or_default();
    serde_json::json!({ "entries": entries })
}

/// Fa partire i job all'ora giusta. Ogni job ha il suo giro: finché uno è in corso non riparte, come OpenClaw.
pub struct Scheduler {
    pub db: Db,
    outbox: Arc<Outbox>,
    turn_queue: Arc<TurnQueue>,
    tasks: std::sync::Mutex<Vec<JoinHandle<()>>>,
    // dove vanno i job che in OpenClaw consegnavano all'«ultima chat», e gli avvisi di job falliti
    pub main_chat: std::sync::Mutex<Option<Deliver>>,
    // ora fissa al posto dell'orologio, per i test sugli avvisi di notte
    pub clock: std::sync::Mutex<Option<DateTime<Utc>>>,
    // job in corso adesso: un giro vive fuori dal ciclo che lo ha lanciato, così ricaricare jobs.json non lo uccide
    running: std::sync::Mutex<std::collections::HashSet<String>>,
    // where the machine's role comes from: read again before every occurrence, so a cutover needs no restart
    pub role: std::sync::Mutex<Arc<RoleSource>>,
    // how long an occurrence that is not ours waits for a cutover that may hand it to us, and how often it re-reads
    pub handover: std::sync::Mutex<(Duration, Duration)>,
    // jobs whose host is not a known word, warned once per process
    bad_host: std::sync::Mutex<std::collections::HashSet<String>>,
    // quando è partito il processo (ms): il recupero conta il fermo fino a qui, la riga «avvio» arriva dopo i giri
    booted: std::sync::atomic::AtomicI64,
    /// The primary lease (primary_lease.rs), set only when it is configured: a job with `host: principale` starts only
    /// after a read of the lease confirms that this machine holds it.
    pub lease: std::sync::OnceLock<Arc<crate::primary_lease::Reader>>,
}

/// An occurrence not ours waits this long for a cutover to make it ours (then it runs late, once).
pub const HANDOVER_GRACE: Duration = Duration::from_secs(15 * 60);
pub const ROLE_POLL: Duration = Duration::from_secs(5);

impl Scheduler {
    pub fn new(db: Db, outbox: Arc<Outbox>, turn_queue: Arc<TurnQueue>) -> Arc<Self> {
        Arc::new(Self { db, outbox, turn_queue, tasks: Default::default(), main_chat: Default::default(), clock: Default::default(), running: Default::default(), role: std::sync::Mutex::new(Arc::new(RoleSource::Fixed(HostState::default()))), handover: std::sync::Mutex::new((HANDOVER_GRACE, ROLE_POLL)), bad_host: Default::default(), booted: std::sync::atomic::AtomicI64::new(now_ms()), lease: Default::default() })
    }

    pub fn start(self: &Arc<Self>, jobs: &[Job]) -> usize {
        let mut tasks = self.tasks.lock().unwrap();
        // every active job gets its loop on every machine: whether an occurrence runs here is decided when it is due
        for j in jobs.iter().filter(|j| !j.paused) {
            let (me, j) = (Arc::clone(self), j.clone());
            tasks.push(tokio::spawn(async move {
                let mut first = true;
                loop {
                    let booted = Some(me.booted.load(std::sync::atomic::Ordering::SeqCst));
                    let recovered = if std::mem::take(&mut first) { missed_occurrence(&me.db, &j.id, &j.schedule, Utc::now(), booted) } else { None };
                    let (due, served) = if let Some(l) = recovered {
                        note(&me.db, "cron_recuperato", &j.name);
                        let served = match &j.schedule {
                            Schedule::Cron { tz, .. } => crate::fuso::zone(tz.as_deref()).map(|z| Served::at(z, l)),
                            _ => None,
                        };
                        (Utc::now(), served)
                    } else if let Schedule::Cron { expr, tz } = &j.schedule {
                        match sleep_cron(&me.db, &j.id, expr, tz.as_deref()).await {
                            Ok(s) => (s.due, Some(s)),
                            Err(e) => return note(&me.db, "cron_errore", &format!("{} {e}", j.name)),
                        }
                    } else {
                        let wait = match &j.schedule {
                            // il conto parte dall'ultimo giro registrato, non dall'avvio: a ogni riavvio (o jobs.json riscritto)
                            // ripartiva da zero, e dal 03/11 i job ogni 15 e 60 minuti non giravano mai
                            Schedule::Every { minutes } => Ok(Some(every_wait(&me.db, &j.id, *minutes, Utc::now()))),
                            s => next_wait(s, Utc::now()),
                        };
                        match wait {
                            Ok(Some(d)) => {
                                let due = Utc::now() + chrono::Duration::from_std(d).unwrap_or_default();
                                sleep_wall(d).await;
                                (due, None)
                            }
                            Ok(None) => return,
                            Err(e) => return note(&me.db, "cron_errore", &format!("{} {e}", j.name)),
                        }
                    };
                    if !me.owns(&j, due).await {
                        if matches!(j.schedule, Schedule::At { .. }) {
                            return;
                        }
                        // not ours: the next occurrence, without counting this one as a run (`every` waits a period)
                        if let Schedule::Every { minutes } = j.schedule {
                            sleep_wall(Duration::from_secs(minutes.max(1) * 60)).await;
                        }
                        continue;
                    }
                    // un promemoria a data non ha un prossimo orario: senza quota aspetta il ritorno, invece di perdersi
                    if matches!((&j.schedule, &j.run), (Schedule::At { .. }, Run::Agent { .. })) {
                        while let Some(b) = crate::quota::active(&me.db, crate::quota::TOPICS, now_ms()) {
                            note(&me.db, "cron_rimandato", &format!("{}: senza quota Claude fino {}", j.name, crate::quota::when(b.until, now_ms())));
                            sleep_wall(Duration::from_millis((b.until + crate::quota::MARGIN_MS - now_ms()).max(1000) as u64)).await;
                        }
                    }
                    // il 03/11 ogni riscrittura di jobs.json (42 in un giorno) uccideva i giri in corso, brief delle 7:30 compreso
                    if me.running.lock().unwrap().insert(j.id.clone()) {
                        let (me2, j2) = (Arc::clone(&me), j.clone());
                        let _ = tokio::spawn(async move {
                            me2.fire_served(&j2, served).await;
                            me2.running.lock().unwrap().remove(&j2.id);
                        })
                        .await;
                    } else if !matches!(j.schedule, Schedule::At { .. }) {
                        // ancora in corso dal ciclo di prima: si aspetta il prossimo orario
                        tokio::time::sleep(Duration::from_secs(60)).await;
                    }
                    if matches!(j.schedule, Schedule::At { .. }) {
                        return;
                    }
                }
            }));
        }
        tasks.len()
    }

    /// Quando è partito il processo, se prima della creazione dello scheduler (main lo prende in cima a `run`).
    pub fn set_booted(&self, ms: i64) {
        self.booted.store(ms, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn set_role(&self, src: RoleSource) {
        *self.role.lock().unwrap() = Arc::new(src);
    }

    pub fn host_state(&self) -> HostState {
        let src = Arc::clone(&self.role.lock().unwrap());
        src.read()
    }

    /// Whether the occurrence of `j` due at `due` is this machine's. One that belongs to nobody yet (closed machine,
    /// or the other role) waits up to the handover grace, re-reading the role: during a cutover the new owner picks
    /// it up late instead of losing it. Ownership is a function of `due`, so the old owner never takes it too.
    pub async fn owns(&self, j: &Job, due: DateTime<Utc>) -> bool {
        let (grace, poll) = *self.handover.lock().unwrap();
        let until = Utc::now() + chrono::Duration::from_std(grace).unwrap_or_default();
        loop {
            match self.host_state().decide(j.host.as_deref(), due) {
                Decision::Run => return true,
                Decision::BadHost(h) => {
                    if self.bad_host.lock().unwrap().insert(j.id.clone()) {
                        note(&self.db, "cron_host_sconosciuto", &format!("{}: host {h:?} non è \"principale\" né \"mac\", il job non gira", j.name));
                    }
                    return false;
                }
                Decision::NotHere | Decision::Closed(_) if Utc::now() >= until => return false,
                _ => tokio::time::sleep(poll).await,
            }
        }
    }

    /// I job a comando interrotti da un riavvio ripartono una volta, subito: un riavvio non perde un giro.
    pub fn resume_interrupted(self: &Arc<Self>, jobs: &[Job], ids: &[String]) -> usize {
        let mut n = 0;
        let state = self.host_state();
        for j in jobs.iter().filter(|j| !j.paused && ids.contains(&j.id) && matches!(j.run, Run::Command { .. }) && state.decide(j.host.as_deref(), Utc::now()) == Decision::Run) {
            if !self.running.lock().unwrap().insert(j.id.clone()) {
                continue;
            }
            n += 1;
            note(&self.db, "cron_ripreso", &j.name);
            let (me, j) = (Arc::clone(self), j.clone());
            tokio::spawn(async move {
                me.fire(&j).await;
                me.running.lock().unwrap().remove(&j.id);
            });
        }
        n
    }

    /// I giri a comando ancora vivi dal processo di prima si riprendono dove sono: si aspetta la loro uscita e la si
    /// consegna come se il servizio non si fosse mai fermato. Va chiamato prima di `start`: il giro risulta in corso e
    /// il ciclo del job non lo rilancia.
    pub fn adopt_interrupted(self: &Arc<Self>, jobs: &[Job]) -> usize {
        let mut n = 0;
        for (id, dir) in adoptable_runs(&self.db) {
            let Some(j) = jobs.iter().find(|j| j.id == id).cloned() else {
                // il job non c'è più: il giro si chiude con la sua uscita, senza consegna
                let (db, dir) = (self.db.clone(), dir.clone());
                tokio::spawn(async move { close_removed_job_run(&db, &id, &dir, REMOVED_JOB_LIMIT).await });
                continue;
            };
            if !self.running.lock().unwrap().insert(j.id.clone()) {
                continue;
            }
            n += 1;
            note(&self.db, "cron_adottato", &j.name);
            let me = Arc::clone(self);
            tokio::spawn(async move {
                let limit = command_limit(&j);
                let res = tokio::time::timeout(limit, async { Ok(crate::detach_run::Run::adopt(&dir).wait().await) }).await;
                me.finish_command(&j, &me.destination(&j.deliver), &dir, res, limit);
                me.running.lock().unwrap().remove(&j.id);
            });
        }
        n
    }

    /// L'esito di un giro a comando, nuovo o adottato: uscita in coda, giro chiuso, avviso se serve.
    fn finish_command(&self, j: &Job, deliver: &Option<Deliver>, dir: &std::path::Path, res: Result<Result<crate::detach_run::Outcome, String>, tokio::time::error::Elapsed>, limit: Duration) {
        match res {
            Ok(Ok(o)) => {
                // senza codice il giro è morto a metà (ucciso da fuori): come un'uscita con errore
                let code = o.code.unwrap_or(-1);
                note(&self.db, "cron_fatto", &format!("{} exit={code}", j.name));
                let out = String::from_utf8_lossy(&o.out).trim().to_string();
                run_output(&self.db, &j.id, &out);
                // una volta per giro: un riavvio fra l'accodamento e la chiusura del giro lo fa adottare di nuovo, e
                // l'uscita, già in coda, ripartiva (09/11, revisione). La cartella è del giro, unica
                if let (Some(d), false) = (deliver, out.is_empty()) {
                    self.outbox.enqueue_keyed(Message { channel: &d.channel, chat: &d.chat, thread: d.thread.as_deref(), text: &out, origin: &format!("cron:{}", j.id), media: None }, &format!("giro:{}", dir.display()));
                }
                let failure_note = (code != 0).then(|| format!("è uscito con errore {code}"));
                run_end(&self.db, &j.id, failure_note.as_deref());
                self.outcome(j, failure_note);
            }
            Ok(Err(e)) => {
                note(&self.db, "cron_errore", &format!("{} {e}", j.name));
                run_end(&self.db, &j.id, Some(&e));
                self.outcome(j, Some("non è partito".into()));
            }
            Err(_) => {
                note(&self.db, "cron_scaduto", &j.name);
                run_end(&self.db, &j.id, Some("scaduto"));
                self.outcome(j, Some(format!("ci ha messo più di {}, l'ho fermato", if limit.as_secs() < 120 { format!("{} secondi", limit.as_secs()) } else { format!("{} minuti", limit.as_secs() / 60) })));
            }
        }
        crate::detach_run::forget(dir);
    }

    pub fn stop(&self) {
        for t in self.tasks.lock().unwrap().drain(..) {
            t.abort();
        }
    }

    fn destination(&self, d: &Option<Deliver>) -> Option<Deliver> {
        match d {
            Some(d) if d.chat == "principale" => self.main_chat.lock().unwrap().clone(),
            d => d.clone(),
        }
    }

    fn outcome(&self, j: &Job, failure_note: Option<String>) {
        let now = self.clock.lock().unwrap().unwrap_or_else(Utc::now);
        self.outcome_at(j, failure_note, now);
    }

    /// Un guasto si dice al proprietario al più una volta al giorno per job, dopo tre giri falliti di fila e mai di notte.
    /// Il resto lo vede il Punto: il 03-04/11 gli avvisi per giro erano 71, il 30% dei messaggi WhatsApp ricevuti.
    pub fn outcome_at(&self, j: &Job, failure_note: Option<String>, now: DateTime<Utc>) {
        let Some(why) = failure_note else { return };
        alert_failure(&self.db, &self.outbox, self.main_chat.lock().unwrap().clone(), &j.id, &j.name, &why, now);
    }

    /// Fa partire un giro; falso se il giro si salta.
    pub async fn fire(&self, j: &Job) -> bool {
        self.fire_served(j, None).await
    }

    /// Un giro a orario: come `fire`, e il giro ricorda l'occorrenza che serve (`served_before`).
    pub async fn fire_served(&self, j: &Job, served: Option<Served>) -> bool {
        // a job of the main node confirms the lease on the store right before it starts (MACHINE-26)
        if let Some(lease) = self.lease.get() {
            if crate::host_role::job_host(j.host.as_deref()) == crate::host_role::JobHost::Principale {
                if let Err(why) = lease.confirm(crate::primary_lease::Effect::Cron).await {
                    let why = format!("senza lease del principale: {why}");
                    run_skipped(&self.db, &j.id, &why, now_ms());
                    note(&self.db, "cron_senza_lease", &format!("{}: {why}", j.name));
                    return false;
                }
            }
        }
        if matches!(j.run, Run::Agent { .. }) {
            // Claude senza quota: il giro non parte e non scrive errori, il prossimo parte al suo orario (06/11: il
            // coordinatore del Punto è fallito ogni 10 minuti per due ore). I job a comando non usano la quota.
            let now = self.clock.lock().unwrap().unwrap_or_else(Utc::now).timestamp_millis();
            if let Some(b) = crate::quota::active(&self.db, crate::quota::TOPICS, now) {
                let why = format!("senza quota Claude fino {}", crate::quota::when(b.until, now));
                run_skipped(&self.db, &j.id, &why, now);
                note(&self.db, "cron_senza_quota", &format!("{}: {why}", j.name));
                return false;
            }
            // un job con agente lascia il turno in coda e torna subito: se il turno di prima non è finito, questo giro
            // si salta, invece di accodare turni lunghi fino a 2 ore uno dietro l'altro
            let busy: i64 = self.db.lock().unwrap().query_row("SELECT count(*) FROM turns WHERE key = ?1 AND status = 'pending'", [format!("cron:{}", j.id)], |r| r.get(0)).unwrap_or(0);
            if busy > 0 {
                note(&self.db, "cron_saltato", &format!("{}: il giro di prima è ancora in corso", j.name));
                return false;
            }
        }
        let mut deliver = self.destination(&j.deliver);
        // un giro che scrive in un canale di un server sta nel thread del job: quello dei giri prima, finché nessuno lo
        // chiude (Discord archiviato si riapre all'invio); il primo giro lo apre col nome del job (threads.rs). Fino al
        // 04/12 ogni giro ne apriva uno nuovo: un thread al giorno per «Attività quotidiana LinkedIn»
        if let Some(d) = deliver.as_mut().filter(|d| crate::threads::opens_thread(&self.db, &d.channel, &d.chat, d.thread.as_deref())) {
            let now = self.clock.lock().unwrap().unwrap_or_else(Utc::now).timestamp_millis();
            let reused = crate::threads::of_work(&self.db, &d.channel, &d.chat, &format!("cron:{}", j.id), now);
            d.thread = Some(reused.unwrap_or_else(|| crate::threads::marker(&j.name, None)));
        }
        let run = run_start(&self.db, &j.id);
        if let Some(s) = served {
            mark_served(&self.db, run, s);
        }
        match &j.run {
            Run::Agent { prompt, agent, model } => {
                // il turno annuncia da sé; senza destinazione la risposta resta nel registro dei turni
                let (channel, chat) = deliver.as_ref().map_or(("-", "-"), |d| (d.channel.as_str(), d.chat.as_str()));
                let thread = deliver.as_ref().and_then(|d| d.thread.as_deref());
                // il nome del job viaggia col turno: l'avviso di un giro che dice AUTOMATION_FAILED lo nomina (turn.rs)
                let meta = Meta { agent: agent.clone().unwrap_or_else(|| "main".into()), model: model.clone(), owner: true, chat_title: j.name.clone(), once: matches!(j.schedule, Schedule::At { .. }), schedule: (!matches!(j.schedule, Schedule::At { .. })).then(|| j.schedule.clone()), ..Default::default() };
                self.turn_queue.submit(Submit { key: format!("cron:{}", j.id), channel, chat, thread, chat_type: "cron", text: prompt, meta });
            }
            Run::Command { argv, cwd, env, input, .. } => {
                let Some((bin, args)) = argv.split_first() else {
                    run_end(&self.db, &j.id, Some("comando vuoto"));
                    return true;
                };
                // chi gira come job sa quale. La ereditano anche gli agenti che il comando sveglia: da sola non dice
                // «sono il job» (la salute dei canali guarda se il job nominato lancia lei)
                let mut vars: Vec<(String, String)> = env.iter().map(|(k, v)| (k.clone(), expand_home(v))).collect();
                vars.push(("JARVIS_CRON_JOB".into(), j.id.clone()));
                // the secrets of this machine's job-secrets reach the command as variables, resolved by the supervisor at spawn
                let secret_env = crate::secrets::job_secret_refs();
                let spec = crate::detach_run::Spec { main: crate::detach_run::Proc { program: expand_home(bin), args: args.iter().map(|a| expand_home(a)).collect(), env: vars, cwd: cwd.as_deref().map(expand_home), secret_env, ..Default::default() }, ..Default::default() };
                // il comando gira staccato, con l'uscita su file: un riavvio del servizio non lo uccide né lo fa ripartire
                // da capo (mail e chiamate doppie), lo adotta il servizio nuovo (`adopt_interrupted`)
                let path = self.db.lock().unwrap().path().map(str::to_string);
                let dir = crate::detach_run::runs_dir(path.as_deref()).join(format!("cron-{}-{run}-{}", j.id.replace(['/', '.'], "_"), crate::compat::uuid()));
                let _ = self.db.lock().unwrap().execute("UPDATE cron_runs SET dir = ?2 WHERE id = ?1", (run, dir.display().to_string()));
                // durante un ritorno a un binario di prima il comando non parte: il giro resta aperto e lo rilancia chi
                // riparte (un binario di prima non saprebbe adottarlo, e lo rifarebbe accanto a quello vivo)
                crate::detach_run::claim(&crate::detach_run::runs_dir(path.as_deref()), &dir, true).await;
                let limit = command_limit(j);
                let res = tokio::time::timeout(limit, async {
                    let input = input.as_deref().map(expand_home);
                    let mut r = crate::detach_run::Run::start(&dir, &spec, input.as_deref().map(str::as_bytes))?;
                    Ok(r.wait().await)
                })
                .await;
                self.finish_command(j, &deliver, &dir, res, limit);
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn utc(d: u32, h: u32, m: u32, sec: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, d, h, m, sec).unwrap()
    }

    fn log_at(db: &Db, t: DateTime<Utc>, what: &str, detail: &str) {
        db.lock().unwrap().execute("INSERT INTO log (t, what, detail) VALUES (?1, ?2, ?3)", (t.timestamp_millis(), what, detail)).unwrap();
    }

    /// Un giro finito alle `start`; con `slot` scrive anche l'occorrenza servita, come fa il servizio dal 28/11.
    fn ran(db: &Db, job: &str, start: DateTime<Utc>, slot: Option<&str>) {
        let t = start.timestamp_millis();
        db.lock()
            .unwrap()
            .execute("INSERT INTO cron_runs (job, start, end, status, due, slot) VALUES (?1, ?2, ?2, 'ok', ?3, ?4)", (job, t, slot.map(|_| t), slot))
            .unwrap();
    }

    /// Il servizio acceso dalle 18:27 UTC del 28/11 e riavviato alle 22:58 (fine 22:58:02, processo nuovo partito alle
    /// 22:58:05, la sua riga «avvio» alle 22:58:10), come quella sera col binario di prima, che non scriveva l'arresto.
    fn evening_of_the_28th(db: &Db) -> i64 {
        log_at(db, utc(28, 18, 27, 27), "avvio", "job 332, attivi 137, ombra false");
        log_at(db, utc(28, 22, 57, 43), "cron_fatto", "x");
        log_at(db, utc(28, 22, 58, 2), "fine", "in 2194 ms");
        log_at(db, utc(28, 22, 58, 8), "whatsapp_ripreso", "non connesso -> connesso");
        utc(28, 22, 58, 5).timestamp_millis()
    }

    fn day(d: u32, h: u32, m: u32) -> DateTime<Utc> {
        Zone::Device.from_wall(chrono::NaiveDate::from_ymd_opt(2026, 11, d).unwrap().and_hms_opt(h, m, 0).unwrap()).unwrap()
    }

    #[test]
    fn a_zone_change_is_not_a_missed_run() {
        // La sera del 28/11: i job passano da Europe/Rome a «local» col Mac a Casablanca (+00). L'ultima corsa è alle
        // 20:20 di Roma (19:20 UTC); il servizio riparte alle 22:58 e ricarica i job alle 22:59. Le 20:20 «locali»
        // (20:20 UTC) non sono un giro perso: il servizio era acceso. Nessuna corsa, e la prossima è domani alle 20:20.
        let _g = crate::fuso::prova::ENV.lock().unwrap_or_else(|e| e.into_inner());
        let old = std::env::var("TZ").ok();
        // tz-fixed: test, il fuso del proprietario quella sera
        crate::fuso::prova::in_zone("Africa/Casablanca", || {
            let s = Schedule::Cron { expr: "20 20 * * *".into(), tz: Some("local".into()) };
            for (job, slot) in [("scritto-prima-della-cura", None), ("scritto-dopo", Some("2026-11-28T20:20:00"))] {
                let db = crate::store::open(":memory:").unwrap();
                let booted = evening_of_the_28th(&db);
                ran(&db, job, utc(28, 19, 20, 0), slot);
                // all'avvio, quando la riga «avvio» non c'è ancora
                assert_eq!(missed_occurrence(&db, job, &s, utc(28, 22, 58, 9), Some(booted)), None, "{job}: all'avvio");
                // al ricarico dei job, un minuto e mezzo dopo
                log_at(&db, utc(28, 22, 58, 10), "avvio", "job 332, attivi 137, ombra false");
                assert_eq!(missed_occurrence(&db, job, &s, utc(28, 22, 59, 44), Some(booted)), None, "{job}: al ricarico");
                assert_eq!(next_fire_ms(&db, job, &s, utc(28, 22, 59, 44).timestamp_millis()), Some(day(29, 20, 20).timestamp_millis()), "{job}");
            }
            // Riavvio alle 19:50 UTC, mezz'ora dopo la corsa delle 20:20 di Roma: la corsa ha scritto il suo slot, e le
            // 20:20 di Casablanca, la stessa ora a muro, non si rifanno.
            let db = crate::store::open(":memory:").unwrap();
            log_at(&db, utc(28, 18, 27, 27), "avvio", "ombra false");
            ran(&db, "q", utc(28, 19, 20, 0), Some("2026-11-28T20:20:00"));
            let next = next_fire_ms(&db, "q", &s, utc(28, 19, 50, 5).timestamp_millis()).unwrap();
            assert!(next >= utc(29, 0, 0, 0).timestamp_millis(), "le 20:20 di stasera sono già servite: prossima {next}");
            // E se il Mac era spento proprio alle 20:20 di Casablanca (arresto 20:00, avvio 20:25): l'ora è caduta nel
            // fermo, ma l'aveva già servita la corsa di Roma.
            log_at(&db, utc(28, 20, 0, 0), "arresto", "giri fermati");
            let booted = utc(28, 20, 25, 0).timestamp_millis();
            assert_eq!(missed_occurrence(&db, "q", &s, utc(28, 20, 25, 3), Some(booted)), None);
        });
        crate::fuso::prova::restore(old);
    }

    #[test]
    fn a_run_missed_while_the_service_was_down_is_still_recovered() {
        let _g = crate::fuso::prova::ENV.lock().unwrap_or_else(|e| e.into_inner());
        let old = std::env::var("TZ").ok();
        // tz-fixed: test
        crate::fuso::prova::in_zone("Africa/Casablanca", || {
            let s = Schedule::Cron { expr: "20 20 * * *".into(), tz: Some("local".into()) };
            let today = day(28, 20, 20);
            let fresh = || {
                let db = crate::store::open(":memory:").unwrap();
                log_at(&db, utc(27, 8, 0, 0), "avvio", "ombra false");
                ran(&db, "q", today - chrono::Duration::days(1), Some("2026-11-27T20:20:00"));
                db
            };
            let booted = Some(utc(28, 21, 0, 0).timestamp_millis());
            // il Mac spento dalle 19:00 alle 21:00 UTC: all'avvio (senza ancora la riga «avvio») le 20:20 si recuperano
            let db = fresh();
            log_at(&db, utc(28, 19, 0, 0), "cron_fatto", "x");
            assert_eq!(missed_occurrence(&db, "q", &s, utc(28, 21, 0, 1), booted), Some(today), "caduto senza fine");
            // spento in ordine alle 19:00, e alle 20:30 un comando da shell scrive nel log: conta l'arresto, non lui
            let db = fresh();
            log_at(&db, utc(28, 19, 0, 0), "arresto", "giri fermati");
            log_at(&db, utc(28, 19, 0, 2), "fine", "in 2000 ms");
            log_at(&db, utc(28, 20, 30, 0), "cron_eseguito_a_mano", "x");
            assert_eq!(missed_occurrence(&db, "q", &s, utc(28, 21, 0, 1), booted), Some(today), "spento in ordine");
            // a servizio acceso, dieci minuti dopo l'orario senza un giro: non era fermo, non si recupera
            let db = fresh();
            let up = Some(utc(27, 8, 0, 0).timestamp_millis());
            assert_eq!(missed_occurrence(&db, "q", &s, today + chrono::Duration::minutes(10), up), None);
            // ma un jobs.json riscritto proprio all'orario ricrea i giri: l'occorrenza di un minuto fa si recupera
            assert_eq!(missed_occurrence(&db, "q", &s, today + chrono::Duration::minutes(1), up), Some(today));
        });
        crate::fuso::prova::restore(old);
    }

    #[test]
    fn a_slot_served_in_another_zone_is_skipped_only_when_it_repeats() {
        use chrono_tz::{America, Europe, UTC};
        let wall = |s: &str| NaiveDateTime::parse_from_str(s, SLOT_FMT).unwrap();
        let next = |expr: &str, last: (DateTime<Utc>, &str), zone: Zone, now: DateTime<Utc>| {
            next_due_after(Some((last.0.timestamp_millis(), wall(last.1))), zone, &parse_cron(expr).unwrap(), now).unwrap()
        };
        // verso ovest (Roma → +00): le 20:20 di Roma servite alle 19:20 UTC, le 20:20 a +00 sono la stessa ora a muro
        assert_eq!(next("20 20 * * *", (utc(28, 19, 20, 0), "2026-11-28T20:20:00"), Zone::Named(UTC), utc(28, 19, 50, 0)), utc(29, 20, 20, 0));
        // due volte al giorno: si salta solo la ripetizione delle 9, le 21 restano
        assert_eq!(next("0 9,21 * * *", (utc(28, 8, 0, 0), "2026-11-28T09:00:00"), Zone::Named(UTC), utc(28, 8, 30, 0)), utc(28, 21, 0, 0));
        // un job ogni 15 minuti non tace per le ore del viaggio (Roma → New York, sei ore indietro)
        // tz-fixed: test
        assert_eq!(next("*/15 * * * *", (utc(28, 19, 0, 0), "2026-11-28T20:00:00"), Zone::Named(America::New_York), utc(28, 19, 5, 0)), utc(28, 19, 15, 0));
        // verso est (+00 → Roma): niente da saltare, domani alle 20:20 di Roma
        // tz-fixed: test
        assert_eq!(next("20 20 * * *", (utc(28, 20, 20, 0), "2026-11-28T20:20:00"), Zone::Named(Europe::Rome), utc(28, 20, 30, 0)), utc(29, 19, 20, 0));
        // nessun cambio di fuso: domani come sempre
        assert_eq!(next("20 20 * * *", (utc(28, 20, 20, 0), "2026-11-28T20:20:00"), Zone::Named(UTC), utc(28, 20, 21, 0)), utc(29, 20, 20, 0));
        // un recupero delle 19:00 di Roma partito alle 22:55 UTC, poi il Mac passa a New York: le 19:00 di New York
        // (00:00 UTC) sono la stessa ora, servita 65 minuti prima. La distanza conta da quando il giro è partito davvero.
        let db = crate::store::open(":memory:").unwrap();
        let start = utc(28, 22, 55, 12).timestamp_millis();
        db.lock()
            .unwrap()
            .execute("INSERT INTO cron_runs (job, start, end, status, due, slot) VALUES ('g', ?1, ?1, 'ok', ?2, '2026-11-28T19:00:00')", (start, utc(28, 18, 0, 0).timestamp_millis()))
            .unwrap();
        let last = last_served_in(&db.lock().unwrap(), "g");
        // tz-fixed: test
        let ny = Zone::Named(America::New_York);
        assert_eq!(next_due_after(last, ny, &parse_cron("0 9,14,19 * * *").unwrap(), utc(28, 22, 58, 0)).unwrap(), utc(29, 14, 0, 0));
    }

    #[test]
    fn a_run_due_while_the_mac_slept_through_a_trip_starts_once_on_waking() {
        // Il brief delle 7:30: l'attesa comincia alle 05:30 UTC col Mac a Roma, il coperchio si chiude, si riapre alle
        // 08:30 UTC a +00. Il piano rifatto dall'inizio dell'attesa dà le 7:30 a +00, già passate: parte al risveglio, una
        // volta, e il giro dopo è domani alle 7:30, non oggi alle 7:30 di un altro fuso.
        use chrono_tz::{Europe, UTC};
        let cron = parse_cron("30 7 * * *").unwrap();
        let since = utc(28, 5, 30, 0);
        let last = Some((utc(27, 6, 30, 0).timestamp_millis(), NaiveDateTime::parse_from_str("2026-11-27T07:30:00", SLOT_FMT).unwrap()));
        crate::fuso::pin(Europe::Rome); // tz-fixed: test
        assert_eq!(plan(last, Zone::Device, &cron, since).unwrap().due, utc(28, 6, 30, 0));
        crate::fuso::pin(UTC);
        let woke = plan(last, Zone::Device, &cron, since).unwrap();
        assert_eq!((woke.due, woke.wall.format(SLOT_FMT).to_string()), (utc(28, 7, 30, 0), "2026-11-28T07:30:00".to_string()));
        assert!(woke.due <= utc(28, 8, 30, 0), "già scaduto al risveglio: sleep_cron lo restituisce subito");
        let after = Some((utc(28, 8, 30, 0).timestamp_millis(), woke.wall));
        assert_eq!(plan(after, Zone::Device, &cron, utc(28, 8, 30, 1)).unwrap().due, utc(29, 7, 30, 0));
    }

    #[test]
    fn a_one_shot_job_that_ends_ok_is_paused_and_one_that_fails_stays_visible() {
        let db = crate::store::open(":memory:").unwrap();
        let home = std::env::temp_dir().join(format!("jc-at-end-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&home).unwrap();
        let at = || serde_json::json!({"kind": "at", "at": "2026-11-12T00:30:00+01:00"});
        let jobs = serde_json::json!([
            {"id": "ok", "name": "Fatto", "paused": false, "schedule": at()},
            {"id": "rotto", "name": "Fallito", "paused": false, "schedule": at()},
            {"id": "ogni-ora", "name": "Battito", "paused": false, "schedule": {"kind": "every", "minutes": 60}},
        ]);
        std::fs::write(home.join("jobs.json"), jobs.to_string()).unwrap();
        for id in ["ok", "rotto", "ogni-ora"] {
            run_start(&db, id);
        }
        run_end_in(&db, &home, "ok", None);
        run_end_in(&db, &home, "rotto", Some("❌ Non riesco a rispondere ora"));
        run_end_in(&db, &home, "ogni-ora", None);
        let after: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap();
        assert_eq!(after[0]["paused"], true, "l'at riuscito si spegne da solo");
        assert_eq!(after[1]["paused"], false, "l'at fallito resta attivo: lo vede il Punto e si può rilanciare");
        assert_eq!(after[2]["paused"], false, "un ricorrente non si tocca");
        // lo storico resta: cron-runs e la vista Automazioni leggono i giri di un job in pausa
        assert_eq!(runs_json(&db, "ok", 5)["entries"].as_array().unwrap().len(), 1);
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn spent_one_shot_jobs_are_found_by_their_last_run_and_paused_in_one_pass() {
        let db = crate::store::open(":memory:").unwrap();
        let home = std::env::temp_dir().join(format!("jc-at-sweep-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&home).unwrap();
        let at = || serde_json::json!({"kind": "at", "at": "2026-11-12T00:30:00+01:00"});
        let jobs = serde_json::json!([
            {"id": "fatto", "name": "A", "paused": false, "schedule": at()},
            {"id": "fallito", "name": "B", "paused": false, "schedule": at()},
            {"id": "mai-partito", "name": "C", "paused": false, "schedule": at()},
            {"id": "gia-spento", "name": "D", "paused": true, "schedule": at()},
            {"id": "ogni-ora", "name": "E", "paused": false, "schedule": {"kind": "every", "minutes": 60}},
        ]);
        // i giri sono già nel registro (di prima della cura) e jobs.json li ha ancora attivi: si scrive dopo
        for (id, err) in [("fatto", None), ("fallito", Some("scaduto")), ("ogni-ora", None)] {
            run_start(&db, id);
            run_end_in(&db, &home, id, err);
        }
        std::fs::write(home.join("jobs.json"), jobs.to_string()).unwrap();
        let done = pause_all_spent_at(&db, &home);
        assert_eq!(done, vec!["fatto".to_string()]);
        let after: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap();
        let paused: Vec<bool> = after.iter().map(|j| j["paused"].as_bool().unwrap()).collect();
        assert_eq!(paused, [true, false, false, true, false]);
        assert!(pause_all_spent_at(&db, &home).is_empty(), "secondo giro: niente da fare");
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn a_spent_at_job_goes_paused_and_a_recurring_one_does_not() {
        let home = std::env::temp_dir().join(format!("jc-at-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&home).unwrap();
        let jobs = serde_json::json!([
            {"id": "una-volta", "name": "Promemoria", "paused": false, "schedule": {"kind": "at", "at": "2026-11-12T00:30:00+01:00"}},
            {"id": "ogni-ora", "name": "Battito", "paused": false, "schedule": {"kind": "every", "minutes": 60}},
        ]);
        std::fs::write(home.join("jobs.json"), jobs.to_string()).unwrap();
        assert!(pause_spent_at(&home, "una-volta"), "l'at fatto va in pausa");
        assert!(!pause_spent_at(&home, "una-volta"), "già in pausa: niente da scrivere");
        assert!(!pause_spent_at(&home, "ogni-ora"), "un ricorrente non si tocca");
        assert!(!pause_spent_at(&home, "non-ce"), "un job tolto non si tocca");
        let after: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap();
        assert_eq!(after[0]["paused"], true);
        assert_eq!(after[1]["paused"], false);
        assert_eq!(after.len(), 2);
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn every_n_minutes_counts_from_the_last_run() {
        let db = crate::store::open(":memory:").unwrap();
        let now = Utc::now();
        // mai girato: al più fra 5 minuti, anche se il periodo è un'ora
        assert_eq!(every_wait(&db, "j", 60, now), Duration::from_secs(300));
        db.lock().unwrap().execute("INSERT INTO cron_runs (job, start, status) VALUES ('j', ?1, 'ok')", [now.timestamp_millis() - 50 * 60_000]).unwrap();
        // girato 50 minuti fa: mancano 10 minuti, un riavvio non li azzera
        let w = every_wait(&db, "j", 60, now).as_secs();
        assert!((599..=600).contains(&w), "{w}");
        // in ritardo: subito
        assert_eq!(every_wait(&db, "j", 15, now), Duration::ZERO);
    }

    #[test]
    fn a_hiccup_is_not_an_alert() {
        let db = crate::store::open(":memory:").unwrap();
        let now = Utc::now().timestamp_millis();
        let add = |job: &str, at: i64, status: &str| {
            db.lock().unwrap().execute("INSERT INTO cron_runs (job, start, end, status) VALUES (?3, ?1, ?1, ?2)", (at, status, job)).unwrap();
        };
        // job di ogni minuto: un timeout dopo un giro buono non avvisa, il terzo di fila sì
        add("m", now - 3 * 60_000, "ok");
        add("m", now - 2 * 60_000, "error");
        assert!(!alert_due(&db, "m"));
        add("m", now - 60_000, "error");
        assert!(!alert_due(&db, "m"));
        add("m", now, "error");
        assert!(alert_due(&db, "m"));
        // un giro buono in mezzo azzera il conto
        add("m", now + 60_000, "ok");
        assert!(!alert_due(&db, "m"));
        // i giri chiusi da un riavvio non contano né spezzano la serie: buono, riavvio, errore, riavvio, errore = 2 errori veri
        add("r", now - 5 * 60_000, "ok");
        add("r", now - 4 * 60_000, "error");
        db.lock().unwrap().execute("INSERT INTO cron_runs (job, start, end, status, error) VALUES ('r', ?1, ?1, 'error', 'interrotto da un riavvio')", [now - 3 * 60_000]).unwrap();
        add("r", now - 2 * 60_000, "error");
        db.lock().unwrap().execute("INSERT INTO cron_runs (job, start, end, status, error) VALUES ('r', ?1, ?1, 'error', 'interrotto da un riavvio')", [now - 60_000]).unwrap();
        assert!(!alert_due(&db, "r"));
        add("r", now, "error");
        assert!(alert_due(&db, "r"));
        // un job che ha fallito meno di tre volte in tutto non avvisa, nemmeno se rado
        add("n", now, "error");
        assert!(!alert_due(&db, "n"));
    }

    #[test]
    fn night_is_between_22_and_8_in_the_given_zone() {
        use chrono::TimeZone;
        let rome = crate::fuso::Zone::Named(chrono_tz::Europe::Rome); // tz-fixed: test
        let at = |h: u32| Utc.with_ymd_and_hms(2026, 11, 4, h, 30, 0).unwrap(); // novembre: Roma = UTC+1
        assert!(is_night_in(rome, at(21))); // 22:30
        assert!(!is_night_in(rome, at(20))); // 21:30
        assert!(is_night_in(rome, at(6))); // 07:30
        assert!(!is_night_in(rome, at(7))); // 08:30
    }

    #[test]
    fn a_run_keeps_what_it_said() {
        let db = crate::store::open(":memory:").unwrap();
        run_start(&db, "j");
        run_output(&db, "j", &"x".repeat(5000));
        run_end(&db, "j", None);
        let runs = runs_json(&db, "j", 5);
        assert_eq!(runs["entries"][0]["output"].as_str().unwrap().len(), 4000);
    }
}
