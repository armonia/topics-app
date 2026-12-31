use std::path::{Path, PathBuf};
use std::process::Command;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::pause::{self, Effects, Meter};
use crate::{write, Env, Outcome, Request};

struct World {
    root: PathBuf,
    env: Env,
    db: Connection,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn world(name: &str) -> World {
    let root = std::env::temp_dir().join(format!("topics-writes-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("home")).unwrap();
    let root = topics_server_files::paths::real(&root).unwrap();
    let env = Env {
        home: root.join("home"),
        topics_home: root.join("topics-home"),
        worktrees_dir: None,
        state_dir: root.join("state"),
    };
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, path TEXT NOT NULL, color TEXT, icon TEXT,
            archived INTEGER NOT NULL DEFAULT 0, org_id TEXT, owner_person_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, listed INTEGER NOT NULL DEFAULT 0, parent_id TEXT,
            merge_mode TEXT, publish_mode TEXT, permission_policy TEXT, permission_rules TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            session_default_provider TEXT, session_default_model TEXT, session_default_effort TEXT, session_default_fast INTEGER,
            session_default_subagent_model TEXT);
         CREATE TABLE worktrees (id TEXT, project_id TEXT, abs_path TEXT);
         CREATE TABLE devices (id TEXT, person_id TEXT, revoked_at TEXT);
         CREATE TABLE people (id TEXT, revoked_at TEXT);
         CREATE TABLE installation_owners (person_id TEXT, is_default INTEGER);
         CREATE TABLE installation (singleton INTEGER, org_id TEXT);
         CREATE TABLE orgs (id TEXT, revoked_at TEXT, created_at TEXT);
         CREATE TABLE org_members (org_id TEXT, person_id TEXT, revoked_at TEXT, local_blocked_at TEXT);
         CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT);
         CREATE TABLE project_channels (project_id TEXT, chat TEXT, created_at TEXT, PRIMARY KEY (project_id, chat));
         CREATE TABLE topics (id TEXT, project_path TEXT, permission_policy TEXT, autonomy_level TEXT);
         CREATE TABLE terminal_sessions (cwd TEXT);
         CREATE TABLE app_settings (id INTEGER, quota_default_limit REAL, quota_default_unit TEXT);
         CREATE TABLE sidebar_folder_items (item_key TEXT PRIMARY KEY, folder_id TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE project_quota (project_id TEXT PRIMARY KEY, limit_24h_pct REAL, limit_none INTEGER NOT NULL DEFAULT 0, limit_unit TEXT,
            paused_at TEXT, continued_until_pct REAL, hold_until INTEGER, updated_at TEXT);
         INSERT INTO installation_owners VALUES ('boss', 1);",
    )
    .unwrap();
    World { root, env, db }
}

impl World {
    fn ask(&self, method: &str, path: &str, body: Value) -> Outcome {
        self.ask_as(None, method, path, body)
    }

    fn ask_as(&self, device: Option<&str>, method: &str, path: &str, body: Value) -> Outcome {
        let bytes = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let request = Request { method, path, query, body: &bytes, device_id: device };
        write(&self.env, &self.db, &request).expect("a projects route")
    }

    fn folder(&self, name: &str) -> String {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir.to_str().unwrap().to_owned()
    }

    /// A registered project and its id.
    fn project(&self, name: &str, path: &str) -> String {
        let made = self.ask("POST", "/api/projects", json!({ "name": name, "path": path }));
        assert_eq!(made.reply.status, 201, "{:?}", made.reply.body);
        // Made on purpose: its row is in the sidebar before anyone opens it (PROJECT-LISTED-01).
        assert_eq!(made.reply.body["listed"], true);
        made.reply.body["id"].as_str().unwrap().to_owned()
    }
}

fn git(dir: &str, args: &[&str]) {
    let ok = Command::new("git")
        // Background maintenance leaves lock files that a snapshot can catch.
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "maintenance.auto=false", "-c", "gc.auto=0"])
        .args(args)
        .current_dir(dir)
        .env("HOME", dir)
        .output()
        .unwrap()
        .status
        .success();
    assert!(ok, "git {args:?}");
}

