//! Real repositories in temporary folders: what a restore may and may not touch.

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::turns::{capture_turn_checkpoint, list_points};
use crate::{write, Env, Request};

/// A repository with one commit, inside a throwaway folder that also plays home.
pub(crate) struct Repo {
    root: PathBuf,
    dir: String,
}

impl Repo {
    pub(crate) fn new() -> Repo {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let name = format!("topics-restore-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let root = std::env::temp_dir().join(name);
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("repo")).unwrap();
        let dir = root.join("repo").to_string_lossy().into_owned();
        let repo = Repo { root, dir };
        repo.git(&["init", "-qb", "main"]);
        repo.commit("first");
        repo
    }

    pub(crate) fn path(&self) -> &str {
        &self.dir
    }

    pub(crate) fn env(&self) -> Env {
        Env { home: self.root.join("home"), topics_home: self.root.join("home/.topics"), worktrees_dir: None, state_dir: self.root.join("state") }
    }

    pub(crate) fn git(&self, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(&self.dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
    }

    fn commit(&self, message: &str) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-qm", message, "--allow-empty"]);
    }

    pub(crate) fn write(&self, path: &str, text: &str) {
        let path = PathBuf::from(&self.dir).join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn read(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(PathBuf::from(&self.dir).join(path)).ok()
    }

    fn remove(&self, path: &str) {
        let path = PathBuf::from(&self.dir).join(path);
        if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) }.unwrap();
    }
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// A repository, a database with one chat on `project`, and the routes.
struct Chat {
    repo: Repo,
    env: Env,
    db: Connection,
    project: String,
}

impl Chat {
    fn new() -> Chat {
        Chat::on("")
    }

    /// `sub` is the project's folder inside the repository.
    fn on(sub: &str) -> Chat {
        let repo = Repo::new();
        let project = if sub.is_empty() { repo.dir.clone() } else { format!("{}/{sub}", repo.dir) };
        std::fs::create_dir_all(&project).unwrap();
        let env = repo.env();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, project_path TEXT);
             CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, parent_id TEXT REFERENCES messages(id), branch_index INTEGER DEFAULT 0, sort_order INTEGER, partial INTEGER DEFAULT 0);
             CREATE TABLE active_branches (session_key TEXT, parent_id TEXT, active_branch_index INTEGER);
             CREATE TABLE compaction_markers (session_key TEXT, after_message_id TEXT);
             CREATE TABLE global_orchestrator_sessions (scope TEXT, topic_id TEXT);",
        )
        .unwrap();
        db.execute("INSERT INTO topics VALUES ('t', 's', ?)", [&project]).unwrap();
        Chat { repo, env, db, project }
    }

    fn call(&self, method: &str, path: &str, body: &str) -> (u16, Value) {
        let request = Request { method, path, query: "", body: body.as_bytes(), device_id: None };
        let reply = crate::handle(&self.env, &self.db, &request).or_else(|| write(&self.env, &self.db, &request).map(|o| o.reply));
        reply.map_or((501, Value::Null), |r| (r.status, r.body))
    }

    fn post(&self, path: &str, body: &str) -> (u16, Value) {
        self.call("POST", &format!("/api/topics/t/{path}"), body)
    }

    fn snap(&self, kind: &'static str) -> String {
        match capture_turn_checkpoint(&self.env, &self.project, "s", "turn", kind).unwrap() {
            Some(made) => made.commit,
            None => list_points(&self.project, "s")[0].commit.clone(),
        }
    }

    fn restore(&self, commit: &str) -> (u16, Value) {
        self.post("turn-checkpoints/restore", &json!({ "commit": commit }).to_string())
    }

    /// One turn: the `before`, what the agent does, the `after`.
    fn turn(&self, work: impl FnOnce(&Repo)) -> String {
        let before = self.snap("before");
        work(&self.repo);
        self.snap("after");
        before
    }
}

fn paths(list: &Value) -> Vec<&str> {
    list.as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap()).collect()
}

