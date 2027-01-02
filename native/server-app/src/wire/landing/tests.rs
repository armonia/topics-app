//! The landing wired to a real database and real repositories.

use std::process::Command as Program;
use std::sync::atomic::{AtomicU32, Ordering};

use topics_server_landing::records::queue::LandResult;
use topics_server_review::ports::checks::ReviewDesk;
use topics_server_review::ports::ci::{LandingPath, Lands};
use topics_server_review::ports::evidence::DeliveryFiles;

use super::super::review::ReviewHost;
use topics_server_fleet::api::commands::Commands;
use topics_server_fleet::commands::StartCommand;
use topics_server_landing::history::publish_delivery_branch::MergedTip;
use topics_server_landing::ports::{BoardWrite, NewComment};
use topics_server_landing::records::boot::Pass;

use super::super::tasks::Board;
use super::sweeps::{arm_production_check, production_timer, Sweeps};
use super::*;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("wire-landing-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&path).unwrap();
        Self(std::fs::canonicalize(path).unwrap())
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An app on a database with the real schema.
fn app(folder: &Folder) -> Arc<App> {
    let data = folder.0.join("data");
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let file = topics_server_db::database_file_path(&data, false);
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
        home: folder.0.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    let app = App::build(ctx, folder.0.clone(), 1);
    super::super::review::stage_room(&app);
    // Never the root of this machine: the boot sweep empties it, and two tests of the same second
    // have the same commit, so the same checkout. A root of the settings is refused under the temp
    // folder.
    app.services.put(Arc::new(super::super::review::WorktreeRoot(folder.0.join("trees"))));
    app
}

fn sql(app: &Arc<App>, statements: String) {
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Program::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
}

fn commit(dir: &Path, file: &str, text: &str) {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-qm", file]);
}

/// `main` with one commit, and `topics/card` that adds `card.txt`; the
/// checkout stays on `main`.
fn repository(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q", "-b", "main"]);
    git(dir, &["config", "user.name", "t"]);
    git(dir, &["config", "user.email", "t@example.invalid"]);
    commit(dir, "work.txt", "one\n");
    git(dir, &["switch", "-qc", "topics/card"]);
    commit(dir, "card.txt", "card\n");
    git(dir, &["switch", "-q", "main"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_landed_merge_is_found_in_the_history() {
    let folder = Folder::new("landed-merge");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    let desk = app.services.get::<LandingDesk>();
    let dir = repo.to_string_lossy().into_owned();
    let found = |id: &'static str| {
        let (desk, dir) = (desk.clone(), dir.clone());
        tokio::task::spawn_blocking(move || CommitFacts::landed_merge_exists(&desk.host, &dir, id, "main").map_err(|t| t.0))
    };
    assert_eq!(found("abcdef12-0000").await.unwrap(), Ok(false));
    git(&repo, &["merge", "--no-ff", "-qm", "merge task abcdef12-0000: A card", "topics/card"]);
    assert_eq!(found("abcdef12-0000").await.unwrap(), Ok(true));
}

fn unsaved(dir: &Path) {
    std::fs::write(dir.join("work.txt"), "unsaved\n").unwrap();
    std::fs::write(dir.join("new.txt"), "untracked\n").unwrap();
}

fn unsaved_work_is_there(dir: &Path) {
    assert_eq!(std::fs::read_to_string(dir.join("work.txt")).unwrap(), "unsaved\n");
    assert_eq!(std::fs::read_to_string(dir.join("new.txt")).unwrap(), "untracked\n");
}

/// A card of the registered repository `repo`, delivered on `topics/card`.
fn delivered_card(app: &Arc<App>, repo: &Path) {
    let path = repo.to_string_lossy();
    let board = topics_server_usage::projects::project_id_for_path(&path);
    sql(
        app,
        format!(
            "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{path}','x','x');
             INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch, delivery_commit, status)
               VALUES ('t1','{board}','x','x','x','topics/card','{}','review');",
            git(repo, &["rev-parse", "topics/card"])
        ),
    );
}

fn program(dir: &Path, name: &str, script: &str) {
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
}

/// The fake programs of `bin` first on the `PATH` of the landing's runner.
fn fake_path(desk: &LandingDesk, bin: &Path) {
    desk.runner().set_env("PATH", &format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()));
}

fn desk(app: &Arc<App>) -> Arc<LandingDesk> {
    app.services.get::<LandingDesk>()
}

/// A merge a person is resolving in the checkout.
fn half_merged(repo: &Path) {
    git(repo, &["switch", "-qc", "other"]);
    commit(repo, "work.txt", "theirs\n");
    git(repo, &["switch", "-q", "main"]);
    commit(repo, "work.txt", "ours\n");
    assert!(!Program::new("git").args(["merge", "other"]).current_dir(repo).output().unwrap().status.success());
    std::fs::write(repo.join("work.txt"), "resolved by hand\n").unwrap();
}

fn half_merge_is_there(repo: &Path, head: &str) {
    assert_eq!(git(repo, &["rev-parse", "HEAD"]), head);
    assert_eq!(std::fs::read_to_string(repo.join("work.txt")).unwrap(), "resolved by hand\n");
    assert!(repo.join(".git/MERGE_HEAD").exists());
}

async fn blocking<T: Send + 'static>(desk: &Arc<LandingDesk>, ask: impl FnOnce(&LandingDesk) -> T + Send + 'static) -> T {
    let desk = desk.clone();
    tokio::task::spawn_blocking(move || ask(&desk)).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_land_that_cannot_be_done_is_refused_and_nothing_is_written() {
    let folder = Folder::new("refused");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    half_merged(&repo);
    let (desk, head) = (desk(&app), git(&repo, &["rev-parse", "HEAD"]));
    let refused = |why: &'static str| {
        let desk = desk.clone();
        async move {
            let said = blocking(&desk, |desk| {
                [
                    desk.enqueue_land("p", "t1", false, "me").unwrap_err(),
                    desk.land_direct("p", "t1", false, "me").unwrap_err(),
                    desk.try_merge("t1", "title").unwrap_err(),
                    desk.realign("t1").unwrap_err(),
                ]
            })
            .await;
            assert!(said.iter().all(|s| s.starts_with(why)), "{said:?}");
        }
    };

    // A turn that may be live: the doors that would rewrite its branch and cut nothing.
    sql(&app, "INSERT INTO task_attempts (id, task_id, idx, state, created_at) VALUES ('a1','t1',0,'running','x');".into());
    let busy = blocking(&desk, |desk| [desk.try_merge("t1", "title").unwrap_err(), desk.realign("t1").unwrap_err()]).await;
    assert!(busy.iter().all(|s| s.starts_with("a turn of this card may be live")), "{busy:?}");

    blocking(&desk, |desk| {
        // No failure to log: the lander waits for the turn.
        assert_eq!(desk.try_auto_land("p", "t1"), Ok(()));
        // The sweep leaves a card whose turn may be live where it is.
        assert_eq!(desk.sweep_auto_land(), Ok(0));
        // No such card: the gate does not apply, and nothing is remembered to send again.
        assert_eq!(desk.run_checks_gate("t1", "p", 1, false), Ok(None));
        // A board with no commands has no bar to measure.
        assert_eq!(desk.measure_node_delivery("t1"), Ok(()));
        assert_eq!(desk.settle_delivery("t1"), Ok(()));
    })
    .await;
    assert_eq!(desk.status("t1"), None);
    half_merge_is_there(&repo, &head);
    assert_eq!(value(&app, "SELECT COUNT(*) || '' FROM task_comments").as_deref(), Some("0"));
    assert_eq!(card(&app), ("review".into(), None));
}

