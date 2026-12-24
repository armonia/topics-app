use std::sync::atomic::{AtomicU32, Ordering};

use topics_server_review::ports::checks::{BounceDesk, ReviewDesk, SlotLines};
use topics_server_review::ports::ci::{Board, Chats, Git, Integration, LandingPath, Lands, RerunStore, Rounds};
use topics_server_review::ports::evidence::{ChannelBridge, TaskCards};
use topics_server_review::ports::preview::{PreviewHost, PreviewProcess};

use super::checks::{gate_slots, remote_or_here};
use super::preview::{start_child, Server};
use super::*;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("wire-review-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&path).unwrap();
        Self(topics_server_core::paths::real(&path).unwrap())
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
    let options = topics_server_db::OpenOptions {
        data_dir: data.clone(),
        migrations: topics_server_db::MigrationSource::Embedded,
        retired: false,
        fenced: false,
    };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let file = topics_server_db::database_file_path(&data, false);
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
        home: folder.0.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    App::build(ctx, folder.0.clone(), 1)
}

fn host(app: &Arc<App>) -> Arc<ReviewHost> {
    app.services.get::<ReviewHost>()
}

/// Fixtures, on a connection of their own: the rows point at others the test does not need.
async fn sql(app: &Arc<App>, statements: String) {
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// A repository with one commit and one uncommitted and one untracked file.
fn repository(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q", "-b", "main"]);
    std::fs::write(dir.join("work.txt"), "one\n").unwrap();
    git(dir, &["add", "work.txt"]);
    git(dir, &["commit", "-qm", "one"]);
    std::fs::write(dir.join("work.txt"), "unsaved\n").unwrap();
    std::fs::write(dir.join("new.txt"), "untracked\n").unwrap();
}

fn unsaved_work_is_there(dir: &Path) {
    assert_eq!(std::fs::read_to_string(dir.join("work.txt")).unwrap(), "unsaved\n");
    assert_eq!(git(dir, &["status", "--porcelain"]), " M work.txt\n?? new.txt\n");
}

#[tokio::test]
async fn the_public_services_are_in_the_registry() {
    let folder = Folder::new("services");
    let app = app(&folder);
    assert!(app.services.find::<ReviewHost>().is_some());
    assert!(app.services.find::<ChecksGate>().is_some());
    assert!(app.services.find::<Previews>().is_some());
    assert!(app.services.find::<ChatWiring>().is_some());
    assert!(app.services.find::<PreviewTexts>().is_some());
    assert!(app.services.find::<Previews>().unwrap().list_chats().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_doors_of_the_land_and_of_the_phase_are_open_and_a_refusal_is_said() {
    let folder = Folder::new("doors");
    let app = app(&folder);
    let host = host(&app);
    // Every neighbour the land asks this area for.
    assert!(app.services.find::<ci_api::CiPhase>().is_some());
    assert!(app.services.find::<ci_api::PrWaits>().is_some());
    assert!(app.services.find::<checks_api::ReviewSweep>().is_some());
    assert!(app.services.find::<checks_api::Brakes>().is_some());
    let offers = Lands::offers(&*host);
    assert!(offers.integration_repo && offers.landed_by_pull_request && offers.main_ci && offers.files_between);
    assert!(!offers.dispatcher, "no dispatcher runs in this server");

    let said = |e: String| assert!(e.starts_with("not wired: server-"), "{e}");
    said(Lands::resume(&*host, "t", "m").await.unwrap_err());
    said(ReviewDesk::capture_delivery(&*host, "t").await.unwrap_err());
    // The last look of an automatic land cannot be asked for: it does not land.
    let ticket = Lands::land_direct(&*host, "p", "t", &ci::LandOptions { recheck: true, force: false }).await;
    said(ticket["error"].as_str().unwrap().to_string());
    // No such card: nothing is sent back, nothing is measured, nothing landed.
    assert!(!ReviewDesk::bounce_red(&*host, "p", "t").await.unwrap());
    assert!(!ReviewDesk::bounce_with_reason(&*host, "p", "t", "why", true).unwrap());
    assert!(Lands::when_landed(&*host, "t").await.is_none());
    assert!(Lands::land_status(&*host, "t").await.is_none());
    assert!(Lands::files_between(&*host, "t", "a", "b").await.is_none());
    assert!(!Rounds::verdict(&*host, &Value::Null, &[], false).bounce);
    let measure = Integration::measure(&*host, "/repo", &[], &[]).await;
    assert_eq!(measure.verdict, "unmeasured");
    assert!(!ReviewDesk::github_ci_green(&*host, &cp::SweepTask::default()).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_board_with_a_ci_check_sends_its_red_card_back_by_itself() {
    let folder = Folder::new("bounce");
    let app = app(&folder);
    sql(
        &app,
        r#"INSERT INTO board_settings (project_id, review_checks, dispatch_auto_merge) VALUES ('p', '[{"name":"unit-ci","cmd":"github-ci:unit"}]', 1);
           INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, checks_state, checks_commit, delivery_commit, delivery_branch, checks_json)
             VALUES ('t1','p','one','review','x','x','fail','abc1234567','abc1234567','topics/a','[{"name":"unit-ci","cmd":"github-ci:unit","ok":false,"code":1,"ms":1,"timedOut":false,"tail":"(fail) adds up"}]');"#
            .into(),
    )
    .await;
    assert!(ReviewDesk::bounce_red(&*host(&app), "p", "t1").await.unwrap());
    assert_ne!(column(&app, "SELECT status FROM tasks WHERE id = 't1'").as_deref(), Some("review"));
    let words = column(&app, "SELECT group_concat(content) FROM task_comments WHERE task_id = 't1'").unwrap();
    assert!(words.contains(red_bounce::RED_BOUNCE_NOTE) && words.contains("adds up") && !words.contains("not wired"), "{words}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_lights_of_a_round_the_gate_no_longer_has_go_off_while_the_server_runs() {
    let folder = Folder::new("lights");
    let app = app(&folder);
    sql(&app, CARDS.into()).await;
    let swept = {
        let app = app.clone();
        tokio::task::spawn_blocking(move || sweep_lights(&app)).await.unwrap()
    };
    assert_eq!(swept.len(), 2);
    assert_eq!(column(&app, "SELECT count(*) || '' FROM tasks WHERE checks_state IS NULL").as_deref(), Some("2"));
}

#[tokio::test]
async fn the_governor_sees_a_run_its_queue_its_memory_and_its_end() {
    use topics_server_metering::machine::governor;
    use topics_server_review::ports::checks::RunRegistry;

    let folder = Folder::new("runs");
    let app = app(&folder);
    let host = host(&app);
    let seen = || governor::freezable_runs().into_iter().find(|r| r.id == "review-run-1");
    let frozen = Arc::new(AtomicU32::new(0));
    let counted = frozen.clone();
    let run = cp::FreezableRun { id: "review-run-1".into(), pid: 4_000_000, task_id: Some("t1".into()), ..Default::default() };
    let run = Arc::new(run.with_callbacks(move || drop(counted.fetch_add(1, Ordering::SeqCst)), || {}));
    host.register_run(run.clone());
    assert!(seen().is_some_and(|r| !r.queued && r.tree_kb.is_none()));
    run.set_queued(true);
    run.set_tree_kb(2048.0);
    let now = seen().unwrap();
    assert!(now.queued && now.tree_kb == Some(2048.0));
    (now.on_freeze.unwrap())();
    assert_eq!(frozen.load(Ordering::SeqCst), 1);
    host.unregister_run("review-run-1");
    // A slow reading that lands after the end puts nothing back.
    run.set_tree_kb(4096.0);
    assert!(seen().is_none() && host.freezable_runs().is_empty());
}

/// An executor that records what it was asked, and answers the contact as told.
fn recorder(contact: bool, asked: Arc<Mutex<Vec<String>>>) -> cp::Exec {
    Arc::new(move |check, _| {
        lock(&asked).push(check.cmd.clone());
        let ok = contact || !check.name.ends_with("(contatto)"); // allow-italian: check name Bun uses
        Box::pin(async move { cp::CheckRun { name: check.name, cmd: check.cmd, ok, code: Some(i64::from(!ok)), tail: "log".into(), ..Default::default() } })
    })
}

#[tokio::test]
async fn a_heavy_check_goes_to_the_queue_and_comes_back_here_when_nobody_answers() {
    let opts = || cp::ExecOpts {
        cwd: "/work tree".into(),
        timeout_ms: 1000,
        signal: None,
        env: Vec::new(),
        task_id: None,
        round_started_at: None,
        commit: None,
        tree_sample_ms: None,
        on_tree_kb: None,
        local_gate: None,
    };
    let check = |cmd: &str| cp::ReviewCheck { name: "unit".into(), cmd: cmd.into() };
    let run = |contact: bool, cmd: &'static str| async move {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let exec = remote_or_here(recorder(contact, asked.clone()), "send {cwd} {cmd}".into(), String::new(), Duration::from_secs(5));
        let run = exec(check(cmd), opts()).await;
        let asked = lock(&asked).clone();
        (run, asked)
    };
    let (there, asked) = run(true, "bun test a").await;
    assert_eq!(asked, ["send '/work tree' 'true'", "send '/work tree' 'bun test a'"]);
    assert_eq!((there.cmd.as_str(), there.ran_on.as_deref()), ("bun test a", Some("remote")));
    let (here, asked) = run(false, "bun test a").await;
    assert_eq!(asked[1], "bun test a");
    assert!(here.ran_on.as_deref() == Some("local") && here.tail.contains("contatto uscito 1") && here.tail.ends_with("log"), "{here:?}"); // allow-italian: text Bun shows
    let (light, asked) = run(true, "bun run lint").await;
    assert_eq!((asked.len(), light.ran_on), (1, None));
}

#[test]
fn the_gate_slots_read_as_in_bun() {
    let slots = [gate_slots(None, false, 16), gate_slots(None, false, 4), gate_slots(None, true, 16), gate_slots(Some("3.9"), true, 16), gate_slots(Some("x"), false, 16), gate_slots(Some(""), false, 8)];
    assert_eq!(slots, [4, 2, 0, 3, 0, 2]);
}

fn column(app: &Arc<App>, sql: &str) -> Option<String> {
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db.query_row(sql, [], |r| r.get::<_, Option<String>>(0)).optional().unwrap().flatten()
}

const CARDS: &str = "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, checks_state, delivery_commit) VALUES
    ('t1','p','one','review','x','x','running','abc1234567'), ('t2','p','two','review','x','x','running',NULL);";

#[tokio::test(flavor = "multi_thread")]
async fn the_cards_of_the_ci_phase_are_read_and_written_through_the_board() {
    let folder = Folder::new("ci-board");
    let app = app(&folder);
    sql(&app, CARDS.into()).await;
    let host = host(&app);
    let h = &*host;

    let card = Board::get(h, "t1", Some("p")).await.unwrap().expect("the card");
    assert_eq!((card.task.id(), card.task.status()), ("t1", "review"));
    assert!(Board::get(h, "nope", None).await.unwrap().is_none());

    Board::add_comment(h, ci::NewComment::service("t1", "Fase CI: first").replacing(&["Fase CI:"])).await.unwrap();
    Board::add_comment(h, ci::NewComment::service("t1", "Fase CI: second").replacing(&["Fase CI:"])).await.unwrap();
    assert_eq!(column(&app, "SELECT group_concat(content) FROM task_comments WHERE task_id = 't1'").as_deref(), Some("Fase CI: second"));
    assert_eq!(Board::get(h, "t1", None).await.unwrap().unwrap().comments[0]["content"], "Fase CI: second");

    let intent = Board::set_land_intent(h, "t1", Some("human"), true).await.unwrap();
    assert_eq!((intent.text("landIntent"), intent.text("stage")), (Some("human"), Some("ci")));
    assert_eq!(column(&app, "SELECT land_intent_commit FROM tasks WHERE id = 't1'").as_deref(), Some("abc1234567"));
    assert_eq!(column(&app, "SELECT title FROM activity_log WHERE category = 'landing-path' AND entity_id = 't1'").as_deref(), Some("entered"));
    // A person's decision is not downgraded.
    assert_eq!(Board::set_land_intent(h, "t1", Some("auto"), false).await.unwrap().text("landIntent"), Some("human"));
    Board::leave_ci_stage(h, "t1").await.unwrap();
    assert_eq!(column(&app, "SELECT stage FROM tasks WHERE id = 't1'"), None);
    cp::BounceDesk::clear_land_intent(h, "t1").unwrap();
    assert_eq!(column(&app, "SELECT land_intent FROM tasks WHERE id = 't1'"), None);
    LandingPath::record(h, "t1", "ci_green").await;
    assert_eq!(column(&app, "SELECT count(*) || '' FROM activity_log WHERE title = 'ci_green'").as_deref(), Some("1"));
    Lands::mark_land_pending(h, "t1").await;
    assert_eq!(column(&app, "SELECT landing_state FROM tasks WHERE id = 't1'").as_deref(), Some("unlanded"));

    Board::set_wait(h, "t1", "red on main: unit", "2026-01-01T00:00:00.000Z").await.unwrap();
    assert_eq!(column(&app, "SELECT wait_reason FROM tasks WHERE id = 't1'").as_deref(), Some("red on main: unit"));
    Board::clear_wait_and_checks(h, "t1").await.unwrap();
    assert_eq!(column(&app, "SELECT wait_reason || checks_state FROM tasks WHERE id = 't1'"), None);
    Board::write_ci_after(h, "t1", Some("{}")).await.unwrap();
    assert_eq!(column(&app, "SELECT ci_after FROM tasks WHERE id = 't1'").as_deref(), Some("{}"));

    let update = ci::TaskUpdate {
        task_id: "t1".into(),
        actor: "human".into(),
        by: "system".into(),
        project_id: Some("p".into()),
        patch: ci::TaskPatch { human_ask: Some("Which way?".into()), ..Default::default() },
        status_reason: None,
    };
    assert_eq!(Board::update(h, update).await.unwrap().text("humanAsk"), Some("Which way?"));
    assert!(!Board::settings(h, "p").await.unwrap().review_checks.iter().any(|c| c.cmd.is_empty()));
    Board::rules(h, "p").await.unwrap();

    let task = ci::NewTask {
        fingerprint: "main-ci:p".into(),
        project_id: "p".into(),
        text: "main is red".into(),
        status: "todo".into(),
        created_by: "cron:main-ci".into(),
        idempotency_key: "k".into(),
        model: "auto".into(),
        description: "the log".into(),
        bar: "main is green".into(),
    };
    let made = Board::create(h, task).await.unwrap();
    assert_eq!(made.status(), "todo");
    assert!(Board::merged_into_twin(h, "p", "main is red", "again", "cron:main-ci", "main-ci:p").await.unwrap());
    assert!(!Board::merged_into_twin(h, "p", "another thing", "", "cron:main-ci", "other").await.unwrap());

    let done = Board::review_decision(h, "t2", "approve", None, "p").await.unwrap();
    assert_eq!(done.status(), "done");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_lights_the_questions_and_the_notes_of_a_card_are_written() {
    let folder = Folder::new("lights");
    let app = app(&folder);
    sql(&app, CARDS.into()).await;
    let host = host(&app);
    let h = &*host;

    assert_eq!(cp::ChecksLights::clear_stale(h, &|id| id == "t1").unwrap(), ["t2"]);
    assert_eq!(column(&app, "SELECT checks_state FROM tasks WHERE id = 't1'").as_deref(), Some("running"));
    assert_eq!(column(&app, "SELECT checks_state FROM tasks WHERE id = 't2'"), None);
    cp::ChecksLights::announce(h, "t2");

    ReviewDesk::ask_person(h, "t1", "p", "Read the last line.").unwrap();
    assert_eq!(column(&app, "SELECT human_ask FROM tasks WHERE id = 't1'").as_deref(), Some("Read the last line."));
    cp::BounceDesk::add_service_comment(h, "t2", "held").unwrap();
    assert_eq!(column(&app, "SELECT content FROM task_comments WHERE task_id = 't2'").as_deref(), Some("held"));

    // Once per pair of commits.
    Rounds::note_stale_checks(h, "t1", Some("old"), "new").await;
    Rounds::note_stale_checks(h, "t1", Some("old"), "new").await;
    assert_eq!(column(&app, "SELECT count(*) || '' FROM task_comments WHERE task_id = 't1'").as_deref(), Some("1"));

    TaskCards::review_note(h, "t2", "two previews alike").unwrap();
    TaskCards::review_note(h, "t2", "two previews alike").unwrap();
    assert_eq!(column(&app, "SELECT count(*) || '' FROM task_comments WHERE task_id = 't2' AND kind = 'review-note'").as_deref(), Some("1"));
    TaskCards::set_sheet_preview(h, "t2", "/d/media/task-sheets/t2.svg").unwrap();
    assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't2'").as_deref(), Some("/d/media/task-sheets/t2.svg"));
    // A sheet is the server's own drawing: it is not retired.
    PreviewHost::retire_preview(h, "t2", "blank").await.unwrap();
    assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't2'").as_deref(), Some("/d/media/task-sheets/t2.svg"));

    sql(&app, "UPDATE tasks SET status = 'in_progress' WHERE id = 't1';".into()).await;
    PreviewHost::set_output_url(h, "t1", Some("http://127.0.0.1:4000/")).await.unwrap();
    assert_eq!(column(&app, "SELECT output_url FROM tasks WHERE id = 't1'").as_deref(), Some("http://127.0.0.1:4000/"));
    // Absolute on every system.
    let shot = folder.0.join("shot.png").to_string_lossy().into_owned();
    PreviewHost::set_preview_image(h, "t1", &shot).await.unwrap();
    assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't1'"), Some(shot));
    PreviewHost::retire_preview(h, "t1", "blank").await.unwrap();
    assert_eq!(column(&app, "SELECT preview_image FROM tasks WHERE id = 't1'"), None);
    assert_eq!(column(&app, "SELECT preview_retired_reason FROM tasks WHERE id = 't1'").as_deref(), Some("blank"));
    TaskCards::set_promoted_preview(h, "t1", "/m/better.png").unwrap();
    assert_eq!(column(&app, "SELECT preview_retired_reason FROM tasks WHERE id = 't1'"), None);
    let note = preview_api::ReviewNote { content: "Preview: none".into(), media: Vec::new(), kind: preview_api::NoteKind::ReviewNote, replaces: &[] };
    PreviewHost::add_review_note(h, "t1", note).await.unwrap();
    assert_eq!(column(&app, "SELECT author FROM task_comments WHERE content = 'Preview: none'").as_deref(), Some("verifier"));
    ChannelBridge::link_card_topic(h, "t1", "c1").await.unwrap();
    ChannelBridge::link_card_topic(h, "t1", "c2").await.unwrap();
    assert_eq!(column(&app, "SELECT channel_topic_id FROM tasks WHERE id = 't1'").as_deref(), Some("c1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_boot_pass_switches_off_the_lights_of_a_dead_process() {
    let folder = Folder::new("boot-lights");
    let app = app(&folder);
    sql(&app, CARDS.into()).await;
    start(&app);
    assert_eq!(column(&app, "SELECT count(*) || '' FROM tasks WHERE checks_state IS NULL").as_deref(), Some("2"));
}

#[tokio::test]
async fn the_reads_and_the_retry_records_reach_the_database() {
    let folder = Folder::new("database");
    let app = app(&folder);
    sql(
        &app,
        "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES ('c1','a','a','s1','x','x',0), ('c2','b','b','s2','x','x',1);
         INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch) VALUES ('t1','p','x','x','x','topics/a');"
            .into(),
    )
    .await;
    let host = host(&app);
    assert!(Chats::is_open(&*host, "s1").await);
    assert!(!Chats::is_open(&*host, "s2").await);
    assert!(!Chats::is_open(&*host, "gone").await);
    assert_eq!(ReviewDesk::task(&*host, "t1").unwrap().delivery_branch.as_deref(), Some("topics/a"));
    assert!(ReviewDesk::task(&*host, "nope").is_none());

    // Written from a synchronous method on a single-threaded runtime.
    let record = cp::RemeasureRecord { commit: "abc".into(), at: 5, tries: 2 };
    ReviewDesk::set_remeasure(&*host, "t1", &record).unwrap();
    assert_eq!(ReviewDesk::remeasure(&*host, "t1").unwrap(), Some(record));
    RerunStore::set(&*host, "t1", ci::RerunRecord { commit: "def".into(), at: 7, tries: 1 }).await;
    assert_eq!(RerunStore::get(&*host, "t1").await, Some(ci::RerunRecord { commit: "def".into(), at: 7, tries: 1 }));
    assert_eq!(BounceDesk::owner_name(&*host), "owner");
}

#[tokio::test]
async fn the_worktree_of_a_card_is_the_one_of_its_chat_then_of_its_last_attempt() {
    let folder = Folder::new("worktree-of");
    let app = app(&folder);
    sql(
        &app,
        "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
           VALUES ('w1','p','one','topics/one','branch','/w/one','ready','x','x'), ('w2','p','two','topics/two','branch','/w/two','ready','x','x');
         INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, worktree_id) VALUES ('c1','a','a','s1','x','x','w1');
         INSERT INTO tasks (id, project_id, text, created_at, updated_at, assigned_topic_id) VALUES ('t1','p','x','x','x','c1');
         INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w2','done','x');"
            .into(),
    )
    .await;
    let host = host(&app);
    let of = |id: &'static str| {
        let host = host.clone();
        async move { PreviewHost::worktree_of(&*host, id).await.unwrap().map(|w| w.id) }
    };
    assert_eq!(of("t1").await.as_deref(), Some("w1"));
    sql(&app, "UPDATE tasks SET assigned_topic_id = NULL WHERE id = 't1';".into()).await;
    assert_eq!(of("t1").await.as_deref(), Some("w2"));
    // Its round runs elsewhere: the local attempt is an old one.
    sql(&app, "UPDATE tasks SET machine_id = 'another-machine' WHERE id = 't1';".into()).await;
    assert_eq!(of("t1").await, None);
    assert_eq!(PreviewHost::worktree_of_topic(&*host, "c1").await.unwrap().map(|w| w.id).as_deref(), Some("w1"));
}

#[tokio::test]
async fn git_runs_on_the_repository_and_slot_lines_are_cut_on_bytes() {
    let folder = Folder::new("git");
    let app = app(&folder);
    let host = host(&app);
    let repo = folder.0.join("repo");
    repository(&repo);
    let out = Git::run(&*host, &repo.to_string_lossy(), &["log", "--format=%s"], 30_000, &[]).await;
    assert_eq!((out.code, out.stdout.trim()), (0, "one"));
    unsaved_work_is_there(&repo);

    let text = "è [slot] acquired x: 3 s in the queue (run ab12)\nrest è";
    let (run, end) = SlotLines::parse_slot_run(&*host, text).unwrap();
    assert_eq!((run.as_str(), &text[end..]), ("ab12", "\nrest è"));
    assert_eq!(SlotLines::parse_slot_acquired(&*host, text), Some(3000));
}

#[tokio::test]
async fn a_preview_server_is_started_answered_and_killed() {
    let folder = Folder::new("server");
    let app = app(&folder);
    let host = host(&app);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut asked = [0u8; 1024];
            let n = socket.read(&mut asked).await.unwrap_or(0);
            let first = String::from_utf8_lossy(&asked[..n]).into_owned();
            let answer = if first.starts_with("GET / ") {
                "HTTP/1.0 302 Found\r\nLocation: /page\r\n\r\n"
            } else {
                "HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\nhello"
            };
            let _ = socket.write_all(answer.as_bytes()).await;
        }
    });
    let url = format!("http://127.0.0.1:{port}/");
    assert!(PreviewHost::probe(&*host, &url).await.unwrap());
    let page = PreviewHost::fetch_page(&*host, &url).await.unwrap();
    assert_eq!((page.status, page.body.as_str()), (200, "hello"));
    assert!(!PreviewHost::probe(&*host, "http://127.0.0.1:1/").await.unwrap());

    let cwd = folder.0.to_string_lossy().into_owned();
    let argv = |script: &str| vec!["sh".to_string(), "-c".to_string(), script.to_string()];
    let env = BTreeMap::from([("PORT".to_string(), "1234".to_string())]);
    let ok = PreviewHost::run_step(&*host, &argv("echo port $PORT"), &cwd, &env, 10_000, None).await.unwrap();
    assert!(ok.ok && ok.tail.contains("port 1234"), "{ok:?}");
    let late = PreviewHost::run_step(&*host, &argv("sleep 30"), &cwd, &env, 200, None).await.unwrap();
    assert!(!late.ok);
    let server = PreviewHost::spawn(&*host, &argv("sleep 30"), &cwd, &env).unwrap();
    assert!(server.alive());
    server.kill().unwrap();
    assert!(!server.alive());
}

/// A server of `python3` listening from inside `cwd`.
async fn listening_from(host: &ReviewHost, cwd: &Path) -> (Server, u16) {
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let argv: Vec<String> = ["python3", "-I", "-m", "http.server", "--bind", "127.0.0.1", &port.to_string()].iter().map(|a| a.to_string()).collect();
    let server = start_child(&argv, &cwd.to_string_lossy(), &BTreeMap::new()).unwrap();
    for _ in 0..200 {
        if PreviewHost::probe(host, &format!("http://127.0.0.1:{port}/")).await.unwrap() {
            return (server, port);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the listener never answered: {}", server.tail.text());
}

// The sweep finds the owner of a port with `lsof`.
#[cfg(unix)]
#[tokio::test]
async fn the_orphan_sweep_closes_nothing_that_somebody_claims() {
    let folder = Folder::new("sweep");
    let app = app(&folder);
    let host = host(&app);
    let repo = folder.0.join("repo");
    repository(&repo);
    sql(
        &app,
        format!(
            "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
             VALUES ('w1','p','one','topics/one','branch','{}','ready','x','x');",
            repo.display()
        ),
    )
    .await;
    let (server, port) = listening_from(&host, &repo).await;
    let pid = server.pid().unwrap();
    let sweeper = preview_api::PreviewManager::new(
        (*host).clone(),
        preview_api::PreviewConfig { media_dir: folder.0.to_string_lossy().into_owned(), port_range: Some((port, port)), ..Default::default() },
    );

    // Claimed by the panel: left alone.
    let claims = Arc::new(Mutex::new(vec![pid]));
    let shared = claims.clone();
    app.services.put(Arc::new(ClaimedPids(Arc::new(move || lock(&shared).clone()))));
    assert!(sweeper.sweep_orphans().await.is_empty());
    assert!(server.alive());

    // Nobody's: an orphan of a known worktree is closed, its files stay.
    lock(&claims).clear();
    assert_eq!(sweeper.sweep_orphans().await, [port]);
    for _ in 0..200 {
        if !server.alive() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!server.alive());
    unsaved_work_is_there(&repo);
    assert!(arm_orphan_sweep(&app, Duration::from_secs(3600)).map(|task| task.abort()).is_some());
}

#[test]
fn lanes_and_the_cap_of_chat_previews_read_as_in_bun() {
    assert_eq!((checks_lanes(None, 8), checks_lanes(None, 12), checks_lanes(Some("3.7"), 1), checks_lanes(Some("0"), 16)), (1, 2, 3, 2));
    assert_eq!((chat_preview_cap(None), chat_preview_cap(Some("5")), chat_preview_cap(Some("x"))), (2, 5, 2));
}