/// Every file under `dir` with its bytes.
fn snapshot(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = Vec::new();
    let mut pending = vec![dir.to_path_buf()];
    while let Some(folder) = pending.pop() {
        for entry in std::fs::read_dir(&folder).unwrap().flatten() {
            if entry.path().is_dir() {
                pending.push(entry.path());
            } else {
                out.push((entry.path(), std::fs::read(entry.path()).unwrap()));
            }
        }
    }
    out.sort();
    out
}

fn kinds(outcome: &Outcome) -> Vec<&str> {
    outcome.frames.iter().filter_map(|f| f["type"].as_str()).collect()
}

#[test]
fn no_route_touches_the_folder_of_a_project() {
    let w = world("disk");
    let repo = w.folder("repo");
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(Path::new(&repo).join("tracked"), "one").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "first"]);
    std::fs::write(Path::new(&repo).join("tracked"), "unsaved").unwrap();
    std::fs::write(Path::new(&repo).join("untracked"), "unsaved too").unwrap();
    std::fs::write(Path::new(&repo).join("favicon.svg"), "<svg/>").unwrap();
    let before = snapshot(Path::new(&repo));
    let id = w.project("Repo", &repo);
    let one = format!("/api/projects/{id}");
    w.ask("PATCH", &one, json!({ "name": "Renamed" }));
    w.ask("PUT", &format!("{one}/session-defaults"), json!({ "effort": "high" }));
    w.ask("GET", &format!("/api/projects/icon?path={repo}"), Value::Null);
    w.ask("POST", "/api/projects/icon-versions", json!({ "paths": [repo] }));
    w.ask("POST", "/api/projects/quota-limit", json!({ "path": repo, "limit": 20 }));
    w.ask("POST", &format!("{one}/archive"), Value::Null);
    w.ask("POST", &format!("{one}/restore"), Value::Null);
    let gone = w.ask("DELETE", &one, Value::Null);
    assert_eq!(gone.reply.body, json!({ "ok": true }));
    assert_eq!(kinds(&gone), ["project:deleted"]);
    assert_eq!(gone.unwatch.as_deref(), Some(repo.as_str()));
    assert_eq!(snapshot(Path::new(&repo)), before);
}

#[test]
fn a_project_with_a_worktree_cannot_go() {
    let w = world("worktree");
    let path = w.folder("p");
    let id = w.project("P", &path);
    w.db.execute("INSERT INTO worktrees VALUES ('w', ?, ?)", [&id, &w.folder("tree")]).unwrap();
    let refused = w.ask("DELETE", &format!("/api/projects/{id}"), Value::Null);
    assert_eq!(refused.reply.status, 409);
    assert_eq!(refused.reply.body, json!({ "error": "Project has 1 worktree(s). Delete them first." }));
    assert!(refused.frames.is_empty());
    assert!(w.root.join("tree").is_dir());
}

#[test]
fn create_refuses_and_folds_a_linked_worktree_onto_its_project() {
    let w = world("create");
    let repo = w.folder("repo");
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(Path::new(&repo).join("f"), "x").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-qm", "first"]);
    let linked = w.root.join("linked").to_str().unwrap().to_owned();
    git(&repo, &["worktree", "add", "-q", "-b", "side", &linked]);
    let id = w.project("Caffè Repo!", &repo);
    let slug: String = w.db.query_row("SELECT slug FROM projects", [], |r| r.get(0)).unwrap();
    assert_eq!(slug, "caffe-repo");
    let again = w.ask("POST", "/api/projects", json!({ "name": "Other", "path": linked }));
    assert_eq!((again.reply.status, again.reply.body["id"].as_str()), (200, Some(id.as_str())));
    for (body, status) in [
        (json!({ "path": repo }), 400),
        (json!({ "name": "x", "path": "relative" }), 400),
        (json!({ "name": "x", "path": w.root.join("none") }), 400),
        (json!({ "name": "x", "path": w.folder("q"), "color": "red" }), 400),
        (json!({ "name": "x", "path": w.folder("q"), "slug": "caffe-repo" }), 409),
    ] {
        assert_eq!(w.ask("POST", "/api/projects", body.clone()).reply.status, status, "{body}");
    }
}

