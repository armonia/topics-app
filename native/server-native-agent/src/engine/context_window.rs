//! `context-window.ts`: when to compact (before sending, after a refusal, after
//! a good round) and what to tell whoever is watching.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::js;

use super::user_words::PersonWord;
use super::compaction::{compact_with_words, 
    chars_per_token_from, compaction_thresholds, estimate_image_tokens_total, needs_compaction,
    prompt_too_long, strip_all_images, CompactOptions, COMPACT_AT, COMPACT_AT_UNMEASURED, COMPACT_TO,
    DEFAULT_CHARS_PER_TOKEN,
};
use super::deps::ImageNotes;
use super::retry::{ApiError, RetryNotice};
use super::text::{json_len, len16};
use crate::api::{AgentMessage, StreamHandler};

/// How many times a turn may save itself from "prompt is too long".
pub const MAX_COMPACT_RECOVERY_ATTEMPTS: u32 = 2;

/// Characters per token measured on this conversation; owned by the session, so
/// that the first round of a turn does not restart from the assumption.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Calibration {
    pub chars_per_token: f64,
    pub calibrated: bool,
}

impl Default for Calibration {
    fn default() -> Self {
        Self { chars_per_token: DEFAULT_CHARS_PER_TOKEN, calibrated: false }
    }
}

/// How many recoveries this turn has spent.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RecoveryState {
    pub attempts: u32,
    pub images_stripped: bool,
}

/// What a compaction needs to know about the request it prepares.
pub struct WindowContext<'a> {
    pub window_tokens: f64,
    pub overhead_chars: usize,
    pub session_id: Option<&'a str>,
    /// What the person wrote in this chat: a compaction quotes it.
    pub person_words: Option<&'a [PersonWord]>,
    pub notes: &'a dyn ImageNotes,
    pub handler: &'a dyn StreamHandler,
}

impl WindowContext<'_> {
    fn session(&self) -> &str {
        self.session_id.unwrap_or("unknown")
    }

    fn compacted(&self, before: u64, after: u64) {
        let info = json!({ "trigger": "auto", "preTokens": before, "postTokens": after });
        self.handler.event("onCompaction", vec![info]);
    }

    fn retried(&self, notice: RetryNotice) {
        self.handler.event("onRetry", vec![serde_json::to_value(notice).unwrap_or(Value::Null)]);
    }
}

/// The notice for when compacting is not enough any more.
pub fn context_full_message(tokens: f64, max: f64, attempts: u32) -> String {
    format!(
        "Contesto pieno: la conversazione non entra nella finestra del modello \
         ({} token contro un tetto di {}) nemmeno dopo \
         {attempts} compattazione/i. Apri una chat nuova per ripartire leggero, \
         oppure scegli un modello con la finestra lunga.", // allow-italian: user-facing chat text, the UI is in Italian
        js::number(tokens),
        js::number(max)
    )
}

/// Lightens the session's history in place when it is close to the ceiling.
pub fn compact_if_needed(
    history: &mut Vec<AgentMessage>,
    calibration: Calibration,
    cap_tokens: Option<f64>,
    context: &WindowContext<'_>,
) -> bool {
    let (window, overhead) = (context.window_tokens, context.overhead_chars);
    let ratio = calibration.chars_per_token;
    let (compact_at, compact_to) = compaction_thresholds(window, calibration.calibrated, cap_tokens);
    if !needs_compaction(history, window, overhead, ratio, compact_at, context.notes) {
        return false;
    }
    let window_at = if calibration.calibrated { COMPACT_AT } else { COMPACT_AT_UNMEASURED };
    // Read before the history changes: `cap=` names what the ceiling alone caused.
    let capped = compact_at < window_at
        && !needs_compaction(history, window, overhead, ratio, window_at, context.notes);
    let options = CompactOptions {
        window_tokens: Some(window),
        overhead_chars: overhead,
        chars_per_token: Some(ratio),
        compact_at: Some(compact_at),
        compact_to: Some(compact_to),
        clip_at: Some(window_at),
    };
    let done = compact_with_words(history, options, context.person_words, context.notes);
    if done.after >= done.before {
        return false;
    }
    *history = done.messages;
    let cap = if capped { format!(" cap={}", js::number(cap_tokens.unwrap_or_default())) } else { String::new() };
    println!(
        "[native] contesto compattato: at={} session_key={} pre_tokens={} post_tokens={}{cap} (~{} → ~{} token stimati)", // allow-italian: server log, not UI
        js::iso_time(js::now_ms()),
        context.session(),
        done.before,
        done.after,
        done.before,
        done.after,
    );
    context.compacted(done.before, done.after);
    true
}

