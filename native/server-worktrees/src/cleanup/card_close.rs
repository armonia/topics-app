//! `server/services/card-close-cleanup.ts`: a card closes, its folders go
//! (WORKTREE-22). No timed job: whoever closes a card tells [`CardCloser::close`],
//! and within a minute its checkouts and its evidence folder are in the Trash, or
//! the card says why one stayed. An archived chat's evidence folder takes the same
//! road (WORKTREE-23): whoever archives a chat tells [`CardCloser::close_chat`].
//! So do the loose folders of `media/` that the card or chat wrote (`loose_folders.rs`).
//!
//! A checkout goes only when the one rule of `saved.rs` finds nothing to lose, with
//! one fact the timed roads do not have: the card's own chats are over.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use topics_server_core::chat_evidence::{chat_attachments_dir, chat_evidence_dir, sessions_writing_into};
use topics_server_core::rusqlite::{self, OptionalExtension};
use topics_server_core::{js, media_owner, Db};

use super::card_evidence::{card_attachments_dir, card_evidence_dir, remove_card_evidence};
use super::chat_evidence::keep_shown_evidence;
use super::disk::{canonical_text, exists, inside};
use super::gate::{CleanupGate, CleanupRoad, GateOptions, TrashDoor};
use super::process_cwds::ProcessRead;
use super::runner::{mode_of, subagent_cwds};
use super::saved::CleanupFolder;
use crate::ports::{NoteKind, RunnerPorts, StoredRow, WorktreePorts};

/// What tells a chat from a card in the line: a card's id never carries it.
const CHAT: &str = "chat:";
fn chat_owner(topic_id: &str) -> String {
    format!("chat-evidence/{topic_id}")
}

/// Why a folder stays when the question about the card's turn got no answer.
const UNANSWERED: &str = "il dispatcher non ha risposto, non si sa se un turno dell'agente è in corso";

/// The waits before each attempt; their sum stays under a minute. A land still
/// queued or running uses the checkout: the closer looks again after `land_wait`.
/// A dispatcher that does not answer is asked again after `unanswered_wait`.
#[derive(Debug, Clone)]
pub struct CloseWaits {
    pub attempts: Vec<Duration>,
    pub land_wait: Duration,
    pub max_land_waits: u32,
    pub unanswered_wait: Duration,
    pub max_unanswered_waits: u32,
}

impl Default for CloseWaits {
    fn default() -> Self {
        let attempts = [1_000, 10_000, 35_000].map(Duration::from_millis).to_vec();
        CloseWaits {
            attempts,
            land_wait: Duration::from_secs(10),
            max_land_waits: 180,
            unanswered_wait: Duration::from_secs(60),
            max_unanswered_waits: 60,
        }
    }
}

struct Due {
    at: Instant,
    attempt: usize,
    land_waits: u32,
    unanswered_waits: u32,
}

#[derive(Default)]
struct Line {
    due: HashMap<String, Due>,
    working: bool,
}

pub struct CardCloser {
    host: Arc<dyn RunnerPorts>,
    pub(super) db: Db,
    pub(super) data_dir: PathBuf,
    /// A second root that may still hold evidence folders.
    former_dir: OnceLock<PathBuf>,
    pub(super) gate: CleanupGate,
    pub(super) trash: Option<TrashDoor>,
    waits: CloseWaits,
    line: Mutex<Line>,
    more: Condvar,
}

/// No process list on Windows: each folder is asked whether it can be moved instead.
fn open_paths(host: &dyn RunnerPorts) -> ProcessRead {
    if cfg!(windows) { Ok(Vec::new()) } else { host.read_open_paths() }
}