#[test]
fn a_paired_device_cannot_register_or_see_what_is_not_its_own() {
    let w = world("device");
    w.db.execute_batch("INSERT INTO people VALUES ('mate', NULL); INSERT INTO devices VALUES ('phone', 'mate', NULL);").unwrap();
    let secret = w.folder("home/.ssh");
    let refused = w.ask_as(Some("phone"), "POST", "/api/projects", json!({ "name": "x", "path": secret }));
    assert_eq!(refused.reply.body, json!({ "error": "path must be inside a known project" }));
    let id = w.project("Mine", &w.folder("mine"));
    for (method, tail) in [("PATCH", ""), ("DELETE", ""), ("POST", "/archive"), ("POST", "/restore"), ("PUT", "/session-defaults")] {
        let answer = w.ask_as(Some("phone"), method, &format!("/api/projects/{id}{tail}"), json!({ "name": "stolen" }));
        assert_eq!(answer.reply.status, 404, "{method} {tail}");
    }
    // The row never travels in the frames for everyone: the host cuts it by window.
    let renamed = w.ask("PATCH", &format!("/api/projects/{id}"), json!({ "name": "Still mine" }));
    assert_eq!(renamed.reply.status, 200);
    assert!(renamed.frames.is_empty());
    let (kind, row) = renamed.project.expect("a row to fan out");
    assert_eq!((kind, row["name"].as_str()), ("project:updated", Some("Still mine")));
}

#[test]
fn patch_validates_and_changes_families() {
    let w = world("patch");
    let parent = w.project("Parent", &w.folder("parent"));
    let child = w.project("Child", &w.folder("child"));
    let one = format!("/api/projects/{child}");
    let joined = w.ask("PATCH", &one, json!({ "parentId": parent }));
    assert_eq!((joined.reply.body["parentId"].as_str(), joined.reply.body["mergeMode"].as_str()), (Some(parent.as_str()), Some("accorpa")));
    let looped = w.ask("PATCH", &format!("/api/projects/{parent}"), json!({ "parentId": child }));
    assert_eq!(looped.reply.body, json!({ "error": "cannot change the family: parent_is_child" }));
    let left = w.ask("PATCH", &one, json!({ "parentId": null }));
    assert_eq!(left.reply.body["mergeMode"], "separa");
    for body in [json!({ "color": "red" }), json!({ "name": " " }), json!({ "incognito": "true" }), json!({ "orgId": "other" })] {
        assert_eq!(w.ask("PATCH", &one, body.clone()).reply.status, 400, "{body}");
    }
    assert_eq!(w.ask("PATCH", "/api/projects/nobody", json!({ "name": "x" })).reply.status, 404);
    // Deleting a parent frees its children.
    w.ask("PATCH", &one, json!({ "parentId": parent }));
    w.ask("DELETE", &format!("/api/projects/{parent}"), Value::Null);
    assert!(w.ask("PATCH", &one, json!({})).reply.body["parentId"].is_null());
}

/// Each filed directory with its folder and position, in the order of the folders.
fn filed(w: &World) -> Vec<(String, String, i64)> {
    let mut asked = w.db.prepare("SELECT item_key, folder_id, position FROM sidebar_folder_items ORDER BY folder_id, position").unwrap();
    let rows = asked.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?))).unwrap();
    rows.map(|row| row.unwrap()).map(|(key, folder, at)| (key.rsplit('/').next().unwrap().to_owned(), folder, at)).collect()
}

