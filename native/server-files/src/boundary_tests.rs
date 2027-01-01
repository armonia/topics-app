//! The boundary of every route that takes a path: the known project folders,
//! read again before a refusal, compared by real path and piece by piece.
//!
//! @covers PROJECT-11

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::host::{recorded_paths, ServerHost};
use crate::{handle, paths, Body, Host, Request};

/// A home with a project in `work/known`, and beside it what must stay out.
struct Bench {
    home: PathBuf,
    recorded: Arc<Mutex<Vec<String>>>,
    host: ServerHost,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.home);
    }
}

fn bench(name: &str) -> Bench {
    let home = std::env::temp_dir().join(format!("files-boundary-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(&home).unwrap();
    let home = paths::real(&home).unwrap();
    for file in ["work/known/src/a.txt", "work/known-old/a.txt", "work/later/a.txt", ".ssh/a.txt"] {
        fs::create_dir_all(home.join(file).parent().unwrap()).unwrap();
        fs::write(home.join(file), "text").unwrap();
    }
    symlink(home.join(".ssh"), home.join("work/known/out")).unwrap();
    let recorded = Arc::new(Mutex::new(vec![paths::text(&home.join("work/known"))]));
    let source = recorded.clone();
    let host = ServerHost::new(home.join("state"), home.join("app-data"), home.join("topics-home"), home.clone(), move || source.lock().unwrap().clone());
    Bench { home, recorded, host }
}

impl Bench {
    fn at(&self, path: &str) -> String {
        format!("{}/{path}", self.home.display())
    }

    fn ask(&self, method: &str, route: &str, query: &[(&str, &str)], body: Value) -> (u16, String) {
        let request = Request {
            method: method.into(),
            path: route.into(),
            query: query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            headers: Vec::new(),
            body: Body::Bytes(body.to_string().into_bytes()),
        };
        let response = handle(&self.host, &request).expect("a route");
        (response.status, String::from_utf8_lossy(&response.body).into_owned())
    }

    fn content(&self, path: &str) -> u16 {
        self.ask("GET", "/api/files/content", &[("path", &self.at(path))], Value::Null).0
    }
}

fn refused() -> (u16, String) {
    (400, json!({ "error": "Invalid path" }).to_string())
}

#[test]
fn the_project_and_what_is_below_it_are_inside_and_nothing_else_is() {
    let b = bench("inside");
    assert_eq!((b.content("work/known/src/a.txt"), b.content("work/known/src/../src/a.txt")), (200, 200));
    for path in [
        "work/known-old/a.txt",
        "work/known/../known-old/a.txt",
        "work/known/src/../../../.ssh/a.txt",
        "work/known/out/a.txt",
        // A piece that is not there hides no climb.
        "work/known/missing/../../../.ssh/a.txt",
        ".ssh/a.txt",
    ] {
        assert_eq!(b.content(path), 400, "{path}");
    }
}

/// The reads come first: a door that opens fails here before any write is asked.
#[test]
fn every_door_refuses_a_folder_outside() {
    let b = bench("doors");
    let gets = [
        "/api/files", "/api/files/search", "/api/files/content", "/api/files/flat", "/api/files/package-scripts",
        "/api/git/status", "/api/git/diff", "/api/git/hunks", "/api/git/branches", "/api/git/log", "/api/git/show",
        "/api/git/commit-files", "/api/git/diff-summary", "/api/git/remotes", "/api/git/line-changes",
    ];
    let posts = [
        "/api/files/save", "/api/files/apply-edit", "/api/files/create", "/api/files/rename", "/api/files/move", "/api/files/copy",
        "/api/files/duplicate", "/api/files/reveal", "/api/git/apply-hunks", "/api/git/checkout", "/api/git/stage", "/api/git/stage-all",
        "/api/git/unstage", "/api/git/unstage-all", "/api/git/discard", "/api/git/commit", "/api/git/pull", "/api/git/fetch",
        "/api/git/push", "/api/git/init", "/api/git/create-branch", "/api/git/delete-branch", "/api/git/remote-add", "/api/git/remote-remove",
    ];
    for folder in [".ssh", "work/known-old", "work/known/out", "work/known/../../.ssh"] {
        let folder = b.at(folder);
        for route in gets {
            let query = [("path", folder.as_str()), ("q", "text"), ("file", "a.txt"), ("hash", "abcdef12")];
            assert_eq!(b.ask("GET", route, &query, Value::Null), refused(), "GET {route} {folder}");
        }
        let file = format!("{folder}/a.txt");
        let inside = b.at("work/known/new.txt");
        for route in posts {
            let body = json!({
                "path": folder, "filePath": file, "content": "taken", "searchText": "text", "replaceText": "taken",
                "oldPath": file, "newPath": inside, "from": file, "to": inside,
                "file": "a.txt", "action": if route.ends_with("hunks") { "discard" } else { "reveal" }, "hunks": [0], "branch": "main", "message": "m", "name": "main", "url": "u",
            });
            assert_eq!(b.ask("POST", route, &[], body), refused(), "POST {route} {folder}");
        }
        // Out of the project is as closed as into it.
        let out = json!({ "from": b.at("work/known/src/a.txt"), "to": format!("{folder}/b.txt") });
        for route in ["/api/files/move", "/api/files/copy"] {
            assert_eq!(b.ask("POST", route, &[], out.clone()), refused(), "{route} to {folder}");
        }
        assert_eq!(b.ask("DELETE", "/api/files/delete", &[], json!({ "path": folder })), refused(), "DELETE {folder}");
    }
    for file in [".ssh/a.txt", "work/known-old/a.txt", "work/known/src/a.txt"] {
        assert_eq!(fs::read_to_string(b.home.join(file)).unwrap(), "text", "{file}");
    }
    assert_eq!(fs::read_dir(b.home.join(".ssh")).unwrap().count(), 1);
}

#[test]
fn a_folder_that_becomes_a_project_after_a_refusal_enters() {
    let b = bench("later");
    assert_eq!(b.content("work/later/a.txt"), 400);
    b.recorded.lock().unwrap().push(b.at("work/later"));
    // A refusal reads the list again unless it was read half a second ago.
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(b.content("work/later/a.txt"), 200);

    // A workspace folder is a project from the moment it has a marker.
    let fresh = b.home.join("app-data/workspace/fresh");
    fs::create_dir_all(&fresh).unwrap();
    std::thread::sleep(Duration::from_millis(700));
    assert!(!Host::project_dirs(&b.host, true).contains(&fresh));
    fs::write(fresh.join("package.json"), "{}").unwrap();
    std::thread::sleep(Duration::from_millis(700));
    assert!(Host::project_dirs(&b.host, true).contains(&fresh));
}

#[test]
fn the_home_and_what_is_above_it_are_never_a_project() {
    let b = bench("broad");
    let above = b.home.parent().map(paths::text).unwrap();
    b.recorded.lock().unwrap().extend([paths::text(&b.home), above, "/".into(), b.at("gone")]);
    assert_eq!(Host::project_dirs(&b.host, true), [b.home.join("work/known")]);
    assert_eq!(b.content(".ssh/a.txt"), 400);
}

#[test]
fn the_known_folders_are_the_union_of_their_sources() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        r#"CREATE TABLE projects (path TEXT); INSERT INTO projects VALUES ('/registered');
           CREATE TABLE topics (project_path TEXT); INSERT INTO topics VALUES ('/chat'), (''), (NULL);
           CREATE TABLE worktrees (abs_path TEXT); INSERT INTO worktrees VALUES ('/worktree');
           CREATE TABLE terminal_sessions (cwd TEXT); INSERT INTO terminal_sessions VALUES ('/terminal');
           CREATE TABLE ui_state (key TEXT, value TEXT);
           INSERT INTO ui_state VALUES ('pane-store-v2', '{"id":"project:%2Fpane"}'), ('sidebar-state', '{"nodes":["project:/sidebar"]}'), ('task-browser-tabs:c', '{"title":"project:/title"}');"#,
    )
    .unwrap();
    assert_eq!(recorded_paths(&db).unwrap(), ["/registered", "/chat", "/worktree", "/terminal", "/pane", "/sidebar"]);
}

