//! The opening sequence of `open_browser_pane` (`server/routes/browser-open-pane-flow.ts`)
//! and the opening a page op does on its own (`browser-auto-open.ts`): announce,
//! wait for a pane, or for the page the desktop app mounts off screen, then
//! navigate, and say truthfully where the view landed.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::machine::upload_allowlist::is_inside_root;
use topics_server_chat::external::topic_browser_teardown::topic_sheet_url;
use topics_server_chat_around::browser_bridge::{announce, filing_chat_of, wait_for_attached_pane, PANE_WAIT_MS};
use topics_server_chat_around::ports::{decode_uri_component, BrowserHost, OpenPaneOutcome, OpenPaneRequest, RouteAnswer};
use topics_server_core::{dirs, js::now_ms};

use crate::wire::browser::pages;
use crate::App;

const MEDIA_REF_PREFIX: &str = "/api/media?path=";
/// Files a pane shows as themselves; anything else is a page and gets a photo.
const SHOWN_FILES: [&str; 10] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "mp4", "webm", "mov", "pdf"];
/// Minimum delay between two openings a page op makes on the same context.
pub const AUTO_OPEN_RETRY_MS: i64 = 60_000;

const PANE_WAIT: Duration = Duration::from_millis(PANE_WAIT_MS);
const LSOF_WAIT: Duration = Duration::from_secs(5);

/// The road that works for a surface that does not write where the person reads.
fn surface_note(surface: &str) -> &'static str {
    match surface {
        "agent" => "Nobody is looking at this page: it is filed, minimized, in the window of a chat. To show the person what you opened, return its file path to whoever launched you so it reaches them in a message.",
        "card" => "This is a card session: the pane is a tab of the task, not a message. To show the reviewer a file or a screenshot, attach it (update_task preview_image, comment_task media).",
        _ => "This is a terminal session: there is no message to carry the image, only the pane next to the terminal.",
    }
}

fn is_blank(url: &str) -> bool {
    matches!(url.trim().to_lowercase().as_str(), "" | "about:blank" | "about:srcdoc" | "about:newtab")
}

/// `blankPaneFailure`: a blank view after a real request is a failure nobody raised.
fn blank_failure(requested: &str, reached: &str) -> Option<String> {
    if is_blank(requested) || !is_blank(reached) {
        return None;
    }
    let reached = if reached.is_empty() { "about:blank" } else { reached };
    Some(format!(
        "the pane is still on {reached}: \"{requested}\" never loaded. Nothing was shown to the user. A local file must be served over /api/media (the file:// scheme cannot be rendered here), and a local port must be listening."
    ))
}

/// `settledUrl`: a relative reference stays one, or the tab would be pinned to
/// the origin this client happened to use.
fn settled_url(requested: &str, reached: &str) -> String {
    let same = requested.starts_with('/')
        && reqwest::Url::parse(reached).is_ok_and(|u| format!("{}{}", u.path(), u.query().map(|q| format!("?{q}")).unwrap_or_default()) == requested);
    if same || reached.is_empty() { requested } else { reached }.to_owned()
}

/// What the opening leaves in the message: the served file itself, else one
/// photo, copied where nobody prunes. A bonus: the page is open either way.
async fn shown_media(app: &Arc<App>, url: &str, context: &str) -> Option<String> {
    if let Some(reference) = url.strip_prefix(MEDIA_REF_PREFIX) {
        let path = decode_uri_component(reference).ok()?;
        let extension = Path::new(&path).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        if SHOWN_FILES.contains(&extension.as_str()) {
            return Some(path);
        }
    }
    let shot = pages::dispatch(app, "browser_screenshot", json!({}), context).await.ok()?;
    let taken = PathBuf::from(shot["path"].as_str().filter(|_| shot.get("error").is_none())?);
    let dir = dirs::topics_home().join("media").join("browser").join("opened");
    tokio::fs::create_dir_all(&dir).await.ok()?;
    let kept = dir.join(format!("{}-{}", now_ms(), taken.file_name()?.to_string_lossy()));
    tokio::fs::copy(&taken, &kept).await.ok()?;
    Some(kept.to_string_lossy().into_owned())
}

