//! Claude senza quota. Il 06/11 dalle 17:07 alle 18:50 sono falliti 16 turni: chi scriveva riceveva «riprova tra
//! qualche minuto» (falso: la quota tornava alle 19), il coordinatore del Punto falliva ogni 10 minuti e due messaggi
//! di gruppo sono rimasti senza risposta.
//!
//! Un errore di quota apre un blocco, uno per percorso del motore: i turni su Topics (il proprietario, lavori programmati,
//! lavori per un gruppo, via Switchboard) e quelli degli ospiti nel muro (`claude -p` col login della CLI) restano
//! senza quota in momenti diversi: il 06/11 Topics tornava alle 19, il muro l'11/11 alle 5.
//! Il blocco si dice al proprietario una volta, con l'ora del ritorno; i suoi messaggi aspettano (turni `held`) e
//! ripartono da soli; i cron con agente saltano il giro senza errore. Lo stato sta nel database: lo vedono il
//! servizio, `jc cron-run` lanciato dal Punto e il servizio dopo un riavvio.

use crate::store::{Db, now_ms};
use chrono::{DateTime, Datelike, NaiveDate, NaiveTime, TimeZone, Timelike, Utc};
use crate::fuso::Zone;
use chrono_tz::Tz;
use regex::Regex;
use std::sync::LazyLock;
use std::time::Duration;

/// I turni che girano su Topics: il proprietario, i lavori programmati, i lavori per un gruppo.
pub const TOPICS: &str = "topics";
/// I turni degli ospiti nel muro: `claude -p` col login della CLI, fuori da Switchboard.
pub const WALL: &str = "muro";

/// Il percorso del motore di un turno.
pub fn path_of(walled: bool) -> &'static str {
    if walled { WALL } else { TOPICS }
}

/// Dopo l'ora annunciata si aspetta ancora un minuto: «resets 7pm» è arrotondato, e rilanciare un attimo prima del
/// reset riaprirebbe il blocco.
pub const MARGIN_MS: i64 = 60_000;
/// Né l'errore né l'hub dicono l'ora: si riprova fra mezz'ora.
pub const UNKNOWN_WAIT_MS: i64 = 30 * 60_000;
/// Access to Claude is down (`is_access_error`): it comes back the moment a person fixes it, so the wait is short.
pub const ACCESS_WAIT_MS: i64 = 10 * 60_000;
/// Un blocco con l'ora solo stimata si prova con un messaggio del proprietario ogni tre minuti (`probe_held`).
pub const PROBE_EVERY_MS: i64 = 3 * 60_000;
/// Un blocco dura almeno cinque minuti: un «resets 7pm» arrivato alle 19:00:20 non fa ripartire tutto subito.
const MIN_BLOCK_MS: i64 = 5 * 60_000;
/// Un messaggio del proprietario che aspetta la quota da più di mezza giornata non riparte: la risposta non serve più
/// (come la ripresa dei turni falliti in `turn.rs`).
pub const HOLD_MAX_MS: i64 = 12 * 3_600_000;
/// Un blocco che riparte entro 10 minuti dalla fine del precedente è lo stesso (l'ora annunciata era corta): non si ridice.
const SAME_BLOCK_MS: i64 = 10 * 60_000;
const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        // 06/11: il credito API di riserva finito, dietro a tutti gli account di Switchboard esauriti
        r"(?i)credit balance (?:is )?too low",
        // Claude Code: «You've hit your limit», «… weekly limit», «… monthly spend limit»
        r"|hit your (?:[\w-]+ ){0,2}limit",
        r"|(?:usage|usage credit|spend) limit reached",
        r"|out of extra usage",
        // Topics: la finestra del piano esaurita, grezza o nel suo avviso italiano
        r"|usage window exhausted",
        r"|limite di richieste dell'API è esaurito",
        // 19/11: Switchboard con solo l'account di riserva ferma tutto finché il proprietario non lo conferma (`POST /api/reserve-confirm`)
        r"|reserve_confirmation_required|only the reserve is left",
        // 17/12 e 19/12: Switchboard con tutti gli account in attesa («Request rejected (429)», «Server is temporarily
        // limiting requests») e l'ora del primo ritorno in «Earliest reset: HH:MM»
        r"|all \d+ accounts rate limited",
    ))
    .unwrap()
});

/// Lo stop è quello della riserva: restano solo i crediti di scorta e Switchboard aspetta la conferma del proprietario.
pub fn is_reserve_error(why: &str) -> bool {
    RESERVE.is_match(why)
}

static RESERVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)reserve_confirmation_required|only the reserve is left").unwrap());

/// L'errore del motore è di quota o di credito: finestra di 5 ore, settimana, credito API, uso extra finito.
/// Non lo è il limite di richieste al minuto («Rate limit reached», «overloaded»): passa da solo in pochi secondi.
/// Losing access counts too: the same stop, with the same wait and resume.
pub fn is_quota_error(why: &str) -> bool {
    QUOTA.is_match(why) || is_access_error(why)
}