/// The land of a person on a repository with no server origin, end to end.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_lands_on_main_and_closes_and_its_branch_stays() {
    let folder = Folder::new("landed");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    let desk = desk(&app);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

    let settled = blocking(&desk, move |desk| {
        desk.enqueue_land(&project, "t1", false, "me").unwrap();
        desk.queue.when_settled("t1").unwrap()
    })
    .await;

    assert_eq!((settled.outcome, settled.error), (Some(topics_server_landing::api::LandOutcome::Landed), None), "{:?}", settled.reason);
    assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "card\n");
    assert_eq!(card(&app), ("done".into(), Some("landed".into())));
    git(&repo, &["rev-parse", "--verify", "refs/heads/topics/card"]);
}

fn alive(pid: i64) -> bool {
    // A zombie is over.
    Program::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().is_ok_and(|o| !o.stdout.is_empty() && !o.stdout.starts_with(b"Z"))
}

/// The commands a card left running end with its land, found by the card's id: one of
/// another card and one nobody registered run the very same program, and go on.
///
/// @covers RUNTIME-25
#[tokio::test(flavor = "multi_thread")]
async fn a_landed_card_takes_its_own_commands_with_it_and_no_one_elses() {
    let folder = Folder::new("landed-commands");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    sql(
        &app,
        format!(
            "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('mine','m','m','topic:mine','x','x'), ('others','o','o','topic:others','x','x');
             UPDATE tasks SET assigned_topic_id = 'mine' WHERE id = 't1';
             INSERT INTO tasks (id, project_id, text, created_at, updated_at, status, assigned_topic_id) VALUES ('t2','{project}','x','x','x','in_progress','others');"
        ),
    );
    let commands = app.services.get::<Commands>();
    let run = |topic: &str| {
        let input = StartCommand {
            project_path: repo.to_string_lossy().into_owned(),
            cwd: folder.0.to_string_lossy().into_owned(),
            command: "sleep 300".into(),
            session_key: format!("topic:{topic}"),
            topic_id: Some(topic.into()),
            ..StartCommand::default()
        };
        app.ctx.db.read_blocking(|db| Ok(commands.start_command_process(db, input).unwrap().unwrap().pid)).unwrap()
    };
    let (mine, others) = (run("mine"), run("others"));
    let mut stranger = Program::new("sleep").arg("300").spawn().unwrap();
    assert!(alive(mine) && alive(others));

    let settled = blocking(&desk(&app), move |desk| {
        desk.enqueue_land(&project, "t1", false, "me").unwrap();
        desk.queue.when_settled("t1").unwrap()
    })
    .await;

    assert_eq!((settled.outcome, card(&app).0), (Some(topics_server_landing::api::LandOutcome::Landed), "done".into()), "{:?}", settled.reason);
    for _ in 0..200 {
        if !alive(mine) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let left = (alive(mine), alive(others), alive(i64::from(stranger.id())));
    commands.stop_card_command_processes("t2");
    let _ = stranger.kill();
    let _ = stranger.wait();
    assert_eq!(left, (false, true, true), "(the card's, another card's, a stranger's)");
}

/// Bun sends a conflict back to the agent. Nothing can resume one here, so the
/// card stays in review and says why; the repository is as it was.
#[tokio::test(flavor = "multi_thread")]
async fn a_conflicting_land_stops_and_leaves_main_where_it_was() {
    let folder = Folder::new("conflict");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    commit(&repo, "card.txt", "main has its own\n");
    delivered_card(&app, &repo);
    let (desk, head) = (desk(&app), git(&repo, &["rev-parse", "main"]));
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

    let settled = blocking(&desk, move |desk| {
        desk.enqueue_land(&project, "t1", false, "me").unwrap();
        desk.queue.when_settled("t1").unwrap()
    })
    .await;

    assert_ne!(settled.outcome, Some(topics_server_landing::api::LandOutcome::Landed));
    assert_eq!(git(&repo, &["rev-parse", "main"]), head);
    assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "main has its own\n");
    assert_eq!(git(&repo, &["status", "--porcelain"]), "");
    assert_eq!(card(&app), ("review".into(), Some("unlanded".into())));
    let note = value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE '%NON riuscito%'").unwrap(); // allow-italian: the note Bun writes
    assert!(note.contains("server-dispatcher::TaskDispatcher::resume"), "{note}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worktree_to_land_is_resolved_and_nothing_is_deleted() {
    let folder = Folder::new("worktree");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    sql(
        &app,
        "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
           VALUES ('w1','p1','one','topics/card','branch','/nowhere','ready','x','x');
         INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');"
            .into(),
    );
    let desk = desk(&app);
    let target = desk.host.resolve_task_merge("t1").unwrap().unwrap();
    assert_eq!((target.repo_path.as_str(), target.branch.as_str(), target.default_branch.as_str()), (repo.to_str().unwrap(), "topics/card", "main"));
    let declared = desk.host.declared_delivery("t1").unwrap().unwrap();
    assert_eq!((declared.repo_path.as_deref(), declared.branch.as_deref(), declared.own_refs), (repo.to_str(), Some("topics/card"), vec!["topics/card".to_string()]));
    let host = desk.clone();
    let own = tokio::task::spawn_blocking(move || host.host.own_branches("t1").map_err(|t| t.0)).await.unwrap().unwrap();
    assert_eq!(own, ["topics/card"]);
    // Only a throwaway checkout of the landing is ever discarded.
    let scratch = Checkouts::scratch_dir(&desk.host, "land").unwrap();
    for other in [repo.to_string_lossy().into_owned(), format!("{scratch}/../../repo")] {
        assert!(desk.host.discard("", &other).unwrap_err().0.starts_with("refused to discard"));
    }
    assert!(repo.join("work.txt").exists());
    let found = desk.delivery_ref("t1").unwrap();
    assert_eq!((found.branch.as_str(), found.worktree_path.as_deref()), ("topics/card", Some("/nowhere")));
}

#[tokio::test]
async fn the_live_checkout_advances_over_unsaved_work_and_goes_back_without_losing_it() {
    let folder = Folder::new("advance");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    let desk = desk(&app);
    let cwd = repo.to_string_lossy().into_owned();
    let (before, card) = (git(&repo, &["rev-parse", "main"]), git(&repo, &["rev-parse", "topics/card"]));
    unsaved(&repo);

    assert!(desk.host.precheck_live_checkout(&cwd, &card).unwrap().ok);
    assert!(desk.host.advance_live_checkout(&cwd, &card).unwrap().ok);
    assert_eq!(git(&repo, &["rev-parse", "main"]), card);
    unsaved_work_is_there(&repo);

    let undo = LandMerge { cwd: &cwd, branch: "main", default_branch: "topics/card", before: &before, live: true };
    assert_eq!(desk.host.undo_merge(undo).unwrap(), None);
    assert_eq!(git(&repo, &["rev-parse", "main"]), before);
    unsaved_work_is_there(&repo);
}

#[tokio::test]
async fn an_untracked_file_in_the_way_stops_the_advance() {
    let folder = Folder::new("collision");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    std::fs::write(repo.join("card.txt"), "mine, never committed\n").unwrap();
    let (cwd, main) = (repo.to_string_lossy().into_owned(), git(&repo, &["rev-parse", "main"]));
    let got = desk(&app).host.advance_live_checkout(&cwd, "topics/card").unwrap();
    assert_eq!((got.ok, got.code), (false, Some(LandSkipCode::UntrackedCollision)));
    assert_eq!(git(&repo, &["rev-parse", "main"]), main);
    assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "mine, never committed\n");
}

