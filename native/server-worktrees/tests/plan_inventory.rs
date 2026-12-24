//! The two readings of the cleanup page: what the next pass would do, and the
//! branches outside the base. Real repositories, hosts in memory.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value};
use tempfile::TempDir;
use topics_server_worktrees::api::*;
use topics_server_worktrees::ports::*;

const OLD: &str = "2020-01-01T00:00:00.000Z";
const HOUR_MS: i64 = 3_600_000;

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn commit(dir: &Path, file: &str) {
    fs::write(dir.join(file), file).expect("write");
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", file]);
}

fn now() -> i64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).expect("clock");
    i64::try_from(since.as_millis()).expect("millis")
}

/// Two days from now: every folder made by the test is old enough.
fn later() -> i64 {
    now() + 48 * HOUR_MS
}

/// The rows in memory. Reading is all a preview may ask.
#[derive(Clone)]
struct Rows {
    root: PathBuf,
    rows: Vec<Worktree>,
    projects: Vec<ProjectRef>,
}

impl LifecyclePorts for Rows {
    fn worktree(&self, id: &str) -> Result<Option<Worktree>, String> {
        Ok(self.rows.iter().find(|w| w.id == id).cloned())
    }
    fn worktrees(&self) -> Result<Vec<Worktree>, String> {
        Ok(self.rows.clone())
    }
    fn project(&self, id: &str) -> Result<Option<ProjectRef>, String> {
        Ok(self.projects.iter().find(|p| p.id == id).cloned())
    }
    fn projects(&self) -> Result<Vec<ProjectRef>, String> {
        Ok(self.projects.clone())
    }
    fn root(&self) -> Result<PathBuf, String> {
        Ok(self.root.clone())
    }
    fn default_root(&self) -> PathBuf {
        self.root.clone()
    }
    fn insert(&self, _: &NewWorktree) -> Result<Worktree, InsertError> {
        panic!("insert")
    }
    fn set_status(&self, _: &str, _: &str, _: Option<&str>) -> Result<Option<Worktree>, String> {
        panic!("set_status")
    }
    fn set_path(&self, _: &str, _: &str) -> Result<bool, String> {
        panic!("set_path")
    }
    fn remove_row(&self, _: &str) -> Result<bool, String> {
        panic!("remove_row")
    }
    fn card_branches(&self) -> Vec<String> {
        Vec::new()
    }
    fn abandon_days(&self) -> f64 {
        7.0
    }
    fn before_create(&self, _: &WorktreeHookAsk) -> Result<(), String> {
        panic!("before_create")
    }
    fn after_create(&self, _: &str) {
        panic!("after_create")
    }
    fn install_deps(&self, _: &Path) {
        panic!("install_deps")
    }
    fn port_of(&self, _: &str) -> u32 {
        0
    }
    fn evict_scripts(&self, _: &Path) {
        panic!("evict_scripts")
    }
    fn notify(&self, _: &str, _: &str, _: &str) {
        panic!("notify")
    }
    fn updated(&self, _: &Worktree) {
        panic!("updated")
    }
}

/// Real answers from git, a memory of cards, and a panic on every act.
struct Facts {
    repo: PathBuf,
    root: PathBuf,
    /// By worktree id; the card has the same id.
    cards: HashMap<&'static str, TaskStatus>,
    /// The folder somebody is in, or why nobody can tell.
    live: Result<Option<PathBuf>, String>,
    ignored: Option<String>,
}