/// Claude refuses the account itself: subscription ended or unpaid, login expired. 22/12 22:53: every engine path failed
/// for minutes, the results of two stopped jobs died with it, and since this was not a block nothing took them up again
/// when access came back at 22:57. One restarted at 23:35, only because the owner wrote «?».
pub fn is_access_error(why: &str) -> bool {
    ACCESS.is_match(why)
}

static ACCESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        // Claude Code, guest turns
        r"(?i)can't use your claude subscription",
        r"|please run /login",
        // Topics writes this sentence for a 401 or 403 of the API (`shared/error-text.ts`)
        r"|accesso al servizio non autorizzato",
    ))
    .unwrap()
});

static ISO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"resets[ _]at:? (\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2}))").unwrap());
static EARLIEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)earliest reset: (\d{1,2}):(\d{2})").unwrap());
static IT_HOUR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:fino alle|out until) (\d{1,2})[:.](\d{2})").unwrap());
static RESETS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bresets (?:(?P<mon>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (?P<day>\d{1,2})(?:,? (?:at )?)?)?(?:(?P<h>\d{1,2})(?::(?P<m>\d{2}))?\s?(?P<ap>am|pm))?(?:\s*\((?P<tz>[^)]+)\))?").unwrap()
});

/// L'ora del ritorno scritta nell'errore: «resets 7pm (Africa/Casablanca)», «resets Nov 11 at 5am (Europe/Rome)»,
/// «resets at 2026-11-08T09:00:00Z» di Topics, «(resets_at: 2026-11-20T08:00:00Z)» dello stop sulla riserva (dal 19/11 alle
/// 19:33; prima c'era solo «Every other account is out until 09:00», ora del Mac), «fino alle 19:00» del suo avviso
/// italiano. Il fuso si legge dalla parentesi del messaggio; senza, vale quello del dispositivo.
pub fn reset_at(text: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if let Some(t) = ISO.captures(text).and_then(|c| DateTime::parse_from_rfc3339(&c[1]).ok()) {
        return Some(t.with_timezone(&Utc));
    }
    if let Some(c) = IT_HOUR.captures(text) {
        return next_time(now, Zone::Device, c[1].parse().ok()?, c[2].parse().ok()?);
    }
    if let Some(c) = EARLIEST.captures(text) {
        return next_time(now, Zone::Device, c[1].parse().ok()?, c[2].parse().ok()?);
    }
    let c = RESETS.captures_iter(text).find(|c| c.name("mon").is_some() || c.name("h").is_some())?;
    // il fuso fra parentesi lo ha scritto Claude Code, che qui è un binario Bun con l'ICU di SISTEMA (non Node): se è il nome
    // del dispositivo vale la tabella del sistema (`Zone::Device`, Casablanca +00 con tzdata 2026f, chrono-tz la darebbe a +01);
    // un altro nome (Europe/Rome) ha regole stabili e si legge con la tabella inclusa; senza parentesi vale il dispositivo
    let tz: Zone = match c.name("tz").map(|t| t.as_str().trim()) {
        Some(n) if n == crate::fuso::device_name() => Zone::Device,
        Some(n) => n.parse::<Tz>().ok().map_or(Zone::Device, Zone::Named),
        None => Zone::Device,
    };
    let (h, m) = match c.name("h") {
        Some(h) => {
            let h: u32 = h.as_str().parse().ok()?;
            let m: u32 = c.name("m").map_or(Some(0), |m| m.as_str().parse().ok())?;
            let pm = c.name("ap").is_some_and(|a| a.as_str().eq_ignore_ascii_case("pm"));
            (h % 12 + if pm { 12 } else { 0 }, m)
        }
        None => (0, 0),
    };
    let (Some(mon), Some(day)) = (c.name("mon"), c.name("day")) else { return next_time(now, tz, h, m) };
    let month = MONTHS.iter().position(|x| mon.as_str().to_lowercase().starts_with(x))? as u32 + 1;
    let day: u32 = day.as_str().parse().ok()?;
    let time = NaiveTime::from_hms_opt(h, m, 0)?;
    // l'anno non è scritto: questo, o il prossimo se la data è già passata («resets Jan 1» detto il 31/12)
    let year = tz.wall(now).year();
    [year, year + 1].into_iter().find_map(|y| {
        let t = tz.from_wall(NaiveDate::from_ymd_opt(y, month, day)?.and_time(time))?;
        (t > now - chrono::Duration::days(1)).then_some(t)
    })
}

