//! Placement triage on the wired server: a migrated database, the card service
//! with its real ports, the routes, and git for what is published.

use std::cell::RefCell;
use std::net::IpAddr;
use std::path::Path as FsPath;
use std::process::Command;

use axum::body::Body;
use axum::http::Request;
use tower::ServiceExt;
use topics_server_core::{Bun, Caller, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

use super::*;

const BOARD: &str = "board-1";

/// Answers every card of the prompt with the same verdict.
struct Says {
    verdict: Value,
    prompts: RefCell<Vec<String>>,
}

impl Says {
    fn new(verdict: Value) -> Self {
        Self { verdict, prompts: RefCell::default() }
    }
}

impl Judge for Says {
    fn ask(&self, prompt: &str) -> Result<String, String> {
        self.prompts.borrow_mut().push(prompt.to_string());
        let asked = prompt.split("CARDS TO PLACE").nth(1).unwrap_or_default();
        let answers: Vec<Value> = asked
            .lines()
            .filter_map(|l| l.strip_prefix("- id ")?.split_whitespace().next())
            .map(|id| {
                let mut verdict = self.verdict.clone();
                verdict["id"] = id.into();
                verdict
            })
            .collect();
        Ok(json!(answers).to_string())
    }
}

struct Server {
    app: Arc<App>,
    ctx: Ctx,
    dir: std::path::PathBuf,
}

impl Server {
    /// A board with the version `Next` open on one area.
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("wire-placement-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).unwrap();
        database
            .connection()
            .execute_batch(&format!(
                "INSERT INTO plan_areas (id, project_id, name, position, created_at, updated_at) VALUES ('a', '{BOARD}', 'Core', 0, 'x', 'x');
                 INSERT INTO plan_milestones (id, area_id, title, created_at, updated_at) VALUES ('m', 'a', 'Next', 'x', 'x');"
            ))
            .unwrap();
        let path = database.opened().path.clone();
        database.close(&SystemEnv).unwrap();
        let bun = Bun::new(1, "test");
        let ctx = Ctx {
            db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
            home: dir.clone(),
            data_dir: dir.clone(),
            caller: Caller::new(None, IpAddr::from([127, 0, 0, 1]), false),
            bun: bun.clone(),
            events: Events::new(bun),
        };
        let app = App::build(ctx.clone(), dir.clone(), 0);
        Self { app, ctx, dir }
    }

    fn sql(&self, statement: &str) {
        let db = rusqlite::Connection::open(self.dir.join("topics.db")).unwrap();
        db.execute_batch(statement).unwrap();
    }

    fn one(&self, query: &str) -> Option<String> {
        let db = rusqlite::Connection::open(self.dir.join("topics.db")).unwrap();
        db.query_row(query, [], |r| r.get(0)).optional().unwrap().flatten()
    }

    /// A card born through the card service, as every writer makes one.
    fn born(&self, title: &str) -> String {
        let input = serde_json::from_value(json!({ "projectId": BOARD, "text": title, "status": "backlog" })).unwrap();
        board_of(&self.app).unwrap().write(move |s| s.create(&input)).unwrap().id
    }

    fn version_of(&self, id: &str) -> Option<String> {
        self.one(&format!("SELECT m.title FROM plan_task_links l JOIN plan_milestones m ON m.id = l.milestone_id WHERE l.task_id = '{id}'"))
            .or_else(|| self.one(&format!("SELECT title FROM plan_loose_cards WHERE task_id = '{id}'")))
    }

    async fn call(&self, method: &str, uri: &str, body: Value) -> (u16, Value) {
        let request = Request::builder().method(method).uri(uri).body(Body::from(body.to_string())).unwrap();
        let response = router(&self.app).with_state(self.ctx.clone()).oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }
}

use topics_server_core::rusqlite;

fn next_version() -> Value {
    json!({ "version": { "name": "Next", "why": "it is about the core" } })
}

/// Runs a job of the server as its timer does: off the async threads.
async fn off<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(job).await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_born_without_a_version_receives_it_within_a_minute_with_its_why() {
    let server = Arc::new(Server::new("born"));
    let started = Instant::now();
    let s = server.clone();
    let id = off(move || s.born("Fix the core")).await;
    // The timer's own pace: the change is left alone, then the next round reads it.
    tokio::time::sleep(Duration::from_millis(SETTLE_MS as u64 + 100)).await;
    let s = server.clone();
    off(move || round(&s.app, &Says::new(next_version()), None, SETTLE_MS)).await.unwrap();
    assert_eq!(server.version_of(&id).as_deref(), Some("Next"));
    assert_eq!(server.one(&format!("SELECT reason FROM triage_decisions WHERE task_id = '{id}'")).as_deref(), Some("it is about the core"));
    let line = server.one(&format!("SELECT content FROM task_comments WHERE task_id = '{id}' AND author = 'triage'")).unwrap();
    assert!(line.contains("it is about the core"), "{line}");
    assert!(started.elapsed() + EVERY < Duration::from_secs(60), "{:?}", started.elapsed());
}

#[tokio::test(flavor = "multi_thread")]
async fn with_propose_the_card_stays_out_and_the_proposal_leaves_the_api() {
    let server = Arc::new(Server::new("propose"));
    // Set where every rule of the workflow is set.
    let workflow = crate::wire::tasks_api::router(&server.app).with_state(server.ctx.clone());
    let request = Request::builder()
        .method("PUT")
        .uri(format!("/api/boards/{BOARD}/workflow"))
        .body(Body::from(json!({ "triage": { "version": "propose" } }).to_string()))
        .unwrap();
    assert_eq!(workflow.oneshot(request).await.unwrap().status().as_u16(), 200);
    let s = server.clone();
    let id = off(move || s.born("Fix the core")).await;
    let s = server.clone();
    off(move || round(&s.app, &Says::new(next_version()), None, 0)).await.unwrap();
    assert_eq!(server.version_of(&id), None);

    let (status, list) = server.call("GET", &format!("/api/boards/{BOARD}/triage"), Value::Null).await;
    assert_eq!(status, 200, "{list}");
    let item = &list["items"][0];
    assert_eq!((item["kind"].as_str(), item["state"].as_str(), item["taskId"].as_str()), (Some("version"), Some("proposed"), Some(id.as_str())));
    assert_eq!((item["value"]["version"].as_str(), item["reason"].as_str()), (Some("Next"), Some("it is about the core")));
    assert_eq!(list["modes"]["version"], "propose");

    let decision = item["id"].as_str().unwrap();
    let url = |action: &str| format!("/api/boards/{BOARD}/triage/{decision}/{action}");
    let (status, answer) = server.call("POST", &url("accept"), json!({})).await;
    assert_eq!((status, answer["decision"]["state"].as_str()), (200, Some("applied")), "{answer}");
    assert_eq!(server.version_of(&id).as_deref(), Some("Next"));
    assert_eq!(server.call("POST", &url("reject"), json!({})).await.0, 409);
    assert_eq!(server.call("POST", &url("undo"), json!({})).await.0, 200);
    assert_eq!(server.version_of(&id), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_stopped_for_a_written_reason_does_not_move() {
    let server = Arc::new(Server::new("stopped"));
    // Sorting on: it would move a workable backlog card to todo.
    server.sql(&format!(
        "INSERT INTO board_settings (project_id, backlog_triage) VALUES ('{BOARD}', 1) ON CONFLICT(project_id) DO UPDATE SET backlog_triage = 1"
    ));
    let s = server.clone();
    let id = off(move || {
        let other = s.born("The first one");
        let id = s.born("Tonight");
        s.sql(&format!("UPDATE tasks SET wake_at = '2999-01-01T00:00:00.000Z' WHERE id = '{id}'; UPDATE tasks SET created_at = '2000-01-01' WHERE id = '{other}'"));
        (id, other)
    })
    .await;
    let (id, other) = id;
    let mut verdict = next_version();
    verdict["waitFor"] = json!([{ "id": other, "why": "needs it" }]);
    verdict["duplicateOf"] = json!({ "id": other, "why": "the same" });
    let s = server.clone();
    off(move || {
        let cards = Cards { app: s.app.clone(), runtime: tokio::runtime::Handle::current() };
        round(&s.app, &Says::new(verdict), Some(&cards), 0)
    })
    .await
    .unwrap();
    let row = server.one(&format!("SELECT status || '/' || archived || '/' || COALESCE(blocked_by_task_id, '-') || '/' || wake_at FROM tasks WHERE id = '{id}'"));
    assert_eq!(row.as_deref(), Some("backlog/0/-/2999-01-01T00:00:00.000Z"));
    // It is placed all the same: a place moves nothing.
    assert_eq!(server.version_of(&id).as_deref(), Some("Next"));
}

fn git(dir: &FsPath, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A project with a remote, and one commit on main that is not pushed yet.
fn repository(dir: &FsPath) -> (std::path::PathBuf, String) {
    let (origin, repo) = (dir.join("origin.git"), dir.join("repo"));
    git(dir, &["init", "-q", "--bare", "-b", "main", origin.to_str().unwrap()]);
    git(dir, &["init", "-q", "-b", "main", repo.to_str().unwrap()]);
    git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
    std::fs::write(repo.join("a"), "one").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "base"]);
    git(&repo, &["push", "-q", "origin", "main"]);
    std::fs::write(repo.join("b"), "two").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "the work"]);
    let sha = git(&repo, &["rev-parse", "HEAD"]);
    (repo, sha)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_version_with_a_card_merged_and_not_published_does_not_close() {
    let server = Arc::new(Server::new("publish"));
    let (repo, sha) = repository(&server.dir);
    server.sql(&format!("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('{BOARD}', 'B', 'b', '{}', 'x', 'x')", repo.display()));
    let s = server.clone();
    let id = off(move || s.born("Ship it")).await;
    server.sql(&format!(
        "UPDATE tasks SET status = 'done', completed_at = '2026-01-01T00:00:00.000Z', delivery_commit = '{sha}', landing_state = 'landed' WHERE id = '{id}';
         INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('{id}', 'm', 'x')"
    ));
    let proposals = |server: &Server| server.one("SELECT state FROM triage_decisions WHERE kind = 'close_version'");
    let s = server.clone();
    off(move || all_versions(&s.app)).await.unwrap();
    assert_eq!(proposals(&server), None, "merged on the local main only");

    git(&repo, &["push", "-q", "origin", "main"]);
    let s = server.clone();
    off(move || all_versions(&s.app)).await.unwrap();
    assert_eq!(proposals(&server).as_deref(), Some("proposed"));

    // A project that tags its releases: merged and pushed is not yet published.
    server.sql("DELETE FROM triage_decisions");
    git(&repo, &["tag", "v0", "HEAD~1"]);
    let s = server.clone();
    off(move || all_versions(&s.app)).await.unwrap();
    assert_eq!(proposals(&server), None, "no release holds it");
    git(&repo, &["tag", "v1"]);
    let s = server.clone();
    off(move || all_versions(&s.app)).await.unwrap();
    assert_eq!(proposals(&server).as_deref(), Some("proposed"));
    assert_eq!(server.one("SELECT status FROM plan_milestones").as_deref(), Some("open"), "proposed, not closed");
}

/// @covers IDLE-06
/// 30/12: two hundred `git` for a board with a hundred finished cards, at every change
/// of any card, one round every ten seconds.
#[tokio::test(flavor = "multi_thread")]
async fn many_finished_cards_cost_the_git_of_one() {
    let server = Arc::new(Server::new("many"));
    let (repo, unpushed) = repository(&server.dir);
    let base = git(&repo, &["rev-parse", "HEAD~1"]);
    // Landed under another commit, which names the card.
    let squashed = "0a1b2c3d-0000-4000-8000-000000000000";
    git(&repo, &["push", "-q", "origin", "main~1:refs/heads/main"]);
    git(&repo, &["checkout", "-q", "-b", "other", "main~1"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "The work of a card (card 0a1b2c3d)", "-m", "Told at length."]);
    git(&repo, &["push", "-q", "origin", "other:main"]);
    let mut cards = vec![squashed.to_string()];
    let insert = |id: &str, sha: &str| server.sql(&format!(
        "INSERT INTO tasks (id, project_id, text, status, completed_at, delivery_commit, created_at, updated_at) VALUES ('{id}', '{BOARD}', 'Card', 'done', 'x', '{sha}', 'x', 'x')"
    ));
    insert(squashed, &unpushed);
    for n in 0..30 {
        let id = format!("{n:08x}-1111-4000-8000-000000000000");
        // Half are out, some under a shortened commit; the others are on the local main only.
        insert(&id, if n % 2 == 1 { &unpushed } else if n % 4 == 0 { &base[..9] } else { &base });
        cards.push(id);
    }
    let (s, asked, path) = (server.clone(), cards.clone(), repo.display().to_string());
    let (out, started) = off(move || {
        published::STARTED.set(0);
        let db = own_connection(&s.app).unwrap();
        (published::published(&db, BOARD, Some(&path), &asked).unwrap(), published::STARTED.get())
    })
    .await;
    let expected: HashSet<String> = std::iter::once(cards[0].clone()).chain(cards[1..].iter().step_by(2).cloned()).collect();
    assert_eq!(out, expected);
    assert!(started <= 10, "{started} git for {} cards", cards.len());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dry_run_of_the_board_writes_nothing_and_counts_what_stays_out() {
    let server = Arc::new(Server::new("dry"));
    let s = server.clone();
    let id = off(move || s.born("Fix the core")).await;
    let s = server.clone();
    let report = off(move || run_board(&s.app, &Says::new(next_version()), BOARD, true)).await.unwrap();
    assert_eq!((report["openWithoutVersion"].as_u64(), report["stoppedMoved"].as_u64()), (Some(0), Some(0)), "{report}");
    assert_eq!(report["decisions"][0]["value"]["version"], "Next");
    assert_eq!(server.version_of(&id), None);
    assert_eq!(server.one("SELECT CAST(COUNT(*) AS TEXT) FROM triage_decisions").as_deref(), Some("0"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreadable_answer_leaves_the_card_queued_for_later() {
    struct Mumbles;
    impl Judge for Mumbles {
        fn ask(&self, _prompt: &str) -> Result<String, String> {
            Ok("I cannot help with that.".into())
        }
    }
    let server = Arc::new(Server::new("mumble"));
    let s = server.clone();
    let id = off(move || s.born("Fix the core")).await;
    let s = server.clone();
    off(move || round(&s.app, &Mumbles, None, 0)).await.unwrap();
    assert_eq!(server.one(&format!("SELECT fingerprint FROM triage_seen WHERE task_id = '{id}'")), None);
    let later = server.one(&format!("SELECT queued_at FROM triage_queue WHERE task_id = '{id}'")).unwrap();
    assert!(later > js::iso_time(js::now_ms() + 60_000), "{later}");
}

/// The backlog sorter with the real card service and a scripted model, which may
/// change the board while it is "thinking".
struct Sorting<'a> {
    cards: Cards,
    server: &'a Server,
    action: &'static str,
    meanwhile: String,
}

impl Triage for Sorting<'_> {
    fn now_ms(&self) -> i64 {
        self.cards.now_ms()
    }
    fn date_ms(&self, date: &str) -> Option<i64> {
        self.cards.date_ms(date)
    }
    fn local_day_and_hour(&self, ms: i64) -> (String, i64) {
        self.cards.local_day_and_hour(ms)
    }
    fn ask(&self, prompt: &str, _tier: &str) -> Result<String, String> {
        if !self.meanwhile.is_empty() {
            self.server.sql(&self.meanwhile);
        }
        let answers: Vec<Value> = prompt
            .lines()
            .filter_map(|l| l.strip_prefix("- id ")?.split_whitespace().next())
            .map(|id| json!({ "id": id, "action": self.action, "reason": "an idea" }))
            .collect();
        Ok(json!(answers).to_string())
    }
    fn commit_on_main(&self, _board: &str, _sha: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn has_second_model(&self) -> bool {
        false
    }
    fn owner_asked(&self, task_id: &str) -> Result<bool, String> {
        self.cards.owner_asked(task_id)
    }
    fn update(&self, change: &Value) -> Result<(), String> {
        self.cards.update(change)
    }
    fn add_comment(&self, comment: &Value) -> Result<(), String> {
        self.cards.add_comment(comment)
    }
    fn archive(&self, task_id: &str) -> Result<(), String> {
        self.cards.archive(task_id)
    }
}

/// A backlog card quiet long enough to be parked, sorted once.
/// Returns its `status/archived`.
async fn sorted(name: &str, action: &'static str, before: &str, meanwhile: &str) -> String {
    let server = Arc::new(Server::new(name));
    let s = server.clone();
    let id = off(move || s.born("Quiet for a month")).await;
    server.sql(&format!("UPDATE tasks SET created_at = '2000-01-01T00:00:00.000Z', updated_at = '2000-01-01T00:00:00.000Z' WHERE id = '{id}'"));
    for statement in [before, meanwhile] {
        assert!(statement.is_empty() || statement.contains("{id}"));
    }
    if !before.is_empty() {
        server.sql(&before.replace("{id}", &id));
    }
    let (s, card, meanwhile) = (server.clone(), id.clone(), meanwhile.replace("{id}", &id));
    off(move || {
        let cards = Cards { app: s.app.clone(), runtime: tokio::runtime::Handle::current() };
        let sorter = Sorting { cards, server: &s, action, meanwhile };
        let db = own_connection(&s.app).unwrap();
        triage_cards(&db, &sorter, BOARD, Some(&[card])).unwrap();
    })
    .await;
    server.one(&format!("SELECT status || '/' || archived FROM tasks WHERE id = '{id}'")).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_changed_while_the_model_answered_is_left_alone() {
    let edit = "UPDATE tasks SET description = 'now clear', updated_at = '2000-01-02T00:00:00.000Z' WHERE id = '{id}'";
    assert_eq!(sorted("meanwhile-edit", "todo", "", edit).await, "backlog/0");
    let moved = "UPDATE tasks SET status = 'review', updated_at = '2000-01-02T00:00:00.000Z' WHERE id = '{id}'";
    assert_eq!(sorted("meanwhile-move", "todo", "", moved).await, "review/0");
    // The same verdict on a card nobody touched is written.
    assert_eq!(sorted("meanwhile-none", "todo", "", "").await, "todo/0");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_just_corrected_is_not_archived() {
    assert_eq!(sorted("quiet", "stay", "", "").await, "backlog/1");
    let corrected = "UPDATE tasks SET text = 'Quiet no more' WHERE id = '{id}'";
    assert_eq!(sorted("corrected", "stay", corrected, "").await, "backlog/0");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_nobody_can_read_is_not_asked_for_ever() {
    #[derive(Default)]
    struct Mumbles(std::cell::Cell<u32>);
    impl Judge for Mumbles {
        fn ask(&self, _prompt: &str) -> Result<String, String> {
            self.0.set(self.0.get() + 1);
            Ok("I cannot help with that.".into())
        }
    }
    let server = Arc::new(Server::new("mumble-limit"));
    let s = server.clone();
    let id = off(move || s.born("Fix the core")).await;
    let (s, card) = (server.clone(), id.clone());
    let asked = off(move || {
        let judge = Mumbles::default();
        // Each pass finds the retry delay over.
        for _ in 0..12 {
            s.sql(&format!("UPDATE triage_queue SET queued_at = '2000-01-01T00:00:00.000Z' WHERE task_id = '{card}' AND queued_at < '9000'"));
            round(&s.app, &judge, None, 0).unwrap();
        }
        judge.0.get()
    })
    .await;
    assert_eq!(asked, 5);
    // A change is worth one more try.
    server.sql(&format!("UPDATE tasks SET text = 'Fix the core again' WHERE id = '{id}'"));
    let s = server.clone();
    let asked = off(move || {
        let judge = Mumbles::default();
        round(&s.app, &judge, None, 0).unwrap();
        round(&s.app, &judge, None, 0).unwrap();
        judge.0.get()
    })
    .await;
    assert_eq!(asked, 1);
}

/// A backlog card whose attempts are spent: todo would fail it at once, with nobody on it.
/// @covers KANBAN-SPENT-CARD-01
#[tokio::test(flavor = "multi_thread")]
async fn the_sorter_never_queues_a_card_with_no_attempt_left() {
    let spent = "UPDATE tasks SET dispatch_attempts = 2 WHERE id = '{id}'";
    assert_eq!(sorted("spent-empty", "todo", spent, "").await, "backlog/0");
    let delivered = "UPDATE tasks SET dispatch_attempts = 2, prior_branch = 'topics/dist-autobuild' WHERE id = '{id}'";
    assert_eq!(sorted("spent-branch", "todo", delivered, "").await, "review/0");
    // With an attempt left it is queued as before.
    let left = "UPDATE tasks SET dispatch_attempts = 1, prior_branch = 'topics/dist-autobuild' WHERE id = '{id}'";
    assert_eq!(sorted("spent-not-yet", "todo", left, "").await, "todo/0");
}
