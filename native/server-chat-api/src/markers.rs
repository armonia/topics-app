//! `server/routes/stream-markers.ts`.

/// Appended to a partial answer by the soft inactivity timeout of older servers.
pub const STREAM_SLOW_ANNOTATION: &str = "\n\n---\n*[⏱ stream lento, il provider è ancora connesso]*";

/// The text to broadcast next: `(cumulative, delta)`. The delta is empty when
/// the content no longer starts with what was already sent.
pub fn compute_clean_broadcast_delta<'a>(full_content: &'a str, last_broadcast: &str) -> (&'a str, &'a str) {
    (full_content, full_content.strip_prefix(last_broadcast).unwrap_or(""))
}

pub fn strip_slow_annotation(content: &str) -> &str {
    content.strip_suffix(STREAM_SLOW_ANNOTATION).unwrap_or(content)
}
