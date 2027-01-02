//! `stop-reason.ts`: why a turn ended and what may be done about it.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::api::{StopCause, TurnEnd, TurnEndInfo};

/// A constant pattern, with JavaScript's ASCII word boundaries.
pub(crate) fn pattern(source: &str) -> Regex {
    // The sources are literals of this crate: an invalid one fails every test.
    Regex::new(source).unwrap_or_else(|e| panic!("bad pattern {source}: {e}"))
}

static MAX_TOKENS: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)(max(imum)?[ _-]?tokens?)|(context[ _-]?(length|window)[^.]{0,24}exceed)|(prompt is too long)|(input length and `max_tokens`)|(too many tokens)"));
static REFUSAL: LazyLock<Regex> = LazyLock::new(|| pattern(r#"(?i)(?-u:\b)(refus(al|ed|es)|declined to (assist|answer|comply)|stop_reason["' :]+refusal)(?-u:\b)"#));
/// A machine that refuses the connection, in the words of the systems and of the clients.
static CONNECTION_REFUSED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)connection (?:(?:was|is|has been) )?(?:actively )?refused|refused (?:the|to|our|your) connect(?:ion)?|actively refused it"));
static RATE_LIMIT: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)rate_limit_error|rate.?limit|overloaded_error|(?-u:\b)API (?:429|529)(?-u:\b)|you.ve hit your (?:[a-z0-9-]+ ){0,3}limit"));
static MAX_TURNS: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)error_max_turns|max[ _-]?turns? (exceeded|reached)"));
static WALL_CLOCK: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)wall-clock"));
/// `shared/credit-exhausted.ts`.
pub static CREDIT_EXHAUSTED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)credit balance is too low|purchase (?:more )?credits|plans (?:&|and) billing"));
pub static BILLING_FAILED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)(?-u:\b)(?:API error|HTTP|status) 402(?-u:\b)|payment required|billing verification failed|billing issue"));

pub fn is_acp_stop_reason(value: &Value) -> bool {
    matches!(value.as_str(), Some("end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled"))
}

/// Did the MODEL refuse? A door that did not open is tried again, a model that says no is not.
fn is_refusal(text: &str) -> bool {
    REFUSAL.is_match(&CONNECTION_REFUSED.replace_all(text, ""))
}

fn ended(end: TurnEnd, cause: Option<StopCause>, detail: String) -> TurnEndInfo {
    TurnEndInfo { end, cause, detail: Some(detail), turn_id: None }
}

/// `String(value)`.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        other => other.to_string(),
    }
}

/// Reads a CLI `result` event.
pub fn classify_result_event(event: &Value) -> TurnEndInfo {
    let subtype = event["subtype"].as_str().unwrap_or("");
    let errored = event["is_error"] == Value::Bool(true) || subtype.starts_with("error");
    if !errored {
        return TurnEndInfo { end: TurnEnd::EndTurn, cause: None, detail: None, turn_id: None };
    }
    let mut parts = vec![subtype.to_string()];
    if let Some(errors) = event["errors"].as_array() {
        parts.extend(errors.iter().map(js_string));
    }
    parts.push(event["result"].as_str().unwrap_or("").to_string());
    parts.retain(|p| !p.is_empty());
    let text = parts.join(" ");

    if MAX_TURNS.is_match(&text) {
        ended(TurnEnd::MaxTurnRequests, None, text)
    } else if MAX_TOKENS.is_match(&text) {
        ended(TurnEnd::MaxTokens, None, text)
    } else if is_refusal(&text) {
        ended(TurnEnd::Refusal, None, text)
    } else if event["terminal_reason"] == "api_error" && is_api_down_status(&event["api_error_status"]) {
        ended(TurnEnd::Error, Some(StopCause::ApiUnavailable), text)
    } else {
        ended(TurnEnd::Error, Some(StopCause::ProviderError), text)
    }
}

/// A 5xx or no status at all: the API did not answer.
pub fn is_api_down_status(status: &Value) -> bool {
    status.is_null() || status.as_f64().is_some_and(|s| s >= 500.0)
}

pub fn cancelled(cause: StopCause, detail: Option<String>) -> TurnEndInfo {
    TurnEndInfo { end: TurnEnd::Cancelled, cause: Some(cause), detail, turn_id: None }
}