fn answer(status: u16, body: Value) -> OpenPaneOutcome {
    OpenPaneOutcome { answer: RouteAnswer { status, body }, thrown: None }
}

pub async fn open_pane(app: &Arc<App>, host: &impl BrowserHost, request: OpenPaneRequest) -> OpenPaneOutcome {
    let (context, url) = (request.context_id.as_str(), request.url.as_str());
    let fatal = request.navigation_fatal != Some(false);
    announce(&request.announce, url, host);
    let mut attached = wait_for_attached_pane(host, context, PANE_WAIT).await;
    let (mut resolved, mut title, mut failure) = (url.to_owned(), String::new(), None);
    let stays = request.keep_page && pages::live_url(app, context).as_deref() == Some(url);
    // No window took it: the app of this Mac mounts the page before it is
    // navigated. Its answer is asked again, or a forced pane would follow.
    if !attached && !stays && pages::mounted(app, context).await {
        attached = host.pane_attached(context);
    }
    if !stays {
        match pages::dispatch(app, "browser_open", json!({ "url": url }), context).await {
            Ok(went) => {
                if let Some(error) = went["error"].as_str().filter(|e| !e.is_empty()) {
                    if fatal {
                        return answer(502, json!({ "error": error }));
                    }
                    failure = Some(error.to_owned());
                }
                if let Some(reached) = went["url"].as_str().filter(|u| !u.is_empty()) {
                    resolved = settled_url(url, reached);
                }
                title = went["title"].as_str().unwrap_or_default().to_owned();
            }
            Err(error) if fatal => return OpenPaneOutcome { thrown: Some(error.clone()), ..answer(500, json!({ "error": error })) },
            Err(error) => failure = Some(error),
        }
    }
    // The answer is the pane's, not the request's.
    if let Some(blank) = blank_failure(url, &resolved).filter(|_| failure.is_none()) {
        if fatal {
            return answer(502, json!({ "error": blank }));
        }
        failure = Some(blank);
        resolved = url.to_owned();
    }
    if resolved != url {
        announce(&request.announce, &resolved, host);
    }
    let visible = failure.is_none() && (attached || (request.force_open != Some(false) && force_open(host, context, &resolved, request.host_topic_id.as_deref()).await));
    // No photo for a page nobody asked to open again: it is kept for good.
    let media = if failure.is_some() || stays { None } else { shown_media(app, url, context).await };
    let port = port_warning(&resolved, request.project_path.as_ref().and_then(Value::as_str)).await;
    let warning: Vec<String> = failure.map(|f| format!("navigation failed: {f}")).into_iter().chain(port).collect();
    let mut body = json!({ "url": resolved, "title": request.title.unwrap_or(title), "visible": visible, "contextId": context });
    if let Some(media) = media {
        body["media"] = media.into();
    }
    if let Some(surface) = request.surface {
        body["note"] = surface_note(surface).into();
    }
    if !warning.is_empty() {
        body["warning"] = warning.join(" ").into();
    }
    answer(200, body)
}

/// When the announcement mounted nothing, the primary window is asked to.
async fn force_open(host: &impl BrowserHost, context: &str, url: &str, shown_in: Option<&str>) -> bool {
    let mut frame = json!({ "type": "browser:force-open", "contextId": context, "url": url });
    if let Some(shown_in) = shown_in {
        frame["hostTopicId"] = shown_in.into();
    }
    host.broadcast(frame);
    wait_for_attached_pane(host, context, PANE_WAIT).await
}

