//! What may be advertised as a preview, and what a page has to be to count as evidence.

use std::sync::LazyLock;

use regex::Regex;
use url::Url;

use super::text::js_trim;
use super::types::PreviewPage;

const DEFAULT_RANGE: (u16, u16) = (3400, 3450);

/// The pool from `TOPICS_PREVIEW_PORTS` ("low-high"). Anything malformed is the default.
pub fn preview_port_range(value: Option<&str>) -> (u16, u16) {
    let digits = |s: &str| (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse::<u16>().ok()).flatten();
    let parsed = value.and_then(|v| js_trim(v).split_once('-')).and_then(|(low, high)| Some((digits(low)?, digits(high)?)));
    match parsed {
        Some((low, high)) if low > 0 && high >= low => (low, high),
        _ => DEFAULT_RANGE,
    }
}

/// A url whose host is loopback, the only kind safe to advertise for a preview.
/// As in Bun, `http://[::1]/` is not: its host name keeps the brackets.
pub fn is_local_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else { return false };
    let host = url.host_str().unwrap_or("").to_lowercase();
    matches!(host.as_str(), "localhost" | "127.0.0.1" | "0.0.0.0" | "::1") || host.ends_with(".localhost")
}

/// A placeholder or an error page. An empty body too: a white card proves nothing.
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
    // `(?i-u:…)`: without the `u` flag JavaScript folds ASCII letters only.
    Regex::new(concat!(
        r"(?i-u:bundle not built)",
        r"|(?i-u:cd client && bun run build)",
        r"|(?i-u:cannot (get|find) /)",
        r"|(?i-u:\bERR_CONNECTION_REFUSED\b)",
        r"|(?i-u:this site can)[’'](?i-u:t be reached)",
    ))
    .expect("a literal")
});

pub fn is_placeholder_page(body: &str) -> bool {
    let text = js_trim(body);
    text.is_empty() || PLACEHOLDER.is_match(text)
}

pub fn is_evidence_page(page: &PreviewPage) -> bool {
    page.status < 400 && !is_placeholder_page(&page.body)
}

/// The root and nothing else: in this app, the shell with no topic open.
pub fn names_no_page(raw: &str) -> bool {
    Url::parse(raw).is_ok_and(|url| url.path() == "/" && url.query().unwrap_or("").is_empty() && url.fragment().unwrap_or("").is_empty())
}

pub(super) fn port_of(raw: &str) -> Option<u16> {
    let url = Url::parse(raw).ok()?;
    Some(url.port().unwrap_or(if url.scheme() == "https" { 443 } else { 80 }))
}