/// "Prompt is too long" is a measurement: recalibrate, recompact and redo the
/// round. Anything else, or a full context that cannot be helped, is returned.
pub fn recover_from_full_context(
    error: ApiError,
    history: &mut Vec<AgentMessage>,
    sent_chars: usize,
    calibration: &mut Calibration,
    state: &mut RecoveryState,
    aborted: bool,
    context: &WindowContext<'_>,
) -> Result<(), ApiError> {
    let Some((tokens, max)) = prompt_too_long(error.message()).filter(|_| !aborted) else { return Err(error) };
    if state.attempts >= MAX_COMPACT_RECOVERY_ATTEMPTS {
        return Err(ApiError::Other(context_full_message(tokens, max, state.attempts)));
    }
    state.attempts += 1;
    if sent_chars > 0 {
        calibration.chars_per_token = chars_per_token_from(sent_chars as f64, tokens);
        calibration.calibrated = true;
    }
    let options = CompactOptions {
        window_tokens: Some(context.window_tokens.min(max)),
        overhead_chars: context.overhead_chars,
        chars_per_token: Some(calibration.chars_per_token),
        compact_at: Some(if calibration.calibrated { COMPACT_AT } else { COMPACT_AT_UNMEASURED }),
        compact_to: Some(COMPACT_TO),
        clip_at: None,
    };
    let done = compact_with_words(history, options, context.person_words, context.notes);
    if done.after >= done.before {
        return Err(ApiError::Other(context_full_message(tokens, max, state.attempts)));
    }
    *history = done.messages;
    println!(
        "[native] prompt troppo lungo ({} > {}): at={} session_key={} pre_tokens={} post_tokens={}, ricalibrato a {:.2} char/token, compattato ~{} → ~{}, rifaccio il giro", // allow-italian: server log, not UI
        js::number(tokens),
        js::number(max),
        js::iso_time(js::now_ms()),
        context.session(),
        done.before,
        done.after,
        calibration.chars_per_token,
        done.before,
        done.after,
    );
    // The divider stays in the transcript; the retry line says why nothing moves.
    context.compacted(done.before, done.after);
    context.retried(RetryNotice {
        attempt: state.attempts,
        max_attempts: MAX_COMPACT_RECOVERY_ATTEMPTS,
        delay_ms: 0,
        reason: "contesto pieno: compatto e riprovo".into(), // allow-italian: user-facing chat text, the UI is in Italian
    });
    Ok(())
}

static NAMES_AN_IMAGE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i-u)\bimage\b").ok());

/// A 413, or a 400 naming an image: the same request would fail for good, so
/// every image is stripped and the round redone, once per turn.
pub fn recover_from_image_failure(
    error: ApiError,
    history: &mut Vec<AgentMessage>,
    state: &mut RecoveryState,
    aborted: bool,
    context: &WindowContext<'_>,
) -> Result<(), ApiError> {
    if aborted || state.images_stripped {
        return Err(error);
    }
    let status = match &error {
        ApiError::Http { status: 413, .. } => 413,
        ApiError::Http { status: 400, message, .. } if NAMES_AN_IMAGE.as_ref().is_some_and(|re| re.is_match(message)) => 400,
        _ => return Err(error),
    };
    state.images_stripped = true;
    *history = strip_all_images(history, context.notes);
    println!("[native] immagine rifiutata dall'API ({status}): tolte tutte le immagini dalla storia, rifaccio il giro"); // allow-italian: server log, not UI
    context.retried(RetryNotice {
        attempt: 1,
        max_attempts: 1,
        delay_ms: 0,
        reason: "immagine rifiutata dall'API: tolgo le immagini e riprovo".into(), // allow-italian: user-facing chat text, the UI is in Italian
    });
    Ok(())
}

/// The ratio is also taken from rounds that go well: that is what avoids the
/// refusal. Image tokens are backed out, since their characters were not counted.
pub fn calibrate_from(
    calibration: &mut Calibration,
    sent_chars: usize,
    prompt_tokens: u64,
    history: &[AgentMessage],
    notes: &dyn ImageNotes,
) {
    let text_tokens = prompt_tokens as i128 - i128::from(estimate_image_tokens_total(history, notes));
    if text_tokens > 0 && sent_chars > 0 {
        calibration.chars_per_token = chars_per_token_from(sent_chars as f64, text_tokens as f64);
        calibration.calibrated = true;
    }
}

/// The characters of a request outside the messages: identity, system, loaded tools.
pub fn overhead_chars_for(tools: &[Value], system: Option<&str>, identity: &str) -> usize {
    let loaded: Vec<Value> = tools.iter().filter(|t| t["defer_loading"] != true).cloned().collect();
    let schemas = if loaded.is_empty() { 0 } else { json_len(&Value::Array(loaded)) };
    len16(identity) + system.map_or(0, len16) + schemas
}