/// La prossima volta che nel fuso `tz` sono le h:m. Un'ora passata da meno di 6 ore è quella di oggi: la finestra di
/// 5 ore riparte entro 5 ore, quindi un «resets 7pm» letto alle 19:30 è un avviso in ritardo, non domani sera.
fn next_time(now: DateTime<Utc>, tz: Zone, h: u32, m: u32) -> Option<DateTime<Utc>> {
    let time = NaiveTime::from_hms_opt(h, m, 0)?;
    let day = tz.date(now);
    let at = |d: NaiveDate| tz.from_wall(d.and_time(time));
    let today = at(day)?;
    if today > now - chrono::Duration::hours(6) { Some(today) } else { at(day.succ_opt()?) }
}

/// L'ora del ritorno secondo l'hub (`/api/pace`: le righe di `usage-hub pace`, che però non stampa il reset della
/// finestra di 5 ore): il primo account Claude che si libera. Se un account risulta libero già adesso il guasto non
/// si spiega con le finestre, e l'hub non sa l'ora.
pub fn reset_from_pace(rows: &serde_json::Value, now: i64) -> Option<i64> {
    let mut first: Option<i64> = None;
    for r in rows.as_array()?.iter().filter(|r| r["provider"] == "claude" && r["unknown"] != true && r["login"].as_str().is_none_or(|l| l == "ok")) {
        let week_out = r["used"].as_f64().is_some_and(|u| u >= 100.0) || r["status"] == "esaurito";
        let five_out = r["fiveHour"]["used"].as_f64().is_some_and(|u| u >= 100.0);
        let free_at = if week_out { r["resetsAt"].as_i64() } else if five_out { r["fiveHour"]["resetsAt"].as_i64() } else { return None };
        if let Some(t) = free_at.filter(|t| *t > now) {
            first = Some(first.map_or(t, |f| f.min(t)));
        }
    }
    first
}

/// Le righe dell'hub; None se non risponde (sotto carico ci mette anche 20 s: si aspetta 25, come `usage-hub pace`).
pub fn pace_rows(url: &str) -> Option<serde_json::Value> {
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(25))).build().into();
    agent.get(url).call().ok()?.body_mut().read_json().ok()
}

/// Un blocco di quota: da quando, fino a quando (l'ora annunciata), se quell'ora è vera o stimata, se è già stato detto.
#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub since: i64,
    pub until: i64,
    pub known: bool,
    pub told: bool,
    /// Lo stop è sulla riserva (`is_reserve_error` sull'ultimo errore, salvato in `why`): il rimedio è la conferma del proprietario.
    pub reserve: bool,
    /// Claude refuses the account (`is_access_error` on the saved `why`): there is no return time, a person fixes it.
    pub access: bool,
}

/// Le colonne di `read_block`, nell'ordine.
const COLS: &str = "since, until, known, told, COALESCE(why, '')";

fn read_block(r: &rusqlite::Row) -> rusqlite::Result<Block> {
    let why: String = r.get(4)?;
    Ok(Block { since: r.get(0)?, until: r.get(1)?, known: r.get::<_, i64>(2)? != 0, told: r.get::<_, i64>(3)? != 0, reserve: is_reserve_error(&why), access: is_access_error(&why) })
}

/// Il blocco in corso sul percorso, se c'è: finisce un minuto dopo l'ora annunciata.
pub fn active(db: &Db, path: &str, now: i64) -> Option<Block> {
    db.lock().unwrap().query_row(&format!("SELECT {COLS} FROM quota WHERE path = ?1 AND until + ?2 > ?3"), (path, MARGIN_MS, now), read_block).ok()
}

/// Un errore di quota sul percorso: apre il blocco, o tiene aperto quello in corso (un altro turno fallito non lo
/// ridice). Con più account (Switchboard) torna il primo che si libera: fra due ore vere vale la prima, e una stima
/// non prende il posto di un'ora vera. Torna il blocco com'è dopo.
pub fn record(db: &Db, path: &str, until: Option<i64>, why: &str, now: i64) -> Block {
    let (until, known) = match until {
        Some(u) => (u.max(now + MIN_BLOCK_MS), true),
        None => (now + if is_access_error(why) { ACCESS_WAIT_MS } else { UNKNOWN_WAIT_MS }, false),
    };
    let c = db.lock().unwrap();
    let prev = c.query_row(&format!("SELECT {COLS} FROM quota WHERE path = ?1"), [path], read_block).ok();
    let (reserve, access) = (is_reserve_error(why), is_access_error(why));
    let block = match prev {
        Some(p) if p.until + MARGIN_MS > now => {
            let (until, known) = match (p.known, known) {
                (true, true) => (p.until.min(until), true),
                (false, true) => (until, true),
                _ => (p.until, p.known),
            };
            Block { until, known, reserve, access, ..p }
        }
        // finito da poco e già di nuovo senza quota: è lo stesso blocco, l'ora annunciata era corta
        Some(p) if now - (p.until + MARGIN_MS) < SAME_BLOCK_MS => Block { until, known, reserve, access, ..p },
        _ => Block { since: now, until, known, told: false, reserve, access },
    };
    let why: String = why.trim().chars().take(300).collect();
    let _ = c.execute(
        "INSERT INTO quota (path, since, until, known, why, told) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(path) DO UPDATE SET since = ?2, until = ?3, known = ?4, why = ?5, told = ?6",
        (path, block.since, block.until, block.known as i64, why, block.told as i64),
    );
    block
}

