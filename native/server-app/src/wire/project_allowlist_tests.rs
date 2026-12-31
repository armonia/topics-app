//! Who may add a folder to the known projects, through every route that writes
//! one of their sources. What is measured is the consequence: after a refused
//! call the file of the folder is asked to the file routes, on the sources as
//! the call left them.
//!
//! @covers PROJECT-11

use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use serde_json::{json, Value};
use topics_server_core::{Caller, Role};
use topics_server_files as files;
use topics_server_files::host::{recorded_paths, ServerHost};
use tower::ServiceExt;

use crate::App;

const REFUSED: &str = "path must be inside a known project";
const TERMINAL: &str = "/api/terminal/sessions";

/// A home with a registered project in `work/known`, a folder of keys, and a
/// chat `t` with no project.
struct Bench {
    app: Arc<App>,
    home: PathBuf,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

async fn bench(name: &str) -> Bench {
    let app = crate::wire::nodes::test_app(&format!("allowlist-{name}"));
    let home = std::fs::canonicalize(&app.ctx.home).expect("home");
    for (folder, file) in [("work/known/src", "a.txt"), ("work/known-old", "a.txt"), ("work/other", "a.txt"), (".ssh", "id_test")] {
        std::fs::create_dir_all(home.join(folder)).expect("folder");
        std::fs::write(home.join(folder).join(file), "text").expect("file");
    }
    symlink(home.join(".ssh"), home.join("work/known/out")).expect("link");
    let known = home.join("work/known").to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', ?1, 'x', 'x')", [&known])?;
            db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'x', 'x')", [])
        })
        .await
        .expect("rows");
    Bench { app, home }
}

impl Bench {
    fn at(&self, path: &str) -> String {
        format!("{}/{path}", self.home.display())
    }

    /// `device`: from a paired phone; otherwise from this computer.
    async fn send(&self, device: bool, method: &str, uri: &str, body: &Value) -> (u16, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json")
            .header("x-topics-action-origin", "interface")
            .body(Body::from(body.to_string()))
            .expect("request");
        let address: [u8; 4] = if device { [192, 168, 1, 7] } else { [127, 0, 0, 1] };
        request.extensions_mut().insert(Caller {
            role: Some(Role::Owner),
            device: device.then(|| "phone".to_string()),
            address: address.into(),
            via_tunnel: false,
            ..Caller::unknown()
        });
        let answer = self.app.router().with_state(self.app.ctx.clone()).oneshot(request).await.expect("an answer");
        let status = answer.status().as_u16();
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await.expect("body");
        (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned())))
    }

    /// What the file routes answer now, on a list read again from the database.
    fn file_route(&self, method: &str, path: &str, query: Vec<(String, String)>, body: Value) -> u16 {
        let db = self.app.ctx.db.clone();
        let recorded = move || db.read_blocking(recorded_paths).expect("the sources");
        let host = ServerHost::new(self.home.join("state"), self.home.join("app-data"), self.home.join("topics-home"), self.home.clone(), recorded);
        let request = files::Request { method: method.into(), path: path.into(), query, headers: Vec::new(), body: files::Body::Bytes(body.to_string().into_bytes()) };
        files::handle(&host, &request).expect("a file route").status
    }

    fn content(&self, path: &str) -> u16 {
        self.file_route("GET", "/api/files/content", vec![("path".into(), self.at(path))], Value::Null)
    }
}