impl CleanupPorts for Facts {
    fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
        let status = self.cards.get(worktree_id).copied();
        Ok(status.map(|status| TaskRef { task_id: worktree_id.to_owned(), status, archived: false }))
    }
    fn is_busy(&self, task_id: &str) -> Result<bool, String> {
        Ok(task_id == "busy")
    }
    fn live_inside(&self, wt: &GcWorktree) -> Result<bool, String> {
        self.live.clone().map(|inside| inside.is_some_and(|path| path == Path::new(&wt.abs_path)))
    }
    fn foreign(&self, wt: &GcWorktree) -> bool {
        !Path::new(&wt.abs_path).starts_with(&self.root)
    }
    fn locked_by_others(&self, wt: &GcWorktree) -> bool {
        wt.id == "locked"
    }
    fn disk_present(&self, abs_path: &str) -> bool {
        Path::new(abs_path).exists()
    }
    fn real_dirt(&self, abs_path: &str) -> Result<Dirt, String> {
        let status = git(Path::new(abs_path), &["--no-optional-locks", "status", "--porcelain"]);
        Ok(Dirt { ok: status.ok(), paths: real_dirt_paths(&status.stdout), ..Dirt::default() })
    }
    fn branch_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        branch_status_from_repo(&self.repo, wt.branch_name.as_deref(), "main")
    }
    fn head_status(&self, wt: &GcWorktree) -> Result<BranchState, String> {
        self.branch_status(wt)
    }
    fn idle_days(&self, _: &str) -> Option<f64> {
        Some(30.0)
    }
    fn abandon_after_days(&self) -> f64 {
        7.0
    }
    fn can_abandon(&self) -> bool {
        true
    }
    fn abandon(&self, _: &str, _: &GcWorktree, _: &str) -> Result<bool, String> {
        panic!("abandon")
    }
    fn can_unbind(&self) -> bool {
        true
    }
    fn unbind(&self, _: &str, _: &GcWorktree, _: &str, _: bool) -> Result<bool, String> {
        panic!("unbind")
    }
    fn delivery_landed(&self, _: &str, _: &GcWorktree) -> Result<Option<bool>, String> {
        Ok(Some(true))
    }
    fn archive_branch(&self, _: &str, _: &GcWorktree) -> Result<bool, String> {
        panic!("archive_branch")
    }
    fn reap(&self, _: &str) -> Result<bool, String> {
        panic!("reap")
    }
    fn can_free_checkout(&self) -> bool {
        true
    }
    fn free_checkout(&self, _: &str) -> Result<bool, String> {
        panic!("free_checkout")
    }
    fn own_ignored(&self, _: &GcWorktree) -> Result<Option<String>, String> {
        Ok(self.ignored.clone())
    }
    fn note_on_task(&self, _: &str, _: &str, _: NoteKind) {
        panic!("note_on_task")
    }
    fn stamp_delivery_branch(&self, _: &str, _: &str) -> Result<(), String> {
        panic!("stamp_delivery_branch")
    }
    fn slim(&self, _: &GcWorktree) -> Result<u64, String> {
        panic!("slim")
    }
    fn can_commit_residue(&self) -> bool {
        true
    }
    fn commit_residue(&self, _: &GcWorktree) -> Result<bool, String> {
        panic!("commit_residue")
    }
    fn log(&self, _: &str) {
        panic!("log")
    }
}

struct Server {
    merged_foreign: bool,
}

impl PlanPorts for Server {
    fn project_name(&self, project_id: &str) -> Option<String> {
        (project_id == "p1").then(|| "App".to_owned())
    }
    fn quarantine_days(&self) -> i64 {
        7
    }
    fn removes_merged_foreign(&self) -> bool {
        self.merged_foreign
    }
    fn resting(&self, worktree_id: &str) -> bool {
        worktree_id == "resting"
    }
}

struct Bench {
    _keep: TempDir,
    base: PathBuf,
    repo: PathBuf,
    root: PathBuf,
    rows: Rows,
    facts: Facts,
    server: Server,
}

impl Bench {
    fn new() -> Bench {
        let keep = TempDir::new().expect("temp dir");
        let base = canonical_path(keep.path());
        let (repo, root) = (base.join("repo"), base.join("worktrees"));
        fs::create_dir_all(&repo).expect("mkdir");
        fs::create_dir_all(root.join("app")).expect("mkdir");
        sh(&repo, &["init", "-q"]);
        commit(&repo, "a.txt");
        let project = ProjectRef { id: "p1".into(), slug: "app".into(), path: text(&repo) };
        Bench {
            _keep: keep,
            rows: Rows { root: root.clone(), rows: Vec::new(), projects: vec![project] },
            facts: Facts { repo: repo.clone(), root: root.clone(), cards: HashMap::new(), live: Ok(None), ignored: None },
            server: Server { merged_foreign: false },
            base,
            repo,
            root,
        }
    }