/// Si prende il compito di dire il blocco: vero una volta sola per blocco, anche fra il servizio e `jc cron-run`.
pub fn claim_notice(db: &Db, path: &str) -> bool {
    db.lock().unwrap().execute("UPDATE quota SET told = 1 WHERE path = ?1 AND told = 0", [path]).is_ok_and(|n| n == 1)
}

/// La quota è tornata prima dell'ora annunciata (un turno partito dopo l'inizio del blocco è riuscito).
pub fn clear(db: &Db, path: &str) -> bool {
    db.lock().unwrap().execute("DELETE FROM quota WHERE path = ?1", [path]).is_ok_and(|n| n > 0)
}

/// I blocchi in corso che nessuno ha ancora detto: nati di notte da un cron o da un ospite.
pub fn untold(db: &Db, now: i64) -> Vec<(String, Block)> {
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare(&format!("SELECT {COLS}, path FROM quota WHERE told = 0 AND until + ?1 > ?2")) else { return vec![] };
    q.query_map((MARGIN_MS, now), |r| Ok((r.get::<_, String>(5)?, read_block(r)?))).map(|rows| rows.flatten().collect()).unwrap_or_default()
}

/// La riga a chi scrive in un gruppo durante il blocco: una per chat e per blocco, anche fra due processi.
pub fn claim_guest_line(db: &Db, path: &str, since: i64, channel: &str, chat: &str) -> bool {
    db.lock().unwrap().execute(
        "INSERT INTO log (t, what, detail) SELECT ?1, 'quota:ospite', ?2 WHERE NOT EXISTS (SELECT 1 FROM log WHERE what = 'quota:ospite' AND detail = ?2)",
        (now_ms(), format!("{path} {since} {channel}:{chat}")),
    ).is_ok_and(|n| n == 1)
}

/// L'ora a muro del dispositivo di un istante (la tabella del sistema, non una inclusa).
fn local(ms: i64) -> chrono::NaiveDateTime {
    crate::fuso::Zone::Device.wall(Utc.timestamp_millis_opt(ms).single().unwrap_or_default())
}

/// Quando, come lo dice una persona: «alle 19:00», «domani alle 5:00», «mer 11/11 alle 5:00».
pub fn when(at: i64, now: i64) -> String {
    let (a, n) = (local(at), local(now));
    let hm = format!("{}:{:02}", a.hour(), a.minute());
    match (a.date() - n.date()).num_days() {
        0 => format!("alle {hm}"),
        1 => format!("domani alle {hm}"),
        _ => {
            const DAYS: [&str; 7] = ["lun", "mar", "mer", "gio", "ven", "sab", "dom"];
            format!("{} {:02}/{:02} alle {hm}", DAYS[a.weekday().num_days_from_monday() as usize], a.day(), a.month())
        }
    }
}

/// «fino alle 19:00», «fino a domani alle 5:00», «fino a mer 11/11 alle 5:00».
fn until_text(at: i64, now: i64) -> String {
    let w = when(at, now);
    if w.starts_with("alle") { format!("fino {w}") } else { format!("fino a {w}") }
}

