//! The 1M window (`long-window.ts`): `[1m]` is our suffix, the API takes the
//! bare name plus a beta header.

use super::text::head_units;

const SUFFIX: &str = "[1m]";
const BETA_OAUTH: &str = "oauth-2025-04-20";
/// The date is part of the name: it is the version of the beta.
const BETA_1M: &str = "context-1m-2025-08-07";

/// The model name the API takes, and whether the long window header is needed.
pub fn split_long_window(id: &str) -> (&str, bool) {
    match id.strip_suffix(SUFFIX) {
        Some(model) => (model, true),
        None => (id, false),
    }
}

/// `anthropic-beta`, one header with the list.
pub fn beta_header(long_window: bool) -> String {
    if long_window {
        format!("{BETA_OAUTH},{BETA_1M}")
    } else {
        BETA_OAUTH.to_string()
    }
}

/// `spiegaErrore`: only the long window 400 is translated.
pub fn explain_error(status: u16, detail: &str, model_id: &str) -> String {
    let (bare, _) = split_long_window(model_id);
    if !(status == 400 && detail.to_lowercase().contains("long context beta")) {
        return format!("API {status}: {}", head_slice(detail, 300));
    }
    format!(
        "API 400: questo abbonamento non serve la finestra lunga per {bare}. \
         Scegli lo stesso modello senza la variante 1M, oppure una famiglia che la regge \
         (opus-5 e sonnet-5 la reggono, haiku no). Risposta dell'API: {}", // allow-italian: the provider's error message, not UI
        head_slice(detail, 200)
    )
}

/// `detail.slice(0, n)`; a pair cut in half is dropped rather than left lone.
pub(crate) fn head_slice(detail: &str, n: usize) -> &str {
    head_units(detail, n)
}