/// `localhost:PORT` with the port written out.
fn loopback_port(url: &str) -> Option<u16> {
    let url = reqwest::Url::parse(url).ok()?;
    url.port().filter(|_| matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
}

async fn lsof(args: &[&str]) -> Option<String> {
    let run = tokio::process::Command::new("/usr/sbin/lsof").args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    Some(String::from_utf8_lossy(&tokio::time::timeout(LSOF_WAIT, run).await.ok()?.ok()?.stdout).into_owned())
}

/// The dev server of another project, or nobody at all, behind a local port
/// (`server/lib/port-project-owner.ts`). Said, never a refusal.
async fn port_warning(url: &str, project: Option<&str>) -> Option<String> {
    let port = loopback_port(url)?;
    let field = |out: &str, tag: char| out.lines().find_map(|l| l.strip_prefix(tag).map(str::to_owned));
    let listener = lsof(&["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fpc"]).await.unwrap_or_default();
    let Some(pid) = field(&listener, 'p') else {
        return Some(format!("⚠ Nothing answers on port {port} right now. The page is likely blank or erroring; check that its dev server is running."));
    };
    let project = project.filter(|p| !p.is_empty())?;
    let cwd = field(&lsof(&["-a", "-d", "cwd", "-Fn", "-p", &pid]).await?, 'n').filter(|c| !c.is_empty())?;
    // The owner may run from the root of the repository and the caller from a folder of it, or the reverse.
    if is_inside_root(&cwd, project) || is_inside_root(project, &cwd) {
        return None;
    }
    let command = field(&listener, 'c').unwrap_or_default();
    Some(format!("⚠ Port {port} is served by pid {pid} ({command}) from another project ({cwd}), not the one this session is working in. You may be looking at the wrong app's dev server."))
}

/// `maybeOpenPaneForPageOp`: whether a page op mounts the chat's pane first, and
/// on which address.
///
/// A native page at rest or asleep has no socket and looks absent, while it holds what
/// was typed in it: it is woken and never navigated (NATDEL-07). The address is the
/// one the chat's window last showed, before the one of the last `open_browser_pane`.
pub async fn auto_open_url(app: &App, host: &impl BrowserHost, tool: &str, topic: &Value, context: &str, last: Option<i64>) -> Option<String> {
    let skipped = tool == "browser_status" || context.starts_with("term-") || host.is_agent_owned(topic);
    if skipped || host.pane_attached(context) || pages::reclaim(app, context).await || host.native_pane(context) {
        return None;
    }
    let live = pages::live_url(app, context).filter(|url| url != "about:blank");
    let window = filing_chat_of(host, topic);
    let sheet = || tokio::task::block_in_place(|| app.ctx.db.read_blocking(|db| Ok(topic_sheet_url(db, &window, context)))).ok().flatten();
    let url = live.or_else(sheet).or_else(|| topic["browserState"]["url"].as_str().filter(|u| !u.is_empty()).map(str::to_owned))?;
    last.is_none_or(|at| host.now_ms() - at >= AUTO_OPEN_RETRY_MS).then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_view_still_blank_is_a_failure_and_a_reference_stays_relative() {
        assert!(blank_failure("https://a/", "about:blank").unwrap().contains("never loaded"));
        assert_eq!(blank_failure("about:blank", ""), None);
        assert_eq!(blank_failure("https://a/", "https://a/"), None);
        assert_eq!(settled_url("/api/media?path=%2Fx", "http://127.0.0.1:13333/api/media?path=%2Fx"), "/api/media?path=%2Fx");
        assert_eq!(settled_url("https://a/", "https://b/"), "https://b/");
        assert_eq!(settled_url("https://a/", ""), "https://a/");
    }

    #[test]
    fn only_a_local_address_with_its_port_is_looked_up() {
        assert_eq!(loopback_port("http://localhost:3000/x"), Some(3000));
        assert_eq!(loopback_port("http://[::1]:3000/"), Some(3000));
        assert_eq!(loopback_port("http://localhost/"), None);
        assert_eq!(loopback_port("https://example.com:8443/"), None);
    }
}
