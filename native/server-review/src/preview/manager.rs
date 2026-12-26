//! The lifecycle of the previews: one server per card or chat, on a port of a
//! small pool, closed with its whole process tree.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};

use super::abort::AbortSignal;
use super::chat::{is_chat_source, ChatState, CHAT_SOURCE_PREFIX};
use super::gates::preview_port_range;
use super::idle::Idle;
use super::types::{ChatPreview, PreviewConfig, PreviewWorktree};
use crate::ports::preview::{HostResult, PreviewHost, PreviewProcess};

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn same_process(a: &Arc<dyn PreviewProcess>, b: &Arc<dyn PreviewProcess>) -> bool {
    std::ptr::addr_eq(Arc::as_ptr(a), Arc::as_ptr(b))
}

#[derive(Clone)]
pub(super) struct LivePreview {
    /// A task id, or `chat:<topicId>`.
    pub source_id: String,
    pub port: u16,
    pub url: String,
    pub process: Arc<dyn PreviewProcess>,
}

pub(super) enum Owner {
    Own,
    Foreign,
    Unknown,
}

pub(super) struct Inner<H> {
    pub host: H,
    pub media_dir: String,
    pub range: (u16, u16),
    pub ready_timeout_ms: i64,
    pub ready_poll_ms: u64,
    pub chat_idle_ms: u64,
    pub max_chats: usize,
    /// In the order they were started: the first chat is the oldest.
    pub live: Mutex<Vec<LivePreview>>,
    /// Ports picked and not yet in `live`: a preview being born is ours too, or
    /// the sweep would close it.
    pub reserved: Mutex<HashSet<u16>>,
    pub chats: Mutex<ChatState>,
    pub(super) idle: Mutex<Idle>,
}

/// Cheap to clone: every clone is the same manager. Needs a tokio runtime.
pub struct PreviewManager<H>(pub(super) Arc<Inner<H>>);

impl<H> Clone for PreviewManager<H> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<H: PreviewHost> PreviewManager<H> {
    pub fn new(host: H, config: PreviewConfig) -> Self {
        let range = config.port_range.unwrap_or_else(|| preview_port_range(std::env::var("TOPICS_PREVIEW_PORTS").ok().as_deref()));
        Self(Arc::new(Inner {
            host,
            media_dir: config.media_dir,
            range,
            ready_timeout_ms: config.ready_timeout_ms.unwrap_or(40_000),
            ready_poll_ms: config.ready_poll_ms.unwrap_or(500),
            chat_idle_ms: config.chat_idle_ms.unwrap_or(30 * 60_000),
            max_chats: config.max_chat_previews.unwrap_or(2).max(1),
            live: Mutex::default(),
            reserved: Mutex::default(),
            chats: Mutex::default(),
            idle: Mutex::default(),
        }))
    }

    pub fn host(&self) -> &H {
        &self.0.host
    }

    pub(super) fn log(&self, message: &str) {
        self.0.host.log(message, None);
    }

    pub(super) fn log_error(&self, message: &str, error: &dyn std::fmt::Display) {
        self.0.host.log(message, Some(&error.to_string()));
    }

    pub(super) fn live(&self, source_id: &str) -> Option<LivePreview> {
        lock(&self.0.live).iter().find(|p| p.source_id == source_id).cloned()
    }

    pub(super) fn take_live(&self, source_id: &str) -> Option<LivePreview> {
        let mut live = lock(&self.0.live);
        let at = live.iter().position(|p| p.source_id == source_id)?;
        Some(live.remove(at))
    }

    pub(super) fn used_ports(&self) -> HashSet<u16> {
        let mut used: HashSet<u16> = lock(&self.0.live).iter().map(|p| p.port).collect();
        used.extend(lock(&self.0.reserved).iter());
        used.extend(self.sleeping_ports());
        used
    }

    pub(super) async fn worktree_for(&self, source_id: &str) -> HostResult<Option<PreviewWorktree>> {
        match source_id.strip_prefix(CHAT_SOURCE_PREFIX) {
            Some(topic_id) => self.0.host.worktree_of_topic(topic_id).await,
            None => self.0.host.worktree_of(source_id).await,
        }
    }

    /// Who listens on `port`. `Unknown` is not an acquittal: the caller decides
    /// what a mistake costs.
    pub(super) async fn ownership(&self, port: u16, pid: Option<u32>, cwd: Option<&str>) -> Owner {
        let host = &self.0.host;
        let Ok(Some(listener)) = host.listener_pid(port).await else { return Owner::Unknown };
        if pid == Some(listener) {
            return Owner::Own;
        }
        let Some(cwd) = cwd.filter(|cwd| !cwd.is_empty()) else { return Owner::Foreign };
        // The listener is usually a descendant of the child (`bun run dev`): it has
        // another pid but inherits the worktree as its folder.
        let Some(found) = host.process_cwd(listener).await.ok().flatten().filter(|found| !found.is_empty()) else { return Owner::Foreign };
        let (found, expected) = tokio::join!(self.canonical(&found), self.canonical(cwd));
        if found == expected { Owner::Own } else { Owner::Foreign }
    }

