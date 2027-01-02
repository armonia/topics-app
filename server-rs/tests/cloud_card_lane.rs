//! KANBAN-76: a card on the «Cloud Claude» machine goes from todo to review
//! through the real server, and the branch the session pushed ends up in this
//! checkout. The far end is a fake of the sessions API served by the test; no
//! browser is involved, the picker and the «su Cloud Claude» chip stay in
//! `tests/e2e/board-cloud-card.spec.ts`.
//!
//! @covers KANBAN-76
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

mod support;
use support::{Server, WAIT};

const CARD_TEXT: &str = "Add the CIAO.md file with a greeting";
const SUMMARY: &str = "Added CIAO.md with the greeting, checked with cat.";
const SESSION: &str = "session_e2e1";

#[derive(Default)]
struct Cloud {
    /// The bodies of the sessions opened.
    opened: Vec<Value>,
    events: Vec<Value>,
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.email=cloud@e2e.test", "-c", "user.name=Claude"])
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn event(cloud: &mut Cloud, mut body: Value) {
    body["uuid"] = format!("{SESSION}-e{}", cloud.events.len() + 1).into();
    cloud.events.push(body);
}

/// The "VM": clones the bare origin, writes its file on the branch it was asked
/// for, pushes it back like the VM does with GitHub, and ends.
fn work(cloud: &Mutex<Cloud>, root: &Path, origin: &Path, branch: &str) {
    std::thread::sleep(Duration::from_millis(1500));
    let dir = root.join("vm");
    git(root, &["clone", "-q", origin.to_str().unwrap(), dir.to_str().unwrap()]);
    git(&dir, &["switch", "-q", "-c", branch]);
    std::fs::write(dir.join("CIAO.md"), "hello from the cloud\n").unwrap();
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "-q", "-m", "Work of the cloud session"]);
    git(&dir, &["push", "-q", "origin", branch]);
    let mut cloud = cloud.lock().unwrap();
    event(&mut cloud, json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": SUMMARY }] } }));
    event(&mut cloud, json!({ "type": "result", "subtype": "success", "result": SUMMARY }));
}

fn answer(mut stream: TcpStream, cloud: &Arc<Mutex<Cloud>>, root: &Path, origin: &Path) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut first = String::new();
    if reader.read_line(&mut first).ok()? == 0 {
        return None;
    }
    let mut length = 0;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).ok()? == 0 {
            return None;
        }
        if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().ok()?;
        }
        if header.trim().is_empty() {
            break;
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    let mut line = first.split_whitespace();
    let (method, target) = (line.next()?, line.next()?);
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let session = format!("/v1/sessions/{SESSION}");
    let mut status = "200 OK";
    let reply = if path == "/v1/environment_providers" {
        json!({ "environments": [{ "environment_id": "env_e2e", "kind": "anthropic_cloud", "state": "active" }] })
    } else if method == "POST" && path == "/v1/sessions" {
        let asked: Value = serde_json::from_slice(&body).ok()?;
        let branch = asked["session_context"]["outcomes"][0]["git_info"]["branches"][0].as_str()?.to_string();
        {
            let mut cloud = cloud.lock().unwrap();
            cloud.opened.push(asked);
            event(&mut cloud, json!({ "type": "system", "subtype": "init" }));
        }
        let (cloud, root, origin) = (cloud.clone(), root.to_path_buf(), origin.to_path_buf());
        std::thread::spawn(move || work(&cloud, &root, &origin, &branch));
        json!({ "id": SESSION })
    } else if path == session {
        json!({ "id": SESSION, "session_status": "running" })
    } else if path == format!("{session}/events") && method == "POST" {
        json!({})
    } else if path == format!("{session}/events") {
        let after = query.split('&').find_map(|pair| pair.strip_prefix("after_id="));
        let events = cloud.lock().unwrap().events.clone();
        let from = after.and_then(|id| events.iter().position(|e| e["uuid"] == id)).map_or(0, |at| at + 1);
        let data = events[from..].to_vec();
        let last = data.last().map(|e| e["uuid"].clone());
        let mut page = json!({ "data": data, "has_more": false });
        if let Some(last) = last {
            page["last_id"] = last;
        }
        page
    } else {
        status = "404 Not Found";
        json!({ "error": "unknown session" })
    };
    let reply = reply.to_string();
    write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).ok()
}