#[tokio::test]
async fn review_reads_the_delivery_the_queue_mode_and_github_through_a_fake_gh() {
    let folder = Folder::new("review");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
    delivered_card(&app, &repo);
    let (desk, host) = (desk(&app), app.services.get::<ReviewHost>());
    let bin = folder.0.join("bin");
    program(
        &bin,
        "gh",
        r#"case "$1 $2" in
  "api graphql") echo '{"data":{"repository":{"mergeQueue":{"url":"u"}}}}' ;;
  "pr list") echo '[{"mergeable":"CONFLICTING"}]' ;;
  "run list") echo '[{"databaseId":1,"headSha":"abc","status":"completed","conclusion":"success"}]' ;;
  *) exit 1 ;;
esac"#,
    );
    fake_path(&desk, &bin);

    assert_eq!(Lands::integration_repo(&*host, "t1").await.as_deref(), repo.to_str());
    assert_eq!(Lands::merge_queue_mode(&*host, "t1").await.unwrap(), "on");
    assert_eq!(Lands::merge_queue_mode(&*host, "gone").await.unwrap(), "unknown");
    assert!(dirs::state_dir(&app.root).join(".state/merge-queue.json").exists());
    assert_eq!(ReviewDesk::review_pr_mergeable(&*host, "t1", "topics/card").await.as_deref(), Some("CONFLICTING"));
    let task = topics_server_review::ports::checks::SweepTask { id: "t1".into(), delivery_commit: Some("abc".into()), ..Default::default() };
    assert!(ReviewDesk::github_ci_green(&*host, &task).await);
    let card = git(&repo, &["rev-parse", "topics/card"]);
    assert_eq!(DeliveryFiles::files(&*host, "t1", &card).await.unwrap(), Some(vec!["card.txt".to_string()]));
    assert_eq!(DeliveryFiles::files(&*host, "gone", &card).await.unwrap(), None);

    // `gh` that fails is no answer.
    program(&bin, "gh", "exit 1");
    assert!(!ReviewDesk::github_ci_green(&*host, &task).await);
    assert_eq!(ReviewDesk::review_pr_mergeable(&*host, "t1", "topics/card").await, None);
}

