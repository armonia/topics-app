//! `services/preview-idle.ts` and `lib/preview-standby.ts`: a preview nobody has
//! opened for half an hour goes to sleep. Its server tree is closed and its port
//! held by a listener of a few bytes, whose first request starts the preview
//! again on the same port.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use super::chat::is_chat_source;
use super::manager::{lock, PreviewManager};
use crate::ports::preview::PreviewHost;

pub const PREVIEW_IDLE_MS: i64 = 30 * 60_000;

const HEADER: &str = "x-preview-standby";

/// It polls from the page already loaded: while the preview boots nothing
/// listens, and a plain reload would stop on the browser's error page.
fn page() -> String {
    format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Preview</title>\n\
         <body style=\"font:14px system-ui;margin:2rem\">Starting the preview again, this page reloads by itself.\n\
         <script>setInterval(function(){{fetch(location.href,{{cache:\"no-store\"}}).then(function(r){{if(!r.headers.get(\"{HEADER}\"))location.reload()}}).catch(function(){{}})}},3000)</script></body>"
    )
}

/// What is kept about quiet and sleeping previews.
#[derive(Default)]
pub(super) struct Idle {
    /// Since when each live preview has had nobody connected.
    seen: HashMap<String, i64>,
    asleep: HashMap<String, (u16, JoinHandle<()>)>,
}

/// Answers on a sleeping preview's port until it is stopped; `on_request` once,
/// after that answer has left.
async fn stand_by(listener: TcpListener, on_request: Arc<dyn Fn() + Send + Sync>) {
    let asked = Arc::new(AtomicBool::new(false));
    while let Ok((mut socket, _)) = listener.accept().await {
        let (asked, on_request) = (asked.clone(), on_request.clone());
        tokio::spawn(async move {
            let mut head = [0u8; 2048];
            if !matches!(tokio::time::timeout(Duration::from_secs(5), socket.read(&mut head)).await, Ok(Ok(n)) if n > 0) {
                return;
            }
            let body = page();
            let answer = format!(
                "HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/html; charset=utf-8\r\nretry-after: 5\r\n{HEADER}: 1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(answer.as_bytes()).await;
            let _ = socket.shutdown().await;
            if !asked.swap(true, Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(100)).await;
                on_request();
            }
        });
    }
}

impl<H: PreviewHost> PreviewManager<H> {
    pub(super) fn sleeping_ports(&self) -> Vec<u16> {
        lock(&self.0.idle).asleep.values().map(|(port, _)| *port).collect()
    }

    pub(super) fn sleeping(&self) -> Vec<String> {
        lock(&self.0.idle).asleep.keys().cloned().collect()
    }

    /// The port of a sleeping preview, freed for whoever starts it again (or
    /// drops it).
    pub(super) async fn release(&self, source_id: &str) -> Option<u16> {
        let (port, listener) = lock(&self.0.idle).asleep.remove(source_id)?;
        listener.abort();
        // The socket is closed once the task is gone.
        let _ = listener.await;
        Some(port)
    }