/// The fake sessions API, its base URL and what it was asked.
fn cloud(root: PathBuf, origin: PathBuf) -> (String, Arc<Mutex<Cloud>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new(Cloud::default()));
    let shared = state.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (cloud, root, origin) = (shared.clone(), root.clone(), origin.clone());
            std::thread::spawn(move || answer(stream, &cloud, &root, &origin));
        }
    });
    (base, state)
}

#[test]
fn a_card_on_cloud_claude_runs_in_a_cloud_session_and_comes_back_to_review_with_its_branch() {
    let mut server = Server::new("cloudcard", false);
    let root = server.root.clone();
    let origin = root.join("origin.git");
    let checkout = root.join("projects/cloud-card");
    std::fs::create_dir_all(root.join("projects")).unwrap();
    git(&root, &["init", "--bare", "-q", "-b", "main", origin.to_str().unwrap()]);
    git(&root, &["clone", "-q", origin.to_str().unwrap(), checkout.to_str().unwrap()]);
    std::fs::write(checkout.join("package.json"), json!({ "name": "cloud-card" }).to_string()).unwrap();
    git(&checkout, &["add", "."]);
    git(&checkout, &["commit", "-q", "-m", "base"]);
    git(&checkout, &["push", "-q", "origin", "main"]);

    let (base, asked) = cloud(root.clone(), origin.clone());
    server.env.push(("ANTHROPIC_BASE_URL".into(), String::new()));
    server.start();
    let machine = server.api("POST", "/api/test/claude-cloud", json!({ "apiBase": base }))["machine"]["id"].clone();
    // What the «where it runs» picker lists.
    let machines = server.api("GET", "/api/machines", Value::Null);
    let listed = machines["machines"].as_array().unwrap().iter().find(|m| m["id"] == machine);
    assert_eq!(listed.map(|m| &m["name"]), Some(&json!("Cloud Claude")), "{machines}");

    let project = server.api("POST", "/api/projects", json!({ "name": "cloud-card", "path": checkout }))["id"].as_str().unwrap().to_string();
    let tasks = format!("/api/boards/{project}/tasks");
    let id = server.api("POST", &tasks, json!({ "text": CARD_TEXT, "status": "backlog" }))["id"].as_str().unwrap().to_string();
    server.api("PATCH", &format!("{tasks}/{id}"), json!({ "machineId": machine }));
    let read = || server.api("GET", &format!("{tasks}/{id}"), Value::Null);
    assert_eq!(read()["task"]["machineId"], machine);

    server.api("PATCH", &format!("/api/boards/{project}/settings"), json!({ "autoDispatch": true, "dispatchUseWorktree": false }));
    server.api("PATCH", &format!("{tasks}/{id}"), json!({ "status": "todo" }));

    let until = |what: &str, done: &dyn Fn(&Value) -> bool| {
        let deadline = Instant::now() + WAIT;
        loop {
            let card = read();
            if done(&card) {
                return card;
            }
            assert!(Instant::now() < deadline, "{what}: {}\n{}", card["task"], server.log());
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    until("the dispatcher opened no cloud session", &|_| !asked.lock().unwrap().opened.is_empty());
    let opened = asked.lock().unwrap().opened.clone();
    assert_eq!(opened.len(), 1);
    let branch = opened[0]["session_context"]["outcomes"][0]["git_info"]["branches"][0].as_str().unwrap();
    assert!(branch.starts_with(&format!("claude/card-{}-", &id[..8])), "{branch}");
    assert!(opened[0]["events"][0]["data"]["message"]["content"].as_str().unwrap().contains(CARD_TEXT), "{}", opened[0]);
    until("the card never showed as working", &|c| c["task"]["dispatchState"] == "working");

    let done = until("the card never came back to review", &|c| c["task"]["status"] == "review");
    let link = format!("https://claude.ai/code/{SESSION}");
    let delivery = done["comments"].as_array().unwrap().iter().find(|c| c["content"].as_str().is_some_and(|t| t.contains(&link)));
    assert!(delivery.is_some_and(|c| c["content"].as_str().unwrap().contains(SUMMARY)), "{}", done["comments"]);
    // The real proof: the session's branch is in THIS checkout, with the file it wrote.
    let shown = Command::new("git").args(["show", &format!("{branch}:CIAO.md")]).current_dir(&checkout).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&shown.stdout), "hello from the cloud\n", "the branch did not reach the checkout with its file: {}", String::from_utf8_lossy(&shown.stderr));
}
