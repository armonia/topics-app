//! `server/lib/cancelled-notice.ts`: what stays written in the chat when a turn
//! is cancelled or cut. Every sentence is stored text, kept verbatim.

use regex::Regex;
use serde::Deserialize;
use serde_json::Value;

use crate::server::device_time_zone::zoned_parts;
use crate::shared::provider_hold::{is_js_space, js_date_parse, js_trim};

/// `TurnEndInfo` of `server/providers/stop-reason.ts` (card of the providers).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct TurnEndInfo {
    pub end: String,
    #[serde(default)]
    pub cause: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
}

pub fn cancelled_notice(info: &TurnEndInfo) -> Option<&'static str> {
    if info.end != "cancelled" {
        return None;
    }
    match info.cause.as_deref() {
        Some("user" | "session-reset" | "turn-in-flight") => None,
        Some("server-shutdown") => Some("⚠️ Turno interrotto: il server si è riavviato mentre la risposta era in corso."),
        Some("watchdog") => Some("⚠️ Turno interrotto: il processo dell'agente non dava più segni di vita e la risposta è stata chiusa."),
        Some("wall-clock") => Some("⚠️ Turno interrotto: era fermo da troppo, senza un segno di vita dallo stream."),
        _ => Some("⚠️ Turno interrotto prima della fine."),
    }
}

/// The line for the activity log.
pub fn abort_log_title(info: &TurnEndInfo) -> &'static str {
    if info.end != "cancelled" {
        return "stream aborted";
    }
    match info.cause.as_deref() {
        Some("user") => USER_ABORT_LOG_TITLE,
        Some("watchdog") => "stream aborted by watchdog",
        Some("wall-clock") => "stream aborted by wall-clock cap",
        Some("server-shutdown") => "stream aborted by server shutdown",
        Some("session-reset") => "stream aborted by session reset",
        Some("turn-in-flight") => "stream not started (turn already in flight)",
        Some("stall") => "stream aborted by the stall judge",
        Some("superseded") => "stream aborted: superseded (landed, revoked, or a newer turn)",
        _ => "stream aborted",
    }
}

pub const USER_ABORT_LOG_TITLE: &str = "stream aborted by user";
pub const STOP_PRESSED_LOG_TITLE: &str = "stop pressed by user";

/// `avvisoPerTurno`: the whole notice, the reason plus what the reader can do.
pub fn avviso_per_turno(info: &TurnEndInfo, ha_prodotto: bool, riprende_da_solo: bool, zone: &str) -> Option<String> {
    let error = info.end == "error";
    match info.cause.as_deref() {
        Some("rate-limit") if error => return Some(rate_limit_notice(info.detail.as_deref(), zone)),
        Some("api-unavailable") if error => {
            return Some(if riprende_da_solo {
                API_UNAVAILABLE_NOTICE.to_string()
            } else {
                format!("{API_UNAVAILABLE_OPENING} {OUTAGE_NO_RESUME}")
            })
        }
        Some("broker-died") if error => {
            return Some(if riprende_da_solo {
                BROKER_DIED_NOTICE.to_string()
            } else {
                format!("{BROKER_DIED_OPENING} {OUTAGE_NO_RESUME}")
            })
        }
        _ => {}
    }
    if info.end == "max_tokens" {
        let why = "⚠️ Risposta tagliata: ha raggiunto il limite di lunghezza di un singolo turno.";
        return Some(if ha_prodotto {
            format!("{why} Quello che era già arrivato resta qui sotto: chiedi il resto un pezzo alla volta.")
        } else {
            format!("{why} Richiedila divisa in più pezzi, o falla scrivere su file a blocchi invece che tutta in una volta.")
        });
    }
    if info.end == "refusal" {
        let why = match info.detail.as_deref().map(js_trim).filter(|d| !d.is_empty()) {
            Some(detail) => format!("⚠️ Richiesta rifiutata dal modello: {detail}"),
            None => "⚠️ Richiesta rifiutata dal modello, senza spiegazione.".to_string(),
        };
        return Some(if ha_prodotto {
            format!("{why} Quello che era già arrivato resta qui sopra: rimandare lo stesso messaggio ottiene lo stesso rifiuto, riformulalo.")
        } else {
            format!("{why} Rimandare lo stesso messaggio ottiene lo stesso rifiuto: riformulalo, oppure continua in una chat nuova se è la conversazione intera a essere rifiutata.")
        });
    }
    let why = cancelled_notice(info)?;
    Some(if riprende_da_solo {
        format!("{why} {RESUME_PROMISE_TAIL}")
    } else if ha_prodotto {
        format!("{why} Quello che era già arrivato resta qui sotto: se ti serve il resto, chiedilo con un nuovo messaggio.")
    } else {
        format!("{why} «Riprova» rimanda il tuo messaggio.")
    })
}

/// The text without surrounding space and without its leading warning sign.
fn bare(text: &str) -> &str {
    let t = js_trim(text);
    t.strip_prefix("⚠️").map_or(t, |rest| rest.trim_start_matches(is_js_space))
}

/// `eCartelloDiInterruzione`: is this an interruption notice of ours?
pub fn e_cartello_di_interruzione(testo: Option<&str>) -> bool {
    let t = bare(testo.unwrap_or(""));
    !t.is_empty() && CARTELLI_RIPRENDIBILI.iter().any(|c| t.starts_with(c))
}

