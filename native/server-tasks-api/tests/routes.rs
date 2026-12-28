//! The crate alone, over fake neighbours: what it claims is what it answers,
//! nothing from outside can panic it, and the git helpers other voices import.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::Db;
use topics_server_tasks_api::{
    error_status, is_server_repo, match_guest_task_action, own_changes_between, own_commit_files, own_commits_since, reap_attempt_workspace, Answer, Forward,
    GuestAction, Identity, PortError, Request, TasksApi, NAMES, ROUTES,
};

type Calls = Arc<Mutex<Vec<String>>>;

/// Every door wired, every neighbour answering `answer`.
fn api(answer: Value, calls: Calls) -> TasksApi {
    let call = move |name: &str, args: Vec<Value>| -> Answer {
        calls.lock().unwrap().push(name.to_string());
        Ok(match name {
            "constants" => json!({ "TASK_STATUSES": ["backlog", "todo"], "AUTO_PROJECT_ID": "_auto", "UNASSIGNED_PROJECT_ID": "_none", "STOP_CAUSE_HEADER": "x-stop" }),
            "host_has" => json!(true),
            // The one neighbour that names the route itself.
            "resolve_board_path" => args[0].clone(),
            _ => answer.clone(),
        })
    };
    TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }))
}

/// Every claimed route with `{x}` filled in.
fn claimed() -> impl Iterator<Item = (&'static str, String)> {
    ROUTES.iter().map(|(method, pattern)| {
        let path = pattern.split('/').map(|s| if s == "{op}" { "read" } else if s.starts_with('{') { "x" } else { s }).collect::<Vec<_>>().join("/");
        (*method, path)
    })
}

