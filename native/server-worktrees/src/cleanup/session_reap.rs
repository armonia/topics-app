//! `server/services/worktree-session-reap.ts`: the worktree of a session that is
//! over goes at once, through the same checks as the idle sweep with no waiting.

use std::cell::RefCell;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use rusqlite::{params_from_iter, OptionalExtension};
use serde::Serialize;
use topics_server_core::Db;
use topics_server_core::js;

use super::disk::{exists, inside, quiet_git, real_text, Env, DAY_MS};
use super::gate::{CleanupGate, KeptFolder};
use super::idle::*;
use super::idle_sweep::*;
use super::processes::{open_paths_probe, stop_processes_inside};
use super::slim::SlimResult;
use crate::lifecycle::worktree_admin_dir;
use crate::ports::{OwnIgnored, SessionPorts, WorktreePorts};

const NO_WAIT: IdlePolicy = IdlePolicy { remove_after_days: f64::NEG_INFINITY, slim_after_hours: f64::NEG_INFINITY };
pub const SESSION_REAP_INTERVAL: Duration = Duration::from_secs(30 * 60);
/// `SUBAGENT_RESUME_WINDOW_MS` of `subagent-store.ts`: until then it can be resumed.
pub const RESUME_WINDOW_MS: i64 = DAY_MS;
/// `PERSON_ARCHIVE_REASONS` of `wake-adoption.ts`: a person closed the chat.
pub const PERSON_ARCHIVE_REASONS: [&str; 3] = ["archive", "bulk-archive", "tab-close"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SessionReapOutcome {
    pub removed: bool,
    /// Why it was kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub struct SessionReap<'a> {
    pub db: &'a Db,
    pub ports: &'a dyn WorktreePorts,
    pub host: &'a dyn SessionPorts,
    /// The worktree roots: nothing outside them is touched.
    pub roots: Vec<String>,
    /// Fixed by the tests; the clock otherwise.
    pub now_ms: Option<i64>,
    pub env: Env<'a>,
    pub switch_dir: Option<PathBuf>,
    /// The processes of the machine: `lsof` unless a test says otherwise.
    pub open_paths: &'a dyn Fn() -> Option<Vec<String>>,
    pub stop_inside: &'a dyn Fn(&[String]),
    /// The cleanup gate: asked before each folder; the round leaves its report there.
    pub gate: Option<&'a CleanupGate>,
}

/// The probe and the stop of production.
pub fn stop_with_grace(names: &[String]) {
    stop_processes_inside(names, Duration::from_secs(3));
}

pub fn machine_open_paths() -> Option<Vec<String>> {
    open_paths_probe()
}

/// `column` is one of `names` or below it, as an index range.
pub fn under_paths(column: &str, names: &[String]) -> (String, Vec<String>) {
    let windows = |n: &String| n.contains('\\') || (n.as_bytes().get(1) == Some(&b':') && n.as_bytes()[0].is_ascii_alphabetic());
    if names.iter().any(windows) {
        return ("1 = 1".into(), Vec::new());
    }
    let mut args = Vec::new();
    let mut parts = Vec::new();
    for name in names {
        let dir = name.trim_end_matches('/');
        parts.push(format!("({column} = ? OR ({column} >= ? AND {column} < ?))"));
        args.extend([dir.to_owned(), format!("{dir}/"), format!("{dir}0")]);
    }
    (parts.join(" OR "), args)
}

struct Chat {
    worktree_id: Option<String>,
    path: Option<String>,
    archived: bool,
    session_key: Option<String>,
    reason: Option<String>,
    child: bool,
}

struct Row {
    id: String,
    mode: Option<String>,
    archived_ref: Option<String>,
}

impl SessionReap<'_> {
    fn now(&self) -> i64 {
        self.now_ms.unwrap_or_else(js::now_ms)
    }

    fn is_below_a_root(&self, path: &str) -> bool {
        self.roots.iter().flat_map(|r| [r.clone(), real_text(r)]).any(|root| path != root && inside(path, &root))
    }

    /// The folders of sub-agents past their resume window and of chats a person archived.
    pub fn finished_session_paths(&self) -> Vec<String> {
        let since = js::iso_time(self.now() - RESUME_WINDOW_MS);
        let texts = |sql: &str, args: Vec<String>| {
            self.db.read_blocking(|c| {
                c.prepare(sql)?.query_map(params_from_iter(&args), |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()
            })
        };
        let kids = texts(
            "SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND state IN ('stopped', 'lost', 'retired') AND ended_at < ?",
            vec![since],
        );
        // An older schema that cannot answer the first question is not asked the second.
        let chats = match &kids {
            Err(_) => Vec::new(),
            Ok(_) => texts(
                "SELECT DISTINCT w.abs_path FROM retirements AS r
                 JOIN topics AS t ON r.kind = 'topic' AND r.ref_id = t.id
                 JOIN worktrees AS w ON w.id = t.worktree_id
                 WHERE t.archived = 1 AND r.reason IN (?, ?, ?)
                   AND w.mode <> 'reuse' AND w.archived_checkout_ref IS NULL",
                PERSON_ARCHIVE_REASONS.map(str::to_owned).to_vec(),
            )
            .unwrap_or_default(),
        };
        let mut seen = HashSet::new();
        let all = kids.unwrap_or_default().into_iter().chain(chats);
        all.filter(|p| self.is_below_a_root(p) && exists(p) && seen.insert(p.clone())).collect()
    }

    /// Who still uses the worktree: `Err` with the reason to keep it, else whether
    /// an archived chat is bound to its row.
    pub fn session_owners(&self, row_id: &str, names: &[String]) -> Result<bool, &'static str> {
        const FAILED: &str = "owner-probe-failed";
        let is_inside = |path: &str| names.iter().any(|n| inside(path, n) || inside(&real_text(path), n));
        let since = js::iso_time(self.now() - RESUME_WINDOW_MS);
        let (kids_in, mut args) = under_paths("cwd", names);
        args.insert(0, since);
        let kids = self.db.read_blocking(|c| {
            c.prepare(&format!(
                "SELECT cwd FROM subagents WHERE cwd IS NOT NULL
                 AND (state = 'running' OR (state IN ('stopped', 'lost', 'retired') AND ended_at >= ?)) AND ({kids_in})"
            ))?
            .query_map(params_from_iter(&args), |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()
        });
        if kids.map_err(|_| FAILED)?.iter().any(|cwd| is_inside(cwd)) {
            return Err("live-subagent");
        }
        let (chats_in, mut args) = under_paths("t.project_path", names);
        args.insert(0, row_id.to_owned());
        let chats = self.db.read_blocking(|c| {
            c.prepare(&format!(
                "SELECT t.worktree_id, t.project_path, COALESCE(t.archived, 0) <> 0, t.session_key, r.reason,
                   EXISTS (SELECT 1 FROM subagents AS s WHERE s.session_key = t.session_key)
                 FROM topics AS t LEFT JOIN retirements AS r ON r.kind = 'topic' AND r.ref_id = t.id
                 WHERE t.worktree_id = ? OR {chats_in}"
            ))?
            .query_map(params_from_iter(&args), |r| {
                Ok(Chat { worktree_id: r.get(0)?, path: r.get(1)?, archived: r.get(2)?, session_key: r.get(3)?, reason: r.get(4)?, child: r.get(5)? })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        });
        let mut bound = false;
        for chat in chats.map_err(|_| FAILED)? {
            let linked = chat.worktree_id.as_deref() == Some(row_id);
            if !linked && !chat.path.as_deref().is_some_and(is_inside) {
                continue;
            }
            let answering = chat.session_key.as_deref().is_some_and(|key| !key.is_empty() && self.host.chat_active(key));
            if !chat.archived || answering {
                return Err(if linked { "bound-chat" } else { "live-chat" });
            }
            if linked {
                if !chat.child && !chat.reason.as_deref().is_some_and(|r| PERSON_ARCHIVE_REASONS.contains(&r)) {
                    return Err("bound-chat");
                }
                bound = true;
            } else if !chat.child && chat.worktree_id.is_none_or(|id| id.is_empty()) {
                return Err("bound-chat");
            }
        }
        Ok(bound)
    }

    fn registry_row(&self, names: &[String]) -> Result<Option<Row>, ()> {
        for name in names {
            let row = self.db.read_blocking(|c| {
                c.query_row("SELECT id, mode, archived_checkout_ref FROM worktrees WHERE abs_path = ? LIMIT 1", [name], |r| {
                    Ok(Row { id: r.get(0)?, mode: r.get(1)?, archived_ref: r.get(2)? })
                })
                .optional()
            });
            if let Some(row) = row.map_err(|_| ())? {
                return Ok(Some(row));
            }
        }
        Ok(None)
    }

    /// The branch ref or the commit HEAD names, read off the admin folder.
    fn checkout_ref(&self, path: &str) -> Option<String> {
        let head = std::fs::read_to_string(worktree_admin_dir(path.as_ref())?.join("HEAD")).ok()?;
        let head = head.trim();
        if head.starts_with("ref: refs/heads/") {
            return head.strip_prefix("ref: ").map(str::to_owned);
        }
        let is_sha = matches!(head.len(), 40 | 64) && head.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        is_sha.then(|| head.to_owned())
    }

    fn linked_card(&self, row_id: &str) -> Result<Option<String>, String> {
        self.db
            .read_blocking(|c| {
                c.query_row(
                    "SELECT tasks.id FROM tasks JOIN topics ON topics.id = tasks.assigned_topic_id
                     WHERE topics.worktree_id = ? AND COALESCE(tasks.archived, 0) = 0
                       AND tasks.status IN ('backlog', 'todo', 'in_progress', 'review') LIMIT 1",
                    [row_id],
                    |r| r.get(0),
                )
                .optional()
            })
            .map_err(|error| error.to_string())
    }

    /// Removes the worktree `cwd` is in, or says why it stays.
    pub fn reap(&self, cwd: &str) -> SessionReapOutcome {
        match self.try_reap(cwd) {
            Ok(()) => SessionReapOutcome { removed: true, reason: None },
            Err(reason) => SessionReapOutcome { removed: false, reason: Some(reason) },
        }
    }

    fn try_reap(&self, cwd: &str) -> Result<(), String> {
        let dir = self.switch_dir.clone().unwrap_or_else(|| sweep_report_dir(self.env));
        if idle_sweep_off_reason(self.env, &dir).is_some() {
            return Err("off".into());
        }
        if self.host.list_only() {
            return Err("list-only".into());
        }
        let (code, top) = quiet_git(cwd, &["rev-parse", "--show-toplevel"]);
        if code != 0 || top.is_empty() {
            return Err("not-a-worktree".into());
        }
        let entry = list_worktrees(&top).into_iter().find(|e| e.path == top).filter(|e| !e.is_main).ok_or("main-checkout")?;
        let mut names = vec![top.clone()];
        let real = real_text(&top);
        if real != top {
            names.push(real);
        }
        if !names.iter().any(|n| self.is_below_a_root(n)) {
            return Err("outside-root".into());
        }
        let row = self.registry_row(&names).map_err(|()| "registry-unreadable")?.ok_or("not-registered")?;
        if row.mode.as_deref() == Some("reuse") {
            return Err("reuse-row".into());
        }
        if row.archived_ref.is_some_and(|r| !r.is_empty()) {
            return Err("archived-checkout".into());
        }
        self.session_owners(&row.id, &names)?;
        let archive_ref = self.checkout_ref(&top).ok_or("archive-ref-unreadable")?;
        let branch_ref = entry.branch.as_ref().map(|b| format!("refs/heads/{b}"));
        if Some(&archive_ref).filter(|r| r.starts_with("refs/heads/")) != branch_ref.as_ref() {
            return Err("archive-ref-unreadable".into());
        }
        self.linked_card(&row.id).map_err(|error| format!("error: {error}"))?;
        let round = ReapRound { reap: self, row_id: &row.id, names: &names, entry: &entry, archive_ref: &archive_ref, late_keep: RefCell::default(), stamped: RefCell::default() };
        let report = run_idle_sweep(
            self.ports,
            &round,
            std::slice::from_ref(&entry),
            &SweepOptions {
                now_ms: self.now(),
                policy: NO_WAIT,
                apply: true,
                list_only: &|| self.host.list_only(),
                open_paths: Some(Vec::new()),
                unlock_topics_locks: true,
                env: self.env,
                switch_dir: Some(dir),
                gate: self.gate,
            },
        );
        let removed = report.removed.count > 0;
        if round.stamped.take() {
            self.host.finish_removal(&row.id, removed);
        } else if removed {
            self.host.forget_row(&row.id);
        }
        if removed {
            return Ok(());
        }
        if let Some(reason) = round.late_keep.take() {
            return Err(reason);
        }
        if let Some(kept) = report.unsaved.first() {
            return Err(kept.reason.clone());
        }
        if !report.flagged.is_empty() {
            return Err("unpublished-commits".into());
        }
        if let Some(error) = report.errors.first() {
            return Err(format!("error: {}", error.message));
        }
        let first = report.skipped.0.first().or(report.removal_blocked.0.first());
        Err(first.map_or("kept", |(reason, _)| reason.as_str()).to_owned())
    }

    /// One pass over the finished sessions: `(removed, kept)`.
    pub fn round(&self) -> (usize, usize) {
        let (mut removed, mut kept) = (0, 0);
        let mut reasons: Vec<(String, usize)> = Vec::new();
        let mut folders: Vec<KeptFolder> = Vec::new();
        if let Some(gate) = self.gate {
            gate.begin();
        }
        for path in self.finished_session_paths() {
            let Some(reason) = self.reap(&path).reason else {
                removed += 1;
                continue;
            };
            kept += 1;
            folders.push(KeptFolder { path, reason: reason.clone() });
            match reasons.iter_mut().find(|(known, _)| *known == reason) {
                Some(entry) => entry.1 += 1,
                None => reasons.push((reason, 1)),
            }
        }
        if let Some(gate) = self.gate {
            gate.report(&reasons, &folders);
        }
        let listed: Vec<String> = reasons.iter().map(|(reason, n)| format!("{reason} {n}")).collect();
        let why = if kept > 0 { format!(" ({})", listed.join(", ")) } else { String::new() };
        self.host.log(&format!("[worktree-reap] round: {removed} removed, {kept} kept{why}"));
        (removed, kept)
    }
}

/// One worktree going through the sweep, with its owners asked again on the way.
struct ReapRound<'a> {
    reap: &'a SessionReap<'a>,
    row_id: &'a str,
    names: &'a [String],
    entry: &'a WorktreeEntry,
    archive_ref: &'a str,
    /// Why it stays after all.
    late_keep: RefCell<Option<String>>,
    /// The row carries the archive ref and has to be settled.
    stamped: RefCell<bool>,
}

impl ReapRound<'_> {
    fn recheck(&self) -> Result<bool, String> {
        let bound = self.reap.session_owners(self.row_id, self.names)?;
        if self.reap.checkout_ref(&self.entry.path).as_deref() != Some(self.archive_ref) {
            return Err("checkout-ref-changed".into());
        }
        if self.active_card(&self.entry.path, self.entry.branch.as_deref()) != ActiveCard::Free {
            return Err("active-card-or-unknown".into());
        }
        Ok(bound)
    }
}

impl IdleHost for ReapRound<'_> {
    fn active_card(&self, path: &str, branch: Option<&str>) -> ActiveCard {
        match self.reap.linked_card(self.row_id) {
            Err(_) => ActiveCard::Unknown,
            Ok(Some(id)) => ActiveCard::Held(id),
            Ok(None) => active_card_over(self.reap.db, self.reap.ports, path, branch),
        }
    }
    fn landed_by_pr(&self, branch: &str, tip: &str, repo: &str) -> bool {
        self.reap.host.landed_by_pr(branch, tip, repo)
    }
    fn own_ignored(&self, path: &str, repo: &str) -> OwnIgnored {
        self.reap.ports.own_ignored(path.as_ref(), Some(repo.as_ref()))
    }
}

