//! `tasks/shared-delivery-claims.ts`: the note under a delivery whose claims do
//! not hold, and the marks a card carries when it leaves review or done.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::{json, Value};
use topics_server_core::rusqlite::params;

use super::card_work_dirs::card_work_dirs;
use super::report_checks::{check_report, cited_branches, git_questions, publish_first, unpublished_refusal, BoardLinks, RepoProbe};
use super::report_probe::{probe_for_root, unpublished_branch, SearchContext};
use super::{full, rows, str_of, RecordError, Records};
use crate::ports::{BoardWrite, NewComment, ReportRoots, Runner, TaskBoard};

/// The one slot of the note: emptied at every delivery, filled at most once.
pub const DELIVERY_CLAIM_SLOT: &str = "[consegna]"; // allow-italian: prefix stored in the thread

/// How many times each card was delivered: a late note checks it still answers
/// for the delivery under review.
#[derive(Default)]
pub struct DeliveryGenerations(Mutex<HashMap<String, u64>>);

impl DeliveryGenerations {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, u64>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn next(&self, task: &str) -> u64 {
        let mut all = self.lock();
        let count = all.entry(task.to_string()).or_insert(0);
        *count += 1;
        *count
    }
    fn is_latest(&self, task: &str, generation: u64) -> bool {
        self.lock().get(task) == Some(&generation)
    }
}

/// A note that needs git, which can take seconds: finish it off the path of the
/// request that delivered.
pub struct LateNote {
    task: String,
    project: Option<String>,
    generation: u64,
    root: String,
    context: SearchContext,
    reports: Vec<String>,
    board: BoardLinks,
}

/// The check of a delivery still to be made: like [`LateNote`], it takes no
/// connection while git and GitHub answer.
pub struct UnpublishedQuestion {
    root: String,
    context: SearchContext,
    reports: Vec<String>,
    cites_commits: bool,
    branches: Vec<String>,
    /// The folders of the card's `dir:` lines, where those branches are looked for.
    work_dirs: Vec<String>,
}

impl UnpublishedQuestion {
    /// Why the delivery goes back to its author; `None` when in doubt.
    pub fn refusal(&self, runner: &dyn Runner) -> Option<String> {
        self.unpublished_commit(runner).or_else(|| {
            let (branch, repo) = unpublished_branch(runner, &self.root, &self.work_dirs, &self.branches)?;
            Some(publish_first(&format!("il ramo {branch} di {repo} non e' su origin e non ha una PR: pubblica il ramo e apri la PR"))) // allow-italian: as the commit's own refusal
        })
    }

    fn unpublished_commit(&self, runner: &dyn Runner) -> Option<String> {
        if !self.cites_commits {
            return None;
        }
        let answers = probe_for_root(Path::new(&self.root)).prepare(runner, &self.reports, &self.context);
        unpublished_refusal(&self.reports, &answers, Some(&self.context.known_ids))
    }
}

/// Where a cited commit is looked for: the card's own checkout, then the folders
/// of its `dir:` lines (ahead of the others, the probe caps how many it asks),
/// then the known repositories.
fn searched_roots(description: &str, own_root: Option<String>, roots: &dyn ReportRoots) -> Vec<String> {
    let mut known = roots.repo_roots();
    if known.is_empty() {
        known = roots.project_dirs();
    }
    known.splice(0..0, work_dirs(description));
    known.splice(0..0, own_root);
    known
}

fn work_dirs(description: &str) -> Vec<String> {
    #[allow(deprecated)]
    let home = std::env::home_dir().unwrap_or_default();
    card_work_dirs(description, &home)
}

fn bare(id: &str) -> String {
    id.replace('-', "").to_lowercase()
}