/// Reads the message a turn's failure carries.
pub fn classify_turn_error(message: &str, fallback: Option<StopCause>) -> TurnEndInfo {
    let msg = message.to_string();
    if WALL_CLOCK.is_match(message) {
        cancelled(StopCause::WallClock, Some(msg))
    } else if message == "ABORTED" {
        cancelled(fallback.unwrap_or(StopCause::User), Some(msg))
    } else if message == "SESSION_RESET" {
        cancelled(StopCause::SessionReset, Some(msg))
    } else if message.starts_with("PROCESS_DIED") {
        ended(TurnEnd::Error, Some(StopCause::ProcessDied), msg)
    } else if MAX_TOKENS.is_match(message) {
        ended(TurnEnd::MaxTokens, None, msg)
    } else if MAX_TURNS.is_match(message) {
        ended(TurnEnd::MaxTurnRequests, None, msg)
    } else if is_refusal(message) {
        ended(TurnEnd::Refusal, None, msg)
    } else if RATE_LIMIT.is_match(message) || CREDIT_EXHAUSTED.is_match(message) || BILLING_FAILED.is_match(message) {
        ended(TurnEnd::Error, Some(StopCause::RateLimit), msg)
    } else {
        ended(TurnEnd::Error, Some(fallback.unwrap_or(StopCause::ProviderError)), msg)
    }
}

pub fn should_resume(info: &TurnEndInfo) -> bool {
    info.end != TurnEnd::Refusal
}

/// Does this end count as a failed attempt of a board card?
pub fn consumes_attempt(info: &TurnEndInfo) -> bool {
    match (info.end, info.cause) {
        (TurnEnd::Error, Some(StopCause::RateLimit)) => false,
        (TurnEnd::Cancelled, Some(StopCause::User | StopCause::SessionReset | StopCause::ServerShutdown | StopCause::TurnInFlight)) => false,
        _ => true,
    }
}

pub fn needs_human(info: &TurnEndInfo) -> bool {
    info.end == TurnEnd::Refusal
}

/// The sentence written on the card.
pub fn describe_turn_end(info: &TurnEndInfo) -> &'static str {
    use StopCause as C;
    match (info.end, info.cause) {
        (TurnEnd::EndTurn, _) => "Turno concluso dall'agente senza portare il task in review",
        (TurnEnd::MaxTokens, _) => "Contesto pieno (limite di token)",
        (TurnEnd::MaxTurnRequests, _) => "Turno esaurito: raggiunto il tetto di richieste al modello",
        (TurnEnd::Refusal, _) => "Il modello si è rifiutato di procedere",
        (TurnEnd::Cancelled, cause) => match cause {
            Some(C::User) => "Turno fermato a mano",
            Some(C::Watchdog) => "Turno fermato dal watchdog (nessun segno di vita dallo stream)",
            Some(C::WallClock) => "Turno fermo: nessun segno di vita fino allo scadere",
            Some(C::ServerShutdown) => "Il server si è riavviato mentre il turno era in corso",
            Some(C::Stall) => "Turno riciclato: transcript muto da dispatchIdleMin, il giudice l'ha valutato incastrato",
            Some(C::SessionReset) => "Sessione persa e riavviata: stesso turno, processo nuovo",
            Some(C::TurnInFlight) => "La sessione stava già rispondendo: turno non avviato",
            Some(C::Superseded) => "Turno sostituito da uno nuovo sulla stessa sessione",
            _ => "Turno annullato",
        },
        (TurnEnd::Error, cause) => match cause {
            Some(C::ProcessDied) => "Il processo dell'agente è morto",
            Some(C::ProviderError) => "Errore del provider",
            Some(C::RateLimit) => "Limite di richieste dell'API saturo per tutti i tentativi",
            Some(C::ApiUnavailable) => "L'API non rispondeva più: il turno riprende quando torna",
            Some(C::BrokerDied) => "Si è fermato il processo che ospitava l'agente (ai-bridge)",
            _ => "Turno finito in errore",
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A network that refuses the connection sent the card to review as if the model had said no.
    /// @covers KANBAN-REFUSAL-01
    #[test]
    fn a_refused_connection_is_no_refusal_of_the_model() {
        for text in [
            "connection refused",
            "API Error: Connection refused (os error 61)",
            "connect ECONNREFUSED 127.0.0.1:3391: the connection was refused",
            "127.0.0.1 refused to connect",
            "The server refused the connection",
            "No connection could be made because the target machine actively refused it. (os error 10061)",
        ] {
            assert_eq!(classify_turn_error(text, None).end, TurnEnd::Error, "{text}");
            let event = json!({ "subtype": "error_during_execution", "is_error": true, "errors": [text] });
            assert_eq!(classify_result_event(&event).end, TurnEnd::Error, "{text}");
        }
        for text in ["The model refused this request", "stop_reason: refusal", "declined to answer", "connection refused, then the model refused the request"] {
            assert_eq!(classify_turn_error(text, None).end, TurnEnd::Refusal, "{text}");
        }
    }
}