impl SweepHost for ReapRound<'_> {
    /// A worktree that stays keeps its dependencies: its session may come back.
    fn slim(&self, _: &dyn WorktreePorts, _: &str) -> SlimResult {
        SlimResult::default()
    }
    fn open_paths(&self) -> Option<Vec<String>> {
        (self.reap.open_paths)()
    }
    fn stop_inside(&self, names: &[String]) {
        match self.recheck() {
            Ok(_) => (self.reap.stop_inside)(names),
            Err(reason) => *self.late_keep.borrow_mut() = Some(reason),
        }
    }
    fn before_remove(&self, _: &WorktreeEntry) -> Result<bool, String> {
        if self.late_keep.borrow().is_some() {
            return Ok(false);
        }
        match self.recheck() {
            Err(reason) => {
                *self.late_keep.borrow_mut() = Some(reason);
                Ok(false)
            }
            Ok(false) => Ok(true),
            Ok(true) => {
                self.reap.host.begin_removal(self.row_id, self.archive_ref)?;
                *self.stamped.borrow_mut() = true;
                Ok(true)
            }
        }
    }
}

/// Runs `round` after `first`, then every `every`, until the handle is dropped.
/// A round that takes longer than the interval skips the ticks it covered.
pub struct Repeating(Option<Sender<()>>);

impl Repeating {
    pub fn start(first: Duration, every: Duration, round: impl Fn() + Send + 'static) -> std::io::Result<Repeating> {
        let (stop, stopped) = channel::<()>();
        let born = Instant::now();
        std::thread::Builder::new().name("worktree-reap".into()).spawn(move || {
            let mut next = born + first;
            let mut ticks = 1;
            while let Err(RecvTimeoutError::Timeout) = stopped.recv_timeout(next.saturating_duration_since(Instant::now())) {
                round();
                while born + every * ticks <= Instant::now() {
                    ticks += 1;
                }
                next = born + every * ticks;
            }
        })?;
        Ok(Repeating(Some(stop)))
    }
}

impl Drop for Repeating {
    fn drop(&mut self) {
        self.0.take();
    }
}
