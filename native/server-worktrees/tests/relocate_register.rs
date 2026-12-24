//! Adopting, moving, removing and registering checkouts other tools made, on
//! repositories the test creates. The rows live in memory.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Mutex};

use serde_json::{json, Value};
use tempfile::TempDir;
use topics_server_worktrees::api::*;
use topics_server_worktrees::ports::*;

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false"])
        .args(["-c", "protocol.file.allow=always"])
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

fn new_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("mkdir");
    sh(dir, &["init", "-q"]);
    commit(dir, "a.txt");
}

fn text(path: &Path) -> String {
    path.to_str().expect("utf8").to_owned()
}

/// The database, in memory: `abs_path` is unique, as in the real one.
struct Host {
    rows: Mutex<Vec<Worktree>>,
    project: ProjectRef,
    root: PathBuf,
    default_root: PathBuf,
    unreadable: AtomicBool,
    keeps_path: AtomicBool,
    /// Where every insert waits for the others.
    gate: Mutex<Option<Arc<Barrier>>>,
}

struct Ports(Arc<Host>);

impl Host {
    fn rows(&self) -> Vec<Worktree> {
        self.rows.lock().expect("rows").clone()
    }
}

impl LifecyclePorts for Ports {
    fn worktree(&self, id: &str) -> Result<Option<Worktree>, String> {
        Ok(self.worktrees()?.into_iter().find(|w| w.id == id))
    }
    fn worktrees(&self) -> Result<Vec<Worktree>, String> {
        if self.0.unreadable.load(Ordering::SeqCst) { Err("database is locked".into()) } else { Ok(self.0.rows()) }
    }
    fn project(&self, id: &str) -> Result<Option<ProjectRef>, String> {
        Ok(Some(self.0.project.clone()).filter(|p| p.id == id))
    }
    fn projects(&self) -> Result<Vec<ProjectRef>, String> {
        Ok(vec![self.0.project.clone()])
    }
    fn root(&self) -> Result<PathBuf, String> {
        Ok(self.0.root.clone())
    }
    fn default_root(&self) -> PathBuf {
        self.0.default_root.clone()
    }
    fn insert(&self, new: &NewWorktree) -> Result<Worktree, InsertError> {
        let gate = self.0.gate.lock().expect("gate").clone();
        if let Some(gate) = gate {
            gate.wait();
        }
        let mut rows = self.0.rows.lock().expect("rows");
        if rows.iter().any(|w| w.abs_path == new.abs_path) {
            return Err(InsertError::PathTaken);
        }
        let row = Worktree {
            id: format!("row-{}", rows.len() + 1),
            project_id: new.project_id.clone(),
            name: new.name.clone(),
            branch_name: new.branch_name.clone(),
            base_ref: new.base_ref.clone(),
            mode: new.mode.clone(),
            abs_path: new.abs_path.clone(),
            archived_checkout_ref: None,
            is_pushed: false,
            branch_renamed: false,
            status: "pending".into(),
            error_message: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: "2026-01-01T00:00:00.000Z".into(),
            source: new.source.clone(),
            session_ref: new.session_ref.clone(),
        };
        rows.push(row.clone());
        Ok(row)
    }
    fn set_status(&self, id: &str, status: &str, error: Option<&str>) -> Result<Option<Worktree>, String> {
        let mut rows = self.0.rows.lock().expect("rows");
        Ok(rows.iter_mut().find(|w| w.id == id).map(|w| {
            w.status = status.to_owned();
            w.error_message = error.map(str::to_owned);
            w.clone()
        }))
    }
    fn set_path(&self, id: &str, abs_path: &str) -> Result<bool, String> {
        if self.0.keeps_path.load(Ordering::SeqCst) {
            return Ok(false);
        }
        let mut rows = self.0.rows.lock().expect("rows");
        Ok(rows.iter_mut().find(|w| w.id == id).map(|w| w.abs_path = abs_path.to_owned()).is_some())
    }
    fn remove_row(&self, id: &str) -> Result<bool, String> {
        let mut rows = self.0.rows.lock().expect("rows");
        let before = rows.len();
        rows.retain(|w| w.id != id);
        Ok(rows.len() < before)
    }
    fn card_branches(&self) -> Vec<String> {
        Vec::new()
    }
    fn abandon_days(&self) -> f64 {
        7.0
    }
    fn before_create(&self, _ask: &WorktreeHookAsk) -> Result<(), String> {
        Ok(())
    }
    fn after_create(&self, _project_id: &str) {}
    fn install_deps(&self, _path: &Path) {}
    fn port_of(&self, _abs_path: &str) -> u32 {
        0
    }
    fn evict_scripts(&self, _path: &Path) {}
    fn notify(&self, _title: &str, _body: &str, _dedupe_key: &str) {}
    fn updated(&self, _row: &Worktree) {}
}

