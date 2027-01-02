//! Chiamate WhatsApp con Jarvis: si risponde e si parla con Gemini Live (italiano, ~1 s), e Jarvis può chiamare il
//! proprietario o, per conto suo, un contatto che lui ha messo in `voce.chiamabili` (`jarvis-channels chiama`).
//! Tutto dietro la feature `voce`; senza, `reply_ready` non fa niente e la linea risulta sempre libera.

#[cfg(feature = "voce")]
pub mod brain;
// il filo verso Topics, quando la chiamata la conduce lui (`voce/motore`)
#[cfg(feature = "voce")]
pub mod bridge;
#[cfg(feature = "voce")]
pub mod call;
#[cfg(feature = "voce")]
pub mod gemini;
#[cfg(feature = "voce")]
pub mod natural;
#[cfg(feature = "voce")]
pub mod pcm;
#[cfg(feature = "voce")]
pub mod record;
#[cfg(feature = "voce")]
mod service;
#[cfg(feature = "voce")]
mod signals;
#[cfg(feature = "voce")]
pub use service::{MSG_PREFIX, Voice, VoiceConfig, load_fillers};

/// C'è una chiamata aperta: una richiesta di chiamata aspetta in coda invece di fallire.
pub fn line_busy() -> bool {
    #[cfg(feature = "voce")]
    return service::line_busy();
    #[cfg(not(feature = "voce"))]
    false
}

/// Quando si è chiusa l'ultima chiamata (ms dall'epoca, 0 = mai in questo processo): l'attesa di una richiesta in
/// coda si conta da lì, non da quando è stata chiesta.
pub fn line_free_at() -> i64 {
    #[cfg(feature = "voce")]
    return service::line_free_at();
    #[cfg(not(feature = "voce"))]
    0
}

/// Il turno nato da una chiamata sta lavorando: i suoi passi, una riga per strumento.
pub fn progress_ready(channel: &str, chat: &str, msg_id: Option<&str>, steps: &[String]) {
    #[cfg(feature = "voce")]
    service::progress_ready(channel, chat, msg_id, steps);
    #[cfg(not(feature = "voce"))]
    let _ = (channel, chat, msg_id, steps);
}

/// La risposta di un turno è pronta: se il turno è nato da una chiamata ancora aperta, Gemini la riferisce a voce.
pub fn reply_ready(channel: &str, chat: &str, msg_id: Option<&str>, text: &str) {
    #[cfg(feature = "voce")]
    service::reply_ready(channel, chat, msg_id, text);
    #[cfg(not(feature = "voce"))]
    let _ = (channel, chat, msg_id, text);
}