#[test]
fn a_restore_undoes_the_turn_and_leaves_everything_else() {
    let chat = Chat::new();
    let repo = &chat.repo;
    repo.write("edited", "v1");
    repo.write("deleted", "kept");
    repo.write("untouched", "v1");
    repo.commit("base");
    repo.write("mine-untracked", "uncommitted");
    let before = chat.turn(|r| {
        r.write("edited", "v2 by turn");
        r.remove("deleted");
        r.write("made/new", "by turn");
    });
    // After the turn: the person's own work.
    repo.write("untouched", "my edit");
    repo.write("mine-after", "new work");
    repo.write("staged", "staged work");
    repo.git(&["add", "staged"]);
    let (head, index) = (repo.git(&["rev-parse", "HEAD"]), repo.git(&["diff", "--cached", "--name-only"]));

    let (status, plan) = chat.post("turn-checkpoints/plan", "{}");
    assert_eq!((status, &plan["canProceed"]), (200, &json!(true)), "{plan}");
    assert_eq!(repo.read("edited").unwrap(), "v2 by turn", "a plan writes nothing");

    let (status, body) = chat.restore(&before);
    assert_eq!((status, &body["restored"], &body["removed"], &body["branch"]), (200, &json!(2), &json!(1), &json!("main")), "{body}");
    assert_eq!(repo.read("edited").unwrap(), "v1");
    assert_eq!(repo.read("deleted").unwrap(), "kept");
    assert_eq!(repo.read("made/new"), None);
    assert_eq!(repo.read("untouched").unwrap(), "my edit");
    assert_eq!(repo.read("mine-untracked").unwrap(), "uncommitted");
    assert_eq!(repo.read("mine-after").unwrap(), "new work");
    assert_eq!(repo.read("staged").unwrap(), "staged work");
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(repo.git(&["diff", "--cached", "--name-only"]), index);
    assert_eq!(repo.git(&["stash", "list"]), "");
    // What was overwritten or deleted is still in the session's newest snapshot.
    let latest = body["plan"]["latestCommit"].as_str().unwrap();
    assert_eq!(repo.git(&["show", &format!("{latest}:edited")]), "v2 by turn");
    assert_eq!(repo.git(&["show", &format!("{latest}:made/new")]), "by turn");
}

#[test]
fn a_path_changed_after_the_turn_is_skipped() {
    let chat = Chat::new();
    let before = chat.turn(|r| {
        r.write("a", "turn");
        r.write("b", "turn");
    });
    chat.repo.write("a", "mine, after the turn");
    let (status, body) = chat.restore(&before);
    assert_eq!(status, 200, "{body}");
    assert_eq!(chat.repo.read("a").unwrap(), "mine, after the turn");
    assert_eq!(chat.repo.read("b"), None);
    assert_eq!(body["skipped"], json!([{ "path": "a", "state": "added", "reason": "changed-after-checkpoint" }]));
}

#[test]
fn an_ignored_file_is_never_overwritten() {
    let chat = Chat::new();
    chat.repo.write("f", "old");
    let before = chat.turn(|r| {
        r.remove("f");
        r.write(".gitignore", "f\n");
    });
    chat.repo.write("f", "MINE");
    let (status, body) = chat.restore(&before);
    assert_eq!(status, 200, "{body}");
    assert_eq!(chat.repo.read("f").unwrap(), "MINE");
    assert_eq!(paths(&body["skipped"]), ["f"]);
}

#[test]
fn a_folder_or_a_file_that_took_the_other_place_survives() {
    let chat = Chat::new();
    chat.repo.write("f", "old");
    chat.repo.write("g/x", "old");
    chat.repo.write("h/y", "old");
    let before = chat.turn(|r| {
        r.remove("f");
        r.remove("g");
        r.remove("h");
    });
    chat.repo.write("f/mine", "MINE");
    chat.repo.write("g", "MINE");
    // An ignored file in a folder that returns: the folder is only added to.
    chat.repo.write(".git/info/exclude", "h/secret\n");
    chat.repo.write("h/secret", "MINE");
    let (status, body) = chat.restore(&before);
    assert_eq!(status, 200, "{body}");
    assert_eq!(chat.repo.read("f/mine").unwrap(), "MINE");
    assert_eq!(chat.repo.read("g").unwrap(), "MINE");
    assert_eq!(chat.repo.read("h/secret").unwrap(), "MINE");
    assert_eq!(chat.repo.read("h/y").unwrap(), "old");
    assert_eq!(paths(&body["skipped"]), ["f", "g/x"]);
}

#[test]
fn a_turn_that_swapped_files_and_folders_is_undone() {
    let chat = Chat::new();
    chat.repo.write("f", "file");
    chat.repo.write("g/x", "nested");
    let before = chat.turn(|r| {
        r.remove("f");
        r.write("f/inner", "turn");
        r.remove("g");
        r.write("g", "turn");
    });
    let (status, body) = chat.restore(&before);
    assert_eq!((status, &body["skipped"]), (200, &json!([])), "{body}");
    assert_eq!(chat.repo.read("f").unwrap(), "file");
    assert_eq!(chat.repo.read("g/x").unwrap(), "nested");
}