/// `canonicalProjectFor`: the repository whose git folder the checkout shares.
fn owner(project: &ProjectRef, path: &Path) -> Option<ProjectRef> {
    let out = Command::new("git").args(["rev-parse", "--path-format=absolute", "--git-common-dir"]).current_dir(path).output().ok()?;
    let common = canonical_path(Path::new(String::from_utf8_lossy(&out.stdout).trim()));
    (out.status.success() && common == canonical_path(&Path::new(&project.path).join(".git"))).then(|| project.clone())
}

struct Server {
    project: ProjectRef,
    live: Result<bool, String>,
    active: Result<bool, String>,
}

impl RelocatePorts for Server {
    fn project_of(&self, path: &Path) -> Result<Option<ProjectRef>, String> {
        Ok(owner(&self.project, path))
    }
    fn live_inside(&self, _path: &Path) -> Result<bool, String> {
        self.live.clone()
    }
    fn task_active(&self, _row_id: &str) -> Result<bool, String> {
        self.active.clone()
    }
}

struct Bench {
    _dir: TempDir,
    base: PathBuf,
    repo: PathBuf,
    root: PathBuf,
    host: Arc<Host>,
    manager: Manager,
    server: Server,
}

/// A repository on `main`, an empty root, and a root setting spelled `root_name`.
fn bench_with(root_name: &str) -> Bench {
    let dir = TempDir::new().expect("temp dir");
    let base = canonical_path(dir.path());
    let (repo, root) = (base.join("repo"), base.join("wts"));
    new_repo(&repo);
    fs::create_dir_all(&root).expect("mkdir");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&root, base.join("link")).expect("link");
    let project = ProjectRef { id: "p1".into(), slug: "repo".into(), path: text(&repo) };
    let host = Arc::new(Host {
        rows: Mutex::default(),
        project: project.clone(),
        root: base.join(root_name),
        default_root: base.join("default-wts"),
        unreadable: AtomicBool::new(false),
        keeps_path: AtomicBool::new(false),
        gate: Mutex::new(None),
    });
    let manager = Manager::new(Box::new(Ports(host.clone())));
    let server = Server { project, live: Ok(false), active: Ok(false) };
    Bench { _dir: dir, base, repo, root, host, manager, server }
}

fn bench() -> Bench {
    bench_with("wts")
}

impl Bench {
    /// A checkout outside the root, on `feat-<name>`.
    fn foreign(&self, name: &str) -> PathBuf {
        let path = self.base.join("elsewhere").join(name);
        sh(&self.repo, &["worktree", "add", "-q", "-b", &format!("feat-{name}"), &text(&path)]);
        path
    }
    /// A checkout under the root, on `branch`.
    fn inside(&self, name: &str, branch: &str) -> PathBuf {
        let path = self.root.join("repo").join(name);
        sh(&self.repo, &["worktree", "add", "-q", "-b", branch, &text(&path)]);
        path
    }
    fn check(&self, action: &str, path: &Path) -> Value {
        check_relocation(&self.manager, &self.server, action, path).expect("check")
    }
    fn run(&self, action: &str, path: &Path) -> Value {
        run_relocation(&self.manager, &self.server, action, path).expect("run")
    }
    fn register(&self, body: Value) -> (u16, Value) {
        register_worktree(&self.manager, &|p| Ok(owner(&self.host.project, p)), "test-host", &body).expect("register")
    }
    fn forget(&self, path: &Path) -> (u16, Value) {
        forget_worktree(&self.manager, &json!(text(path))).expect("forget")
    }
    fn placement(&self, repo: Option<&str>) -> (u16, Value) {
        placement_for(&self.manager, &|p| Ok(owner(&self.host.project, p)), repo).expect("placement")
    }
    fn listed(&self, path: &Path) -> bool {
        let all = list_repo_worktrees(&self.repo).expect("git lists");
        all.iter().any(|w| canonical_path(Path::new(&w.path)) == canonical_path(path))
    }
}

