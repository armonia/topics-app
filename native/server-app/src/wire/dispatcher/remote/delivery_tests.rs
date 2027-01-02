//! The delivery doors against a real database and a real origin repository.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::Ctx;
use topics_server_dispatcher::ports::{HostPorts, WorkRefAnswer};

use super::super::super::{engine_ports, host_ports};
use super::super::RemoteNodes;
use super::*;

/// Leaked for the process: `set_main_runtime` keeps the first one it sees.
fn server() -> &'static tokio::runtime::Runtime {
    static SERVER: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    SERVER.get_or_init(|| tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap())
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

struct World {
    folder: PathBuf,
    app: Arc<App>,
    board: String,
    base: String,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

impl World {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("node-delivery-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        let folder = std::fs::canonicalize(path).unwrap();
        git(&folder, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        git(&folder, &["clone", "-q", "origin.git", "project"]);
        let project = folder.join("project");
        git(&project, &["config", "user.name", "Sam Rossi"]);
        git(&project, &["config", "user.email", "sam@example.invalid"]);
        std::fs::write(project.join("README.md"), "one\n").unwrap();
        git(&project, &["add", "README.md"]);
        git(&project, &["commit", "-qm", "first"]);
        git(&project, &["push", "-q", "origin", "HEAD:main"]);
        let base = git(&project, &["rev-parse", "HEAD"]);

        let data = folder.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let _entered = server().enter();
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, folder.clone(), 1);
        crate::wire::review::stage_room(&app);
        let _ = app.services.get::<engine_ports::EngineState>().runtime.set(server().handle().clone());
        host_ports::set_main_runtime(server().handle().clone());
        let path = project.to_string_lossy().into_owned();
        let board = topics_server_tasks::pure::board_base::project_id_for_path(&path);
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'project', 'project', ?1, 'x', 'x')", [&path]).unwrap();
        db.execute(
            "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('card', ?1, 'work', 'in_progress', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [&board],
        )
        .unwrap();
        World { folder, app, board, base }
    }

    fn project(&self) -> PathBuf {
        self.folder.join("project")
    }

    /// A branch committed elsewhere over `base`, as the bundle a node sends.
    fn node_bundle(&self, branch: &str, file: &str, content: &str) -> (String, Vec<u8>) {
        let clone = self.folder.join("node");
        let _ = std::fs::remove_dir_all(&clone);
        git(&self.folder, &["clone", "-q", "origin.git", "node"]);
        git(&clone, &["config", "user.name", "Sam Rossi"]);
        git(&clone, &["config", "user.email", "sam@example.invalid"]);
        git(&clone, &["checkout", "-qb", branch, &self.base]);
        std::fs::write(clone.join(file), content).unwrap();
        git(&clone, &["add", file]);
        git(&clone, &["commit", "-qm", "node work\n\nChange: internal"]);
        git(&clone, &["bundle", "create", "-q", "../run.bundle", &format!("{}..{branch}", self.base)]);
        (git(&clone, &["rev-parse", "HEAD"]), std::fs::read(self.folder.join("run.bundle")).unwrap())
    }

    fn lane(&self) -> RemoteNodes {
        RemoteNodes { app: self.app.clone() }
    }

    fn host(&self) -> DispatcherHost {
        DispatcherHost { app: self.app.clone() }
    }

    fn record(&self, branch: &str, commit: &str) {
        let db = Connection::open(topics_server_db::database_file_path(&self.app.ctx.data_dir, false)).unwrap();
        db.execute("UPDATE tasks SET delivery_branch = ?1, delivery_commit = ?2 WHERE id = 'card'", [branch, commit]).unwrap();
    }

    fn plant(&self, branch: &str, bundle: Vec<u8>) -> Value {
        let input = json!({ "projectId": self.board, "branch": branch, "baseSha": self.base });
        answer(plant_branch(&self.lane(), &input, Some(bundle))).unwrap()
    }
}

/// As the engine awaits a port: from a current-thread runtime.
fn answer<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(future)
}

#[test]
fn the_bundle_of_a_node_is_planted_and_pushed_to_origin() {
    let world = World::new();
    let (commit, bundle) = world.node_bundle("topics/n", "done.txt", "done\n");
    let planted = world.plant("topics/n", bundle);
    assert_eq!(planted["planted"], true, "{planted}");
    assert_eq!(planted["commit"], commit.as_str());
    assert_eq!(planted["commitCount"], 1);

    world.record("topics/n", &commit);
    let refusal = answer(world.host().publish_delivery("card").expect("a desk")).unwrap();
    assert_eq!(refusal, None);
    assert_eq!(git(&world.folder.join("origin.git"), &["rev-parse", "topics/n"]), commit);
}

#[test]
fn a_delivery_whose_branch_is_nowhere_is_refused() {
    let world = World::new();
    world.record("topics/ghost", "0123456789012345678901234567890123456789");
    let refusal = answer(world.host().publish_delivery("card").expect("a desk")).unwrap();
    assert!(refusal.as_deref().is_some_and(|r| r.starts_with("the branch of this delivery cannot be found in any checkout")), "{refusal:?}");
}