/// La riga per il proprietario, una per blocco.
pub fn notice(path: &str, b: &Block, now: i64) -> String {
    let (until, at) = (until_text(b.until, now), when(b.until, now));
    // oltre mezza giornata i messaggi non si riprendono (HOLD_MAX_MS): la riga non lo promette
    let long = b.until - now > HOLD_MAX_MS;
    // la riserva: al proprietario interessa che non è un guasto e che può sbloccarla da solo (19/11: 3 ore di silenzio, «come va?»)
    if b.reserve && path != WALL {
        let confirm = "Se vuoi che continui subito sulla riserva, confermalo dal pulsante nella chat di Topics e poi scrivimi.";
        return match (b.known, long) {
            (true, true) => format!("⏸️ È rimasta solo la riserva di Claude: mi fermo {until}, e oltre la mezza giornata i tuoi messaggi non li riprendo da solo. {confirm}"),
            (true, false) => format!("⏸️ È rimasta solo la riserva di Claude: mi fermo {until}. I tuoi messaggi li riprendo da solo appena torna la quota. {confirm}"),
            (false, _) => format!("⏸️ È rimasta solo la riserva di Claude e non so fino a quando: riprovo da solo {at} e intanto tengo da parte i tuoi messaggi. {confirm}"),
        };
    }
    if b.access && !b.known {
        return if path == WALL {
            "⏸️ Claude non accetta l'accesso (abbonamento o login): i turni degli ospiti sono fermi. Riprovo da solo ogni pochi minuti, ma i loro messaggi non li riprendo.".into()
        } else {
            "⏸️ Claude non accetta l'accesso (abbonamento o login): sono fermo. Riprovo da solo ogni pochi minuti e riprendo messaggi e lavori appena torna. Se dura, controlla l'abbonamento.".into()
        };
    }
    match (path, b.known) {
        (WALL, true) => format!("⏸️ I turni degli ospiti sono senza quota Claude {until}: a chi scrive dico quando riprovare, i loro messaggi non li riprendo da solo."),
        (WALL, false) => format!("⏸️ I turni degli ospiti sono senza quota Claude e non so fino a quando: riprovo {at}."),
        (_, true) if long => format!("⏸️ Sono senza quota Claude {until}: fino ad allora non riesco a risponderti né a fare i lavori programmati."),
        (_, true) => format!("⏸️ Sono senza quota Claude {until}: i tuoi messaggi li riprendo da solo appena torno, i lavori programmati ripartono al loro prossimo orario."),
        (_, false) => format!("⏸️ Sono senza quota Claude e non so fino a quando: riprovo da solo {at} e intanto tengo da parte i tuoi messaggi."),
    }
}

/// La riga nel thread di un cron a data unica fermato dalla quota: cosa è successo e quando riparte da solo.
pub fn cron_notice(name: &str, b: &Block, now: i64) -> String {
    let long = b.until - now > HOLD_MAX_MS;
    match (b.known, long) {
        (true, true) => format!("⏸️ «{name}» è fermo: Claude è senza quota o credito {}, oltre la mezza giornata che aspetto. Se torna prima riparte da solo, se no resta fermo e lo dico qui.", until_text(b.until, now)),
        (true, false) => format!("⏸️ «{name}» è fermo: Claude è senza quota o credito {}. Riparte da solo appena torna, da dove era arrivato.", until_text(b.until, now)),
        (false, _) if b.access => format!("⏸️ «{name}» è fermo: Claude non accetta l'accesso (abbonamento o login). Riprovo da solo ogni pochi minuti, per mezza giornata al massimo."),
        (false, _) => format!("⏸️ «{name}» è fermo: Claude è senza quota o credito e non so fino a quando. Riprovo da solo {}, per mezza giornata al massimo.", when(b.until, now)),
    }
}