/// Windows cannot say where a process works, but it refuses to rename a folder
/// somebody is in: that refusal, asked before anything is touched, is the answer.
pub(super) fn refuses_to_move(path: &Path) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    let mut probe = path.as_os_str().to_owned();
    probe.push(".closing");
    if std::fs::rename(path, &probe).is_err() {
        return Some("un processo o un file aperto nella cartella".into());
    }
    let back = std::fs::rename(&probe, path);
    back.err().map(|error| format!("la cartella è rimasta come {}: {error}", probe.to_string_lossy()))
}

impl CardCloser {
    /// `data_dir`: where the evidence folders are.
    pub fn new(host: Arc<dyn RunnerPorts>, ports: Arc<dyn WorktreePorts>, db: Db, data_dir: PathBuf, waits: CloseWaits) -> Arc<Self> {
        let (mode_host, held_host, read_host) = (host.clone(), host.clone(), host.clone());
        let trash = host.trash();
        let gate = CleanupGate::new(GateOptions {
            road: CleanupRoad::CardClose,
            // A closed card never loosens the rule: whatever the rounds may do, here it is `saved` or nothing.
            mode: Box::new(move || match mode_of(&mode_host.settings()) {
                super::GcMode::List => super::GcMode::List,
                _ => super::GcMode::Saved,
            }),
            held: Box::new(move || held_host.settings().held),
            db: Some(db.clone()),
            trash: trash.clone(),
            read_processes: Box::new(move || open_paths(&*read_host)),
            own_ignored: Box::new(move |path, repo| ports.own_ignored(path, Some(repo))),
            clock: js::now_ms,
            report_dir: host.report_dir(),
        });
        Arc::new(CardCloser { host, db, data_dir, former_dir: OnceLock::new(), gate, trash, waits, line: Mutex::default(), more: Condvar::new() })
    }

    /// Cleans the evidence folders found under `root` too, each keeping its attachments beside it.
    pub fn also_clean(&self, root: PathBuf) {
        if root != self.data_dir {
            let _ = self.former_dir.set(root);
        }
    }

    /// The current root first: stored paths are rewritten by their tail, and its files are the ones that open.
    pub(super) fn roots(&self) -> impl Iterator<Item = &Path> {
        std::iter::once(self.data_dir.as_path()).chain(self.former_dir.get().map(PathBuf::as_path))
    }

    fn line(&self) -> MutexGuard<'_, Line> {
        self.line.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The card became done or was archived. Returns at once; a card already in
    /// line stays where it is. Nothing here can fail the closing.
    pub fn close(self: &Arc<Self>, task_id: &str) {
        self.queue(task_id);
    }

    /// The chat was archived: its evidence folder goes. Returns at once and never
    /// fails the archive.
    pub fn close_chat(self: &Arc<Self>, topic_id: &str) {
        let has_folder = |root: &Path| chat_evidence_dir(root, topic_id).exists() || !media_owner::folders_of(&root.join("media"), &chat_owner(topic_id)).is_empty();
        if !topic_id.is_empty() && self.roots().any(has_folder) {
            self.queue(&format!("{CHAT}{topic_id}"));
        }
    }

    fn queue(self: &Arc<Self>, task_id: &str) {
        let Some(first) = self.waits.attempts.first() else { return };
        let mut line = self.line();
        line.due.entry(task_id.to_owned()).or_insert(Due { at: Instant::now() + *first, attempt: 0, land_waits: 0, unanswered_waits: 0 });
        if line.working {
            return self.more.notify_all();
        }
        line.working = true;
        let me = self.clone();
        if let Err(error) = std::thread::Builder::new().name("card-close".into()).spawn(move || me.work()) {
            line.working = false;
            eprintln!("[card-close] no thread, the folders of {task_id} stay: {error}");
        }
    }

