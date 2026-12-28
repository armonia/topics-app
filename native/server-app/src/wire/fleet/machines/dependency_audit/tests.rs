//! The rounds on a migrated database and the real board, with a GitHub that
//! answers what each step stages.

use std::sync::Mutex;

use super::*;
use crate::wire::switch_on_tests::{built, Scratch};

#[derive(Default)]
struct Staged {
    run: Mutex<Option<AuditRun>>,
    asked: Mutex<Vec<AuditSource>>,
}

impl Runs for Staged {
    fn latest<'a>(&'a self, source: &'a AuditSource) -> Read<'a> {
        self.asked.lock().unwrap().push(source.clone());
        Box::pin(async move { self.run.lock().unwrap().clone() })
    }
}

fn run(id: i64, conclusion: &str) -> Option<AuditRun> {
    Some(AuditRun { id, conclusion: conclusion.into(), url: format!("https://github.com/o/r/actions/runs/{id}") })
}

fn git(dir: &Path, args: &[&str]) {
    let done = std::process::Command::new("git").arg("-C").arg(dir).args(args).env_remove("GIT_DIR").env("GIT_CONFIG_GLOBAL", "/dev/null").output().unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

/// A project on GitHub with both workflows, named by the setting as a board.
async fn prepared(name: &str) -> (Scratch, Arc<App>, String) {
    let (scratch, app) = built(name).await;
    let path: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT path FROM projects WHERE id = 'p'", [], |r| r.get(0))).unwrap();
    let workflows = Path::new(&path).join(".github/workflows");
    std::fs::create_dir_all(&workflows).unwrap();
    for file in ["channels.yml", "dependency-audit.yml"] {
        std::fs::write(workflows.join(file), "name: x\n").unwrap();
    }
    git(Path::new(&path), &["init", "-q"]);
    git(Path::new(&path), &["remote", "add", "origin", "git@github.com:o/r.git"]);
    let board = project_id_for_path(&path);
    let named = board.clone();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT OR IGNORE INTO app_settings (id) VALUES (1)", [])?;
            db.execute("UPDATE app_settings SET security_alerts_project_id = ?", [named])
        })
        .await
        .unwrap();
    (scratch, app, board)
}

fn cards(app: &Arc<App>) -> Vec<(String, String, String)> {
    app.ctx
        .db
        .read_blocking(|db| db.prepare("SELECT text, status, project_id FROM tasks ORDER BY created_at, rowid")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect())
        .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn red_opens_one_card_green_closes_it_and_a_run_seen_stays_seen() {
    let (_scratch, app, board) = prepared("audit-cards").await;
    let github = Staged::default();
    let tick = || async { round(&app, &DEPENDENCY_AUDIT, &github).await.unwrap() };
    let statuses = || cards(&app).into_iter().map(|c| c.1).collect::<Vec<_>>();

    tick().await;
    assert!(cards(&app).is_empty(), "no reading is not a red one");
    *github.run.lock().unwrap() = run(1, "failure");
    tick().await;
    tick().await;
    assert_eq!(cards(&app), vec![("Dependency audit is red: a new advisory".to_string(), "review".to_string(), board.clone())]);
    let asked = app.ctx.db.read_blocking(|db| db.query_row("SELECT human_ask_class, claude_task_id, bar FROM tasks", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))).unwrap();
    assert_eq!(asked, ("system".into(), "security:dependency-audit@1".into(), DEPENDENCY_AUDIT.bar.into()));
    *github.run.lock().unwrap() = run(2, "success");
    tick().await;
    assert_eq!(statuses(), ["done"]);
    let note: String = app.ctx.db.read_blocking(|db| db.query_row("SELECT content FROM task_comments WHERE kind = 'service' AND content LIKE 'Back to green%'", [], |r| r.get(0))).unwrap();
    assert_eq!(note, "Back to green: https://github.com/o/r/actions/runs/2");
    // The closed card of run 1 does not come back; run 3, which never started, opens one that says so.
    *github.run.lock().unwrap() = run(1, "failure");
    tick().await;
    assert_eq!(statuses(), ["done"]);
    *github.run.lock().unwrap() = run(3, "startup_failure");
    tick().await;
    assert_eq!(cards(&app)[1].0, "Dependency audit did not run: the CI job did not start");
}

/// The timers due within `ahead` fire; the clock then runs again, for the git
/// and database work of the round they start.
async fn jump(ahead: Duration) {
    // The spawned timers take their start from the clock before it moves.
    tokio::task::yield_now().await;
    tokio::time::pause();
    tokio::time::advance(ahead + Duration::from_secs(1)).await;
    tokio::time::resume();
}

async fn until(done: impl Fn() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("not within ten seconds");
}

#[tokio::test]
async fn the_timers_read_both_workflows_of_the_boards_project_every_hour() {
    let (_scratch, app, _board) = prepared("audit-timers").await;
    let github = Arc::new(Staged::default());
    *github.run.lock().unwrap() = run(7, "failure");
    arm(&app, github.clone(), FIRST_TICK);
    jump(FIRST_TICK).await;
    until(|| cards(&app).len() == 2).await;
    let mut titles: Vec<String> = cards(&app).into_iter().map(|c| c.0).collect();
    titles.sort();
    assert_eq!(titles, ["Channels CI is red on main", "Dependency audit is red: a new advisory"]);
    let mut asked = github.asked.lock().unwrap().clone();
    asked.sort_by(|a, b| a.workflow.cmp(&b.workflow));
    asked.dedup();
    assert_eq!(asked[0], AuditSource { repo: "o/r".into(), workflow: "channels.yml".into(), branch: Some("main") });
    assert_eq!(asked[1], AuditSource { repo: "o/r".into(), workflow: "dependency-audit.yml".into(), branch: None });
    let before = github.asked.lock().unwrap().len();
    jump(EVERY).await;
    until(|| github.asked.lock().unwrap().len() >= before + 2).await;
}

#[test]
fn the_repository_and_the_verdict_are_read_as_bun_reads_them() {
    assert_eq!(parse_github_repo("git@github.com:o/r.git").as_deref(), Some("o/r"));
    assert_eq!(parse_github_repo("https://github.com/o/r").as_deref(), Some("o/r"));
    assert_eq!(parse_github_repo("https://github.com/o/r.git/").as_deref(), Some("o/r"));
    assert_eq!(parse_github_repo("https://example.com/o/r.git"), None);
    assert_eq!(parse_github_repo("https://github.com/o/r/extra"), None);
    let runs = json!({ "workflow_runs": [
        { "id": 3, "conclusion": "cancelled", "html_url": "u3" },
        { "id": 2, "conclusion": "skipped", "html_url": "u2" },
        { "id": 1, "conclusion": "failure", "html_url": "u1" },
    ] });
    assert_eq!(pick_verdict_run(&runs), Some(AuditRun { id: 1, conclusion: "failure".into(), url: "u1".into() }));
    assert_eq!(pick_verdict_run(&json!({ "workflow_runs": [runs["workflow_runs"][0]] })), None);
}