// @covers PROJECT-FILING-01
#[test]
fn a_parent_takes_the_folder_place_of_the_child_merged_into_it() {
    let w = world("filing");
    // The shape reported: «Oscilloscope» filed in the lab, then «Arte» made around it.
    let scope = w.folder("arte/scope");
    let child = w.project("Scope", &scope);
    w.db.execute("INSERT INTO sidebar_folder_items VALUES ('project:' || ?1, 'lab', 5)", [&scope]).unwrap();
    let parent = w.project("Arte", &w.folder("arte"));
    let join = |id: &str, parent: &str, mode: &str| w.ask("PATCH", &format!("/api/projects/{id}"), json!({ "parentId": parent, "mergeMode": mode })).reply.status;
    assert_eq!(join(&child, &parent, "accorpa"), 200);
    assert_eq!(filed(&w), [("arte".to_owned(), "lab".to_owned(), 5)]);

    // A parent the person already filed stays where it is, and so does the next child.
    let dark = w.folder("arte/dark");
    let second = w.project("Dark", &dark);
    w.db.execute("INSERT INTO sidebar_folder_items VALUES ('project:' || ?1, 'personal', 0)", [&dark]).unwrap();
    assert_eq!(join(&second, &parent, "accorpa"), 200);
    assert_eq!(filed(&w), [("arte".to_owned(), "lab".to_owned(), 5), ("dark".to_owned(), "personal".to_owned(), 0)]);

    // A child that keeps its own row keeps its own place.
    let apart = w.folder("apart");
    let third = w.project("Apart", &apart);
    w.db.execute("INSERT INTO sidebar_folder_items VALUES ('project:' || ?1, 'work', 1)", [&apart]).unwrap();
    let other = w.project("Other", &w.folder("other"));
    assert_eq!(join(&third, &other, "separa"), 200);
    assert_eq!(filed(&w).last().unwrap(), &("apart".to_owned(), "work".to_owned(), 1));
}
#[test]
fn archive_drops_the_pin_with_a_new_sequence() {
    let w = world("pin");
    let path = w.folder("p");
    let id = w.project("P", &path);
    let value = json!({ "pinnedItems": [format!("project:{path}"), "topic:1"] }).to_string();
    w.db.execute("INSERT INTO ui_state VALUES ('sidebar', ?, 2, 7, '')", [&value]).unwrap();
    let archived = w.ask("POST", &format!("/api/projects/{id}/archive"), Value::Null);
    assert_eq!(kinds(&archived), ["ui-state:updated"]);
    assert_eq!(archived.project.as_ref().map(|p| p.0), Some("project:archived"));
    assert_eq!(archived.frames[0]["server_seq"], 8);
    assert_eq!(archived.frames[0]["value"], json!({ "pinnedItems": ["topic:1"] }));
    assert_eq!(w.ask("POST", "/api/projects/nobody/restore", Value::Null).reply.status, 404);
}

#[test]
fn session_defaults_ask_for_the_providers_only_when_one_is_named() {
    let w = world("defaults");
    let id = w.project("P", &w.folder("p"));
    let path = format!("/api/projects/{id}/session-defaults");
    assert_eq!(w.ask("PUT", &path, json!({ "effort": "high" })).reply.body["project"]["effort"], "high");
    assert_eq!(w.ask("PUT", &path, json!({ "effort": 7 })).reply.body, json!({ "error": "effort must be a string or null" }));
    assert_eq!(w.ask("PUT", &path, json!({ "provider": "codex" })).reply.status, 501);
    let body = json!({ "provider": "codex" }).to_string().into_bytes();
    let request = Request { method: "PUT", path: &path, query: "", body: &body, device_id: None };
    let done = crate::session_defaults_put(&request, &w.db, &["codex".to_owned()]).unwrap();
    assert_eq!(done.reply.body["project"]["provider"], "codex");
}