impl Records<'_> {
    /// When the current turn began: the latest `…→in_progress` of the thread. Read
    /// with the parser, since a transition may carry its reason after the status.
    fn last_turn_start(&self, task: &str) -> Result<Option<String>, RecordError> {
        let events = rows(self.db, "SELECT content, created_at FROM task_comments WHERE task_id = ? AND kind = 'status'", [task])?;
        let entered = events.iter().filter(|e| self.rules.status_event_enters(str_of(e, "content").unwrap_or(""), "in_progress"));
        Ok(entered.filter_map(|e| str_of(e, "created_at")).max().map(str::to_string))
    }

    /// Did the agent say anything in this turn.
    pub fn has_fresh_agent_comment(&self, task: &str) -> Result<bool, RecordError> {
        let since = self.last_turn_start(task)?;
        let sql = format!(
            "SELECT COUNT(*) AS c FROM task_comments
              WHERE task_id = ? AND {} AND kind IN ('comment', 'delivery')
                AND (? IS NULL OR created_at >= ?)",
            self.rules.agent_author_sql()
        );
        Ok(self.db.query_row(&sql, params![task, since, since], |r| r.get::<_, i64>(0))? > 0)
    }

    /// Marks a card that left done or review, for the doors that do not go
    /// through `update()`. Best effort: a trace never fails a transition.
    pub fn mark_reopened(&self, task: &str, from: &str, to: &str, actor: &str, by: &str) {
        if !matches!(from, "done" | "review") || to == "done" || to == from {
            return;
        }
        // The mark of a person is not erased by the machine passing over it.
        let kept = |r: &super::Row| actor != "human" && str_of(r, "reopened_actor") == Some("human");
        if !matches!(self.row(task), Ok(Some(row)) if !kept(&row)) {
            return;
        }
        let by = if by.is_empty() { "system" } else { by };
        let mut set = vec![("reopened_at", json!((self.now)())), ("reopened_by", json!(by)), ("reopened_actor", json!(actor))];
        if from == "done" {
            set.push(("done_actor", Value::Null));
        }
        let _ = self.set(task, set);
    }

    /// Closes the pending approval with the card, whatever door it leaves by.
    /// `approved` reached done, `rejected` had a person's no, `expired` lost its object.
    pub fn settle_review_approval(&self, task: &str, outcome: &str, by: &str, at: &str, comment: Option<&str>) {
        let _ = self.write(BoardWrite::SettleApprovals { task_id: task, outcome, by, comment, at });
    }

    /// Notes, for the reviewer, the claims of a delivery that do not hold. It never
    /// blocks: a gate that is wrong once gets switched off. Returns the part that
    /// has to ask git, or nothing when the note is already settled.
    pub fn annotate_delivery_claims(&self, task: &str, project: Option<&str>, generations: &DeliveryGenerations, roots: &dyn ReportRoots) -> Option<LateNote> {
        // Any error ends here: a missing note is not a failed delivery.
        self.annotate(task, project.filter(|p| !p.is_empty()), generations, roots).unwrap_or_default()
    }

    /// What to ask git before a card enters review: whether a commit or a branch
    /// cited by `summary` (not in the thread yet) or by this turn was never
    /// published. `None`: nothing cites one, or the board did not answer.
    pub fn unpublished_question(&self, task: &str, project: Option<&str>, summary: Option<&str>, roots: &dyn ReportRoots) -> Option<UnpublishedQuestion> {
        let project = project.filter(|p| !p.is_empty());
        let mut reports: Vec<String> = summary.filter(|s| !s.is_empty()).map(str::to_string).into_iter().collect();
        reports.extend(self.turn_reports(task).ok()?);
        let (root, context) = self.search_scope(task, project, roots).ok()?;
        let cites_commits = reports.iter().any(|report| !git_questions(report, Some(&context.known_ids)).shas.is_empty());
        let mut branches: Vec<String> = Vec::new();
        for name in reports.iter().flat_map(|report| cited_branches(report)) {
            if !branches.contains(&name) {
                branches.push(name);
            }
        }
        let row = self.row(task).ok()?;
        let work_dirs = work_dirs(row.as_ref().and_then(|r| str_of(r, "description")).unwrap_or(""));
        let cites_branches = !branches.is_empty() && !work_dirs.is_empty();
        (cites_commits || cites_branches).then_some(UnpublishedQuestion { root, context, reports, cites_commits, branches, work_dirs })
    }

    /// What the agent said in this turn, newest first.
    fn turn_reports(&self, task: &str) -> Result<Vec<String>, RecordError> {
        let since = self.last_turn_start(task)?;
        let sql = format!(
            "SELECT content FROM task_comments
              WHERE task_id = ? AND {}
                AND COALESCE(kind, 'comment') IN ('comment', 'delivery')
                AND (? IS NULL OR created_at >= ?)
              ORDER BY created_at DESC LIMIT 3",
            self.rules.agent_author_sql()
        );
        let said = rows(self.db, &sql, params![task, since, since])?;
        Ok(said.iter().map(|r| str_of(r, "content").unwrap_or("").to_string()).collect())
    }

    /// Where the claims of a card are looked up: the checkout asked, and what else to search.
    fn search_scope(&self, task: &str, project: Option<&str>, roots: &dyn ReportRoots) -> Result<(String, SearchContext), RecordError> {
        let row = self.row(task)?;
        let own_root = roots.root_for(task, project, row.as_ref().and_then(|r| str_of(r, "assigned_topic_id"))).filter(|r| !r.is_empty());
        let description = row.as_ref().and_then(|r| str_of(r, "description")).unwrap_or("");
        let known_roots = searched_roots(description, own_root.clone(), roots);

        // Ids of cards and topics are not commits. A table that is missing leaves the other.
        let mut known_ids = HashSet::new();
        for sql in ["SELECT id FROM tasks", "SELECT id FROM topics"] {
            known_ids.extend(rows(self.db, sql, []).unwrap_or_default().iter().filter_map(|r| str_of(r, "id")).map(bare));
        }
        let root = own_root.unwrap_or_else(|| roots.server_root());
        Ok((root, SearchContext { known_roots, home: None, known_ids }))
    }

    fn annotate(&self, task: &str, project: Option<&str>, generations: &DeliveryGenerations, roots: &dyn ReportRoots) -> Result<Option<LateNote>, RecordError> {
        // The note of the previous delivery goes with it, even when this one is clean.
        self.write(BoardWrite::DropNotes { task_id: task, prefix: DELIVERY_CLAIM_SLOT })?;
        let generation = generations.next(task);
        let reports = self.turn_reports(task)?;
        if reports.is_empty() {
            return Ok(None);
        }
        let (root, context) = self.search_scope(task, project, roots)?;
        let links = rows(self.db, "SELECT id, blocked_by_task_id AS b FROM tasks", []).unwrap_or_default();
        let board = BoardLinks {
            self_id: bare(task),
            blocked_by: links.iter().filter_map(|r| Some((bare(str_of(r, "id")?), full(r, "b").map(bare)))).collect(),
        };
        let asks_git = reports.iter().any(|report| {
            let q = git_questions(report, Some(&context.known_ids));
            !q.shas.is_empty() || q.cites_files || !q.symbols.is_empty()
        });
        let late = LateNote {
            task: task.to_string(),
            project: project.map(str::to_string),
            generation,
            root,
            context,
            reports,
            board,
        };
        if asks_git {
            return Ok(Some(late));
        }
        write_claim_note(self.board, &late, &probe_for_root(Path::new(&late.root)).unasked())?;
        Ok(None)
    }
}