#[cfg(unix)]
#[test]
fn a_folder_turned_into_a_link_is_not_followed() {
    let chat = Chat::new();
    let before = chat.turn(|r| r.write("d/x", "turn"));
    chat.repo.remove("d");
    let outside = chat.repo.root.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("x"), "MINE").unwrap();
    std::os::unix::fs::symlink(&outside, chat.repo.root.join("repo/d")).unwrap();
    let (status, body) = chat.restore(&before);
    assert_eq!(status, 200, "{body}");
    assert_eq!(std::fs::read_to_string(outside.join("x")).unwrap(), "MINE");
}

#[test]
fn a_name_with_a_leading_space_edited_after_the_turn_is_skipped() {
    let chat = Chat::new();
    // Sorts first in git's listing: the one a trimmed output would mangle.
    chat.repo.write(" notes", "before");
    let before = chat.turn(|r| r.write(" notes", "by the turn"));
    chat.repo.write(" notes", "by somebody else");
    let (status, body) = chat.restore(&before);
    assert_eq!(status, 200, "{body}");
    assert_eq!(paths(&body["skipped"]), [" notes"]);
    assert_eq!(chat.repo.read(" notes").unwrap(), "by somebody else");
}

#[test]
fn the_plan_of_a_subfolder_names_paths_from_the_project_and_lists_nothing_outside() {
    let chat = Chat::on("pkg");
    chat.repo.write("pkg/a", "before");
    let before = chat.turn(|r| {
        r.write("pkg/a", "turn");
        r.write("outside", "turn");
    });
    let (status, body) = chat.restore(&before);
    assert_eq!(status, 200, "{body}");
    assert_eq!((body["restored"].clone(), body["skipped"].clone()), (json!(1), json!([])), "{body}");
    assert_eq!(chat.repo.read("pkg/a").unwrap(), "before");
    assert_eq!(chat.repo.read("outside").unwrap(), "turn");
}

#[test]
fn a_project_in_a_subfolder_touches_its_own_paths() {
    let chat = Chat::on("app");
    chat.repo.write("app/app/kept", "mine");
    chat.repo.write("app/app/new", "old nested");
    chat.repo.write("app/edited", "v1");
    let before = chat.turn(|r| {
        r.write("app/new", "turn");
        r.write("app/edited", "v2");
    });
    let (status, body) = chat.restore(&before);
    assert_eq!(status, 200, "{body}");
    assert_eq!(chat.repo.read("app/new"), None);
    assert_eq!(chat.repo.read("app/edited").unwrap(), "v1");
    assert_eq!(chat.repo.read("app/app/new").unwrap(), "old nested");
}

#[test]
fn blockers_refuse_the_whole_restore() {
    let chat = Chat::new();
    let (status, body) = chat.restore("nothing");
    assert_eq!((status, &body["blockedBy"]), (409, &json!("no-checkpoint")), "{body}");

    let before = chat.turn(|r| r.write("a", "turn"));
    // A turn in flight.
    chat.db.execute("INSERT INTO messages (id, session_key, sort_order, partial) VALUES ('m', 's', 1, 1)", []).unwrap();
    let (status, body) = chat.restore(&before);
    assert_eq!((status, &body["blockedBy"]), (409, &json!("turn-in-progress")), "{body}");
    assert_eq!(chat.repo.read("a").unwrap(), "turn");
    chat.db.execute("DELETE FROM messages", []).unwrap();
    // The same before a row of it exists: the host has the stream open.
    let body = json!({ "commit": before }).to_string();
    let request = Request { method: "POST", path: "/api/topics/t/turn-checkpoints/restore", query: "", body: body.as_bytes(), device_id: None };
    let reply = crate::write_while(&chat.env, &chat.db, &request, &|session| session == "s").unwrap().reply;
    assert_eq!((reply.status, &reply.body["blockedBy"]), (409, &json!("turn-in-progress")));
    assert_eq!(chat.repo.read("a").unwrap(), "turn");

    // A turn whose end was never recorded.
    let lost = chat.snap("before");
    chat.repo.write("a", "whose?");
    let (status, body) = chat.restore(&lost);
    assert_eq!((status, &body["blockedBy"]), (409, &json!("no-turn-mark")), "{body}");
    assert_eq!(chat.repo.read("a").unwrap(), "whose?");
    chat.snap("after");

    // Another session checkpointed here later (git dates are whole seconds).
    std::thread::sleep(std::time::Duration::from_millis(1100));
    capture_turn_checkpoint(&chat.env, &chat.project, "other", "x", "before").unwrap();
    let (status, body) = chat.restore(&before);
    assert_eq!((status, &body["blockedBy"]), (409, &json!("other-session-active")), "{body}");
    assert_eq!(chat.repo.read("a").unwrap(), "whose?");
}