    /// A row on a folder that may not exist.
    fn row(&mut self, id: &str, path: &Path, branch: &str) -> &mut Worktree {
        self.rows.rows.push(Worktree {
            id: id.into(),
            project_id: "p1".into(),
            name: id.into(),
            branch_name: Some(branch.into()),
            base_ref: Some("main".into()),
            mode: "branch".into(),
            abs_path: text(path),
            archived_checkout_ref: None,
            is_pushed: false,
            branch_renamed: false,
            status: "ready".into(),
            error_message: None,
            created_at: OLD.into(),
            updated_at: OLD.into(),
            source: None,
            session_ref: None,
        });
        self.rows.rows.last_mut().expect("just pushed")
    }

    fn checkout(&self, path: &Path, branch: &str) {
        sh(&self.repo, &["worktree", "add", "-q", "-b", branch, &text(path)]);
    }

    /// A worktree in the root, on a branch and a row named like it.
    fn worktree(&mut self, id: &str) -> PathBuf {
        let path = self.root.join("app").join(id);
        self.checkout(&path, id);
        self.row(id, &path, id);
        path
    }

    /// A folder of the root with no `.git` and no row.
    fn folder(&self, name: &str, owned: bool) -> PathBuf {
        let path = self.root.join("app").join(name);
        fs::create_dir_all(&path).expect("mkdir");
        assert!(!owned || mark_folder_owned(&self.root, &path, "w", "p1"));
        path
    }

    fn plan_with(&self, max: usize, weigh: bool, at: i64) -> Value {
        let manager = Manager::new(Box::new(self.rows.clone()));
        preview_plan(&manager, &self.facts, &self.server, max, weigh, at).expect("plan")
    }

    fn plan(&self) -> Value {
        self.plan_with(20, false, later())
    }
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn entry<'a>(plan: &'a Value, path: &Path) -> &'a Value {
    let entries = plan["entries"].as_array().expect("entries");
    entries.iter().find(|e| e["absPath"] == text(path)).unwrap_or_else(|| panic!("{} not in {plan:#}", path.display()))
}

fn keys(value: &Value) -> Vec<&str> {
    value.as_object().expect("object").keys().map(String::as_str).collect()
}

/// Class, action and reason of a folder.
fn verdict(plan: &Value, path: &Path) -> (String, String, String) {
    let entry = entry(plan, path);
    let of = |key: &str| entry[key].as_str().unwrap_or_default().to_owned();
    (of("cls"), of("rootAction"), of("reason"))
}

// ---- the dry run ----

#[test]
fn the_dry_run_answers_every_act_without_asking_the_real_host() {
    let bench = Bench::new();
    let dry = DryRun(&bench.facts);
    let wt = GcWorktree {
        id: "locked".into(),
        project_id: "p1".into(),
        abs_path: text(&bench.repo),
        branch_name: Some("main".into()),
        mode: Mode::Branch,
        source: None,
        created_at_ms: None,
    };
    assert_eq!(dry.abandon("t", &wt, "why"), Ok(true));
    assert_eq!(dry.unbind("t", &wt, "why", true), Ok(true));
    assert_eq!(dry.archive_branch("t", &wt), Ok(true));
    assert_eq!(dry.reap("w"), Ok(true));
    assert_eq!(dry.free_checkout("w"), Ok(true));
    assert_eq!(dry.commit_residue(&wt), Ok(true));
    assert_eq!(dry.slim(&wt), Ok(1));
    assert_eq!(dry.stamp_delivery_branch("t", "b"), Ok(()));
    dry.note_on_task("t", "note", NoteKind::Plain);
    dry.log("line");
}

