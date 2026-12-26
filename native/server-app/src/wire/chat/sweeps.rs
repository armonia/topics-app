//! Two sweeps on a timer: the chats that said they are done are archived, and
//! the idle checkouts of native chats are removed.

use std::borrow::Cow;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::Method;
use serde_json::json;
use tokio::runtime::Handle;
use topics_server_chat::api::TurnLedger;
use topics_server_chat::external::finished_session_archive::{
    has_open_todos, parse_phrases, session_is_live, sweep_finished_sessions, LiveProbes, DEFAULT_FINISHED_PHRASES,
};
use topics_server_chat::ports::{Checkouts, GitOut};
use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_chat::resume::native_chat_sweep::{NativeChatSweeper, SweepGate, SweepOptions, NATIVE_CHAT_SWEEP_EVERY_MS};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::services::app_settings::get_app_settings;
use topics_server_shared::shared::direct_endpoints::is_direct_provider_name;
use topics_server_worktrees::api as wt;

use super::git::{read_git, Changes};
use super::ports::Role;
use super::resume::open_connection;
use super::route;
use super::state::lock;
use crate::wire::worktrees::cleanup_gate;
use crate::App;
use topics_server_chat::ports::ResumeRole;

const FINISHED_EVERY: Duration = Duration::from_secs(5 * 60);
const CHECKOUTS_FIRST_AFTER: Duration = Duration::from_secs(5 * 60);
const CHECKOUTS_TICK: Duration = Duration::from_secs(10 * 60);

/// The sessions with a turn open or a stream running.
fn busy_sessions(app: &App) -> Vec<String> {
    app.services
        .find::<Mutex<TurnLedger>>()
        .map(|l| lock(&l).snapshot().open.into_iter().map(|s| s.session_key).collect())
        .unwrap_or_default()
}

struct Probes<'a> {
    app: &'a Arc<App>,
    db: &'a Connection,
}

impl LiveProbes for Probes<'_> {
    fn turn_running(&self, session_key: &str) -> bool {
        busy_sessions(self.app).iter().any(|s| s == session_key)
            || self.app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    /// A CLI may hold background work of its own. When nobody here can say its
    /// process is gone, the chat counts as live: it is not archived on a guess.
    fn cli_background(&self, session_key: &str) -> bool {
        let provider: Option<String> = self
            .db
            .query_row("SELECT provider FROM topics WHERE session_key = ?", [session_key], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
            .flatten();
        if provider.as_deref().is_some_and(is_direct_provider_name) {
            return false;
        }
        match self.app.services.find::<Registry>() {
            Some(registry) => registry.child_alive_for_sweep(session_key) == Some(true),
            None => true,
        }
    }

    fn child_agent(&self, session_key: &str) -> bool {
        let found: Result<i64, _> = self.db.query_row("SELECT COUNT(*) FROM subagents WHERE parent_session_key = ? AND state = 'running'", [session_key], |r| r.get(0));
        found.map_or(true, |n| n > 0)
    }

    fn command_running(&self, _session_key: &str) -> bool {
        // This process starts no `run_command` of its own.
        false
    }

    fn open_todos(&self, session_key: &str) -> bool {
        has_open_todos(self.db, session_key, &Changes::new(self.app.clone())).unwrap_or(true)
    }
}

fn finished_pass(app: &Arc<App>, handle: &Handle) -> Result<(), String> {
    let db = open_connection(app)?;
    let phrases = match get_app_settings(&db).finished_session_phrases {
        None => DEFAULT_FINISHED_PHRASES.iter().map(|p| p.to_string()).collect(),
        Some(raw) if raw.trim().eq_ignore_ascii_case("off") => Vec::new(),
        Some(raw) => parse_phrases(Some(&raw)),
    };
    let probes = Probes { app, db: &db };
    let archive = |id: &str| {
        let answer = handle.block_on(route::send(app, Method::PATCH, &format!("/api/topics/{id}"), json!({ "archived": true }).to_string()))?;
        answer.status().is_success().then_some(()).ok_or_else(|| format!("PATCH answered {}", answer.status()))
    };
    let done = sweep_finished_sessions(&db, &phrases, now_ms(), &|key| session_is_live(&probes, key), &archive, &|line| eprintln!("{line}"))
        .map_err(|e| e.to_string())?;
    if !done.is_empty() {
        eprintln!("[finished-session] {} chat(s) archived", done.len());
    }
    Ok(())
}

struct Folders {
    scratch: PathBuf,
}

impl Checkouts for Folders {
    fn salvage(&self, path: &Path, repo: &Path) -> Option<String> {
        topics_server_worktrees::api::salvage_checkout(path, repo)
    }
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOut {
        // `worktree remove` and the salvage write: not the read-only door.
        if args.iter().any(|a| matches!(*a, "worktree" | "commit-tree" | "update-ref")) {
            return match std::process::Command::new("git").arg("-C").arg(cwd).args(args).output() {
                Ok(out) => GitOut { code: out.status.code().unwrap_or(-1), stdout: String::from_utf8_lossy(&out.stdout).into_owned() },
                Err(error) => GitOut { code: -1, stdout: error.to_string() },
            };
        }
        let (code, stdout) = read_git(&cwd.to_string_lossy(), args);
        GitOut { code, stdout }
    }
    fn scratch_dir(&self) -> PathBuf {
        self.scratch.clone()
    }
    fn scratch_id(&self, session_key: &str) -> String {
        sha1_hex(session_key.as_bytes())[..16].to_string()
    }
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        topics_server_tasks::side::cards::worktree_discard::worktree_repo_of(path)
    }
}