#[test]
fn every_claimed_route_is_answered_whatever_the_neighbours_say_and_whatever_is_sent() {
    let bodies: [&[u8]; 6] = [b"", b"{", b"[1]", b"\"s\"", br#"{"text":1,"content":[],"labels":"x","media":{},"decision":"approve","board_id":{},"name":7,"reason":"r","maxAgents":1,"body":null}"#, &[0xff, 0xfe]];
    let answers = [Value::Null, json!(true), json!("x"), json!([1]), json!({ "task": { "id": 1, "status": "review" }, "comments": 3 })];
    for answer in &answers {
        let api = api(answer.clone(), Calls::default());
        for (method, path) in claimed() {
            for body in bodies {
                let request = Request { method: method.into(), path: path.clone(), body: body.to_vec(), ..Request::default() };
                // `/api/tasks/*` is the guests' only; an owner is Bun's next router.
                let identity = path.starts_with("/api/tasks/").then(|| Identity { role: "guest".into(), device_id: Some("d".into()) });
                let outcome = api.handle(&Request { identity, ..request });
                // `GET /api/mail-waits...` is answered by the screen routes' port, which may say "not mine".
                if !path.starts_with("/api/mail-waits") {
                    let outcome = outcome.unwrap_or_else(|| panic!("{method} {path} is claimed and not answered"));
                    assert!((200..600).contains(&outcome.reply.status), "{method} {path}");
                    outcome.after.into_iter().for_each(|job| job());
                }
            }
        }
    }
}

#[test]
fn a_path_of_somebody_else_is_left_alone_and_a_broken_one_is_refused() {
    let calls = Calls::default();
    let api = api(Value::Null, calls.clone());
    let get = |path: &str| api.handle(&Request { method: "GET".into(), path: path.into(), ..Request::default() });
    for path in ["/api/topics", "/api/files", "/api/tasks/x", "/api/sessions/x/messages"] {
        assert!(get(path).is_none(), "{path}");
    }
    assert_eq!(get("/api/all-boards/tasks/by-topic/%zz").unwrap().reply.status, 500);
}

#[test]
fn a_failing_neighbour_reads_as_bun_reads_its_errors() {
    let failing = |error: PortError| {
        let call = move |name: &str, _: Vec<Value>| -> Answer {
            match name {
                "svc_task_id_of_topic" => Err(error.clone()),
                "constants" => Ok(json!({ "TASK_STATUSES": ["backlog", "todo"] })),
                _ => Ok(Value::Null),
            }
        };
        let api = TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }));
        let request = Request { method: "GET".into(), path: "/api/all-boards/tasks/by-topic/x".into(), ..Request::default() };
        let reply = api.handle(&request).unwrap().reply;
        (reply.status, String::from_utf8(reply.body).unwrap())
    };
    let service = |code: &str| PortError { name: "TaskServiceError".into(), message: "no".into(), code: Some(code.into()), status: None };
    assert_eq!(failing(service("label_forbidden")), (403, r#"{"error":"no","code":"label_forbidden"}"#.into()));
    assert_eq!(failing(service("open_subtasks")).0, 409);
    assert_eq!(failing(service("something_new")).0, error_status("something_new"));
    assert_eq!(failing(PortError::new("disk full")), (500, r#"{"error":"disk full"}"#.into()));
    let (status, body) = failing(PortError::new("CHECK constraint failed: priority BETWEEN 0 AND 4"));
    assert_eq!((status, body.contains("invalid_input")), (400, true));
}

#[test]
fn every_neighbour_has_its_own_name() {
    let mut names = NAMES.to_vec();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), NAMES.len());
}

#[test]
fn a_guest_gets_only_the_four_gestures() {
    let at = |method: &str, path: &str| match_guest_task_action(path, "a%20b", method);
    assert_eq!(at("GET", "/api/tasks/a%20b"), GuestAction::Read);
    assert_eq!(at("POST", "/api/tasks/a%20b/comments"), GuestAction::Comment);
    assert_eq!(at("POST", "/api/tasks/a%20b/run"), GuestAction::Run);
    assert_eq!(at("PATCH", "/api/tasks/a%20b"), GuestAction::Edit);
    for (method, path) in [("GET", "/api/tasks/a%20b/comments"), ("DELETE", "/api/tasks/a%20b"), ("POST", "/api/tasks/a%20b/stop"), ("GET", "/api/tasks/other")] {
        assert_eq!(at(method, path), GuestAction::Unsupported, "{method} {path}");
    }
}

#[test]
fn the_server_repository_is_known_by_its_real_path() {
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    assert!(is_server_repo(here, &here.join("src").join("..")));
    assert!(!is_server_repo(here, &here.join("src")));
    assert!(!is_server_repo(here, Path::new("/no/such/folder")));
}

struct Repo(PathBuf);

impl Repo {
    fn git(&self, args: &[&str]) -> String {
        let run = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(&self.0)
            .output()
            .unwrap();
        assert!(run.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&run.stderr));
        String::from_utf8_lossy(&run.stdout).trim().to_string()
    }

    fn commit(&self, file: &str, content: &str) {
        std::fs::write(self.0.join(file), content).unwrap();
        self.git(&["add", file]);
        self.git(&["commit", "-m", content]);
    }
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The ports the git helpers use, over the real git.
fn git_ports() -> Forward<impl Fn(&str, Vec<Value>) -> Answer> {
    let call = |name: &str, args: Vec<Value>| -> Answer {
        match name {
            "constants" => Ok(json!({ "SPAWN_TIMEOUT": { "write": 30000 } })),
            "run_git" => {
                let argv: Vec<&str> = args[1].as_array().unwrap().iter().filter_map(Value::as_str).collect();
                let run = Command::new("git").args(argv).current_dir(args[0].as_str().unwrap()).output().map_err(|e| PortError::new(e.to_string()))?;
                Ok(json!({ "code": run.status.code(), "stdout": String::from_utf8_lossy(&run.stdout), "stderr": String::from_utf8_lossy(&run.stderr) }))
            }
            "list_own_commits" => Ok(Value::Null),
            other => Err(PortError::new(format!("unexpected {other}"))),
        }
    };
    Forward { call, db: Db::new(None, []) }
}

/// The case of `tasks-git.own-commits.test.ts`: main merged in is not an own commit.
#[test]
fn own_commits_and_own_changes_leave_out_what_main_brought_in() {
    let repo = Repo(std::env::temp_dir().join(format!("tasks-api-git-{}", std::process::id())));
    std::fs::create_dir_all(&repo.0).unwrap();
    repo.git(&["init", "-b", "main"]);
    repo.commit("shared.ts", "base");
    repo.git(&["checkout", "-b", "card"]);
    let first = repo.git(&["rev-parse", "HEAD"]);
    repo.git(&["checkout", "main"]);
    repo.commit("shared.ts", "main moves the shared file");
    repo.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    repo.git(&["checkout", "card"]);
    repo.git(&["merge", "main", "--no-edit"]);
    let ports = git_ports();
    let cwd = repo.0.to_str().unwrap();
    assert_eq!(own_commits_since(&ports, cwd, &first).unwrap(), Some(vec![]));
    let merged = repo.git(&["rev-parse", "HEAD"]);
    repo.commit("own.ts", "own fix");
    let got = own_commits_since(&ports, cwd, &first).unwrap().unwrap();
    assert_eq!(got.iter().map(|c| c.files.clone()).collect::<Vec<_>>(), vec![vec!["own.ts".to_string()]]);
    let second = repo.git(&["rev-parse", "HEAD"]);
    assert_eq!(own_changes_between(&ports, cwd, &merged, &second).unwrap(), Some(vec!["own.ts".to_string()]));
    assert_eq!(own_changes_between(&ports, cwd, "nothing", &second).unwrap(), None);
    assert_eq!(own_commits_since(&ports, cwd, "nothing").unwrap(), None);
    // git that cannot say: `None`, never an empty list.
    assert_eq!(own_commit_files(&ports, cwd, "main").unwrap(), None);
}

#[test]
fn a_move_names_a_real_board_or_changes_nothing() {
    let moved: Calls = Calls::default();
    let seen = moved.clone();
    let call = move |name: &str, args: Vec<Value>| -> Answer {
        Ok(match name {
            "constants" => json!({ "TASK_STATUSES": ["backlog", "todo"], "AUTO_PROJECT_ID": "_auto", "UNASSIGNED_PROJECT_ID": "_none" }),
            "host_has" => json!(false),
            "list_project_dirs" => json!(["/w/Alpha", "/w/beta", "/other/beta"]),
            "workspace_dir" => json!(""),
            "project_id_for_path" => json!(format!("id:{}", args[0].as_str().unwrap_or(""))),
            "svc_move_to_project" => {
                seen.lock().unwrap().push(args[0]["toProjectId"].as_str().unwrap_or("").to_string());
                json!({ "id": "c", "projectId": "p", "status": "backlog" })
            }
            _ => Value::Null,
        })
    };
    let api = TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }));
    let send = |to: &str| {
        let body = json!({ "toProjectId": to }).to_string().into_bytes();
        let request = Request { method: "POST".into(), path: "/api/boards/p/tasks/c/move".into(), body, ..Request::default() };
        let reply = api.handle(&request).unwrap().reply;
        (reply.status, String::from_utf8(reply.body).unwrap())
    };
    assert_eq!(send(" alpha ").0, 200);
    let (status, body) = send("beta");
    assert_eq!(status, 400);
    assert!(body.contains("names more than one project. Use one of: id:/other/beta, id:/w/beta, _auto, _none"), "{body}");
    assert!(send("gamma").1.contains("does not match any project"));
    assert_eq!(send("_none").0, 200);
    assert_eq!(*moved.lock().unwrap(), ["id:/w/Alpha", "_none"]);
}