#[test]
fn the_dry_run_keeps_every_fact() {
    let mut bench = Bench::new();
    bench.facts.cards.insert("locked", TaskStatus::Review);
    bench.facts.live = Err("no list".into());
    bench.facts.ignored = Some("own".into());
    let dry = DryRun(&bench.facts);
    let wt = GcWorktree {
        id: "locked".into(),
        project_id: "p1".into(),
        abs_path: text(&bench.repo),
        branch_name: Some("main".into()),
        mode: Mode::Branch,
        source: None,
        created_at_ms: None,
    };
    assert_eq!(dry.resolve_task("locked").expect("task").map(|t| t.status), Some(TaskStatus::Review));
    assert_eq!((dry.is_busy("busy"), dry.is_busy("t")), (Ok(true), Ok(false)));
    assert_eq!(dry.live_inside(&wt), Err("no list".into()));
    assert!(dry.foreign(&wt) && dry.locked_by_others(&wt));
    assert!(dry.disk_present(&wt.abs_path) && !dry.disk_present("/nowhere/at/all"));
    assert!(dry.real_dirt(&wt.abs_path).expect("dirt").ok);
    assert_eq!((dry.branch_status(&wt), dry.head_status(&wt)), (Ok(BranchState::Merged), Ok(BranchState::Merged)));
    assert_eq!((dry.idle_days("t"), dry.abandon_after_days()), (Some(30.0), 7.0));
    assert!(dry.can_abandon() && dry.can_unbind() && dry.can_free_checkout() && dry.can_commit_residue());
    assert_eq!(dry.delivery_landed("t", &wt), Ok(Some(true)));
    assert_eq!(dry.own_ignored(&wt), Ok(Some("own".into())));
}

// ---- the plan: worktrees with a row ----

#[test]
fn every_act_of_the_sweep_is_planned_and_none_is_done() {
    let mut bench = Bench::new();
    let merged = bench.worktree("merged");
    let own = bench.worktree("own");
    commit(&own, "own.txt");
    let loose = bench.worktree("loose");
    fs::write(loose.join("new.txt"), "x").expect("write");
    let dirty = bench.worktree("dirty");
    fs::write(dirty.join("new.txt"), "x").expect("write");
    let silent = bench.worktree("silent");
    let open = bench.worktree("open");
    let review = bench.worktree("review");
    let pruned = bench.root.join("app").join("pruned");
    bench.checkout(&pruned, "kept-name");
    bench.row("pruned", &pruned, "deleted-name");
    for (id, status) in [
        ("own", TaskStatus::Done),
        ("dirty", TaskStatus::Done),
        ("silent", TaskStatus::InProgress),
        ("open", TaskStatus::Todo),
        ("review", TaskStatus::Review),
        ("pruned", TaskStatus::Review),
    ] {
        bench.facts.cards.insert(id, status);
    }
    let refs = sh(&bench.repo, &["for-each-ref"]);
    let plan = bench.plan();
    let expected = [
        (&merged, "reap", "judged by the sweep"),
        (&own, "archive-then-free", "judged by the sweep"),
        (&loose, "commit-residue-then-free", "judged by the sweep"),
        (&dirty, "keep", "modifiche non committate (junk escluso)"),
        (&silent, "abandon", "judged by the sweep"),
        (&open, "keep", "task 'todo' attivo"),
        (&review, "free-checkout", "judged by the sweep"),
        (&pruned, "unbind", "judged by the sweep"),
    ];
    for (path, action, reason) in expected {
        let entry = entry(&plan, path);
        assert_eq!((&entry["plannedAction"], &entry["reason"]), (&json!(action), &json!(reason)), "{}", path.display());
        assert_eq!((&entry["cls"], &entry["rootAction"]), (&json!("tracked"), &json!("judge")));
        assert!(path.is_dir());
    }
    assert_eq!(sh(&bench.repo, &["for-each-ref"]), refs);
    assert!(loose.join("new.txt").exists());
}

#[test]
fn the_answer_has_the_keys_of_the_wire_in_their_order() {
    let mut bench = Bench::new();
    let one = bench.worktree("one");
    bench.worktree("two");
    let plan = bench.plan_with(1, true, later());
    assert_eq!(keys(&plan), ["entries", "foreignCount", "scanMs", "overCap"]);
    let entry = entry(&plan, &one);
    let expected = ["absPath", "projectId", "projectName", "rowId", "cls", "rootAction", "plannedAction", "reason", "bytes", "from"];
    assert_eq!(keys(entry), expected);
    assert_eq!((&entry["projectName"], &entry["rowId"], &entry["from"]), (&json!("App"), &json!("one"), &Value::Null));
    assert_eq!(plan["foreignCount"], 0);
    assert!(plan["scanMs"].is_u64());
    assert_eq!(keys(&plan["overCap"][0]), ["projectId", "count", "max", "projectName"]);
    assert_eq!(plan["overCap"], json!([{ "projectId": "p1", "count": 2, "max": 1, "projectName": "App" }]));
    if cfg!(unix) {
        assert!(entry["bytes"].as_u64().is_some_and(|bytes| bytes > 0));
    }
    assert_eq!(bench.plan()["overCap"], json!([]));
}