impl LateNote {
    /// Asks git and writes the note, unless the card was delivered again meanwhile.
    /// It takes no connection: git may answer after minutes, and nobody holds a reader
    /// of the database for that long, or while waiting to write.
    pub fn finish(&self, board: &dyn TaskBoard, generations: &DeliveryGenerations, runner: &dyn Runner) {
        let answers = probe_for_root(Path::new(&self.root)).prepare(runner, &self.reports, &self.context);
        if generations.is_latest(&self.task, self.generation) && write_claim_note(board, self, &answers).unwrap_or(false) {
            board.late_note_written(&self.task, self.project.as_deref());
        }
    }
}

/// True when there was something to note.
fn write_claim_note(board: &dyn TaskBoard, note: &LateNote, probe: &dyn RepoProbe) -> Result<bool, RecordError> {
    let mut lines: Vec<String> = Vec::new();
    for report in &note.reports {
        for finding in check_report(report, probe, Some(&note.context.known_ids), Some(&note.board)) {
            let line = format!("- {}", finding.detail);
            // A report in prose with nothing to look up is legitimate.
            if finding.code != "nothing-to-check" && !lines.contains(&line) {
                lines.push(line);
            }
        }
    }
    if lines.is_empty() {
        return Ok(false);
    }
    lines.truncate(8);
    let found = format!("{DELIVERY_CLAIM_SLOT} {} rivendicazione/i del rapporto non si verificano:\n{}", lines.len(), lines.join("\n")); // allow-italian: note the reviewer reads
    let why = "Non blocca l'approvazione: e' un controllo meccanico e puo' sbagliare. Ma ognuna di queste si controlla in due secondi, ed e' esattamente cio' che nessuno faceva sulle 14 carte chiuse senza lavoro."; // allow-italian: note the reviewer reads
    let comment = NewComment {
        task_id: &note.task,
        author: "verifier",
        kind: Some("review-note"),
        project_id: note.project.as_deref(),
        replaces: Some(DELIVERY_CLAIM_SLOT),
        content: format!("{found}\n\n{why}"),
        ..Default::default()
    };
    board.add_comment(&comment).map_err(RecordError::Failed)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::fakes::Repo;

    struct Roots;
    impl ReportRoots for Roots {
        fn root_for(&self, _: &str, _: Option<&str>, _: Option<&str>) -> Option<String> {
            None
        }
        fn repo_roots(&self) -> Vec<String> {
            vec!["/known".into()]
        }
        fn project_dirs(&self) -> Vec<String> {
            Vec::new()
        }
        fn server_root(&self) -> String {
            "/server".into()
        }
    }

    /// Git as it is, and the `gh` of a repository with no pull request.
    struct NoPullRequest;
    impl Runner for NoPullRequest {
        fn run(&self, command: &crate::ports::Command<'_>) -> crate::ports::Output {
            if command.argv.first() == Some(&"gh") {
                return crate::ports::Output { stdout: "[]\n".into(), ..Default::default() };
            }
            crate::testing::LocalRunner.run(command)
        }
    }

    /// The words card c0d06b38 was delivered with on 31/12/2026, no commit cited.
    const DELIVERY: &str = "Controllo pronto sul ramo locale `topics/lato-destro` di Darkroom, non unito e non pubblicato. Prove sul nodo: cancello 8/8, lab e nuovo test 26 ok e 2 saltati."; // allow-italian: a delivery

    /// @covers KANBAN-PUBLISHED-BRANCH-01
    #[test]
    fn a_branch_named_without_its_commit_and_never_published_sends_the_delivery_back() {
        let (own, work, origin) = (Repo::new("claims-own"), Repo::new("claims-work"), Repo::new("claims-origin"));
        work.git(&["remote", "add", "origin", origin.path()]);
        work.git(&["switch", "-qc", "topics/lato-destro"]);
        work.commit("check", "check\n", "check");
        let question = || UnpublishedQuestion {
            root: own.path().into(),
            context: SearchContext::default(),
            reports: vec![DELIVERY.into()],
            cites_commits: false,
            branches: cited_branches(DELIVERY),
            work_dirs: vec![work.path().into()],
        };
        let refusal = question().refusal(&NoPullRequest).unwrap_or_default();
        assert!(refusal.contains("il ramo topics/lato-destro di") && refusal.contains("set status='review' again"), "{refusal}"); // allow-italian: shown to the agent

        // A card with work of its own is not judged on another repository.
        own.git(&["switch", "-qc", "topics/own"]);
        own.commit("own", "own\n", "own");
        assert_eq!(question().refusal(&NoPullRequest), None);
        own.git(&["switch", "-q", "main"]);

        // An origin that does not answer.
        work.git(&["remote", "set-url", "origin", "/nowhere"]);
        assert_eq!(question().refusal(&NoPullRequest), None);
        work.git(&["remote", "set-url", "origin", origin.path()]);
        assert!(question().refusal(&NoPullRequest).is_some());

        // On origin.
        work.git(&["push", "-q", "origin", "topics/lato-destro"]);
        assert_eq!(question().refusal(&NoPullRequest), None);
        work.git(&["push", "-q", "origin", ":topics/lato-destro"]);
        assert!(question().refusal(&NoPullRequest).is_some());

        // In the local main.
        work.git(&["branch", "-f", "main", "topics/lato-destro"]);
        assert_eq!(question().refusal(&NoPullRequest), None);
    }

    #[test]
    fn the_folder_of_a_dir_line_is_searched_ahead_of_the_known_repositories() {
        let repo = std::env::temp_dir().join(format!("claims-dir-{}", std::process::id()));
        std::fs::create_dir_all(repo.join(".git")).expect("repository");
        let repo = repo.to_string_lossy().into_owned();
        let roots = searched_roots(&format!("dir: {repo}"), Some("/own".into()), &Roots);
        assert_eq!(roots, vec!["/own".to_string(), repo.clone(), "/known".into()]);
        let _ = std::fs::remove_dir_all(&repo);
    }
}
