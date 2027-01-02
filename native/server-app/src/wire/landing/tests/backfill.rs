//! The closed cards with no commit: what a round over them asks git.

use std::sync::atomic::{AtomicUsize, Ordering};

use topics_server_landing::history::audit_memory::AuditMemory;
use topics_server_landing::ports::{DeliveredBranch, DeliverySources, DiffStat, OwnCommit};

use super::*;

/// Cards of one repository, none with code of its own.
#[derive(Default)]
struct Asked {
    tip: Mutex<String>,
    memory: AuditMemory,
    mains: AtomicUsize,
    cards: AtomicUsize,
    /// Git does not say what a card made.
    silent: bool,
}

impl DeliverySources for Asked {
    fn delivered_branch(&self, task: &str) -> Option<DeliveredBranch> {
        Some(DeliveredBranch { repo: "/repo".into(), branch: format!("topics/{task}") })
    }
    fn main_ref(&self, _: &str) -> Option<String> {
        self.mains.fetch_add(1, Ordering::SeqCst);
        Some("main".into())
    }
    fn own_commit(&self, _: &str, branch: &str, _: &str) -> Option<OwnCommit> {
        self.cards.fetch_add(1, Ordering::SeqCst);
        (!self.silent).then(|| OwnCommit { branch: branch.into(), commit: None })
    }
    fn diff_stat(&self, _: &str, _: &str) -> Option<DiffStat> {
        None
    }
    fn keep_commit(&self, _: &str, _: &str, _: &str) {}
    fn branch_tip(&self, _: &str, _: &str) -> Option<String> {
        Some(self.tip.lock().unwrap().clone())
    }
    fn judged(&self) -> Option<&AuditMemory> {
        Some(&self.memory)
    }
}

/// The questions of one round: which main it is, and what each card made.
async fn round(app: &Arc<App>, asked: &Arc<Asked>) -> (usize, usize) {
    let (board, sources) = (app.services.get::<Board>(), asked.clone());
    let done = tokio::task::spawn_blocking(move || records::run_on(&board, &records::own_readers(&board), |r| r.backfill_deliveries(sources.as_ref())));
    done.await.unwrap().unwrap();
    (asked.mains.swap(0, Ordering::SeqCst), asked.cards.swap(0, Ordering::SeqCst))
}

/// @covers PERF-GIT-02
#[tokio::test(flavor = "multi_thread")]
async fn closed_cards_with_no_code_are_not_asked_about_until_their_branch_moves() {
    let folder = Folder::new("backfill");
    let app = app(&folder);
    for (id, status) in [("t1", "done"), ("t2", "done"), ("t3", "done"), ("t4", "review")] {
        sql(&app, format!("INSERT INTO tasks (id, project_id, text, created_at, updated_at, status) VALUES ('{id}','p','x','x','x','{status}');"));
    }
    let asked = Arc::new(Asked::default());
    // Which main it is costs one question for the repository, not one for each card.
    assert_eq!(round(&app, &asked).await, (1, 4));
    // The card in review may still receive its code: only that one is asked about.
    assert_eq!(round(&app, &asked).await, (1, 1));
    *asked.tip.lock().unwrap() = "moved".into();
    assert_eq!(round(&app, &asked).await, (1, 4));
}

/// @covers PERF-GIT-02
#[tokio::test(flavor = "multi_thread")]
async fn a_git_that_does_not_answer_is_asked_again() {
    let folder = Folder::new("backfill-silent");
    let app = app(&folder);
    sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, status) VALUES ('t1','p','x','x','x','done');".into());
    let asked = Arc::new(Asked { silent: true, ..Default::default() });
    for _ in 0..2 {
        assert_eq!(round(&app, &asked).await, (1, 1));
    }
}

/// @covers PERF-GIT-02
#[tokio::test(flavor = "multi_thread")]
async fn work_added_to_the_branch_of_a_closed_card_is_found_at_the_next_round() {
    let folder = Folder::new("backfill-late");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    git(&repo, &["branch", "-f", "topics/card", "main"]);
    sql(&app, "UPDATE tasks SET status = 'done', delivery_commit = NULL WHERE id = 't1';".into());
    let sweeps = Sweeps::of(&app).unwrap();
    for late in [false, false, true] {
        if late {
            git(&repo, &["switch", "-q", "topics/card"]);
            commit(&repo, "late.txt", "late\n");
            git(&repo, &["switch", "-q", "main"]);
        }
        let sweeps = sweeps.clone();
        tokio::task::spawn_blocking(move || sweeps.run(Pass::LandingAudit, &Default::default(), &Default::default())).await.unwrap();
        let found = value(&app, "SELECT COALESCE(delivery_commit, 'none') FROM tasks WHERE id = 't1'");
        assert_eq!(found, Some(if late { git(&repo, &["rev-parse", "topics/card"]) } else { "none".into() }));
    }
}
