//! `RunnerPorts` of the collector over this server.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use topics_server_attention::api::{system_subject, AttentionStore};
use topics_server_core::js;
use topics_server_dispatcher::engine::Handle;
use topics_server_core::rusqlite::{self, OptionalExtension};
use topics_server_db::{notification_log::update_notification_by_dedupe_key, SystemEnv};
use topics_server_landing::api::LandingPhase;
use topics_server_prompt::service::PromptService;
use topics_server_tasks::{AddCommentArgs, TaskService};
use topics_server_worktrees::api::{
    self as wt, GcSettings, NewRow, NewWorktree, OwnedRoots, WorktreeManager, WorktreePatch,
};
use topics_server_worktrees::cleanup::disk::parse_date;
use topics_server_worktrees::ports::{Dirt, KnownProject, MergedPullPorts, NoteKind, OwnedScript, Release, RunnerPorts, StoredRow, TaskCheckout};

use super::super::landing::LandingDesk;
use super::super::review::{card_worktree, hostname, on_board, updated_frame, Previews};
use super::super::tasks::Board;
use super::host::{Branches, Neighbours};

/// How long the cleanup waits for the dispatcher to say if a card has a turn. It asks
/// while it holds the project's place in the worktree queue. A sub-agent coming back to
/// its checkout waits for that place holding the turn of the sub-agents, and the
/// dispatcher may be waiting for that turn: without a limit none of the three moves.
///
/// Ten seconds is the beat of the dispatcher's own pass (`RECONCILE_BEAT`): a card in hand
/// keeps it for seconds, and one that has not answered for a whole beat is on something
/// slow (a git command there may take 30 seconds) or stuck. Too short costs little: the
/// folder stays and a later attempt or round asks again. Too long keeps the others still.
pub(super) const ANSWER_WITHIN: Duration = Duration::from_secs(10);

pub struct Collector(pub Arc<Neighbours>);

/// The last write of the CLI transcript of a session, in milliseconds. Every
/// project folder is looked into, not only the one of the current cwd of the
/// chat as Bun does: a transcript filed elsewhere makes the card look fresher,
/// never older, so this only ever keeps more.
fn transcript_mtime(home: &Path, session: &str) -> Option<i64> {
    // The id becomes a file name.
    if session.is_empty() || !session.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return None;
    }
    let file = format!("{session}.jsonl");
    let folders = std::fs::read_dir(home.join(".claude").join("projects")).ok()?;
    folders
        .flatten()
        .filter_map(|folder| std::fs::metadata(folder.path().join(&file)).and_then(|m| m.modified()).ok())
        .filter_map(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .filter_map(|since| i64::try_from(since.as_millis()).ok())
        .max()
}

impl Collector {
    fn manager(&self) -> Result<Arc<WorktreeManager>, String> {
        self.0.find::<WorktreeManager>().ok_or_else(|| "not wired: server-worktrees::WorktreeManager".into())
    }

    /// `recordSystemNotice`: one row per cause and cycle. False when it was not written.
    fn system_notice(&self, notice: &wt::Notice) -> bool {
        let dedupe = format!("system:{}:{}", notice.key, notice.cycle);
        let (title, body, key) = (notice.title.clone(), notice.body.clone(), dedupe.clone());
        let rewritten = self
            .0
            .block_on(self.0.db.write(move |c| Ok(update_notification_by_dedupe_key(c, &SystemEnv, &key, &title, Some(&body)))))
            .unwrap_or(false);
        if rewritten {
            return true;
        }
        let Some(store) = self.0.find::<Mutex<AttentionStore>>() else { return false };
        let row = json!({ "kind": "system", "title": notice.title, "body": notice.body, "targetKind": null, "targetId": null,
            "groupKey": system_subject(notice.key), "dedupeKey": dedupe, "source": "push" });
        let written = store.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).record_history_row(&row);
        written.is_some()
    }

    /// One write on a card, then the card as it is now to the open boards.
    fn on_card(&self, task_id: &str, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<()> + Send + 'static) -> Result<(), String> {
        let board = self.0.find::<Board>().ok_or("not wired: server-tasks::TaskService (no board)")?;
        let id = task_id.to_string();
        let events = board.app.ctx.events.clone();
        let found = on_board(board, move |svc| {
            change(svc)?;
            svc.get(&id, None)
        })?;
        if let Some(found) = found {
            events.publish(updated_frame(&found.task));
        }
        Ok(())
    }
}