#[test]
fn a_folder_nobody_can_look_into_is_kept_with_the_reason() {
    let mut bench = Bench::new();
    let path = bench.worktree("merged");
    bench.facts.live = Err("no process list".into());
    let plan = bench.plan();
    let entry = entry(&plan, &path);
    assert_eq!(entry["plannedAction"], "keep");
    assert!(entry["reason"].as_str().is_some_and(|why| why.contains("no process list")), "{entry}");
}

#[test]
fn rows_without_a_folder_close_after_a_day() {
    let mut bench = Bench::new();
    let gone = bench.root.join("app").join("gone");
    bench.row("gone", &gone, "gone");
    let fresh = bench.root.join("app").join("fresh");
    let at = later();
    bench.row("fresh", &fresh, "fresh").created_at = topics_server_core::js::iso_time(at - HOUR_MS);
    let plan = bench.plan_with(20, false, at);
    assert_eq!(verdict(&plan, &gone).1, "close-row");
    assert_eq!(entry(&plan, &gone)["plannedAction"], "reap");
    assert_eq!(verdict(&plan, &fresh).1, "wait");
}

#[test]
fn rows_the_sweep_would_skip_have_no_planned_action() {
    let mut bench = Bench::new();
    let at = later();
    let born = topics_server_core::js::iso_time(at - 60_000);
    let resting = bench.worktree("resting");
    let pending = bench.worktree("pending");
    let failed = bench.worktree("failed");
    let archived = bench.worktree("archived");
    for row in &mut bench.rows.rows {
        match row.id.as_str() {
            "pending" => (row.status, row.created_at) = ("pending".into(), born.clone()),
            "failed" => (row.status, row.created_at) = ("error".into(), born.clone()),
            "archived" => row.archived_checkout_ref = Some("refs/heads/archived".into()),
            _ => {}
        }
    }
    let plan = bench.plan_with(20, false, at);
    for path in [&resting, &pending, &failed, &archived] {
        assert_eq!(entry(&plan, path)["plannedAction"], Value::Null, "{}", path.display());
    }
}

// ---- the plan: folders outside the root ----

#[test]
fn a_merged_worktree_of_another_tool_goes_only_when_the_setting_says_so() {
    let mut bench = Bench::new();
    let path = bench.base.join("elsewhere");
    bench.checkout(&path, "elsewhere");
    bench.row("elsewhere", &path, "elsewhere");
    let unknown = bench.base.join("unknown");
    bench.checkout(&unknown, "unknown");

    let plan = bench.plan();
    assert_eq!(entry(&plan, &path)["plannedAction"], "keep");
    assert_eq!(entry(&plan, &path)["reason"], "cartella fuori dai worktree di Topics");
    assert_eq!(verdict(&plan, &unknown), ("foreign".into(), "inventory".into(), "listed by git, made by another tool".into()));
    assert_eq!(entry(&plan, &unknown)["projectId"], "p1");
    assert_eq!(plan["foreignCount"], 2);

    bench.server.merged_foreign = true;
    assert_eq!(entry(&bench.plan(), &path)["plannedAction"], "reap");
    bench.facts.ignored = Some("file ignorato suo: .env".into());
    let plan = bench.plan();
    assert_eq!((&entry(&plan, &path)["plannedAction"], &entry(&plan, &path)["reason"]), (&json!("keep"), &json!("file ignorato suo: .env")));
    bench.facts.ignored = None;
    bench.facts.live = Err("no process list".into());
    assert_eq!(entry(&bench.plan(), &path)["plannedAction"], "keep");
    bench.facts.live = Ok(None);
    fs::write(path.join("new.txt"), "x").expect("write");
    assert_eq!(entry(&bench.plan(), &path)["plannedAction"], "keep");
}

// ---- the plan: folders with no row ----