pub fn is_restart_notice(text: Option<&str>) -> bool {
    let t = bare(text.unwrap_or(""));
    ["Turno interrotto: il server si è riavviato", "Turno interrotto da un riavvio del server"].iter().any(|o| t.starts_with(o))
}

/// The notice of a turn the request limit cut, with or without the hour.
pub fn is_rate_limit_notice(text: Option<&str>) -> bool {
    bare(text.unwrap_or("")).starts_with(bare(RATE_LIMIT_OPENING))
}

pub const CAUSE_NOSTRE: [&str; 3] = ["server-shutdown", "watchdog", "wall-clock"];
const OUTSIDE_CAUSES: [&str; 4] = ["rate-limit", "tool-budget", "api-unavailable", "broker-died"];

pub fn is_resumable_cause(cause: &Value) -> bool {
    cause.as_str().is_some_and(|c| CAUSE_NOSTRE.contains(&c)) || is_outside_cause(cause)
}

pub fn is_outside_cause(cause: &Value) -> bool {
    cause.as_str().is_some_and(|c| OUTSIDE_CAUSES.contains(&c))
}

pub fn is_outage(cause: &Value) -> bool {
    matches!(cause.as_str(), Some("api-unavailable" | "broker-died"))
}

/// An outage's cut is resent only where it is the direct answer to the person.
pub fn outage_cut_not_resent(cause: &Value, blocks: Option<&[Value]>, direct_answer: impl FnOnce() -> bool) -> bool {
    if !is_outage(cause) {
        return false;
    }
    let woken = blocks.is_some_and(|blocks| {
        blocks.iter().any(|b| {
            b.get("kind").and_then(Value::as_str) == Some("woken") && b.get("source").and_then(Value::as_str) != Some("command")
        })
    });
    woken || !direct_answer()
}

/// The sweep resends a turn cut with this cause, on a row with these blocks.
pub fn resumes_by_itself(cause: &Value, blocks: Option<&[Value]>, direct_answer: impl FnOnce() -> bool) -> bool {
    is_resumable_cause(cause) && !outage_cut_not_resent(cause, blocks, direct_answer)
}

const API_UNAVAILABLE_OPENING: &str = "⚠️ Turno interrotto: l'API di Claude non rispondeva più.";
const BROKER_DIED_OPENING: &str = "⚠️ Turno interrotto: si è fermato il processo che ospitava l'agente (ai-bridge).";
const OUTAGE_NO_RESUME: &str = "Se ti serve che continui, scriviglielo in un nuovo messaggio.";

pub const API_UNAVAILABLE_NOTICE: &str =
    "⚠️ Turno interrotto: l'API di Claude non rispondeva più. Riprende da solo appena torna a rispondere.";
pub const BROKER_DIED_NOTICE: &str =
    "⚠️ Turno interrotto: si è fermato il processo che ospitava l'agente (ai-bridge). Riprende da solo.";

pub fn outage_notice_resumes(text: &str) -> bool {
    text == API_UNAVAILABLE_NOTICE || text == BROKER_DIED_NOTICE
}

const RESUME_PROMISE_TAIL: &str = "Riprendo da solo: non serve che tu faccia niente.";
const RATE_LIMIT_OPENING: &str = "⚠️ Turno interrotto: il limite di richieste dell'API";

pub fn notice_promises_resume(text: &str) -> bool {
    let t = js_trim(text);
    outage_notice_resumes(t)
        || t.starts_with(RATE_LIMIT_OPENING)
        || t.strip_suffix(RESUME_PROMISE_TAIL).is_some_and(|head| head.ends_with(' '))
}

pub const RATE_LIMIT_NOTICE: &str =
    "⚠️ Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera.";

/// The rate-limit notice with the hour on it, when `detail` says it. Only the
/// ISO forms of a date are read.
pub fn rate_limit_notice(detail: Option<&str>, zone: &str) -> String {
    const WORD: &str = r"resets at ([^\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+)";
    let at = Regex::new(WORD)
        .ok()
        .and_then(|re| re.captures(detail.unwrap_or("")).and_then(|c| c.get(1)).map(|m| js_date_parse(m.as_str())))
        .unwrap_or(f64::NAN);
    // `zone` is the device's: an instant it cannot place leaves the hour out.
    let Some(wall) = at.is_finite().then(|| zoned_parts(at as i64, zone).ok()).flatten() else {
        return RATE_LIMIT_NOTICE.to_string();
    };
    format!(
        "⚠️ Turno interrotto: il limite di richieste dell'API è esaurito fino alle {:02}:{:02} (finestra di utilizzo del piano). Riprende da solo dopo quell'ora.",
        wall.hour, wall.minute
    )
}

/// The recognised openings; entries are only ever added.
const CARTELLI_RIPRENDIBILI: [&str; 12] = [
    "Turno interrotto: il server si è riavviato",
    "Turno interrotto: il processo dell'agente non dava più segni di vita",
    "Turno interrotto: ha superato il limite di tempo",
    "Turno interrotto: era fermo da troppo",
    "Turno interrotto da un riavvio del server",
    "Turno interrotto: il limite di richieste dell'API",
    "Risposta interrotta: nessuna attività per",
    "il turno ha esaurito i",
    "Turno interrotto: la risposta non è mai arrivata",
    "Turno interrotto: l'API di Claude non rispondeva",
    "Turno interrotto: si è fermato il processo che ospitava l'agente",
    "Nessuna attività dal modello per 30 minuti",
];
