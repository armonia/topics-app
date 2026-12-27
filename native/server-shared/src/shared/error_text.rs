//! `shared/error-text.ts`: a provider error line with a raw JSON body, as one
//! readable Italian sentence.

use crate::shared::views_util::is_js_space;

/// Italian chat text written by the server.
fn sentence_for(status: u32) -> &'static str {
    match status {
        429 => "Troppe richieste al servizio: riprova tra poco.", // allow-italian: chat text written by the server
        401 | 403 => "Accesso al servizio non autorizzato.", // allow-italian: chat text written by the server
        500.. => "Il servizio non risponde: riprova tra poco.", // allow-italian: chat text written by the server
        _ => "Il servizio ha risposto con un errore.", // allow-italian: chat text written by the server
    }
}

/// The status and the warning sign of an `API 429: ...` line.
fn api_error_line(raw: &str) -> Option<(bool, u32)> {
    let mut rest = raw.trim_start_matches(is_js_space);
    let warned = match rest.strip_prefix("⚠️") {
        Some(after) => {
            rest = after.trim_start_matches(is_js_space);
            true
        }
        None => false,
    };
    let rest = rest.strip_prefix("API ")?;
    let status = rest.get(..3).filter(|s| s.bytes().all(|b| b.is_ascii_digit()))?;
    rest[3..].starts_with(':').then_some(())?;
    Some((warned, status.parse().ok()?))
}

pub fn readable_error_text(raw: &str) -> String {
    match api_error_line(raw) {
        Some((warned, status)) if raw.contains('{') => format!("{}{}", if warned { "⚠️ " } else { "" }, sentence_for(status)),
        _ => raw.to_string(),
    }
}