#[test]
fn a_ghost_moves_only_when_it_is_proven_ours_old_and_empty_of_people() {
    let mut bench = Bench::new();
    let ours = bench.folder("ours", true);
    let theirs = bench.folder("theirs", false);
    let plan = bench.plan();
    assert_eq!((verdict(&plan, &ours).0, verdict(&plan, &ours).1), ("ghost".into(), "quarantine".into()));
    assert_eq!(entry(&plan, &ours)["projectId"], "p1");
    assert_eq!((verdict(&plan, &theirs).0, verdict(&plan, &theirs).1), ("ghost".into(), "inventory".into()));

    assert_eq!(verdict(&bench.plan_with(20, false, now()), &ours).1, "wait");
    bench.facts.live = Ok(Some(ours.clone()));
    assert_eq!(verdict(&bench.plan(), &ours).2, "a live session is inside");
    bench.facts.live = Err("no process list".into());
    let (_, action, reason) = verdict(&bench.plan(), &ours);
    assert_eq!(action, "wait");
    assert!(reason.contains("no process list"), "{reason}");
}

#[test]
fn a_ghost_of_a_repository_that_does_not_answer_waits() {
    let mut bench = Bench::new();
    let ours = bench.folder("ours", true);
    bench.rows.projects[0].path = text(&bench.base.join("unmounted"));
    assert_eq!(verdict(&bench.plan(), &ours).1, "wait");
    // A project that is a plain folder has no worktrees: that is an answer.
    let plain = bench.base.join("plain");
    fs::create_dir(&plain).expect("mkdir");
    bench.rows.projects[0].path = text(&plain);
    assert_eq!(verdict(&bench.plan(), &ours).1, "quarantine");
}

#[test]
fn a_checkout_with_no_row_is_registered_only_with_the_marker() {
    let bench = Bench::new();
    let [by_hand, ours, lost] = ["by-hand", "ours", "lost"].map(|name| bench.root.join("app").join(name));
    for path in [&by_hand, &ours, &lost] {
        bench.checkout(path, path.file_name().and_then(|n| n.to_str()).expect("name"));
    }
    assert!(mark_folder_owned(&bench.root, &ours, "w", "p1"));
    assert!(mark_folder_owned(&bench.root, &lost, "w", "p1"));
    fs::remove_dir_all(bench.repo.join(".git/worktrees/lost")).expect("unregister");
    let plan = bench.plan();
    assert_eq!((verdict(&plan, &ours).0, verdict(&plan, &ours).1), ("orphan".into(), "register".into()));
    assert_eq!(verdict(&plan, &by_hand).1, "inventory");
    assert_eq!(verdict(&plan, &lost).2, "git lost the registration of this worktree: listed only");
    assert_eq!(verdict(&bench.plan_with(20, false, now()), &ours).1, "wait");

    // A v2 marker names its creator: no day to wait.
    let marker = OwnerMarker {
        worktree_id: "w".into(),
        project_id: "p1".into(),
        created_at: OLD.into(),
        creator: Some("claude-code".into()),
        ..OwnerMarker::default()
    };
    assert!(write_owner_marker(&by_hand, &marker));
    assert_eq!(verdict(&bench.plan_with(20, false, now()), &by_hand).1, "register");
}

#[test]
fn a_checkout_at_the_level_of_a_slug_is_never_entered() {
    let bench = Bench::new();
    let inner = bench.root.join("clone").join("src");
    fs::create_dir_all(&inner).expect("mkdir");
    fs::create_dir(bench.root.join("clone").join(".git")).expect("mkdir");
    fs::create_dir_all(bench.root.join("_scratch").join("x")).expect("mkdir");
    let own = bench.folder("own-repo", true);
    fs::create_dir(own.join(".git")).expect("mkdir");
    let plan = bench.plan();
    assert_eq!((verdict(&plan, &bench.root.join("clone")).0, verdict(&plan, &bench.root.join("clone")).1), ("foreign".into(), "inventory".into()));
    assert_eq!(verdict(&plan, &own).0, "foreign");
    assert_eq!(plan["entries"].as_array().map(Vec::len), Some(2), "{plan:#}");
}

