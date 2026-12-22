//! Topics links handed over by another process (`open -a Topics <url>`, or the
//! `topics://` scheme): parse them and land on the card or the chat.
//!
//! Delivery goes through `window.__topicsOpenTask(token)`, the door the native
//! notification click already uses, so routing and the existence check stay in
//! the client. Until the client has asked for its pending links (cold launch)
//! that global does not exist yet, so the tokens wait here.

use std::sync::Mutex;

use tauri::Manager;

/// Same prefix as `client/src/lib/notify/notifyTarget.ts`.
const TOPIC_PREFIX: &str = "topic_";

#[derive(Debug, PartialEq, Eq)]
pub enum LinkTarget {
    Task(String),
    Topic(String),
}

impl LinkTarget {
    fn token(&self) -> String {
        match self {
            Self::Task(id) => id.clone(),
            Self::Topic(id) => format!("{TOPIC_PREFIX}{id}"),
        }
    }
}

/// The token is spliced into evaluated JS: only this alphabet gets through.
fn is_id(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `<slug>-<uuid>` resolves to the uuid (see `shared/task-slug.ts`).
fn task_id(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    if bytes.len() > 37 && bytes[bytes.len() - 37] == b'-' {
        let tail = &bytes[bytes.len() - 36..];
        let is_uuid = tail.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        });
        if is_uuid {
            return Some(String::from_utf8_lossy(tail).into_owned());
        }
    }
    is_id(segment).then(|| segment.to_string())
}

/// `None` = not a Topics link: the caller keeps its previous behaviour.
pub fn parse_link(raw: &str) -> Option<LinkTarget> {
    let url = tauri::Url::parse(raw).ok()?;
    let path: Vec<&str> = url.path().trim_matches('/').split('/').collect();
    let (kind, id) = match url.scheme() {
        "topics" => match path[..] {
            [id] => (url.host_str()?, Some(id)),
            _ => return None,
        },
        "http" | "https" if matches!(url.host_str(), Some("127.0.0.1" | "localhost")) => {
            match path[..] {
                [kind @ ("task" | "topic"), id] => (kind, Some(id)),
                _ => ("legacy", None),
            }
        }
        _ => return None,
    };
    match (kind, id) {
        ("task", Some(id)) => task_id(id).map(LinkTarget::Task),
        ("topic", Some(id)) => is_id(id).then(|| LinkTarget::Topic(id.to_string())),
        ("legacy", _) => {
            // `?task=<projectId>~<taskId>`
            let (_, value) = url.query_pairs().find(|(k, _)| k == "task")?;
            let (_, id) = value.split_once('~')?;
            is_id(id).then(|| LinkTarget::Task(id.to_string()))
        }
        _ => None,
    }
}

struct Inbox {
    client_ready: bool,
    pending: Vec<String>,
}

static INBOX: Mutex<Inbox> = Mutex::new(Inbox { client_ready: false, pending: Vec::new() });

/// Release builds have no logger installed: a plain file is the only trace.
fn log_line(line: &str) {
    use std::io::Write;
    let Ok(home) = std::env::var("HOME") else { return };
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(format!("{home}/Library/Logs/topics-deep-links.log"))
    {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{ts}] {line}");
    }
}

/// Keeps the link if it is a Topics one; `false` leaves it to the caller.
pub fn queue_link(raw: &str) -> bool {
    let Some(target) = parse_link(raw) else { return false };
    let Ok(mut inbox) = INBOX.lock() else { return true };
    match &target {
        LinkTarget::Task(id) => log_line(&format!("opened-url → task {id}")),
        LinkTarget::Topic(id) => log_line(&format!("opened-url → topic {id}")),
    }
    // Only the latest link matters: each one replaces the view.
    inbox.pending = vec![target.token()];
    true
}

/// Raises the window and hands the queued link to a client that is listening.
fn flush(app: &tauri::AppHandle) {
    if let Some(w) = app.get_window("main") {
        crate::window_chrome::ensure_window_visible(&w);
    }
    let Some(wv) = app.get_webview("main") else { return };
    let Ok(mut inbox) = INBOX.lock() else { return };
    if !inbox.client_ready {
        return;
    }
    for token in inbox.pending.drain(..) {
        let js = format!("window.__topicsOpenTask && window.__topicsOpenTask('{token}')");
        match wv.eval(&js) {
            Ok(()) => log_line(&format!("delivered {token}")),
            Err(e) => log_line(&format!("delivery of {token} failed: {e}")),
        }
    }
}

/// Routes a URL received while the app is alive.
pub fn open_link(app: &tauri::AppHandle, raw: &str) -> bool {
    let known = queue_link(raw);
    if known {
        flush(app);
    }
    known
}

/// The client calls this once its global is in place.
#[tauri::command]
pub fn take_deep_link_tokens() -> Vec<String> {
    let Ok(mut inbox) = INBOX.lock() else { return Vec::new() };
    inbox.client_ready = true;
    let tokens: Vec<String> = inbox.pending.drain(..).collect();
    for token in &tokens {
        log_line(&format!("delivered {token} (at client start)"));
    }
    tokens
}

#[cfg(test)]
mod tests {
    // @covers OSLINK-01
    use super::*;

    const ID: &str = "3fc64270-1a2b-4c3d-8e9f-0123456789ab";

    fn task(id: &str) -> Option<LinkTarget> {
        Some(LinkTarget::Task(id.into()))
    }

    #[test]
    fn card_links_in_every_form() {
        assert_eq!(parse_link(&format!("https://127.0.0.1:3333/task/{ID}")), task(ID));
        assert_eq!(parse_link(&format!("http://localhost:5173/task/fix-the-thing-{ID}/")), task(ID));
        assert_eq!(parse_link(&format!("https://127.0.0.1:3333/?task=proj~{ID}")), task(ID));
        assert_eq!(parse_link(&format!("topics://task/{ID}")), task(ID));
    }

    #[test]
    fn chat_links() {
        let chat = Some(LinkTarget::Topic("abc-123".into()));
        assert_eq!(parse_link("https://127.0.0.1:13333/topic/abc-123"), chat);
        assert_eq!(parse_link("topics://topic/abc-123"), chat);
        assert_eq!(chat.unwrap().token(), "topic_abc-123");
    }

    #[test]
    fn foreign_urls_are_left_alone() {
        for url in [
            "https://example.com/task/abc",
            "https://127.0.0.1:3333/",
            "https://127.0.0.1:3333/task/a/b",
            "https://127.0.0.1:3333/topic/a'%29",
            "file:///Users/x/task/abc",
            "topics://board/abc",
            "/Users/x/project",
        ] {
            assert_eq!(parse_link(url), None, "{url}");
        }
    }
}