    /// Without final slashes and with symlinks resolved, when possible: `lsof`
    /// answers with the real path, a worktree carries the one it was created with.
    pub(super) async fn canonical(&self, path: &str) -> String {
        let trimmed = path.trim_end_matches('/');
        let real = self.0.host.real_path(trimmed).await;
        real.as_deref().map_or(trimmed, |real| real.trim_end_matches('/')).to_owned()
    }

    /// The tree, not the handle: what was spawned is a launcher, and the server
    /// that holds the port is its descendant. The tree goes first, because once
    /// the launcher is dead no parentage leads to the server any more.
    pub(super) async fn kill_tree(&self, process: &Arc<dyn PreviewProcess>, source_id: &str) {
        if let Some(pid) = process.pid().filter(|pid| *pid != 0) {
            if let Err(error) = self.0.host.kill_tree(pid).await {
                self.log_error(&format!("[preview] killTree failed for {source_id}"), &error);
            }
        }
    }

    /// Closes a server that never became a preview.
    pub(super) async fn discard(&self, process: &Arc<dyn PreviewProcess>, source_id: &str) {
        self.kill_tree(process, source_id).await;
        let _ = process.kill();
    }

    /// Closes the preview of a task or of a chat ([`super::chat::chat_source_id`]).
    pub async fn teardown(&self, source_id: &str) {
        self.release(source_id).await;
        let Some(preview) = self.take_live(source_id) else { return };
        self.clear_idle(source_id);
        self.kill_tree(&preview.process, source_id).await;
        if let Err(error) = preview.process.kill() {
            self.log_error(&format!("[preview] kill failed for {source_id}"), &error);
        }
        self.0.host.unregister_process(source_id).await;
    }

    pub async fn teardown_all(&self) {
        let mut sources: Vec<String> = lock(&self.0.live).iter().map(|p| p.source_id.clone()).collect();
        sources.extend(self.sleeping());
        for source_id in sources {
            self.teardown(&source_id).await;
        }
    }

    /// Waits for the kills that `signal` set in motion.
    pub async fn abort_settled(&self, signal: &AbortSignal) {
        signal.settled().await;
    }

    /// The cards that have a live preview.
    pub fn list_tasks(&self) -> Vec<String> {
        lock(&self.0.live).iter().filter(|p| !is_chat_source(&p.source_id)).map(|p| p.source_id.clone()).collect()
    }

    pub fn list_chats(&self) -> Vec<ChatPreview> {
        lock(&self.0.live)
            .iter()
            .filter(|p| is_chat_source(&p.source_id))
            .map(|p| ChatPreview { topic_id: p.source_id[CHAT_SOURCE_PREFIX.len()..].to_owned(), port: p.port, url: p.url.clone() })
            .collect()
    }

    /// Closes the previews a dead server left behind, at boot, and returns the
    /// ports freed. Same recognition as the identity gate: who listens on a port
    /// of the pool from a known worktree is ours, unless the Processes panel
    /// claims it. Anybody else is never touched.
    pub async fn sweep_orphans(&self) -> Vec<u16> {
        let host = &self.0.host;
        let Ok(roots) = host.known_worktree_paths().await else { return Vec::new() };
        if roots.is_empty() {
            return Vec::new();
        }
        let mut known = HashSet::new();
        for root in &roots {
            known.insert(self.canonical(root).await);
        }
        let protected: HashSet<u32> = host.protected_pids().await.unwrap_or_default().into_iter().collect();
        let mut cleared = Vec::new();
        for port in self.0.range.0..=self.0.range.1 {
            // Read again for every port: a preview can be born during the sweep.
            if self.used_ports().contains(&port) {
                continue;
            }
            let Ok(Some(pid)) = host.listener_pid(port).await else { continue };
            if pid == 0 {
                continue;
            }
            if protected.contains(&pid) {
                self.log(&format!("[preview] sweep: :{port} tenuta da {pid}, che il pannello Processi rivendica — non la tocco"));
                continue;
            }
            let Some(cwd) = host.process_cwd(pid).await.ok().flatten().filter(|cwd| !cwd.is_empty()) else { continue };
            if !known.contains(&self.canonical(&cwd).await) {
                continue;
            }
            self.log(&format!("[preview] sweep: :{port} tenuta da {pid} in un worktree senza anteprima viva — la chiudo"));
            match host.kill_tree(pid).await {
                Ok(()) => cleared.push(port),
                Err(error) => self.log_error(&format!("[preview] sweep: killTree failed on :{port}"), &error),
            }
        }
        cleared
    }
}