#[test]
fn icon_is_served_only_for_known_folders_and_stays_inside() {
    let w = world("icon");
    let project = w.folder("p");
    std::fs::write(w.root.join("outside.svg"), "<svg>secret</svg>").unwrap();
    let stranger = w.folder("stranger");
    w.project("P", &project);
    let get = |dir: &str| w.ask("GET", &format!("/api/projects/icon?path={dir}"), Value::Null);
    assert_eq!(get(&project).reply.status, 204);
    assert_eq!(get(&stranger).reply.status, 403);
    assert_eq!(get("/no/such/folder").reply.status, 404);
    std::fs::write(Path::new(&project).join("favicon.svg"), "<svg/>").unwrap();
    let served = get(&project);
    assert_eq!(served.raw.unwrap().bytes, b"<svg/>");
    let versions = w.ask("POST", "/api/projects/icon-versions", json!({ "paths": [project, stranger, "/no/such", "rel"] }));
    let versions = versions.reply.body["versions"].as_object().unwrap().clone();
    assert_eq!(versions.len(), 2);
    assert!(versions[&project].is_string() && versions["/no/such"].is_null());
    #[cfg(unix)]
    {
        std::fs::remove_file(Path::new(&project).join("favicon.svg")).unwrap();
        std::os::unix::fs::symlink(w.root.join("outside.svg"), Path::new(&project).join("favicon.svg")).unwrap();
        assert_eq!(get(&project).reply.status, 403);
    }
}

fn quota_ask(w: &World, method: &str, path: &str, body: Value, meter: Meter) -> (Outcome, Effects) {
    let bytes = body.to_string().into_bytes();
    let request = Request { method, path, query: "", body: &bytes, device_id: None };
    pause::handle(&w.env, &w.db, &request, &meter).unwrap()
}

#[test]
fn the_brake_holds_continues_and_extends() {
    let w = world("quota");
    let pause = "/api/projects/q/quota/pause";
    let state = |w: &World| w.ask("GET", pause, Value::Null).reply.body;
    assert_eq!(state(&w), json!({ "projectId": "q", "paused": false, "reason": null, "limit": 10, "points24h": null, "measureUnit": "points" }));
    let held = w.ask("POST", "/api/projects/q/quota/hold", Value::Null);
    assert_eq!(held.reply.body, json!({ "paused": true }));
    assert_eq!(kinds(&held), ["project:quota"]);
    assert_eq!(state(&w)["reason"], "hold-until-tomorrow");
    let (on, effects) = quota_ask(&w, "POST", "/api/projects/q/quota/continue", Value::Null, Meter::NotWired);
    assert_eq!((on.reply.body, effects.resumed.as_deref()), (json!({ "paused": false }), Some("q")));
    assert_eq!(state(&w)["paused"], false);
    let points = |p: f64| Meter::Read(Some(json!({ "projects": [{ "projectId": "q", "brakePoints24h": p }] })));
    // The "Continua" ceiling (10) does not cover 45 points.
    let (over, _) = quota_ask(&w, "POST", "/api/projects/q/quota/extend", json!({ "pct": 30 }), points(45.0));
    assert_eq!(over.reply.body, json!({ "paused": true, "limit": 30, "unit": "pct", "value": 30, "chosen": true }));
    let (raised, effects) = quota_ask(&w, "POST", "/api/projects/q/quota/extend", json!({ "pct": 50 }), points(45.0));
    assert_eq!((raised.reply.body["paused"].clone(), effects.resumed.as_deref()), (json!(false), Some("q")));
    assert_eq!(w.ask("POST", "/api/projects/q/quota/extend", json!({ "pct": 101 })).reply.status, 400);
}

#[test]
fn points_nobody_counts_are_refused_not_invented() {
    let w = world("unwired");
    std::fs::create_dir_all(w.env.home.join(".topics/usage-history")).unwrap();
    std::fs::write(w.env.home.join(".topics/usage-history/history.jsonl"), "").unwrap();
    if std::env::var_os("TOPICS_USAGE_HISTORY_DIR").is_some() {
        return;
    }
    for (method, tail) in [("GET", "pause"), ("POST", "continue"), ("POST", "extend")] {
        let answer = w.ask(method, &format!("/api/projects/q/quota/{tail}"), Value::Null);
        assert_eq!(answer.reply.body, json!({ "error": "not wired: metering::SharedProjectQuota" }), "{tail}");
    }
    let rows: i64 = w.db.query_row("SELECT COUNT(*) FROM project_quota", [], |r| r.get(0)).unwrap();
    assert_eq!(rows, 0);
}