/// La riga a un ospite che scrive durante il blocco: il suo messaggio non riparte da solo, deve sapere quando riscrivere.
pub fn guest_line(b: &Block, now: i64) -> String {
    if b.known {
        format!("❌ Ora non riesco a rispondere: il servizio AI torna {}. Riscrivimi dopo quell'ora.", when(b.until, now))
    } else if b.access {
        "❌ Ora non riesco a rispondere: il servizio AI è fermo. Riscrivimi fra una decina di minuti.".into()
    } else {
        "❌ Ora non riesco a rispondere: il servizio AI è fermo. Riscrivimi fra mezz'ora.".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // tz-fixed: test, i casi sono scritti a Roma
    const ROME: Tz = chrono_tz::Europe::Rome;
    // tz-fixed: test
    const NY: Tz = chrono_tz::America::New_York;

    /// 06/11 17:07 a Roma (UTC+1). Fissa anche il fuso del dispositivo del thread: gli orari senza fuso scritto lo usano.
    fn at(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Utc> {
        crate::fuso::pin(ROME);
        ROME.with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn the_quota_errors_seen_so_far_are_recognised_and_the_passing_ones_are_not() {
        let quota = [
            // 06/11, 15 turni di Topics
            "Topics: turno chiuso come error: ⚠️ API 400: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Your credit balance is too low to access the Anthropic API.\"}}",
            // 06/11 e 04/11, gli ospiti nel muro
            // tz-fixed: test
            "errore di Claude: You've hit your weekly limit · resets Nov 11 at 5am (Europe/Rome)",
            // tz-fixed: test
            "errore di Claude: You've hit your monthly spend limit · raise it at https://claude.ai/settings/usage?from=cc_cli_limit_message · your weekly limit resets Nov 8 at 10am (Europe/Rome)",
            // tz-fixed: test
            "errore di Claude: You've hit your limit · resets 7pm (Europe/Rome)",
            // tz-fixed: test
            "errore di Claude: You're out of extra usage · resets 7pm (Europe/Rome)",
            "Claude AI usage limit reached",
            "⚠️ API 429: usage window exhausted, resets at 2026-11-08T09:00:00.064Z",
            "Topics: turno chiuso come error: ⚠️ Turno interrotto: il limite di richieste dell'API è esaurito fino alle 19:00 (finestra di utilizzo del piano).",
        ];
        for q in quota {
            assert!(is_quota_error(q), "quota: {q}");
        }
        // 22/12, the account refused: same stop as the quota, but it says so
        for q in [
            "Topics: turno chiuso come error: Accesso al servizio non autorizzato.",
            "errore di Claude: Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)",
        ] {
            assert!(is_quota_error(q) && is_access_error(q), "access: {q}");
        }
        let passing = [
            "⚠️ Rate limit reached. The AI service is temporarily overloaded. Please wait a moment and try again.",
            "Topics: ⚠️ API 429: rate limit",
            "Topics: turno chiuso come error: ⚠️ Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi.",
            "scaduto",
            "Topics non risponde: connection refused",
            "Topics: HTTP 400 {}",
            "Topics: ⚠️ API 401 token revoked",
            "Richiesta rifiutata dal modello",
            "codice 1",
        ];
        for p in passing {
            assert!(!is_quota_error(p), "non è quota: {p}");
        }
    }

    /// L'istante di un'ora a muro in un fuso, secondo `date` del sistema (BSD `-j -f`, poi GNU `-d`): mai la libreria del codice.
    fn system_epoch(tz: &str, wall: &str) -> i64 {
        let run = |args: &[&str]| std::process::Command::new("date").env("TZ", tz).args(args).output().ok().filter(|o| o.status.success());
        let out = run(&["-j", "-f", "%Y-%m-%d %H:%M:%S", wall, "+%s"]).or_else(|| run(&["-d", wall, "+%s"])).expect("date");
        String::from_utf8_lossy(&out.stdout).trim().parse().expect("epoch")
    }

    /// Il nome fra parentesi uguale al fuso del dispositivo vale con la tabella del SISTEMA, non con chrono-tz: a Casablanca
    /// (tzdata 2026f, +00) i due divergono. Gira in un processo figlio con `TZ` fin dalla nascita.
    #[test]
    fn all_accounts_rate_limited_is_quota_with_the_earliest_reset() {
        // stringhe vere dei turni 1001760 (19/12) e 997779 in channels.sqlite
        let real = "errore di Claude: API Error: Request rejected (429) · All 6 accounts rate limited. Earliest reset: 14:00";
        let sister = "errore di Claude: API Error: Server is temporarily limiting requests (not your usage limit) · All 6 accounts rate limited. Earliest reset: 17:50";
        assert!(is_quota_error(real));
        assert!(is_quota_error(sister));
        let now = at(2026, 12, 19, 12, 30);
        assert_eq!(reset_at(real, now), Some(at(2026, 12, 19, 14, 0)));
        assert_eq!(reset_at(sister, now), Some(at(2026, 12, 19, 17, 50)));
    }

    #[test]
    fn the_device_name_in_parentheses_uses_the_system_table() {
        if std::env::var("JC_QUOTA_CASA_FIGLIO").is_ok() {
            // tz-fixed: test
            let now = Utc.timestamp_opt(system_epoch("Africa/Casablanca", "2026-11-06 12:00:00"), 0).unwrap();
            // tz-fixed: test
            let atteso = Utc.timestamp_opt(system_epoch("Africa/Casablanca", "2026-11-06 19:00:00"), 0).unwrap();
            // tz-fixed: test
            assert_eq!(reset_at("You've hit your limit · resets 7pm (Africa/Casablanca)", now), Some(atteso));
            return;
        }
        let exe = std::env::current_exe().unwrap();
        let out = std::process::Command::new(exe)
            .args(["--exact", "quota::tests::the_device_name_in_parentheses_uses_the_system_table", "--nocapture"])
            .env("TZ", "Africa/Casablanca") // tz-fixed: test
            .env("JC_QUOTA_CASA_FIGLIO", "1")
            .output()
            .unwrap();
        assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    }

    #[test]
    fn the_return_time_comes_from_the_error_text() {
        let now = at(2026, 11, 6, 17, 7);
        let r = |t: &str| reset_at(t, now);
        // tz-fixed: test
        assert_eq!(r("You've hit your limit · resets 7pm (Europe/Rome)"), Some(at(2026, 11, 6, 19, 0)));
        assert_eq!(r("You've hit your limit · resets 7:45pm"), Some(at(2026, 11, 6, 19, 45)));
        // tz-fixed: test
        assert_eq!(r("You've hit your weekly limit · resets Nov 11 at 5am (Europe/Rome)"), Some(at(2026, 11, 11, 5, 0)));
        // tz-fixed: test
        assert_eq!(r("monthly spend limit · raise it at https://x · your weekly limit resets Nov 8 at 10am (Europe/Rome)"), Some(at(2026, 11, 8, 10, 0)));
        assert_eq!(r("⚠️ API 429: usage window exhausted, resets at 2026-11-08T09:00:00.064Z").map(|t| t.timestamp_millis()), Some(1_794_128_400_064));
        assert_eq!(r("il limite di richieste dell'API è esaurito fino alle 19:00 (finestra"), Some(at(2026, 11, 6, 19, 0)));
        assert_eq!(r("spend limit reached · resets Aug 8 · request an increase"), Some(at(2027, 8, 8, 0, 0)), "data passata: l'anno dopo");
        assert_eq!(r("resets 12am (UTC)"), Some(Utc.with_ymd_and_hms(2026, 11, 7, 0, 0, 0).unwrap()), "il fuso scritto vale");
        assert_eq!(r("Your credit balance is too low"), None, "il testo non dice l'ora");
        // il fuso scritto fra parentesi batte quello del dispositivo (qui New York, 28/11: il proprietario a Casablanca);
        // Roma ha regole stabili, l'atteso lo dà `date` del sistema
        crate::fuso::pin(NY);
        // tz-fixed: test
        let roma = Utc.timestamp_opt(system_epoch("Europe/Rome", "2026-11-06 19:00:00"), 0).unwrap();
        // tz-fixed: test
        assert_eq!(r("You've hit your limit · resets 7pm (Europe/Rome)"), Some(roma));
        // senza parentesi vale il dispositivo
        let ny = NY.with_ymd_and_hms(2026, 11, 6, 19, 0, 0).unwrap().with_timezone(&Utc);
        assert_eq!(r("You've hit your limit · resets 7pm"), Some(ny));
        crate::fuso::pin(ROME);
        // letto in ritardo: è il reset appena passato, non quello di domani sera
        assert_eq!(reset_at("resets 7pm", at(2026, 11, 6, 19, 30)), Some(at(2026, 11, 6, 19, 0)));
        assert_eq!(reset_at("resets 5am", at(2026, 11, 6, 23, 0)), Some(at(2026, 11, 7, 5, 0)));
    }

    /// Le righe di `/api/pace` come il 06/11 alle 17:07: due account fermi sulla settimana, il terzo sulla finestra di 5 ore.
    #[test]
    fn the_hub_gives_the_first_account_that_frees_up() {
        let now = at(2026, 11, 6, 17, 7).timestamp_millis();
        let ms = |t: DateTime<Utc>| t.timestamp_millis();
        let rows = serde_json::json!([
            {"provider": "claude", "account": "hi@example.org", "login": "ok", "used": 100, "resetsAt": ms(at(2026, 11, 8, 10, 0)), "fiveHour": null, "status": "esaurito"},
            {"provider": "claude", "account": "owner@example.com", "login": "ok", "used": 100, "resetsAt": ms(at(2026, 11, 11, 5, 0)), "fiveHour": null, "status": "esaurito"},
            {"provider": "claude", "account": "bot@example.com", "login": "ok", "used": 61, "resetsAt": ms(at(2026, 11, 12, 13, 0)), "fiveHour": {"used": 100, "resetsAt": ms(at(2026, 11, 6, 19, 0))}, "status": "veloce", "active": true},
            {"provider": "codex", "account": "other@example.com", "used": 15, "resetsAt": ms(at(2026, 11, 6, 17, 30))},
        ]);
        assert_eq!(reset_from_pace(&rows, now), Some(ms(at(2026, 11, 6, 19, 0))));
        let mut free = rows.clone();
        free[2]["fiveHour"]["used"] = 9.into();
        assert_eq!(reset_from_pace(&free, now), None, "un account libero: le finestre non spiegano il guasto");
        assert_eq!(reset_from_pace(&serde_json::json!({"error": "x"}), now), None);
    }

    #[test]
    fn a_block_is_said_once_and_a_short_return_time_does_not_make_a_new_one() {
        let db = crate::store::open(":memory:").unwrap();
        let t0 = at(2026, 11, 6, 17, 7).timestamp_millis();
        let seven = at(2026, 11, 6, 19, 0).timestamp_millis();
        let b = record(&db, TOPICS, Some(seven), "credit balance", t0);
        assert_eq!((b.until, b.known, b.told), (seven, true, false));
        assert!(claim_notice(&db, TOPICS));
        assert!(!claim_notice(&db, TOPICS), "una riga per blocco");
        // un altro turno fallito con un'ora più lontana (un altro account): torna il primo che si libera, sempre detto
        let b2 = record(&db, TOPICS, Some(seven + 3_600_000), "weekly", t0 + 60_000);
        assert_eq!((b2.since, b2.until, b2.told), (t0, seven, true));
        assert!(active(&db, WALL, t0).is_none(), "il muro ha il suo blocco");
        assert!(active(&db, TOPICS, seven + MARGIN_MS - 1).is_some());
        assert!(active(&db, TOPICS, seven + MARGIN_MS).is_none(), "finito un minuto dopo l'ora");
        // alle 19:05 ancora senza quota: stesso blocco, già detto
        let b3 = record(&db, TOPICS, None, "credit balance", seven + 5 * 60_000);
        assert_eq!((b3.since, b3.told, b3.known), (t0, true, false));
        // il giorno dopo è un blocco nuovo, da dire
        let b4 = record(&db, TOPICS, Some(seven + 86_400_000), "credit balance", seven + 82_800_000);
        assert!(!b4.told && b4.since == seven + 82_800_000);
    }

    #[test]
    fn times_are_said_the_way_a_person_says_them() {
        let now = at(2026, 11, 6, 17, 7).timestamp_millis();
        assert_eq!(when(at(2026, 11, 6, 19, 0).timestamp_millis(), now), "alle 19:00");
        assert_eq!(when(at(2026, 11, 7, 5, 0).timestamp_millis(), now), "domani alle 5:00");
        assert_eq!(when(at(2026, 11, 11, 5, 0).timestamp_millis(), now), "mer 11/11 alle 5:00");
        let week = Block { since: now, until: at(2026, 11, 11, 5, 0).timestamp_millis(), known: true, told: false, reserve: false, access: false };
        let n = notice(TOPICS, &week, now);
        assert!(n.starts_with("⏸️ Sono senza quota Claude fino a mer 11/11 alle 5:00:") && !n.contains("riprendo"), "oltre mezza giornata non promette la ripresa: {n}");
        let five = Block { until: at(2026, 11, 6, 19, 0).timestamp_millis(), ..week };
        assert!(notice(TOPICS, &five, now).contains("fino alle 19:00: i tuoi messaggi li riprendo da solo"));
    }

    /// L'errore vero del 19/11 (18:22-21:27), con e senza la coda `(resets_at: …)` che Switchboard ha aggiunto alle 19:33.
    const RESERVE: &str = r#"API 400: {"type":"error","error":{"type":"reserve_confirmation_required","message":"Only the reserve is left: x@y (0% left). Every other account is out until 09:00. Confirm to continue on the reserve (POST /api/reserve-confirm), or wait."#;

    fn reserve_with_reset() -> String {
        format!("{RESERVE} (resets_at: 2026-11-20T08:00:00Z)\"}}}}")
    }

    fn reserve_without_reset() -> String {
        format!("{RESERVE}\"}}}}")
    }

    #[test]
    fn the_reserve_stop_is_a_quota_error_with_and_without_the_reset_time() {
        for e in [reserve_with_reset(), reserve_without_reset()] {
            assert!(is_quota_error(&e), "quota: {e}");
            assert!(is_reserve_error(&e), "riserva: {e}");
        }
        assert!(is_quota_error("Only the reserve is left: x@y"), "anche senza il tipo");
        assert!(!is_reserve_error("Your credit balance is too low"), "il credito finito non è la riserva");
    }

    #[test]
    fn the_reserve_stop_gives_the_return_time_with_and_without_resets_at() {
        // 19/11 18:22 a Roma: «out until 09:00» è domani mattina (le 9 di oggi sono passate da 9 ore), come il resets_at
        let now = at(2026, 11, 19, 18, 22);
        let want = Utc.with_ymd_and_hms(2026, 11, 20, 8, 0, 0).unwrap();
        assert_eq!(reset_at(&reserve_with_reset(), now), Some(want));
        assert_eq!(reset_at(&reserve_without_reset(), now), Some(want));
        // di notte «out until 09:00» è la mattina stessa
        assert_eq!(reset_at(&reserve_without_reset(), at(2026, 11, 20, 3, 0)), Some(want));
    }

    #[test]
    fn a_reserve_block_knows_it_and_its_notice_says_so() {
        let db = crate::store::open(":memory:").unwrap();
        let t0 = at(2026, 11, 19, 18, 22).timestamp_millis();
        let until = at(2026, 11, 20, 9, 0).timestamp_millis();
        let b = record(&db, TOPICS, Some(until), &reserve_with_reset(), t0);
        assert!(b.reserve);
        assert!(active(&db, TOPICS, t0).unwrap().reserve, "riletto dal database, senza colonne nuove");
        let n = notice(TOPICS, &b, t0);
        assert!(n.contains("riserva") && n.contains("fino a domani alle 9:00") && n.contains("pulsante"), "{n}");
        assert!(!n.contains("senza quota Claude"), "{n}");
        // senza ora: la riga dice che non si sa e che riprova
        let guess = record(&crate::store::open(":memory:").unwrap(), TOPICS, None, &reserve_without_reset(), t0);
        assert!(notice(TOPICS, &guess, t0).contains("non so fino a quando") && notice(TOPICS, &guess, t0).contains("riserva"));
        // un blocco di credito finito resta quello di prima
        let credit = record(&crate::store::open(":memory:").unwrap(), TOPICS, Some(until), "credit balance is too low", t0);
        assert!(!credit.reserve && !notice(TOPICS, &credit, t0).contains("riserva"));
    }
}