/// `scratchDir("native-chat")` under the worktree root: the environment, then
/// the setting, then `<topics home>/worktrees`.
fn scratch_dir(db: &Connection) -> PathBuf {
    let from_env = std::env::var("TOPICS_WORKTREES_DIR").ok().filter(|d| !d.is_empty()).map(PathBuf::from);
    let chosen = || {
        let raw: Option<String> = db.query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get(0)).ok().flatten();
        raw.map(|r| PathBuf::from(r.trim())).filter(|p| p.is_absolute())
    };
    from_env.or_else(chosen).unwrap_or_else(|| topics_server_core::dirs::topics_home().join("worktrees")).join("_scratch").join("native-chat")
}

/// SHA-1, as `scratchId` names the folder of a chat.
fn sha1_hex(data: &[u8]) -> String {
    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for block in message.chunks_exact(64) {
        let mut w = [0u32; 80];
        for (i, word) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let next = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*word);
            (e, d, c, b, a) = (d, c, b.rotate_left(30), a, next);
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e]) {
            *slot = slot.wrapping_add(value);
        }
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

pub(super) fn start(app: Arc<App>, handle: Handle) {
    let finished = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(FINISHED_EVERY);
        if let Err(error) = finished_pass(&finished, &handle) {
            eprintln!("[finished-session] sweep failed: {error}");
        }
    });
    // A quiet copy shares the folders with the real server: it removes none.
    if Role.refusal().is_some() {
        Role.quiet_skip("native-chat checkout sweep");
        return;
    }
    std::thread::spawn(move || {
        let sweeper = NativeChatSweeper::new(NATIVE_CHAT_SWEEP_EVERY_MS);
        let gate = Arc::new(NativeChatGate(cleanup_gate(&app.ctx.db, wt::CleanupRoad::NativeChat)));
        std::thread::sleep(CHECKOUTS_FIRST_AFTER);
        loop {
            let locks = app.services.get::<NativeChatLocks>();
            match open_connection(&app) {
                Ok(db) => {
                    let folders = Folders { scratch: scratch_dir(&db) };
                    let live = || busy_sessions(&app);
                    let listed = gate.clone();
                    let options = SweepOptions { list_only: Arc::new(move || listed.0.list_only()), gate: Some(gate.clone()), ..SweepOptions::default() };
                    if let Some(report) = sweeper.maybe_sweep(&folders, &locks, &live, options) {
                        eprintln!("[native-chat-sweep] {report:?}");
                    }
                }
                Err(error) => eprintln!("[native-chat-sweep] no database: {error}"),
            }
            std::thread::sleep(CHECKOUTS_TICK);
        }
    });
}

/// The native-chat road's gate: the mode in force, the rule and the Trash.
struct NativeChatGate(wt::CleanupGate);

impl NativeChatGate {
    fn folder(path: &Path, repo: &Path, branch: Option<&str>) -> wt::CleanupFolder {
        let text = |p: &Path| p.to_string_lossy().into_owned();
        wt::CleanupFolder { path: text(path), repo: text(repo), branch: branch.map(str::to_owned), id: None }
    }
}

impl SweepGate for NativeChatGate {
    fn begin(&self) {
        self.0.begin();
    }
    fn unsaved(&self, path: &Path, repo: &Path, branch: Option<&str>) -> Option<String> {
        self.0.unsaved(&Self::folder(path, repo, branch), false)
    }
    fn remove(&self, path: &Path, repo: &Path, branch: Option<&str>) -> Option<String> {
        self.0.remove(&Self::folder(path, repo, branch))
    }
    fn report(&self, kept: &[(PathBuf, Cow<'static, str>)]) {
        let mut reasons: Vec<(String, usize)> = Vec::new();
        for (_, why) in kept {
            match reasons.iter_mut().find(|(known, _)| known == why) {
                Some(entry) => entry.1 += 1,
                None => reasons.push((why.to_string(), 1)),
            }
        }
        let folders: Vec<wt::KeptFolder> =
            kept.iter().map(|(path, why)| wt::KeptFolder { path: path.to_string_lossy().into_owned(), reason: why.to_string() }).collect();
        self.0.report(&reasons, &folders);
    }
}

#[cfg(test)]
mod tests {
    use super::sha1_hex;

    #[test]
    fn the_folder_of_a_chat_is_named_with_sha1() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(sha1_hex(&[b'a'; 64]), "0098ba824b5c16427bd7a1122a5a442a25ec644d");
    }
}