impl Collector {
    fn landing(&self) -> Result<Arc<LandingDesk>, String> {
        self.0.find::<LandingDesk>().ok_or_else(|| "not wired: server-landing::LandingDesk".into())
    }
}

impl MergedPullPorts for Collector {
    fn merged_pulls_of(&self, repo: &Path, branch: &str) -> Result<Vec<wt::MergedPull>, String> {
        self.landing()?.host.merged_pulls_of(repo, branch)
    }
    fn merged_pulls_of_each(&self, repo: &Path, branches: &[String]) -> topics_server_worktrees::ports::MergedPullsOfEach {
        self.landing().map(|landing| landing.host.merged_pulls_of_each(repo, branches)).unwrap_or_default()
    }
    fn merged_pulls(&self, repo: &Path) -> Result<wt::MergedPullsByBranch, String> {
        self.landing()?.host.merged_pulls(repo)
    }
    fn fetch_origin(&self, repo: &Path) {
        if let Ok(landing) = self.landing() {
            landing.host.fetch_origin(repo);
        }
    }
}

impl RunnerPorts for Collector {
    fn settings(&self) -> GcSettings {
        self.0.gc_settings()
    }
    fn rows(&self) -> Result<Vec<StoredRow>, String> {
        self.0.read(|db| {
            db.prepare("SELECT * FROM worktrees ORDER BY updated_at DESC")?
                .query_map([], |r| {
                    let optional = |name: &str| r.get::<_, Option<String>>(name).unwrap_or_default();
                    let mode: String = r.get("mode")?;
                    Ok(StoredRow {
                        id: r.get("id")?,
                        project_id: r.get("project_id")?,
                        abs_path: r.get("abs_path")?,
                        branch_name: optional("branch_name"),
                        mode: match mode.as_str() {
                            "branch" => wt::Mode::Branch,
                            "reuse" => wt::Mode::Reuse,
                            _ => wt::Mode::Detached,
                        },
                        status: optional("status"),
                        created_at_ms: optional("created_at").and_then(|d| parse_date(&d)),
                        source: optional("source"),
                        archived_checkout_ref: optional("archived_checkout_ref"),
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
    }
    fn repair_row(&self, id: &str) -> Result<(), String> {
        let patch = WorktreePatch { status: Some("ready"), ..WorktreePatch::default() };
        let row = self.manager()?.store.update(id, patch).map_err(|e| e.to_string())?;
        if let (Some(row), Some(app)) = (row, self.0.app()) {
            app.ctx.events.publish(json!({ "type": "worktree:updated", "worktree": row, "payload_version": 1 }));
        }
        Ok(())
    }
    fn register_row(&self, row: &NewRow) -> Result<String, String> {
        let manager = self.manager()?;
        let new = NewWorktree {
            project_id: row.project_id.clone(),
            name: row.name.clone(),
            branch_name: row.branch_name.clone(),
            base_ref: row.base_ref.clone(),
            mode: row.mode,
            abs_path: row.abs_path.clone(),
            source: row.source.clone(),
            session_ref: row.session_ref.clone(),
        };
        let made = manager.store.create(new).map_err(|e| e.to_string())?;
        let patch = WorktreePatch { status: Some("ready"), ..WorktreePatch::default() };
        manager.store.update(&made.id, patch).map_err(|e| e.to_string())?;
        Ok(made.id)
    }
    fn names_of_project(&self, project_id: &str) -> Result<Vec<String>, String> {
        self.manager()?.store.names_for_project(project_id).map(|names| names.into_iter().collect()).map_err(|e| e.to_string())
    }
    fn delete_worktree(
        &self,
        id: &str,
        delete_branch: bool,
        include_foreign: bool,
        held_now: &dyn Fn() -> Option<String>,
        take: Option<&dyn Fn() -> Option<String>>,
    ) -> Result<bool, String> {
        let options = wt::DeleteWorktree { delete_branch: Some(delete_branch), include_foreign, discard: false };
        self.manager()?.delete_unless_held(id, options, held_now, take).map_err(|e| e.to_string())
    }
    fn read_processes(&self) -> wt::ProcessRead {
        wt::read_process_cwds()
    }
    fn read_open_paths(&self) -> wt::ProcessRead {
        wt::read_open_paths()
    }
    fn trash(&self) -> Option<wt::TrashDoor> {
        Some(super::gate::trash_door(&self.0.db))
    }
    fn given_back(&self, path: &Path) -> Option<String> {
        super::gate::given_back(path)
    }
    fn report_dir(&self) -> Option<std::path::PathBuf> {
        Some(super::gate::report_dir())
    }
    fn announce(&self, paths: &[String]) {
        // The e2e server never tells, so it never gets past the first round.
        if std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1") {
            return;
        }
        let dir = super::gate::report_dir();
        let language = self.0.settings().output_language;
        wt::announce_cleanup(paths, &wt::Announce {
            dir: &dir,
            language: language.as_deref(),
            own_trash: !super::gate::has_system_trash(),
            notify: &|notice| self.system_notice(notice),
            now_ms: js::now_ms(),
        });
    }
    fn is_materialising(&self, id: &str) -> bool {
        self.manager().map_or(true, |m| m.is_materialising(id))
    }
    fn roots(&self) -> Option<OwnedRoots> {
        let rows: Vec<String> = self.rows().ok()?.into_iter().map(|r| r.abs_path).collect();
        Some(self.0.owned_roots(&rows))
    }
    fn external_active(&self, path: &str) -> bool {
        self.0.external_active(path)
    }
    fn projects(&self) -> Vec<KnownProject> {
        self.0.projects()
    }
    /// Without the terminals `external_active` already answers yes for every folder.
    fn live_cwds(&self) -> Vec<String> {
        self.0.terminal_cwds().unwrap_or_default()
    }
    fn chat_active(&self, session_key: &str) -> bool {
        self.0.chat_active(session_key)
    }
    /// Only the dispatcher knows its turns: with none, or with one that no
    /// longer answers or is too busy to, every card is taken as having one.
    fn is_in_flight(&self, task_id: &str) -> bool {
        self.in_flight_answer(task_id).unwrap_or(true)
    }
    fn in_flight_answer(&self, task_id: &str) -> Option<bool> {
        self.0.find::<Handle>().and_then(|dispatcher| dispatcher.in_flight_within(task_id, ANSWER_WITHIN))
    }
    fn turn_running(&self, session_key: &str) -> bool {
        self.0.find::<PromptService>().is_none_or(|prompt| prompt.streams().is_streaming(session_key).is_some())
    }
    fn land_pending(&self, task_id: &str) -> bool {
        let ticket = self.landing().ok().and_then(|desk| desk.status(task_id));
        ticket.is_some_and(|t| matches!(t.phase, LandingPhase::Queued | LandingPhase::Running))
    }
    fn checkout_of_task(&self, task_id: &str) -> Option<TaskCheckout> {
        self.0
            .read(|db| {
                let Some(found) = card_worktree(db, task_id, hostname().as_deref())? else { return Ok(None) };
                let name = db.query_row("SELECT name FROM worktrees WHERE id = ?", [&found.id], |r| r.get(0)).optional()?;
                Ok(Some(TaskCheckout { id: found.id, abs_path: found.abs_path, name: name.unwrap_or_default() }))
            })
            .ok()
            .flatten()
    }
    fn delivery_commit(&self, task_id: &str) -> Option<String> {
        self.0
            .read(|db| db.query_row("SELECT delivery_commit FROM tasks WHERE id = ?", [task_id], |r| r.get::<_, Option<String>>(0)).optional())
            .ok()
            .flatten()
            .flatten()
    }
    fn delivery_is_on_main(&self, repo: &std::path::Path, commit: &str) -> Result<Option<bool>, String> {
        Ok(match wt::commit_status_from_repo(&Branches(self.0.clone()), repo, Some(commit), &topics_server_core::work_branch::of(repo)) {
            wt::CommitStatus::Merged => Some(true),
            wt::CommitStatus::Unmerged | wt::CommitStatus::Reverted => Some(false),
            wt::CommitStatus::Gone | wt::CommitStatus::Empty => None,
        })
    }
    /// `taskIdleDays`: days since the last trace work left on the card. `None`
    /// when it cannot be told, which the collector reads as "do not touch".
    fn idle_days(&self, task_id: &str) -> Option<f64> {
        let app = self.0.app()?;
        let row = self
            .0
            .read(|db| {
                db.query_row(
                    "SELECT (SELECT MAX(created_at) FROM task_comments WHERE task_id = t.id AND COALESCE(kind, 'comment') NOT IN ('service', 'status')),
                            (SELECT MAX(m.timestamp) FROM messages m JOIN topics tp ON tp.session_key = m.session_key WHERE tp.id = t.assigned_topic_id),
                            (SELECT c.claude_session_id FROM topics tp JOIN claude_code_sessions c ON c.session_key = tp.session_key WHERE tp.id = t.assigned_topic_id)
                       FROM tasks t WHERE t.id = ?",
                    [task_id],
                    |r| Ok([r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?]),
                )
                .optional()
            })
            .map_err(|e| eprintln!("[worktree-gc] idleDays failed {e}"))
            .ok()??;
        let [comment, message, session] = row;
        // Its own query: a failure costs one vote, never the answer.
        let attempt = self
            .0
            .read(|db| {
                db.query_row("SELECT MAX(MAX(COALESCE(ended_at, ''), COALESCE(created_at, ''))) FROM task_attempts WHERE task_id = ?", [task_id], |r| r.get::<_, Option<String>>(0))
            })
            .ok()
            .flatten();
        let spoken = [comment, message, attempt].into_iter().flatten().filter_map(|at| parse_date(&at)).max();
        let written = session.and_then(|session| transcript_mtime(&app.ctx.home, &session));
        let last = spoken.into_iter().chain(written).max().filter(|at| *at != 0)?;
        Some((js::now_ms() - last) as f64 / 86_400_000.0)
    }
    fn release_task(&self, task_id: &str, how: Release, reason: &str) -> Result<(), String> {
        let mut args = json!({ "taskId": task_id, "requeue": false, "by": "system", "reason": reason });
        match how {
            Release::Park => args["parkState"] = "failed".into(),
            Release::KeepStatus => args["keepStatus"] = true.into(),
        }
        self.on_card(task_id, move |svc| svc.release(&args).map(drop))
    }
    fn comment(&self, task_id: &str, message: &str, kind: NoteKind) -> Result<(), String> {
        let once = kind != NoteKind::Plain;
        let args = AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            content: message.into(),
            kind: (kind == NoteKind::ServiceOnce).then(|| "service".into()),
            once: once.then_some(true),
            ..Default::default()
        };
        self.on_card(task_id, move |svc| svc.add_comment(&args).map(drop))
    }
    fn set_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String> {
        let (id, branch) = (task_id.to_string(), branch.to_string());
        self.on_card(task_id, move |svc| svc.set_delivery_branch(&id, &branch))
    }
    /// `on_card` sends the frame with each write.
    fn announce_task(&self, _task_id: &str) {}
    fn previews(&self) -> Vec<String> {
        self.0.find::<Previews>().map(|previews| previews.list_tasks()).unwrap_or_default()
    }
    fn teardown_preview(&self, task_id: &str) -> Result<(), String> {
        let previews = self.0.find::<Previews>().ok_or("not wired: server-review::preview::PreviewManager")?;
        self.0.block_on(previews.teardown(task_id));
        Ok(())
    }
    fn owned_scripts(&self) -> Vec<OwnedScript> {
        self.0.scripts().unwrap_or_default()
    }
    fn real_dirt(&self, path: &str) -> Result<Dirt, String> {
        Ok(self.0.dirt(std::path::Path::new(path)))
    }
    fn log(&self, message: &str) {
        println!("{message}");
    }
    fn warn(&self, message: &str) {
        eprintln!("{message}");
    }
}