fn refusals(check: &Value) -> Vec<&str> {
    check["refusals"].as_array().expect("refusals").iter().filter_map(Value::as_str).collect()
}

fn warns(check: &Value, what: &str) -> bool {
    check["warnings"].as_array().expect("warnings").iter().any(|w| w == what)
}

// ---- relocate ----

#[test]
fn adopt_makes_one_ready_reuse_row_and_only_one() {
    let b = bench();
    let path = b.foreign("wt-a");
    let preview = b.check("adopt", &path);
    let expected = json!({
        "action": "adopt", "from": text(&path), "to": null, "projectId": "p1", "projectName": "repo",
        "rowId": null, "ok": true, "refusals": [], "warnings": [],
    });
    assert_eq!(preview, expected);
    assert!(b.host.rows().is_empty(), "the preview writes nothing");

    assert_eq!(b.run("adopt", &path)["rowId"], "row-1");
    let again = b.run("adopt", &path);
    assert_eq!((&again["ok"], &again["rowId"]), (&json!(true), &json!("row-1")));
    assert!(warns(&again["check"], "already-adopted"));
    let rows = b.host.rows();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].mode.as_str(), rows[0].status.as_str()), ("reuse", "ready"));
    assert_eq!(rows[0].branch_name.as_deref(), Some("feat-wt-a"));
    assert_eq!(rows[0].base_ref, rows[0].branch_name);
}

#[test]
fn a_clean_checkout_moves_under_the_root_and_git_agrees_with_the_row() {
    let b = bench();
    let path = b.foreign("wt-b");
    b.run("adopt", &path);
    let to = b.root.join("repo").join("wt-b");
    let preview = b.check("move", &path);
    assert_eq!(preview["ok"], true, "{preview}");
    assert_eq!(preview["to"], json!(text(&to)));
    assert!(warns(&preview, "transcripts"));
    assert!(path.exists(), "the preview moved nothing");

    let done = b.run("move", &path);
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!((&done["to"], &done["rowId"]), (&json!(text(&to)), &json!("row-1")));
    assert!(!path.exists() && to.join("a.txt").exists());
    assert_eq!(b.host.rows()[0].abs_path, text(&to));
    assert!(b.listed(&to) && !b.listed(&path));
    assert_eq!(read_owner_marker(&to).expect("marker").worktree_id, "row-1");
}

#[test]
fn a_move_makes_the_missing_row_and_never_takes_a_used_name() {
    let b = bench();
    fs::create_dir_all(b.root.join("repo").join("wt-c")).expect("mkdir");
    let done = b.run("move", &b.foreign("wt-c"));
    let to = b.root.join("repo").join("wt-c-2");
    assert_eq!(done["to"], json!(text(&to)), "{done}");
    let rows = b.host.rows();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].abs_path.clone(), rows[0].name.as_str()), (text(&to), "wt-c-2"));
}

#[test]
fn a_move_the_row_cannot_follow_is_undone() {
    let b = bench();
    let path = b.foreign("wt-d");
    b.run("adopt", &path);
    b.host.keeps_path.store(true, Ordering::SeqCst);
    let done = b.run("move", &path);
    assert_eq!(done["ok"], false);
    assert_eq!(done["error"], "the row could not be updated; the worktree was put back");
    assert!(b.listed(&path) && path.join("a.txt").exists());
    assert!(!b.root.join("repo").join("wt-d").exists());
}

#[test]
fn uncommitted_work_submodules_and_locks_refuse() {
    let b = bench();
    let dirty = b.foreign("wt-e");
    fs::write(dirty.join("new.txt"), "x").expect("write");
    for action in ["move", "remove"] {
        let done = b.run(action, &dirty);
        assert_eq!((&done["ok"], refusals(&done["check"])), (&json!(false), vec!["dirty"]));
    }
    assert!(dirty.join("new.txt").exists() && b.host.rows().is_empty());

    let locked = b.foreign("wt-f");
    sh(&b.repo, &["worktree", "lock", "--reason", "somebody else", &text(&locked)]);
    assert_eq!(refusals(&b.check("move", &locked)), ["locked"]);
    assert_eq!(refusals(&b.check("remove", &locked)), ["locked"]);

    let sub = b.base.join("sub");
    new_repo(&sub);
    let with_sub = b.foreign("wt-g");
    sh(&with_sub, &["submodule", "add", "-q", &text(&sub), "mod"]);
    sh(&with_sub, &["commit", "-qm", "add module"]);
    assert_eq!(refusals(&b.check("move", &with_sub)), ["submodules"]);
    assert_eq!(b.check("adopt", &with_sub)["ok"], true);
}