#[tokio::test]
async fn review_sees_the_tickets_of_the_queue_and_the_stalled_cards() {
    let folder = Folder::new("queue");
    let app = app(&folder);
    let (desk, host) = (desk(&app), app.services.get::<ReviewHost>());
    desk.queue.enqueue("repo", "t1", || Ok(Some(LandResult { outcome: Some(topics_server_landing::api::LandOutcome::Waiting), reason: None })));
    let settled = Lands::when_landed(&*host, "t1").await.unwrap().unwrap();
    assert_eq!((settled["phase"].as_str(), settled["outcome"].as_str()), (Some("settled"), Some("waiting")));
    let status = Lands::land_status(&*host, "t1").await.unwrap();
    assert_eq!((status.phase.as_str(), status.outcome.as_deref()), ("settled", Some("waiting")));

    sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, stage, land_intent, land_intent_at) VALUES ('t2','p','x','x','x','ci','human','2000-01-01T00:00:00.000Z');".into());
    let stalled = LandingPath::stalled(&*host, topics_server_core::js::now_ms(), &[]).await.unwrap();
    assert_eq!(stalled.iter().map(|c| c.task_id.as_str()).collect::<Vec<_>>(), ["t2"]);
    assert_eq!(LandingPath::stall_minutes(&*host), 60);
}