/// Every request that writes one of the sources, naming `path`.
fn writers(path: &str) -> Vec<(&'static str, &'static str, Value)> {
    let pane = json!({ "nodes": [format!("project:{path}")] });
    vec![
        ("POST", "/api/projects", json!({ "name": "Named", "path": path })),
        ("POST", "/api/topics", json!({ "name": "named", "projectPath": path })),
        ("PATCH", "/api/topics/t", json!({ "projectPath": path })),
        ("POST", "/api/topics/t/move", json!({ "projectPath": path })),
        ("PUT", "/api/ui-state/proof-nodes", pane.clone()),
        ("POST", "/api/ui-state/proof-nodes", pane.clone()),
        ("PUT", "/api/ui-state", json!({ "proof-nodes": pane })),
        // The command is refused right after the folder (401), so no shell is ever started here.
        ("POST", TERMINAL, json!({ "cwd": path, "command": "true" })),
    ]
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paired_device_names_no_folder_outside_the_known_projects() {
    let b = bench("device").await;
    assert_eq!((b.content("work/known/src/a.txt"), b.content(".ssh/id_test")), (200, 400), "before anybody asks");
    for (folder, file) in [
        (".ssh", ".ssh/id_test"),
        ("work/known/../../.ssh", ".ssh/id_test"),
        ("work/known/out", ".ssh/id_test"),
        // It only shares the first letters of its name with the project.
        ("work/known-old", "work/known-old/a.txt"),
    ] {
        for (method, uri, body) in writers(&b.at(folder)) {
            let (status, said) = b.send(true, method, uri, &body).await;
            assert_eq!((status, said["error"].as_str()), (400, Some(REFUSED)), "{method} {uri} {folder}: {said}");
            assert_eq!(b.content(file), 400, "{method} {uri} {folder}: the file is readable");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paired_device_names_a_folder_inside_a_known_project() {
    let b = bench("inside").await;
    let inside = b.at("work/known/src");
    for (method, uri, body) in writers(&inside) {
        let (status, said) = b.send(true, method, uri, &body).await;
        let passed = if uri == TERMINAL { status == 401 } else { (200..300).contains(&status) };
        assert!(passed, "{method} {uri}: {status} {said}");
    }
    // A folder that is gone adds no root: an old picture of the interface still syncs.
    let gone = json!({ "nodes": [format!("project:{}", b.at("gone"))] });
    assert_eq!(b.send(true, "PUT", "/api/ui-state/proof-nodes", &gone).await.0, 200);
}

#[tokio::test(flavor = "multi_thread")]
async fn from_this_computer_the_same_requests_pass() {
    for (name, wanted) in [("projects", "/api/projects"), ("topics", "/api/topics"), ("patch", "/api/topics/t"), ("ui", "/api/ui-state/proof-nodes"), ("bulk", "/api/ui-state")] {
        let b = bench(&format!("here-{name}")).await;
        let (method, uri, body) = writers(&b.at("work/other")).into_iter().find(|(_, uri, _)| *uri == wanted).expect("a writer");
        let (status, said) = b.send(false, method, uri, &body).await;
        assert!((200..300).contains(&status), "{method} {uri}: {status} {said}");
        assert_eq!(b.content("work/other/a.txt"), 200, "{method} {uri}: named, and still closed");
    }
    let b = bench("here-terminal").await;
    let (method, uri, body) = writers(&b.at("work/other")).pop().expect("the terminal");
    assert_eq!((uri, b.send(false, method, uri, &body).await.0), (TERMINAL, 401), "the folder passes, the command does not");
}

/// The path is compared as written while a piece of it is missing, so the `..`
/// after that piece is never folded. The device then makes the missing folder
/// inside the project, and the stored path leads to the keys.
#[ignore = "defect: a chat's projectPath with `..` behind a missing folder passes the check (client_project_path_refused in wire/chat_api/topics/ports.rs)"]
#[tokio::test(flavor = "multi_thread")]
async fn a_climb_hidden_behind_a_missing_folder_is_refused() {
    let b = bench("climb").await;
    let climb = json!({ "name": "named", "projectPath": b.at("work/known/later/../../../.ssh") });
    let (status, said) = b.send(true, "POST", "/api/topics", &climb).await;
    let made = b.file_route("POST", "/api/files/create", Vec::new(), json!({ "path": b.at("work/known/later"), "type": "dir" }));
    assert_eq!(made, 200, "a device makes folders inside a known project");
    assert_eq!((status, b.content(".ssh/id_test")), (400, 400), "{said}");
}

/// Two more routes write the project of a chat or the pane of a terminal.
#[ignore = "defect: `/project open` takes any folder from a paired device (sessions/commands.rs, resolve_project_ref with trust_raw_paths)"]
#[tokio::test(flavor = "multi_thread")]
async fn the_project_command_of_a_chat_takes_no_folder_outside_from_a_device() {
    let b = bench("command").await;
    let open = json!({ "command": "project", "sessionKey": "topic:t", "args": { "sub": "open", "value": b.at(".ssh") } });
    let (status, said) = b.send(true, "POST", "/api/command", &open).await;
    assert_eq!(b.content(".ssh/id_test"), 400, "{status} {said}");
}

/// The four sources share one permission: a folder known through a chat, and the
/// home that the boundary drops anyway, pass on the interface state.
#[ignore = "defect: a chat's projectPath is checked against the registered projects only, and the home is refused (client_project_path_refused in wire/chat_api/topics/ports.rs)"]
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_known_through_a_chat_is_accepted_by_every_source() {
    let b = bench("same").await;
    let other = b.at("work/other");
    b.app.ctx.db.write(move |db| db.execute("UPDATE topics SET project_path = ?1 WHERE id = 't'", [&other])).await.expect("row");
    for path in [b.at("work/other"), b.home.to_string_lossy().into_owned()] {
        for (method, uri, body) in writers(&path).into_iter().filter(|(_, uri, _)| matches!(*uri, "/api/topics" | "/api/ui-state")) {
            let (status, said) = b.send(true, method, uri, &body).await;
            assert!((200..300).contains(&status), "{method} {uri} {path}: {status} {said}");
        }
    }
}

/// The script is one that does not exist, so nothing is ever started here.
#[ignore = "defect: `/api/scripts/run` looks into the folder a paired device names without asking the boundary (run_script in wire/fleet/processes/routes.rs)"]
#[tokio::test(flavor = "multi_thread")]
async fn a_script_is_not_looked_for_outside_the_known_projects() {
    let b = bench("script").await;
    let run = json!({ "projectPath": b.at(".ssh"), "scriptName": "no-such-script" });
    let (status, said) = b.send(true, "POST", "/api/scripts/run", &run).await;
    assert!((400..500).contains(&status), "{status} {said}");
}