/// `tests/unit/reconciler-route.test.ts`: `on` is a person's gesture, and what is
/// refused writes nothing.
#[test]
fn the_reconciler_is_switched_on_by_a_person_only() {
    for (person, on) in [(false, 403), (true, 200)] {
        let calls = Calls::default();
        let seen = calls.clone();
        let call = move |name: &str, _: Vec<Value>| -> Answer {
            seen.lock().unwrap().push(name.to_string());
            Ok(if name == "is_verified_person" { json!(person) } else { json!({ "mode": "shadow" }) })
        };
        let api = TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }));
        let send = |method: &str, body: &str| {
            let request = Request { method: method.into(), path: "/api/boards/p/reconciler".into(), body: body.as_bytes().to_vec(), ..Request::default() };
            api.handle(&request).unwrap().reply.status
        };
        let written = || calls.lock().unwrap().iter().filter(|c| *c == "reconciler_set_mode").count();
        assert_eq!(send("GET", ""), 200);
        for body in [r#"{"mode":"yes"}"#, "{}", "{", ""] {
            assert_eq!(send("PUT", body), 400, "{body}");
        }
        assert_eq!((send("PUT", r#"{"mode":"on"}"#), written()), (on, usize::from(person)));
        for mode in ["shadow", "off"] {
            assert_eq!(send("PUT", &format!(r#"{{"mode":"{mode}"}}"#)), 200);
        }
        assert_eq!(written(), 2 + usize::from(person));
    }
}

#[test]
fn a_discarded_attempt_stops_what_its_chat_left_running() {
    let stopped = Calls::default();
    let seen = stopped.clone();
    let call = move |name: &str, args: Vec<Value>| -> Answer {
        if name == "stop_session_processes" {
            seen.lock().unwrap().push(args[0].as_str().unwrap_or_default().to_string());
        }
        Ok(match name {
            "topic_by_id" => json!({ "id": "t1", "sessionKey": "topic:t1", "archived": false }),
            _ => Value::Null,
        })
    };
    reap_attempt_workspace(&Forward { call, db: Db::new(None, []) }, &json!({ "topicId": "t1" }));
    assert_eq!(*stopped.lock().unwrap(), ["topic:t1"]);
}

/// The switches of a board and of the machine are told to every window.
#[test]
fn a_change_of_the_board_switches_is_told_to_the_windows() {
    let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
    let told = frames.clone();
    let call = move |name: &str, args: Vec<Value>| -> Answer {
        if name == "broadcast" {
            told.lock().unwrap().push(args[0].clone());
        }
        Ok(match name {
            "is_verified_person" | "host_has" => json!(true),
            "svc_set_global_auto_dispatch" => args[0].clone(),
            "svc_update_board_settings" => json!({ "autoDispatch": true }),
            "has_dispatch_default_patch" => json!(false),
            _ => json!({}),
        })
    };
    let api = TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }));
    let patch = |path: &str, body: &str| {
        frames.lock().unwrap().clear();
        let request = Request { method: "PATCH".into(), path: path.into(), body: body.as_bytes().to_vec(), ..Request::default() };
        let status = api.handle(&request).unwrap().reply.status;
        assert_eq!(status, 200, "{path}");
        frames.lock().unwrap().clone()
    };
    let global = patch("/api/all-boards/settings", r#"{"autoDispatch":true,"maxAgents":3}"#);
    assert_eq!((global[0]["type"].as_str(), global[0]["autoDispatch"].as_bool()), (Some("board:dispatch"), Some(true)));
    assert_eq!(global[1]["type"], "board:global-cap");
    let board = patch("/api/boards/p/settings", r#"{"autoDispatch":true}"#);
    assert_eq!((board[0]["type"].as_str(), board[0]["projectId"].as_str()), (Some("board:settings"), Some("p")));
}