#[test]
fn whoever_works_there_refuses_and_so_does_not_knowing() {
    let mut b = bench();
    let path = b.foreign("wt-h");
    b.run("adopt", &path);
    for answer in [Ok(true), Err("no answer".to_owned())] {
        b.server.live = answer.clone();
        b.server.active = Ok(false);
        assert_eq!(refusals(&b.check("move", &path)), ["live-session"]);
        b.server.live = Ok(false);
        b.server.active = answer;
        assert_eq!(refusals(&b.check("move", &path)), ["active-task"]);
        assert_eq!(b.run("remove", &path)["ok"], false);
    }
    assert!(path.exists());
}

#[test]
fn only_a_linked_worktree_git_lists_outside_the_roots_is_acted_on() {
    let b = bench();
    let inside = b.inside("wt-i", "feat-i");
    assert_eq!(refusals(&b.check("move", &inside)), ["inside-root"]);
    assert_eq!(refusals(&b.check("adopt", &b.base.join("nope"))), ["missing"]);
    assert_eq!(refusals(&b.check("move", &b.repo)), ["not-linked"]);
    let stranger = b.base.join("stranger");
    new_repo(&stranger);
    let theirs = b.base.join("theirs");
    sh(&stranger, &["worktree", "add", "-q", "-b", "x", &text(&theirs)]);
    assert_eq!(refusals(&b.check("adopt", &theirs)), ["no-project"]);

    let path = b.foreign("wt-j");
    b.run("adopt", &path);
    fs::rename(b.repo.join(".git/HEAD"), b.repo.join(".git/HEAD.off")).expect("rename");
    assert_eq!(refusals(&b.check("remove", &path)), ["not-listed"], "a git that does not answer refuses");
}

#[test]
fn remove_takes_the_folder_and_keeps_the_branch() {
    let b = bench();
    let with_row = b.foreign("wt-k");
    commit(&with_row, "own.txt");
    b.run("adopt", &with_row);
    let done = b.run("remove", &with_row);
    assert_eq!((&done["ok"], &done["rowId"]), (&json!(true), &json!("row-1")), "{done}");
    assert!(!with_row.exists() && b.host.rows().is_empty());
    sh(&b.repo, &["rev-parse", "--verify", "refs/heads/feat-wt-k"]);

    let no_row = b.foreign("wt-l");
    let done = b.run("remove", &no_row);
    assert_eq!(done["ok"], true, "{done}");
    assert!(warns(&done["check"], "branch-kept") && done.get("rowId").is_none());
    assert!(!no_row.exists());
    sh(&b.repo, &["rev-parse", "--verify", "refs/heads/feat-wt-l"]);
}

#[test]
fn a_detached_head_with_commits_of_its_own_is_never_removed() {
    let b = bench();
    let own = b.base.join("elsewhere").join("own");
    sh(&b.repo, &["worktree", "add", "-q", "--detach", &text(&own), "main"]);
    commit(&own, "only-here.txt");
    let done = b.run("remove", &own);
    assert_eq!(refusals(&done["check"]), ["unmerged-commits"]);
    assert!(!warns(&done["check"], "branch-kept"));
    assert!(own.join("only-here.txt").exists());

    let level = b.base.join("elsewhere").join("level");
    sh(&b.repo, &["worktree", "add", "-q", "--detach", &text(&level), "main"]);
    let done = b.run("remove", &level);
    assert_eq!(done["ok"], true, "{done}");
    assert!(!level.exists());
}

#[test]
fn a_leftover_goes_to_quarantine_by_hand_and_comes_back() {
    let b = bench();
    let leftover = b.root.join("repo").join("before-markers");
    fs::create_dir_all(&leftover).expect("mkdir");
    fs::write(leftover.join("build.log"), "x").expect("write");
    let preview = b.check("quarantine", &leftover);
    assert_eq!((&preview["ok"], &preview["to"], &preview["projectId"]), (&json!(true), &Value::Null, &Value::Null));
    let moved = b.run("quarantine", &leftover);
    let aside = PathBuf::from(moved["to"].as_str().expect("to"));
    assert!(!leftover.exists() && aside.join("build.log").exists());

    fs::create_dir_all(&leftover).expect("mkdir");
    assert_eq!(refusals(&b.check("restore", &aside)), ["target-exists"]);
    fs::remove_dir(&leftover).expect("rmdir");
    let back = b.run("restore", &aside);
    assert_eq!((&back["ok"], &back["to"]), (&json!(true), &json!(text(&leftover))));
    assert!(leftover.join("build.log").exists());
    assert!(!folder_owned(&b.root, &leftover), "restored on purpose: the cleanup leaves it");
    assert_eq!(refusals(&b.check("restore", &b.root.join(".quarantine/x/repo/y"))), ["not-quarantined"]);
}