    /// The evidence folders of cards closed and chats archived while the server was
    /// down. The folder of an open card or chat is left alone by the turn itself.
    pub fn close_leftovers(self: &Arc<Self>) {
        let ids = |of_any: PathBuf| -> Vec<String> {
            let Some(names) = of_any.parent().and_then(|root| std::fs::read_dir(root).ok()) else { return Vec::new() };
            names.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()
        };
        for root in self.roots() {
            for id in ids(card_evidence_dir(root, "any")) {
                self.close(&id);
            }
            for id in ids(chat_evidence_dir(root, "any")) {
                self.close_chat(&id);
            }
            for folder in media_owner::loose_folders(&root.join("media")) {
                for (owner, _) in media_owner::owners(&folder) {
                    match owner.split_once('/') {
                        Some(("card-evidence", id)) => self.close(id),
                        Some(("chat-evidence", id)) => self.close_chat(id),
                        _ => {}
                    }
                }
            }
        }
    }

    /// Takes each card or chat when it is due, one at a time, until none is left.
    fn work(&self) {
        loop {
            let (task, due) = {
                let mut line = self.line();
                loop {
                    let Some((task, at)) = line.due.iter().min_by_key(|(_, due)| due.at).map(|(task, due)| (task.clone(), due.at)) else {
                        line.working = false;
                        return;
                    };
                    let left = at.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        // It keeps its place while it is judged: a second notice adds nothing.
                        let due = line.due.get(&task).map(|due| (due.attempt, due.land_waits, due.unanswered_waits)).unwrap_or_default();
                        break (task, due);
                    }
                    line = self.more.wait_timeout(line, left).unwrap_or_else(|poisoned| poisoned.into_inner()).0;
                }
            };
            let next = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.turn(&task, due.0, due.1, due.2))).unwrap_or_else(|_| {
                eprintln!("[card-close] {task}: the cleanup failed, its folders stay");
                None
            });
            let mut line = self.line();
            match next {
                Some(due) => drop(line.due.insert(task, due)),
                None => drop(line.due.remove(&task)),
            }
        }
    }

    /// One attempt on a card; when to try again, or `None` when it is over.
    fn turn(&self, task_id: &str, attempt: usize, land_waits: u32, unanswered_waits: u32) -> Option<Due> {
        if let Some(topic_id) = task_id.strip_prefix(CHAT) {
            return self.chat_turn(topic_id, attempt);
        }
        // Reopened meanwhile: the folders are the card's again.
        if !self.is_closed(task_id) {
            return None;
        }
        if land_waits < self.waits.max_land_waits && self.host.land_pending(task_id) {
            return Some(Due { at: Instant::now() + self.waits.land_wait, attempt, land_waits: land_waits + 1, unanswered_waits });
        }
        let kept = self.clean(task_id);
        // Reopened while the folders were judged: nothing to say on a card that is at work again.
        if kept.is_empty() || !self.is_closed(task_id) {
            return None;
        }
        // No answer says nothing about the card: it does not spend an attempt.
        if unanswered_waits < self.waits.max_unanswered_waits && kept.iter().any(|k| k.contains(UNANSWERED)) {
            return Some(Due { at: Instant::now() + self.waits.unanswered_wait, attempt, land_waits: 0, unanswered_waits: unanswered_waits + 1 });
        }
        if let Some(wait) = self.waits.attempts.get(attempt + 1) {
            return Some(Due { at: Instant::now() + *wait, attempt: attempt + 1, land_waits: 0, unanswered_waits });
        }
        let lines: Vec<String> = kept.iter().map(|k| format!("- {k}")).collect();
        if let Err(error) = self.host.comment(task_id, &format!("Pulizia alla chiusura:\n{}", lines.join("\n")), NoteKind::Once) {
            self.host.warn(&format!("[card-close] comment failed: {error}"));
        }
        self.host.announce_task(task_id);
        None
    }

    /// A read that fails is a card nobody can call closed.
    pub(super) fn is_closed(&self, task_id: &str) -> bool {
        let row = self.db.read_blocking(|c| {
            c.query_row("SELECT status, COALESCE(archived, 0) FROM tasks WHERE id = ?", [task_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).optional()
        });
        matches!(row, Ok(Some((status, archived))) if status == "done" || archived != 0)
    }

    /// The card's claim on its folders, asked again right before one goes: a
    /// removal can wait in a queue.
    fn taken_back(&self, task_id: &str) -> Option<String> {
        if !self.is_closed(task_id) {
            return Some("la card è stata riaperta".into());
        }
        match self.host.in_flight_answer(task_id) {
            None => return Some(UNANSWERED.into()),
            Some(true) => return Some("un turno dell'agente è ancora in corso".into()),
            Some(false) => {}
        }
        // The dispatcher knows only its own turns: a person may be talking to the
        // card's agent after the close, and between two commands no process shows it.
        match self.chats_of(task_id) {
            Err(error) => Some(format!("lettura fallita: {error}")),
            Ok(chats) => chats.iter().any(|key| self.host.turn_running(key)).then(|| "un turno nella chat della card è ancora in corso".to_owned()),
        }
    }

    /// The sessions of the card's chat and of each attempt's.
    pub(super) fn chats_of(&self, task_id: &str) -> Result<Vec<String>, String> {
        let sql = "SELECT session_key FROM topics WHERE session_key IS NOT NULL AND id IN (
             SELECT assigned_topic_id FROM tasks WHERE id = ?1 UNION SELECT topic_id FROM task_attempts WHERE task_id = ?1)";
        self.db
            .read_blocking(|c| c.prepare(sql)?.query_map([task_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>())
            .map_err(|e| e.to_string())
    }

    /// A terminal, a script or a session at work in the folder.
    pub(super) fn held(&self, path: &str) -> Option<String> {
        let canonical = canonical_text(path);
        let within = |dir: &str| inside(dir, path) || inside(dir, &canonical);
        if subagent_cwds(&self.db).iter().chain(&self.host.live_cwds()).any(|cwd| !cwd.is_empty() && within(cwd)) {
            return Some("un terminale o un agente lavora nella cartella".into());
        }
        if self.host.owned_scripts().iter().any(|s| s.pid > 0 && !s.project_path.is_empty() && inside(&s.project_path, path)) {
            return Some("uno script avviato da Topics gira nella cartella".into());
        }
        self.host.external_active(path).then(|| "una sessione esterna lavora nella cartella".to_owned())
    }

    /// Every checkout the card worked in: its chat's and each attempt's. Only under
    /// Topics' own roots: one a person made elsewhere is never touched.
    fn checkouts_of(&self, task_id: &str) -> Result<Vec<StoredRow>, String> {
        let ids: HashSet<String> = self
            .db
            .read_blocking(|c| {
                c.prepare(
                    "SELECT t.worktree_id FROM tasks c JOIN topics t ON t.id = c.assigned_topic_id WHERE c.id = ?1
                     UNION SELECT worktree_id FROM task_attempts WHERE task_id = ?1",
                )?
                .query_map([task_id], |r| r.get::<_, Option<String>>(0))?
                .filter_map(rusqlite::Result::transpose)
                .collect::<rusqlite::Result<_>>()
            })
            .map_err(|e| e.to_string())?;
        // Roots nobody could read say of no folder whose it is: they all stay.
        let roots = self.host.roots().ok_or("le cartelle di Topics non si leggono")?;
        let ours = |path: &str| roots.all().iter().any(|root| inside(path, root));
        let live = |w: &StoredRow| w.archived_checkout_ref.as_deref().unwrap_or("").is_empty() && exists(&w.abs_path);
        Ok(self.host.rows()?.into_iter().filter(|w| ids.contains(&w.id) && live(w) && ours(&w.abs_path)).collect())
    }

    /// `None` when the checkout is gone, else why it stays.
    fn remove_checkout(&self, task_id: &str, w: &StoredRow) -> Option<String> {
        let repo = self.host.projects().into_iter().find(|p| p.id == w.project_id).map(|p| p.path).filter(|p| !p.is_empty());
        let Some(repo) = repo else { return Some("progetto sconosciuto".into()) };
        let path = w.abs_path.as_str();
        let folder = CleanupFolder { id: Some(w.id.clone()), path: path.to_owned(), repo, branch: w.branch_name.clone(), closed_card: Some(task_id.to_owned()) };
        if let Some(why) = self.held(path).or_else(|| self.gate.unsaved(&folder, false)).or_else(|| refuses_to_move(Path::new(path))) {
            return Some(why);
        }
        let said: Mutex<Option<String>> = Mutex::default();
        let note = |why: Option<String>| {
            said.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone_from(&why);
            why
        };
        let held_now = || note(self.taken_back(task_id).or_else(|| self.held(path)).or_else(|| self.gate.unsaved(&folder, false)));
        let take = || note(self.gate.remove(&folder));
        let gone = self.host.delete_worktree(&w.id, false, false, &held_now, Some(&take));
        match gone {
            Ok(true) if !exists(path) => None,
            Err(error) => Some(format!("lettura fallita: {error}")),
            Ok(_) => Some(said.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner()).unwrap_or_else(|| "la rimozione è stata rifiutata".into())),
        }
    }

    pub(super) fn process_inside(&self, path: &str) -> Option<String> {
        let canonical = canonical_text(path);
        match open_paths(&*self.host) {
            Err(unread) => Some(format!("processi non leggibili: {unread}")),
            Ok(all) => all.iter().find(|p| inside(&p.cwd, path) || inside(&p.cwd, &canonical)).map(|p| {
                format!("processo nella cartella: {}", if p.command.is_empty() { "senza nome" } else { &p.command })
            }),
        }
    }

    /// The evidence folder passes the same questions as a checkout, then leaves
    /// through the gate.
    fn remove_evidence(&self, task_id: &str, root: &Path) -> Option<String> {
        let dir = &card_evidence_dir(root, task_id);
        let path = dir.to_string_lossy();
        let why = self.taken_back(task_id).or_else(|| self.held(&path)).or_else(|| self.process_inside(&path)).or_else(|| refuses_to_move(dir));
        if why.is_some() {
            return why;
        }
        self.gate.remove_plain(dir, &|| {
            // The gate has already refused where there is no Trash.
            let trash = self.trash.as_ref()?;
            // Asked again: measuring the folder took its time.
            let used = self.taken_back(task_id).or_else(|| self.held(&path)).or_else(|| self.process_inside(&path));
            used.or_else(|| remove_card_evidence(&self.db, task_id, dir, &card_attachments_dir(root, task_id), trash))
        })
    }

    pub(super) fn is_archived_chat(&self, topic_id: &str) -> bool {
        let row = self.db.read_blocking(|c| {
            c.query_row("SELECT COALESCE(archived, 0) FROM topics WHERE id = ?", [topic_id], |r| r.get::<_, i64>(0)).optional()
        });
        matches!(row, Ok(Some(archived)) if archived != 0)
    }

    /// A reopened chat keeps its folder, and so does one somebody is still writing into.
    fn chat_taken_back(&self, topic_id: &str) -> Option<String> {
        if !self.is_archived_chat(topic_id) {
            return Some("la chat è stata riaperta".into());
        }
        match self.db.read_blocking(|c| sessions_writing_into(c, topic_id)) {
            Err(error) => Some(format!("lettura fallita: {error}")),
            Ok(chats) => chats.iter().any(|key| self.host.turn_running(key)).then(|| "un turno è ancora in corso".to_owned()),
        }
    }

    /// One attempt on an archived chat; a folder that stays is only said in the log.
    fn chat_turn(&self, topic_id: &str, attempt: usize) -> Option<Due> {
        if !self.is_archived_chat(topic_id) {
            return None;
        }
        let why = self.clean_chat(topic_id)?;
        if !self.is_archived_chat(topic_id) {
            return None;
        }
        if let Some(wait) = self.waits.attempts.get(attempt + 1) {
            return Some(Due { at: Instant::now() + *wait, attempt: attempt + 1, land_waits: 0, unanswered_waits: 0 });
        }
        self.host.warn(&format!("[chat-archive] evidence of {topic_id} stays: {why}"));
        None
    }

    /// The same questions a card's evidence folder passes; `None` when it is gone.
    fn clean_chat(&self, topic_id: &str) -> Option<String> {
        // Every root is tried: one folder that stays must not hold the other.
        let kept: Vec<String> = self.roots().filter_map(|root| self.clean_chat_under(root, topic_id)).collect();
        kept.into_iter().next()
    }

    /// The chat's evidence folder and the loose ones it wrote.
    fn clean_chat_under(&self, root: &Path, topic_id: &str) -> Option<String> {
        let evidence = self.clean_chat_evidence(root, topic_id);
        let loose = self.clean_loose(root, &chat_owner(topic_id), &|| self.chat_taken_back(topic_id));
        evidence.or_else(|| loose.into_iter().next().map(|(_, why)| why))
    }

    fn clean_chat_evidence(&self, root: &Path, topic_id: &str) -> Option<String> {
        let dir = chat_evidence_dir(root, topic_id);
        if !dir.exists() {
            return None;
        }
        let path = dir.to_string_lossy();
        let in_use = || self.chat_taken_back(topic_id).or_else(|| self.held(&path)).or_else(|| self.process_inside(&path));
        if let Some(why) = in_use().or_else(|| refuses_to_move(&dir)) {
            return Some(why);
        }
        let kept = self.gate.remove_plain(&dir, &|| {
            let trash = self.trash.as_ref()?;
            // Asked again: measuring the folder took its time.
            if let Some(why) = in_use() {
                return Some(why);
            }
            let attachments = chat_attachments_dir(root, topic_id);
            if let Some(why) = keep_shown_evidence(&self.db, topic_id, &dir, &attachments, &|| self.chat_taken_back(topic_id)) {
                return Some(why);
            }
            match trash(&dir) {
                Err(error) => Some(format!("Cestino: {error}")),
                Ok(()) if dir.exists() => Some("Cestino: la cartella è ancora lì".into()),
                Ok(()) => None,
            }
        });
        self.gate.report(&[], &[]);
        kept
    }

    /// What stayed, one line each; empty when the card left nothing behind.
    fn clean(&self, task_id: &str) -> Vec<String> {
        if let Some(why) = self.taken_back(task_id) {
            return vec![why];
        }
        if let Err(error) = self.host.teardown_preview(task_id) {
            self.host.warn(&format!("[card-close] the preview of {task_id} was not stopped: {error}"));
        }
        let mut kept = Vec::new();
        match self.checkouts_of(task_id) {
            Err(error) => kept.push(format!("le copie di lavoro restano: lettura fallita: {error}")),
            Ok(checkouts) => {
                for w in &checkouts {
                    if let Some(why) = self.remove_checkout(task_id, w) {
                        kept.push(format!("la copia di lavoro `{}` resta: {why}", w.abs_path));
                    }
                }
            }
        }
        // The evidence outlives a checkout that stayed: whoever picks the work up may need it.
        if kept.is_empty() {
            for root in self.roots() {
                for (folder, why) in self.clean_loose(root, &format!("card-evidence/{task_id}"), &|| self.taken_back(task_id)) {
                    kept.push(format!("la cartella `{}` resta: {why}", folder.display()));
                }
                let dir = card_evidence_dir(root, task_id);
                if !dir.exists() {
                    continue;
                }
                if let Some(why) = self.remove_evidence(task_id, root) {
                    kept.push(format!("la cartella di prova `{}` resta: {why}", dir.display()));
                }
            }
        }
        self.gate.report(&[], &[]);
        kept
    }
}