#[test]
fn a_bad_body_or_chat_changes_nothing() {
    let chat = Chat::new();
    for body in ["[]", "{", "null", r#"{"commit":""}"#, r#"{"commit":1}"#] {
        assert_eq!(chat.post("turn-checkpoints/restore", body).0, 400, "{body}");
    }
    assert_eq!(chat.call("POST", "/api/topics/none/turn-checkpoints/plan", "{}").0, 404);
    assert_eq!(chat.call("POST", "/api/topics/..%2Fnone/checkpoints", "{}").0, 404);
    assert_eq!(chat.call("GET", "/api/topics/..%2Fnone/checkpoints", "").0, 400, "an id is never a path");
    assert_eq!(chat.post("checkpoints/9/rollback", "").0, 404);
    assert_eq!(chat.post("checkpoints/-1/rollback", "").0, 404);
    chat.db.execute("UPDATE topics SET project_path = NULL", []).unwrap();
    assert_eq!(chat.post("turn-checkpoints/restore", "").1["code"], "no_project");
    assert_eq!(chat.post("turn-checkpoints/plan", "[]").1["blockedBy"], "not-a-repo");
}

fn messages(chat: &Chat) -> Vec<String> {
    let mut all = chat.db.prepare("SELECT id FROM messages ORDER BY sort_order").unwrap();
    let rows = all.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
    rows
}

#[test]
fn a_rollback_restores_the_files_cuts_the_chat_and_keeps_the_other_branches() {
    let chat = Chat::new();
    let insert = |id: &str, parent: Option<&str>, branch: i64, order: i64| {
        chat.db.execute("INSERT INTO messages VALUES (?, 's', ?, ?, ?, 0)", rusqlite::params![id, parent, branch, order]).unwrap();
    };
    insert("q", None, 0, 1);
    insert("other-q", None, 1, 2);
    insert("a", Some("q"), 0, 3);
    chat.repo.write("file", "at the checkpoint");
    assert_eq!(chat.post("checkpoints", r#"{"description":"p"}"#).1["checkpoint"]["messageCount"], 2);
    insert("q2", Some("a"), 0, 4);
    insert("a2", Some("q2"), 0, 5);
    chat.turn(|r| r.write("file", "later turn"));
    chat.post("checkpoints", "");

    // While a turn writes, neither half moves.
    chat.db.execute("UPDATE messages SET partial = 1 WHERE id = 'a2'", []).unwrap();
    let (status, body) = chat.post("checkpoints/0/rollback", "");
    assert_eq!((status, &body["blockedBy"]), (409, &json!("turn-in-progress")), "{body}");
    assert_eq!((messages(&chat).len(), chat.repo.read("file").unwrap().as_str()), (5, "later turn"));
    chat.db.execute("UPDATE messages SET partial = 0", []).unwrap();

    chat.repo.write("mine", "untracked");
    let (status, body) = chat.post("checkpoints/0/rollback", "");
    assert_eq!((status, &body["removed"], &body["messageCount"], &body["files"]["restored"]), (200, &json!(2), &json!(2), &json!(1)), "{body}");
    assert_eq!(messages(&chat), ["q", "other-q", "a"]);
    assert_eq!(chat.repo.read("file").unwrap(), "at the checkpoint");
    assert_eq!(chat.repo.read("mine").unwrap(), "untracked");
    let left = chat.call("GET", "/api/topics/t/checkpoints", "").1;
    assert_eq!(left["checkpoints"].as_array().unwrap().len(), 1);
}

#[test]
fn a_legacy_checkpoint_rolls_back_the_chat_only() {
    let chat = Chat::new();
    let file = chat.env.state_dir.join("checkpoints/t.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, r#"[{"idx":0,"messageCount":0}]"#).unwrap();
    chat.repo.write("a", "mine");
    let (status, body) = chat.post("checkpoints/0/rollback", "");
    assert_eq!((status, &body["blockedBy"], &body["files"]), (200, &json!("legacy-checkpoint"), &Value::Null), "{body}");
    assert_eq!(chat.repo.read("a").unwrap(), "mine");
}

#[test]
fn the_coordinator_is_refused_on_every_checkpoint_route() {
    let chat = Chat::new();
    chat.db.execute("INSERT INTO global_orchestrator_sessions VALUES ('global', 't')", []).unwrap();
    for (method, path) in [
        ("GET", "checkpoints"),
        ("POST", "checkpoints/0/rollback"),
        ("POST", "turn-checkpoints/restore"),
        ("DELETE", "checkpoints/0"),
    ] {
        assert_eq!(chat.call(method, &format!("/api/topics/t/{path}"), "").0, 403, "{path}");
    }
    assert_eq!(chat.call("GET", "/api/topics/%zz/turn-checkpoints/x", "").0, 400);
    assert_eq!(chat.call("GET", "/api/topics/..%2Fsecret/checkpoints", "").0, 400);
}