#[test]
fn quarantine_by_hand_takes_only_a_folder_nobody_claims() {
    let mut b = bench();
    let slug_dir = b.root.join("repo");
    let checkout = b.inside("a-checkout", "c1");
    let listed = b.inside("listed", "c2");
    fs::remove_file(listed.join(".git")).expect("rm");
    let with_row = slug_dir.join("with-row");
    let deep = checkout.join("src");
    let loose = b.base.join("elsewhere").join("loose");
    let busy = slug_dir.join("busy");
    for dir in [&with_row, &deep, &loose, &busy] {
        fs::create_dir_all(dir).expect("mkdir");
    }
    let row = NewWorktree {
        project_id: "p1".into(),
        name: "with-row".into(),
        branch_name: None,
        base_ref: None,
        mode: "detached".into(),
        abs_path: text(&with_row),
        source: None,
        session_ref: None,
    };
    b.manager.host().insert(&row).expect("insert");
    for path in [&checkout, &listed, &with_row, &deep, &loose] {
        let done = b.run("quarantine", path);
        assert_eq!((&done["ok"], refusals(&done["check"])), (&json!(false), vec!["not-a-ghost"]), "{path:?}");
        assert!(path.exists());
    }
    assert_eq!(refusals(&b.check("quarantine", &slug_dir.join("gone"))), ["missing"]);
    for answer in [Ok(true), Err("no answer".to_owned())] {
        b.server.live = answer;
        assert_eq!(refusals(&b.check("quarantine", &busy)), ["live-session"]);
    }
    b.server.live = Ok(false);
    assert_eq!(b.check("quarantine", &busy)["ok"], true);
    fs::rename(b.repo.join(".git/HEAD"), b.repo.join(".git/HEAD.off")).expect("rename");
    assert_eq!(refusals(&b.check("quarantine", &busy)), ["not-a-ghost"], "a repository that does not answer may list it");
}

#[test]
fn rows_nobody_could_read_and_unknown_actions_are_errors() {
    let b = bench();
    let path = b.foreign("wt-m");
    assert!(run_relocation(&b.manager, &b.server, "erase", &path).is_err());
    b.host.unreadable.store(true, Ordering::SeqCst);
    for action in ["adopt", "move", "remove", "quarantine", "restore"] {
        assert!(run_relocation(&b.manager, &b.server, action, &path).is_err(), "{action}");
    }
    assert!(path.exists());
    let body = json!({ "path": text(&path), "creator": "codex" });
    assert!(register_worktree(&b.manager, &|_| Ok(Some(b.host.project.clone())), "m", &body).is_err());
    assert!(forget_worktree(&b.manager, &json!(text(&path))).is_err());
}

// ---- register, placement, forget ----

#[test]
fn inside_the_root_a_checkout_gets_its_row_marker_and_ledger_entry() {
    let b = bench();
    let path = b.inside("bold-oak", "worktree-bold-oak");
    let session = json!({ "id": "s-1", "transcript": "/t/s-1.jsonl" });
    // The branch of the body is never the one recorded.
    let answer = b.register(json!({ "path": text(&path), "creator": "claude-code", "session": session, "branch": "main" }));
    assert_eq!(answer, (200, json!({ "id": "row-1", "class": "tracked", "inRoot": true, "created": true })));
    let row = b.host.rows().remove(0);
    assert_eq!((row.status.as_str(), row.mode.as_str(), row.name.as_str()), ("ready", "branch", "bold-oak"));
    assert_eq!(row.branch_name.as_deref(), Some("worktree-bold-oak"));
    assert_eq!((row.source.as_deref(), row.session_ref.as_deref()), (Some("claude-code"), Some("/t/s-1.jsonl")));
    let marker = read_owner_marker(&path).expect("marker");
    assert_eq!((marker.worktree_id.as_str(), marker.project_id.as_str()), ("row-1", "p1"));
    assert_eq!((marker.creator.as_deref(), marker.machine.as_deref()), (Some("claude-code"), Some("test-host")));
    assert!(folder_owned(&b.root, &path) && has_root_sentinel(&b.root));

    // Told again by somebody else: same row, and the first creator stays.
    let again = b.register(json!({ "path": format!("{}/", text(&path)), "creator": "codex" }));
    assert_eq!(again, (200, json!({ "id": "row-1", "class": "tracked", "inRoot": true, "created": false })));
    assert_eq!(b.host.rows().len(), 1);
    assert_eq!(read_owner_marker(&path), Some(marker));
}