#[tokio::test]
async fn a_card_in_githubs_merge_queue_is_not_stalled_and_its_question_comes_down() {
    let folder = Folder::new("stall-queue");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
    delivered_card(&app, &repo);
    sql(&app, "UPDATE tasks SET stage = 'ci', land_intent = 'human', land_intent_at = '2000-01-01T00:00:00.000Z' WHERE id = 't1';".into());
    let (desk, host, bin) = (desk(&app), app.services.get::<ReviewHost>(), folder.0.join("bin"));
    fake_path(&desk, &bin);
    let answers = |entry: &str| {
        let node = format!(r#"{{"number":7,"state":"OPEN","baseRefName":"main","mergeQueueEntry":{entry}}}"#);
        program(&bin, "gh", &format!(r#"echo '{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"nodes":[{node}]}}}}}}}}'"#));
    };
    let project = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
    let held = [(project.clone(), "t1".to_string())];
    let stalled = async |queued: &[(String, String)]| LandingPath::stalled(&*host, topics_server_core::js::now_ms(), queued).await.unwrap().len();

    answers(r#"{"state":"QUEUED","position":1}"#);
    assert_eq!(stalled(&[]).await, 0);
    answers("null");
    assert_eq!(stalled(&[]).await, 1);
    // A GitHub that does not answer proves no queue lost; a card the server holds is still raised.
    program(&bin, "gh", "exit 1");
    assert_eq!((stalled(&[]).await, stalled(&held).await), (0, 1));

    let old = "Fase CI ferma da 61 min (oltre 60): ferma"; // allow-italian: server wording
    let raised = LandingPath::swap_ask(&*host, &project, "t1", None, old).await.unwrap().unwrap();
    assert_eq!(raised.text("humanAsk"), Some(old));
    assert!(LandingPath::queued_stall_asks(&*host).await.unwrap().is_empty());
    answers(r#"{"state":"QUEUED","position":1}"#);
    let asks = LandingPath::queued_stall_asks(&*host).await.unwrap();
    assert_eq!(asks.iter().map(|a| (a.task_id.as_str(), a.ask.as_str())).collect::<Vec<_>>(), [("t1", old)]);
    // Another question took its place while GitHub was asked: it is nobody's to take down.
    assert!(LandingPath::swap_ask(&*host, &project, "t1", Some("another"), "").await.unwrap().is_none());
    assert!(LandingPath::swap_ask(&*host, &project, "t1", None, "over it").await.unwrap().is_none());
    let down = LandingPath::swap_ask(&*host, &project, "t1", Some(old), "").await.unwrap().unwrap();
    assert_eq!(down.text("humanAsk"), None);
}

/// A card going to review with its branch already merged is closed; one reopened after that merge is not.
#[tokio::test]
async fn a_delivery_already_merged_closes_the_card() {
    let folder = Folder::new("merged");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    let desk = desk(&app);
    let merged = MergedTip {
        number: 7,
        url: "https://github.com/owner/name/pull/7".into(),
        head_ref_oid: "a".repeat(40),
        merge_commit: Some("b".repeat(40)),
        merged_at: Some("2026-12-24T10:00:00.000Z".into()),
    };
    let path = repo.to_string_lossy().into_owned();
    let close = |merged: MergedTip, path: String| blocking(&desk, move |desk| desk.close_merged_delivery("t1", "topics/x", &path, &merged));

    sql(&app, "UPDATE tasks SET status = 'in_progress', reopened_at = '2026-12-25T10:00:00.000Z' WHERE id = 't1';".into());
    assert_eq!(close(merged.clone(), path.clone()).await, None);
    assert_eq!(card(&app).0, "in_progress");

    sql(&app, "UPDATE tasks SET reopened_at = NULL WHERE id = 't1';".into());
    let told = close(merged, path).await.expect("closed");
    assert!(told.starts_with("the work of `topics/x` is already on main through https://github.com/owner/name/pull/7"), "{told}");
    assert_eq!(card(&app).0, "done");
}

/// The door of review on a branch that a squash already brought to main: the card
/// closes and no second pull request is opened.
/// @covers KANBAN-163
#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_squash_merged_closes_at_the_door_of_review_with_no_second_pull_request() {
    let folder = Folder::new("squashed");
    let app = app(&folder);
    let (repo, origin, bin) = (folder.0.join("repo"), folder.0.join("origin.git"), folder.0.join("bin"));
    repository(&repo);
    git(&folder.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    // A GitHub URL whose "ssh" is the bare repository next door.
    let serve = format!("case \"$*\" in *receive-pack*) exec git-receive-pack '{0}';; *) exec git-upload-pack '{0}';; esac", origin.display());
    program(&bin, "ssh-origin", &serve);
    git(&repo, &["config", "core.sshCommand", bin.join("ssh-origin").to_str().unwrap()]);
    git(&repo, &["config", "ssh.variant", "simple"]);
    git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
    git(&repo, &["push", "-q", "origin", "main", "topics/card"]);
    // The merge queue's squash: main gets the work, the branch keeps its own commit.
    git(&repo, &["merge", "-q", "--squash", "topics/card"]);
    git(&repo, &["commit", "-qm", "card (#7)"]);
    git(&repo, &["push", "-q", "origin", "main"]);
    delivered_card(&app, &repo);
    sql(&app, "UPDATE tasks SET status = 'in_progress' WHERE id = 't1';".into());

    let (head, squash) = (git(&repo, &["rev-parse", "topics/card"]), git(&repo, &["rev-parse", "main"]));
    let merged = format!(
        r#"{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"pageInfo":{{"hasNextPage":false}},"nodes":[{{"number":7,"baseRefName":"main","headRefOid":"{head}","mergedAt":"2026-12-24T10:00:00Z","mergeCommit":{{"oid":"{squash}"}}}}]}}}}}}}}"#
    );
    let asked = folder.0.join("gh.log");
    let gh = format!(
        "echo \"$1 $2\" >> '{}'\ncase \"$1 $2\" in\n'api graphql') echo '{merged}';;\n'pr list') echo '[]';;\n'pr create') echo https://github.com/owner/name/pull/8;;\nesac",
        asked.display()
    );
    program(&bin, "gh", &gh);
    let desk = desk(&app);
    fake_path(&desk, &bin);

    let door = app.clone();
    let told = blocking(&desk, move |_| super::super::tasks_api::publish_card_branch(&door, "t1")).await.unwrap();

    let calls = std::fs::read_to_string(&asked).unwrap_or_default();
    assert!(!calls.contains("pr create"), "a second pull request was opened: {calls}");
    assert!(told.as_deref().is_some_and(|t| t.starts_with("the work of `topics/card` is already on main through https://github.com/owner/name/pull/7")), "{told:?}");
    assert_eq!(card(&app).0, "done");
}

#[tokio::test]
async fn a_build_that_leaves_no_bundle_is_not_a_success() {
    let folder = Folder::new("build");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    std::fs::create_dir_all(repo.join("public")).unwrap();
    std::fs::write(repo.join("bun.lock"), "").unwrap();
    let (desk, bin) = (desk(&app), folder.0.join("bin"));
    program(&bin, "bun", "echo \"$@\" >> ran");
    fake_path(&desk, &bin);
    let out = desk.build_client(repo.to_str().unwrap()).unwrap();
    assert_eq!(out.code, 2);
    assert!(out.artifact.is_some(), "{out:?}");
    assert_eq!(std::fs::read_to_string(repo.join("ran")).unwrap(), "run build:client\nrun build:client\n");
}

#[tokio::test]
async fn the_runner_passes_stdin_and_environment_and_kills_what_runs_too_long() {
    let runner = BoundedRunner::default();
    let run = |script: &str, timeout| runner.run(&Command { argv: &["sh", "-c", script], env: &[("WORD", "set")], stdin: Some("in"), timeout, cwd: None });
    let out = run("echo $WORD; cat", Duration::from_secs(20));
    assert_eq!((out.code, out.stdout.as_str()), (0, "set\nin"));
    assert_eq!(run("sleep 30", Duration::from_millis(200)).code, 124);
    assert_eq!(runner.run(&Command { argv: &["no-such-program-here"], ..Default::default() }).code, 1);
}

#[tokio::test]
async fn the_pure_ports_answer_from_their_owners() {
    let folder = Folder::new("pure");
    let app = app(&folder);
    let desk = desk(&app);
    let text = "### Requirement: AB-01 — one\n### Requirement: AB-01 — two\n";
    let plans = desk.host.plan_duplicate_ids(text, Some("### Requirement: AB-01 — one\n")).unwrap();
    assert!(matches!(plans.as_slice(), [DuplicatePlan::Renumber { id, new_id, .. }] if id == "AB-01" && new_id == "AB-02"), "{plans:?}");
    assert_eq!(desk.host.approved_at("t1").unwrap(), None);
    assert_eq!(desk.host.scratch_id(&["a", "b"]).unwrap().len(), 16);
    // No repository, no collision to find; no package, nothing to install.
    assert_eq!(desk.host.migration_collision("/r", "b", "main").unwrap(), None);
    assert_eq!(desk.host.install_dependencies("/r").unwrap().attempted, Some(0));
    // A merge message nobody could ask git about reads as refused.
    assert!(desk.host.refused("/r", "a", "m").unwrap());
}

#[tokio::test]
async fn the_production_check_is_timed_as_in_bun_and_quiet_mode_arms_nothing() {
    let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<topics_server_shared::api::Env>();
    let timer = production_timer(&env(&[])).unwrap();
    assert_eq!((timer.first, timer.every), (Duration::from_secs(540), Duration::from_secs(600)));

    let folder = Folder::new("production");
    let app = app(&folder);
    let live = folder.0.join("live");
    std::fs::create_dir_all(&live).unwrap();
    program(&app.root.join("scripts"), "live-checkout-check.sh", "echo \"$1\" >> \"$1/asked\"");
    let named = live.to_string_lossy().into_owned();
    assert!(arm_production_check(&app, &env(&[("TOPICS_QUIET", "1"), ("TOPICS_LIVE_CHECKOUT", &named)])).is_none());

    let task = arm_production_check(&app, &env(&[("TOPICS_LIVE_CHECKOUT", &named), ("TOPICS_TEST_BOOT_TIMER_MS", "10")])).unwrap();
    for _ in 0..200 {
        if live.join("asked").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    task.abort();
    assert_eq!(std::fs::read_to_string(live.join("asked")).unwrap(), format!("{named}\n"));
}

fn value(app: &Arc<App>, statement: &str) -> Option<String> {
    app.ctx.db.read_blocking(|db| db.query_row(statement, [], |r| r.get::<_, Option<String>>(0))).unwrap()
}

fn card(app: &Arc<App>) -> (String, Option<String>) {
    (value(app, "SELECT status FROM tasks WHERE id = 't1'").unwrap(), value(app, "SELECT landing_state FROM tasks WHERE id = 't1'"))
}

mod approve;
mod backfill;
mod conflicts;
mod free_gate;
mod live_turn;
mod nodes;
mod other_base;
mod partial;
mod passes;
mod person_ok;
mod pulls;
mod reconciler;
mod reviews;
mod standing;
mod work_branch;

/// The wiring of `queue_red_hold`: the state from `origin/ci-state`, the repair card from the board.
#[tokio::test(flavor = "multi_thread")]
async fn a_known_red_of_the_queue_holds_until_its_repair_card_is_closed() {
    use topics_server_landing::github::queue_red_hold::QueueRedVerdict;

    let folder = Folder::new("queue-red");
    let app = app(&folder);
    let origin = folder.0.join("origin");
    repository(&origin);
    git(&origin, &["switch", "-qc", "ci-state"]);
    commit(
        &origin,
        "quarantine.json",
        r#"{"queue":[{"id":"tests/a.test.ts","since":"2026-12-26T09:00:00.000Z"}],
            "queueRuns":[{"id":"7","members":[1],"own":[],"reds":[{"test":"tests/a.test.ts"}]}]}"#,
    );
    git(&origin, &["switch", "-q", "main"]);
    let repo = folder.0.join("repo");
    git(&folder.0, &["clone", "-q", &origin.to_string_lossy(), &repo.to_string_lossy()]);
    let desk = app.services.get::<LandingDesk>();
    // Ejected a minute ago, so the hold cap is not the subject here; the repair closes after it.
    let now = topics_server_core::js::now_ms();
    let (left, closed) = (topics_server_core::js::iso_time(now - 60_000), topics_server_core::js::iso_time(now));
    let asked = || {
        let (desk, dir) = (desk.clone(), repo.to_string_lossy().into_owned());
        let left = left.clone();
        tokio::task::spawn_blocking(move || desk.host.queue_red(&dir, 7, Some(&left), "topics/cure"))
    };
    let tests = vec!["tests/a.test.ts".to_string()];
    assert_eq!(asked().await.unwrap(), QueueRedVerdict::Hold { tests: tests.clone() });
    // The repair card itself is never held: it would wait for another repair that may be waiting for it.
    sql(
        &app,
        "INSERT INTO tasks (id, project_id, text, created_at, updated_at, status, claude_task_id, delivery_branch)
           VALUES ('cure','p','x','x','x','review','ci-queue-red:p:tests/a.test.ts:2026-12-26T09:00:00.000Z','topics/cure');"
            .to_string(),
    );
    assert_eq!(asked().await.unwrap(), QueueRedVerdict::None);
    sql(&app, "UPDATE tasks SET delivery_branch = 'topics/other' WHERE id = 'cure';".to_string());
    assert_eq!(asked().await.unwrap(), QueueRedVerdict::Hold { tests: tests.clone() });
    sql(&app, format!("UPDATE tasks SET status = 'done', completed_at = '{closed}' WHERE id = 'cure';"));
    assert_eq!(asked().await.unwrap(), QueueRedVerdict::Cured { tests });
}