#[test]
fn a_bundle_git_cannot_read_plants_nothing_and_says_why() {
    let world = World::new();
    let planted = world.plant("topics/bad", b"not a bundle".to_vec());
    assert_eq!(planted["planted"], false, "{planted}");
    assert!(planted["reason"].as_str().is_some_and(|r| !r.is_empty()));
}

#[test]
fn a_branch_that_does_not_merge_goes_back_to_its_agent_three_times_at_most() {
    let world = World::new();
    let (_, bundle) = world.node_bundle("topics/c", "README.md", "the node's line\n");
    world.plant("topics/c", bundle);
    let project = world.project();
    std::fs::write(project.join("README.md"), "main's line\n").unwrap();
    git(&project, &["commit", "-qam", "main moves"]);
    git(&project, &["push", "-q", "origin", "HEAD:main"]);
    let check = || answer(world.host().work_ref_before_review("card", "topics/c").expect("a desk")).unwrap();
    for _ in 0..3 {
        assert!(matches!(check(), Some(WorkRefAnswer::Refused(m)) if m.contains("README.md")));
    }
    assert_eq!(check(), None, "the fourth round is a person's");
}

#[test]
fn a_delivery_with_no_checkout_to_measure_is_never_green_and_says_so_on_the_card() {
    let world = World::new();
    let db = Connection::open(topics_server_db::database_file_path(&world.app.ctx.data_dir, false)).unwrap();
    db.execute("INSERT INTO board_settings (project_id, review_checks) VALUES (?1, ?2)", [world.board.as_str(), r#"[{"name":"t","cmd":"true"}]"#]).unwrap();
    // The commit the card records is nowhere in this checkout.
    world.record("topics/ghost", "0123456789012345678901234567890123456789");
    answer(world.host().measure_delivery_red("card", 1_000, Box::new(|| {}))).unwrap();
    let state: Option<String> = db.query_row("SELECT checks_state FROM tasks WHERE id = 'card'", [], |r| r.get(0)).unwrap();
    assert_eq!(state, None);
    let notes: i64 = db.query_row("SELECT count(*) FROM task_comments WHERE task_id = 'card' AND content LIKE 'misura prima della review fallita%'", [], |r| r.get(0)).unwrap();
    assert_eq!(notes, 1);
}

#[test]
fn a_node_delivery_that_touches_the_interface_goes_to_the_prover() {
    let world = World::new();
    let (commit, bundle) = world.node_bundle("topics/ui", "Panel.tsx", "export const Panel = () => null;\n");
    world.plant("topics/ui", bundle);
    world.record("topics/ui", &commit);

    // The floor the prover waits on, open: nothing samples the memory here, so it would stay on its
    // first reading for minutes, and how full the disk of the test runner is must not decide.
    world.app.services.swap(Arc::new(topics_server_fleet::nodes::mem_signal::MemSignal::new(false, None, None)));
    let db = Connection::open(topics_server_db::database_file_path(&world.app.ctx.data_dir, false)).unwrap();
    db.execute_batch("INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET worktree_disk_floor_gb = 1").unwrap();

    // The project has no start command: the preparation ends with no picture and the branch stays.
    let tip = answer(super::prove_delivery(&world.app, "card", "topics/ui").expect("a prover")).unwrap();
    assert_eq!(tip, None);
    assert_eq!(git(&world.project(), &["rev-parse", "topics/ui"]), commit);
    // Written only when a checkout was lent and the preparation in it is over.
    let said: Vec<String> = db
        .prepare("SELECT content FROM task_comments WHERE task_id = 'card' AND author = 'verifier'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(matches!(&said[..], [one] if one.contains("chiusa dopo la prova visiva")), "{said:?}"); // allow-italian: note on the card
    // The borrowed checkout went back.
    assert_eq!(git(&world.project(), &["worktree", "list"]).lines().count(), 1);
}

/// The preview of a delivered card photographs the checkout lent to its proof.
#[test]
fn a_lent_checkout_answers_as_the_worktree_of_a_card_that_has_none() {
    use topics_server_landing::github::node_delivery_proof::{PreviewWorktree, WorktreeLending};
    use topics_server_review::ports::preview::PreviewHost;

    let world = World::new();
    let host = world.app.services.get::<crate::wire::review::ReviewHost>();
    let own = || answer(PreviewHost::worktree_of(&*host, "card")).unwrap();
    assert!(own().is_none());
    let loan = world.app.services.get::<WorktreeLending>().lend(
        "card",
        PreviewWorktree { id: "node-proof-card".into(), abs_path: world.project(), branch_name: "topics/ui".into(), project_id: "p".into() },
    );
    assert_eq!(own().map(|wt| (wt.id, wt.mode)), Some(("node-proof-card".into(), "branch".into())));
    drop(loan);
    assert!(own().is_none());
}