#[test]
fn a_branch_that_was_there_before_makes_a_reuse_row() {
    let b = bench();
    let path = b.inside("feat", "feature");
    assert_eq!(b.register(json!({ "path": text(&path), "creator": "adopted" })).0, 200);
    assert_eq!(b.host.rows()[0].mode, "reuse");
    let detached = b.root.join("repo").join("loose-head");
    sh(&b.repo, &["worktree", "add", "-q", "--detach", &text(&detached)]);
    assert_eq!(b.register(json!({ "path": text(&detached), "creator": "codex", "name": "my-name" })).0, 200);
    let row = b.host.rows().remove(1);
    assert_eq!((row.mode.as_str(), row.branch_name, row.name.as_str()), ("detached", None, "my-name"));
}

#[test]
fn outside_the_root_nothing_is_written_in_the_folder() {
    let b = bench();
    let path = b.foreign("loose");
    let (status, body) = b.register(json!({ "path": text(&path), "creator": "codex" }));
    assert_eq!((status, &body["class"], &body["inRoot"]), (200, &json!("foreign"), &json!(false)));
    assert_eq!(b.host.rows()[0].mode, "reuse");
    assert_eq!(read_owner_marker(&path), None);
}

#[test]
fn an_unknown_repository_is_only_an_inventory_answer() {
    let b = bench();
    let stranger = b.base.join("stranger");
    new_repo(&stranger);
    let path = b.root.join("stranger").join("x");
    sh(&stranger, &["worktree", "add", "-q", "-b", "x", &text(&path)]);
    let answer = b.register(json!({ "path": text(&path), "creator": "codex" }));
    assert_eq!(answer, (202, json!({ "class": "inventory", "inRoot": true })));
    assert!(b.host.rows().is_empty() && read_owner_marker(&path).is_none() && !has_root_sentinel(&b.root));
}

#[test]
fn bad_requests_are_refused_before_anything_is_written() {
    let b = bench();
    let path = text(&b.inside("bold-oak", "worktree-bold-oak"));
    let bad = [
        json!(null),
        json!({ "path": "rel/x", "creator": "codex" }),
        json!({ "path": path, "creator": "topics" }),
        json!({ "path": path, "creator": "nobody" }),
        json!({ "path": path }),
        json!({ "path": text(&b.repo), "creator": "codex" }),
        json!({ "path": path, "creator": "codex", "session": "s" }),
        json!({ "path": path, "creator": "codex", "session": { "id": "a\nb" } }),
        json!({ "path": path, "creator": "codex", "session": { "id": "s", "transcript": "rel" } }),
        json!({ "path": path, "creator": "codex", "branch": "a b" }),
    ];
    for body in bad {
        assert_eq!(b.register(body.clone()).0, 400, "{body}");
    }
    assert!(b.host.rows().is_empty());
}

#[test]
fn a_path_of_another_project_is_a_conflict_and_a_silent_git_an_error() {
    let b = bench();
    let path = b.inside("bold-oak", "worktree-bold-oak");
    let body = json!({ "path": text(&path), "creator": "codex" });
    let head = worktree_admin_dir(&path).expect("linked").join("HEAD");
    let kept = fs::read(&head).expect("read");
    fs::write(&head, "garbage\n").expect("write");
    let ours = |_: &Path| Ok(Some(b.host.project.clone()));
    assert!(register_worktree(&b.manager, &ours, "m", &body).is_err());
    assert!(b.host.rows().is_empty());
    fs::write(&head, kept).expect("write");

    assert_eq!(b.register(body.clone()).0, 200);
    let other = |_: &Path| Ok(Some(ProjectRef { id: "p2".into(), slug: "other".into(), path: "/other".into() }));
    let answer = register_worktree(&b.manager, &other, "m", &body).expect("register");
    assert_eq!(answer.0, 409);
    assert_eq!(b.host.rows().len(), 1);
}