#[test]
fn quota_limit_choices() {
    let w = world("limit");
    let path = w.folder("p");
    let set = |body: Value| w.ask("POST", "/api/projects/quota-limit", body);
    assert_eq!(set(json!({ "path": path, "limit": 20, "unit": "points" })).reply.body["limit"], 20);
    let cleared = set(json!({ "path": path, "limit": null }));
    assert_eq!(cleared.reply.body, json!({ "limit": null, "unit": "pct", "value": null, "chosen": true }));
    assert_eq!(set(json!({ "path": path, "limit": 7 })).reply.body, json!({ "error": "limit must be one of , 5, 10, 20, 30, 40, 50, 75, 100" }));
    assert_eq!(set(json!({ "limit": 20 })).reply.body, json!({ "error": "path required" }));
    assert_eq!(set(json!({ "path": path, "limit": 20, "unit": "x" })).reply.status, 400);
}

#[test]
fn a_patch_takes_a_list_of_channels_and_refuses_the_single_one() {
    let w = world("channels");
    let id = w.project("Repo", &w.folder("repo"));
    let one = format!("/api/projects/{id}");
    let old = w.ask("PATCH", &one, json!({ "channelChat": null }));
    assert_eq!(old.reply.status, 409);
    for bad in [json!(null), json!("a"), json!(["ok", "no space"]), json!([1])] {
        assert_eq!(w.ask("PATCH", &one, json!({ "channelChats": bad })).reply.status, 400);
    }
    let set = w.ask("PATCH", &one, json!({ "channelChats": ["-100", "a@b.c", "-100"] }));
    assert_eq!(set.reply.body["channelChats"], json!(["-100", "a@b.c"]), "{:?}", set.reply.body);
    let renamed = w.ask("PATCH", &one, json!({ "name": "Other" }));
    assert_eq!(renamed.reply.body["channelChats"], json!(["-100", "a@b.c"]));
    assert_eq!(w.ask("PATCH", &one, json!({ "channelChats": [] })).reply.body["channelChats"], json!([]));
}

#[test]
fn what_loosens_a_chat_needs_the_person() {
    let w = world("policy");
    let path = w.folder("repo");
    let id = w.project("Repo", &path);
    let one = format!("/api/projects/{id}");
    let by_person = |method: &str, at: &str, body: Value| {
        let bytes = body.to_string().into_bytes();
        let request = Request { method, path: at, query: "", body: &bytes, device_id: None };
        crate::write_gated(&w.env, &w.db, &request, &|_| false, &|_| None).expect("a projects route")
    };
    let body = json!({ "permissionPolicy": "ask", "permissionRules": "  never deploy  " });
    let refused = w.ask("PATCH", &one, body.clone());
    assert_eq!((refused.reply.status, &refused.reply.body["code"]), (403, &json!("person_only")));
    let set = by_person("PATCH", &one, body);
    assert_eq!((&set.reply.body["permissionPolicy"], &set.reply.body["permissionRules"]), (&json!("ask"), &json!("never deploy")));
    assert_eq!(by_person("PATCH", &one, json!({ "permissionPolicy": "loose" })).reply.status, 400);
    assert_eq!(by_person("PATCH", &one, json!({ "permissionRules": "x".repeat(2001) })).reply.status, 400);

    // A chat of this project: dropping the project would lift it from ask to review.
    w.db.execute("INSERT INTO topics (id, project_path) VALUES ('t', ?)", [&path]).unwrap();
    for (method, at) in [("DELETE", one.clone()), ("POST", format!("{one}/archive"))] {
        assert_eq!(w.ask(method, &at, Value::Null).reply.status, 403, "{method} {at}");
    }
    assert_eq!(by_person("POST", &format!("{one}/archive"), Value::Null).reply.status, 200);
    // Restoring tightens, so it is free.
    assert_eq!(w.ask("POST", &format!("{one}/restore"), Value::Null).reply.status, 200);
}