#[test]
fn the_quarantine_is_listed_with_its_origin() {
    let bench = Bench::new();
    let at = later();
    let mut found = Vec::new();
    for days in [1, 8] {
        let moved = at - days * 24 * HOUR_MS;
        let day = topics_server_core::js::iso_time(moved)[..10].to_owned();
        let path = bench.root.join(QUARANTINE_DIR).join(format!("{day}-{moved}")).join("app").join("x");
        fs::create_dir_all(&path).expect("mkdir");
        found.push(path);
    }
    let plan = bench.plan_with(20, false, at);
    assert_eq!((verdict(&plan, &found[0]).0, verdict(&plan, &found[0]).1), ("quarantined".into(), "wait".into()));
    assert_eq!(verdict(&plan, &found[1]).1, "purge");
    assert_eq!(entry(&plan, &found[1])["from"], text(&bench.root.join("app").join("x")));
    assert!(found[1].is_dir());
}

// ---- the branches ----

fn card(id: &str, status: &str, delivery: Option<&str>, worktree: Option<&str>) -> CardBranch {
    CardBranch {
        task_id: id.into(),
        task_text: format!("card {id}"),
        task_status: status.into(),
        delivery_branch: delivery.map(str::to_owned),
        worktree_branch: worktree.map(str::to_owned),
    }
}

/// A branch with `commits` of its own, and the folder back on where it was.
fn branch(repo: &Path, name: &str, commits: usize) {
    let base = sh(repo, &["symbolic-ref", "--short", "HEAD"]);
    sh(repo, &["checkout", "-q", "-b", name]);
    for n in 0..commits {
        commit(repo, &format!("{name}-{n}.txt"));
    }
    sh(repo, &["checkout", "-q", &base]);
}

#[test]
fn branches_outside_the_base_come_with_their_card() {
    let bench = Bench::new();
    for (name, commits) in [("closed", 1), ("open", 2), ("orphan", 3), ("same", 0)] {
        branch(&bench.repo, name, commits);
    }
    let cards = [
        card("wt", "todo", None, Some("closed")),
        card("done", "done", Some("closed"), Some("")),
        card("todo", "todo", Some(""), Some("open")),
    ];
    let found = branch_inventory(&bench.repo, &cards).expect("inventory");
    assert_eq!(
        found,
        json!({
            "entries": [
                { "name": "closed", "ahead": 1, "taskId": "done", "taskText": "card done", "taskStatus": "done", "matchedBy": "delivery" },
                { "name": "open", "ahead": 2, "taskId": "todo", "taskText": "card todo", "taskStatus": "todo", "matchedBy": "worktree" },
                { "name": "orphan", "ahead": 3, "taskId": null, "taskText": null, "taskStatus": null, "matchedBy": "nessuno" },
            ],
            "summary": { "total": 3, "orphan": 1, "onOpenTasks": 1, "onClosedTasks": 1 },
        })
    );
    assert_eq!(keys(&found), ["entries", "summary"]);
    assert_eq!(keys(&found["entries"][0]), ["name", "ahead", "taskId", "taskText", "taskStatus", "matchedBy"]);
    assert_eq!(keys(&found["summary"]), ["total", "orphan", "onOpenTasks", "onClosedTasks"]);
}

#[test]
fn master_is_a_base_too() {
    let bench = Bench::new();
    sh(&bench.repo, &["branch", "-m", "main", "master"]);
    branch(&bench.repo, "work", 1);
    let found = branch_inventory(&bench.repo, &[]).expect("inventory");
    assert_eq!((&found["entries"][0]["name"], &found["summary"]["total"]), (&json!("work"), &json!(1)));
}

#[test]
fn an_empty_answer_says_why_and_a_missing_folder_is_an_error() {
    let bench = Bench::new();
    sh(&bench.repo, &["branch", "-m", "main", "trunk"]);
    let empty = |reason: &str| {
        json!({ "entries": [], "summary": { "total": 0, "orphan": 0, "onOpenTasks": 0, "onClosedTasks": 0 }, "base": null, "reason": reason })
    };
    assert_eq!(branch_inventory(&bench.repo, &[]), Ok(empty("no-base")));
    assert_eq!(branch_inventory(&bench.root, &[]), Ok(empty("not-a-repo")));
    let missing = bench.base.join("missing");
    assert_eq!(branch_inventory(&missing, &[]), Err(format!("git: {} non esiste", missing.display())));
}