#[test]
fn two_registrations_at_once_make_one_row() {
    let b = bench();
    let path = b.inside("bold-oak", "worktree-bold-oak");
    let body = json!({ "path": text(&path), "creator": "claude-code" });
    // Neither inserts before both have found no row.
    *b.host.gate.lock().expect("gate") = Some(Arc::new(Barrier::new(2)));
    let (manager, host) = (&b.manager, &b.host);
    let ask = || register_worktree(manager, &|p| Ok(owner(&host.project, p)), "m", &body).expect("register");
    let (one, two) = std::thread::scope(|scope| {
        let (one, two) = (scope.spawn(ask), scope.spawn(ask));
        (one.join().expect("thread"), two.join().expect("thread"))
    });
    assert_eq!((one.0, two.0), (200, 200));
    assert_eq!(one.1["id"], two.1["id"]);
    assert_ne!(one.1["created"], two.1["created"]);
    assert_eq!(b.host.rows().len(), 1);
}

#[cfg(unix)]
#[test]
fn a_root_reached_through_a_link_does_not_give_a_folder_two_rows() {
    let b = bench_with("link");
    let path = b.inside("bold-oak", "worktree-bold-oak");
    let spelled = b.base.join("link/repo/bold-oak");
    let row = NewWorktree {
        project_id: "p1".into(),
        name: "bold-oak".into(),
        branch_name: Some("worktree-bold-oak".into()),
        base_ref: Some("main".into()),
        mode: "branch".into(),
        abs_path: text(&spelled),
        source: None,
        session_ref: None,
    };
    b.manager.host().insert(&row).expect("insert");
    let (status, body) = b.register(json!({ "path": text(&path), "creator": "codex" }));
    assert_eq!((status, &body["id"], &body["created"]), (200, &json!("row-1"), &json!(false)));
    assert_eq!(b.host.rows().len(), 1);
}

#[test]
fn placement_names_the_current_root_and_the_slug() {
    let b = bench();
    let root = text(&b.root);
    let git_dir = text(&b.repo.join(".git"));
    let known = json!({ "root": root, "slug": "repo", "projectId": "p1" });
    assert_eq!(b.placement(Some(&git_dir)), (200, known.clone()));
    assert_eq!(b.placement(Some(&format!("{}/", text(&b.repo)))), (200, known));
    let stranger = b.base.join("My Stranger_Repo.");
    new_repo(&stranger);
    let answer = b.placement(Some(&text(&stranger)));
    assert_eq!(answer, (200, json!({ "root": root, "slug": "my-stranger-repo", "projectId": null })));
    assert_eq!(b.placement(Some("rel")).0, 400);
    assert_eq!(b.placement(None).0, 400);
}

#[test]
fn only_a_row_whose_folder_is_gone_is_forgotten() {
    let b = bench();
    let path = b.inside("gone-oak", "worktree-gone-oak");
    assert_eq!(b.register(json!({ "path": text(&path), "creator": "codex" })).0, 200);
    assert_eq!(b.forget(&path).0, 409, "the folder is still there");
    sh(&b.repo, &["worktree", "remove", &text(&path)]);
    assert!(folder_owned(&b.root, &path));
    assert_eq!(b.forget(&path), (200, json!({ "removed": true, "id": "row-1" })));
    assert!(!folder_owned(&b.root, &path) && b.host.rows().is_empty());
    assert_eq!(b.forget(&path), (200, json!({ "removed": false, "id": null })));
    assert_eq!(forget_worktree(&b.manager, &json!("rel")).expect("forget").0, 400);
    assert_eq!(forget_worktree(&b.manager, &Value::Null).expect("forget").0, 400);
}

#[test]
fn a_row_topics_made_is_not_forgotten_here() {
    let b = bench();
    let gone = b.root.join("repo").join("card");
    let row = NewWorktree {
        project_id: "p1".into(),
        name: "card".into(),
        branch_name: Some("topics/card".into()),
        base_ref: Some("main".into()),
        mode: "branch".into(),
        abs_path: text(&gone),
        source: None,
        session_ref: None,
    };
    b.manager.host().insert(&row).expect("insert");
    assert_eq!(b.forget(&gone).0, 409);
    assert_eq!(b.host.rows().len(), 1);
}
