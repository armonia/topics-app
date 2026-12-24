//! `server/lib/resume-notices.ts`: the words the resume sweep writes in a chat.

use serde_json::Value;

use crate::ports::Notices;

pub const UNANSWERED_NOTICE: &str = "⚠️ Turno interrotto: il server si è riavviato prima che la risposta partisse e il messaggio è rimasto senza risposta. Lo rimando.";
const UNANSWERED_NO_RESTART_NOTICE: &str = "⚠️ Turno interrotto: la risposta non è mai arrivata e il messaggio è rimasto senza risposta. Lo rimando.";

fn is_stall(cause: Option<&str>) -> bool {
    matches!(cause, Some("watchdog" | "wall-clock"))
}

/// May a notice blame a restart? The cause speaks first.
fn blames_restart(cause: Option<&str>, restarted: bool) -> bool {
    cause.map_or(restarted, |c| c == "server-shutdown")
}

/// The notice for a person's message left unanswered. `last_end` is the
/// recorded `TurnEndInfo` of this message, if any.
pub fn unanswered_notice(notices: &dyn Notices, restarted: bool, last_end: Option<&Value>) -> String {
    let cause = last_end.and_then(|e| e["cause"].as_str());
    if let Some(end) = last_end {
        if end["end"] == "cancelled" && is_stall(cause) {
            if let Some(why) = notices.cancelled_notice(end).filter(|why| !why.is_empty()) {
                return format!("{why} Il messaggio è rimasto senza risposta. Lo rimando.");
            }
        }
    }
    if blames_restart(cause, restarted) { UNANSWERED_NOTICE } else { UNANSWERED_NO_RESTART_NOTICE }.to_string()
}

/// The notice written once the chain has spent its attempts.
pub fn cap_notice(attempts: i64, last_cut: &str) -> String {
    format!("⚠️ Ripresa automatica sospesa: ho ripreso questo turno da capo {attempts} volte e {last_cut}. Il messaggio che hai inviato è ancora qui: premi Riprova quando vuoi rimandarlo.")
}

/// What cut the chain's last link, in the cap notice's words.
pub fn cap_last_cut(restarted: bool, cause: Option<&Value>) -> &'static str {
    let cause = cause.and_then(Value::as_str);
    if is_stall(cause) {
        return "l'ultima volta l'agente ha smesso di rispondere";
    }
    match cause {
        Some("api-unavailable") => "l'ultima volta l'API non rispondeva",
        Some("broker-died") => "l'ultima volta si è fermato il processo che ospitava l'agente",
        _ if blames_restart(cause, restarted) => "l'ultima volta l'ha interrotto un riavvio del server",
        _ => "l'ultima volta si è interrotto di nuovo",
    }
}
