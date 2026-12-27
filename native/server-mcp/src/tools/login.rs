//! `login-wait.ts` and `login-notice.ts`.

use std::time::Duration;

use serde_json::{json, Value};

/// Path or host shapes of a sign-in page.
pub fn looks_like_login(url: &str) -> bool {
    let Ok(u) = url::Url::parse(url) else { return false };
    let path = regex::Regex::new(r"(?i-u:(^|/)(log-?in|sign-?in|sessions?(/new)?|auth(orize|enticate)?|sso|oauth|two-factor|2fa|mfa|verify|challenge|passkey|password|u/login)(/|$|\?))");
    let host = regex::Regex::new(r"(?i-u:^(login|signin|accounts|auth|sso|id)\.)");
    matches!(path, Ok(p) if p.is_match(u.path())) || matches!(host, Ok(h) if h.is_match(u.host_str().unwrap_or("")))
}

/// Past the login: a different page that does not look like one.
pub fn has_left_login(start: &str, current: &str) -> bool {
    if current.is_empty() || current == "about:blank" || looks_like_login(current) {
        return false;
    }
    current.split('#').next() != start.split('#').next()
}

pub struct LoginWait {
    pub logged_in: bool,
    pub url: String,
}

pub async fn wait_for_login_exit<F, Fut>(start: &str, timeout: Duration, interval: Duration, mut read_url: F) -> LoginWait
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    let deadline = tokio::time::Instant::now() + timeout;
    let mut last = start.to_string();
    while tokio::time::Instant::now() < deadline {
        if let Some(url) = read_url().await.filter(|u| !u.is_empty()) {
            last = url;
            if has_left_login(start, &last) {
                return LoginWait { logged_in: true, url: last };
            }
        }
        tokio::time::sleep(interval).await;
    }
    LoginWait { logged_in: false, url: last }
}

/// The notification that says a sign-in is waited for (`loginNoticeInput`).
pub fn login_notice_input(context_id: &str, url: &str, topic_id: Option<&str>) -> Value {
    let host = url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| u.port().map_or_else(|| h.to_string(), |p| format!("{h}:{p}"))))
        .unwrap_or_else(|| url.to_string());
    let topic = topic_id.filter(|t| !t.is_empty());
    json!({
        "kind": "other",
        "title": format!("Sign-in needed on {host}"),
        "body": "An agent is waiting for you to sign in. The login tab is open.",
        "targetKind": topic.map(|_| "topic"),
        "targetId": topic_id,
        "dedupeKey": format!("login-request:{context_id}"),
        "source": "push",
    })
}