    /// Closes a preview until somebody opens its link again.
    pub(super) async fn sleep(&self, source_id: &str) {
        let preview = self.live(source_id);
        lock(&self.0.idle).seen.remove(source_id);
        let Some(preview) = preview else { return };
        self.teardown(source_id).await;
        let listener = match TcpListener::bind(("127.0.0.1", preview.port)).await {
            Ok(listener) => listener,
            Err(error) => return self.log_error(&format!("[preview] cannot hold :{} for a sleeping preview", preview.port), &error),
        };
        let (manager, id, runtime) = (self.clone(), source_id.to_owned(), tokio::runtime::Handle::current());
        let on_request: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let (manager, id) = (manager.clone(), id.clone());
            runtime.spawn(async move { manager.wake(&id).await });
        });
        let task = tokio::spawn(stand_by(listener, on_request));
        lock(&self.0.idle).asleep.insert(source_id.to_owned(), (preview.port, task));
    }

    /// Waking can change the deep link (a fresh preview seeds fresh data): a card
    /// pointing at this port follows it.
    async fn wake(&self, source_id: &str) {
        let url = match self.boot_preview(source_id, None).await {
            Ok(boot) => match boot.outcome {
                Ok(url) => url,
                Err(reason) => return self.log(&format!("[preview] {source_id} did not wake: {reason}")),
            },
            Err(error) => return self.log_error(&format!("[preview] {source_id} did not wake"), &error),
        };
        if is_chat_source(source_id) {
            return;
        }
        let Some(port) = self.live(source_id).map(|p| p.port) else { return };
        let current = self.0.host.current_output_url(source_id).await.ok().flatten();
        if current.is_some_and(|current| current.contains(&format!(":{port}"))) {
            if let Err(error) = self.0.host.set_output_url(source_id, Some(&url)).await {
                self.log_error(&format!("[preview] the link of {source_id} was not updated"), &error);
            }
        }
    }

    /// Puts to sleep the previews nobody has opened for half an hour. Call on a
    /// timer. A host that cannot tell who is connected closes nothing.
    pub async fn sweep_idle(&self) {
        let live: Vec<(String, u16)> = lock(&self.0.live).iter().map(|p| (p.source_id.clone(), p.port)).collect();
        for (source_id, port) in &live {
            let visitor = self.0.host.has_visitor(*port).await;
            let now = self.0.host.now_ms();
            let quiet_since = {
                let mut idle = lock(&self.0.idle);
                match idle.seen.get(source_id) {
                    Some(since) if visitor == Some(false) => Some(*since),
                    _ => {
                        idle.seen.insert(source_id.clone(), now);
                        None
                    }
                }
            };
            if quiet_since.is_some_and(|since| now - since >= PREVIEW_IDLE_MS) {
                self.log(&format!("[preview] {source_id}: nobody has opened :{port} for {} min, closing it until somebody does", PREVIEW_IDLE_MS / 60_000));
                self.sleep(source_id).await;
            }
        }
        lock(&self.0.idle).seen.retain(|id, _| live.iter().any(|(live, _)| live == id));
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicI64;
    use std::sync::Mutex;

    use super::*;
    use crate::ports::preview::{HostResult, PreviewProcess};
    use crate::preview::abort::AbortSignal;
    use crate::preview::types::{PreviewCommand, PreviewConfig, PreviewPage, PreviewWorktree, RegisteredPreview, ReviewNote, StepOutcome, VisualProofRequest};

    #[derive(Default)]
    struct World {
        now: AtomicI64,
        spawned: Mutex<Vec<u16>>,
        links: Mutex<Vec<String>>,
    }

    #[derive(Clone)]
    struct Host(Arc<World>);

    /// The server: it "listens" without a socket, so the port stays for the standby.
    struct Server(AtomicBool);

    impl PreviewProcess for Server {
        fn pid(&self) -> Option<u32> {
            None
        }
        fn alive(&self) -> bool {
            self.0.load(Ordering::SeqCst)
        }
        fn kill(&self) -> HostResult<()> {
            self.0.store(false, Ordering::SeqCst);
            Ok(())
        }
        fn tail(&self) -> String {
            String::new()
        }
    }

    impl PreviewHost for Host {
        async fn worktree_of(&self, _: &str) -> HostResult<Option<PreviewWorktree>> {
            Ok(Some(PreviewWorktree { id: "w".into(), abs_path: "/w".into(), branch_name: None, project_id: "p".into(), mode: "branch".into() }))
        }
        async fn worktree_of_topic(&self, _: &str) -> HostResult<Option<PreviewWorktree>> {
            Ok(None)
        }
        async fn touches_interface(&self, _: &PreviewWorktree) -> HostResult<bool> {
            Ok(false)
        }
        fn resolve_command(&self, _: &str, _: &PreviewWorktree) -> HostResult<Option<PreviewCommand>> {
            Ok(Some(PreviewCommand { cmd: vec!["serve".into(), "{port}".into()], deep_link_path: "/".into(), ..Default::default() }))
        }
        async fn admit_chat_preview(&self) -> HostResult<Option<String>> {
            Ok(None)
        }
        fn spawn(&self, argv: &[String], _: &str, _: &BTreeMap<String, String>) -> HostResult<Arc<dyn PreviewProcess>> {
            self.0.spawned.lock().unwrap().push(argv[1].parse().unwrap());
            Ok(Arc::new(Server(AtomicBool::new(true))))
        }
        async fn run_step(&self, _: &[String], _: &str, _: &BTreeMap<String, String>, _: i64, _: Option<&AbortSignal>) -> HostResult<StepOutcome> {
            unimplemented!()
        }
        async fn kill_tree(&self, _: u32) -> HostResult<()> {
            Ok(())
        }
        async fn listener_pid(&self, _: u16) -> HostResult<Option<u32>> {
            Ok(None)
        }
        async fn process_cwd(&self, _: u32) -> HostResult<Option<String>> {
            Ok(None)
        }
        async fn real_path(&self, _: &str) -> Option<String> {
            None
        }
        async fn known_worktree_paths(&self) -> HostResult<Vec<String>> {
            Ok(Vec::new())
        }
        async fn protected_pids(&self) -> HostResult<Vec<u32>> {
            Ok(Vec::new())
        }
        async fn register_process(&self, _: &RegisteredPreview) {}
        async fn unregister_process(&self, _: &str) {}
        async fn probe(&self, _: &str) -> HostResult<bool> {
            Ok(true)
        }
        async fn fetch_page(&self, _: &str) -> Option<PreviewPage> {
            None
        }
        fn read_deep_link(&self, _: &str) -> HostResult<Option<String>> {
            Ok(None)
        }
        fn ensure_media_dir(&self) -> HostResult<()> {
            Ok(())
        }
        async fn screenshot(&self, _: &str, _: &str, _: u32) -> HostResult<bool> {
            unimplemented!()
        }
        fn screenshot_failure(&self) -> Option<String> {
            None
        }
        fn blank_shot(&self, _: &str) -> HostResult<bool> {
            unimplemented!()
        }
        async fn empty_app_shell(&self, _: &str) -> bool {
            false
        }
        async fn current_output_url(&self, _: &str) -> HostResult<Option<String>> {
            Ok(self.0.spawned.lock().unwrap().first().map(|port| format!("http://localhost:{port}/")))
        }
        async fn set_output_url(&self, _: &str, url: Option<&str>) -> HostResult<()> {
            self.0.links.lock().unwrap().extend(url.map(str::to_string));
            Ok(())
        }
        async fn current_preview_image(&self, _: &str) -> HostResult<Option<String>> {
            Ok(None)
        }
        async fn set_preview_image(&self, _: &str, _: &str) -> HostResult<()> {
            Ok(())
        }
        async fn retire_preview(&self, _: &str, _: &str) -> HostResult<()> {
            Ok(())
        }
        async fn add_review_note(&self, _: &str, _: ReviewNote) -> HostResult<()> {
            Ok(())
        }
        async fn post_chat_message(&self, _: &str, _: &str, _: &[String]) -> HostResult<()> {
            Ok(())
        }
        fn holds_own_evidence(&self, _: Option<&str>, _: bool) -> bool {
            false
        }
        async fn needs_visual_proof(&self, _: &str, _: &PreviewWorktree) -> HostResult<bool> {
            Ok(false)
        }
        async fn write_visual_proof(&self, _: VisualProofRequest<'_>) -> HostResult<Option<String>> {
            Ok(None)
        }
        fn log(&self, _: &str, _: Option<&str>) {}
        async fn has_visitor(&self, _: u16) -> Option<bool> {
            Some(false)
        }
        fn now_ms(&self) -> i64 {
            self.0.now.load(Ordering::SeqCst)
        }
    }

    async fn get(port: u16) -> String {
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        socket.write_all(b"GET / HTTP/1.1\r\nhost: localhost\r\n\r\n").await.unwrap();
        let mut said = String::new();
        socket.read_to_string(&mut said).await.unwrap();
        said
    }

    /// @covers TURN-CEILING-04
    #[tokio::test(flavor = "multi_thread")]
    async fn a_preview_nobody_opens_sleeps_and_the_first_request_wakes_it_on_its_port() {
        let port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        let host = Host(Arc::default());
        let config = PreviewConfig {
            media_dir: "/unused".into(),
            port_range: Some((port, port)),
            chat_idle_ms: None,
            max_chat_previews: None,
            ready_timeout_ms: Some(1_000),
            ready_poll_ms: Some(10),
        };
        let manager = PreviewManager::new(host.clone(), config);
        assert!(manager.boot_preview("card", None).await.unwrap().outcome.is_ok());

        manager.sweep_idle().await;
        host.0.now.store(PREVIEW_IDLE_MS - 1, Ordering::SeqCst);
        manager.sweep_idle().await;
        assert_eq!(manager.list_tasks(), ["card"], "closed before its half hour");
        host.0.now.store(PREVIEW_IDLE_MS, Ordering::SeqCst);
        manager.sweep_idle().await;
        assert!(manager.list_tasks().is_empty());
        assert_eq!((manager.sleeping(), manager.used_ports().contains(&port)), (vec!["card".to_string()], true));

        let said = get(port).await;
        assert!(said.starts_with("HTTP/1.1 503") && said.contains("x-preview-standby: 1"), "{said}");
        for _ in 0..200 {
            if !host.0.links.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(manager.list_tasks(), ["card"]);
        assert!(manager.sleeping().is_empty());
        assert_eq!(*host.0.spawned.lock().unwrap(), [port, port]);
        assert_eq!(*host.0.links.lock().unwrap(), [format!("http://localhost:{port}/")]);
        manager.teardown_all().await;
    }
}