/// The media folders are a boundary of their own: a link that leaves them opens
/// only the mirror of the same place.
#[test]
fn a_link_in_a_media_folder_opens_nothing_outside() {
    let b = bench("media");
    let folder = b.home.join("app-data/workspace/run");
    fs::create_dir_all(&folder).unwrap();
    symlink(b.home.join(".ssh"), folder.join("out")).unwrap();
    symlink(b.home.join(".ssh/a.txt"), folder.join("a.txt")).unwrap();
    let media = |path: &Path| b.ask("GET", "/api/media", &[("path", &paths::text(path))], Value::Null).0;
    assert_eq!((media(&folder.join("out/a.txt")), media(&folder.join("a.txt"))), (403, 403));
}

/// Old media moved to an archive and linked back, and a link that stays inside.
#[test]
fn a_link_to_the_mirror_of_the_same_place_still_opens() {
    let b = bench("archive");
    let media_dir = b.home.join("topics-home/media");
    let archive = b.home.join("archive/topics/media");
    for dir in [media_dir.join("own"), archive.join("moved"), archive.join("single")] {
        fs::create_dir_all(dir).unwrap();
    }
    for file in [media_dir.join("own/shot.png"), archive.join("moved/shot.png"), archive.join("single/shot.png")] {
        fs::write(file, "png").unwrap();
    }
    symlink(archive.join("moved"), media_dir.join("moved")).unwrap();
    fs::create_dir_all(media_dir.join("single")).unwrap();
    symlink(archive.join("single/shot.png"), media_dir.join("single/shot.png")).unwrap();
    symlink(media_dir.join("own/shot.png"), media_dir.join("again.png")).unwrap();
    for path in ["moved/shot.png", "single/shot.png", "again.png"] {
        let asked = paths::text(&media_dir.join(path));
        assert_eq!(b.ask("GET", "/api/media", &[("path", &asked)], Value::Null).0, 200, "{path}");
    }
}
