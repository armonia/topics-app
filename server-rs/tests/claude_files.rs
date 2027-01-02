//! Who opens the files of `~/.claude`, asked to the real server: the person at
//! this computer, and nobody who only seems to be there.
#![cfg(unix)]

#[allow(dead_code)]
mod support;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::symlink;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::Server;
use topics_server_core::rusqlite::Connection;

const MARK: &str = "text of the person";

fn ask(port: u16, method: &str, path: &str, headers: &str, body: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(support::WAIT)).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let text = String::from_utf8_lossy(&answer).into_owned();
    (text.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0), text)
}

/// @covers PROJECT-11
#[test]
fn only_who_sits_at_this_computer_opens_the_files_of_claude() {
    let mut server = Server::new("claude-files", false);
    let tunnel = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    server.env.push(("TOPICS_TUNNEL_HTTP_PORT".into(), tunnel.to_string()));
    let claude = server.root.join("home/.claude");
    let outside = server.root.join("outside");
    for dir in [claude.join("hooks"), claude.join("sessions"), claude.join("daemon"), outside.clone()] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let keys = [".credentials.json", "topics-hook-token", "sessions/1.key", "daemon/control.key", ".env"];
    for file in ["CLAUDE.md", "settings.json", "hooks/guard.sh"].iter().chain(&keys) {
        std::fs::write(claude.join(file), MARK).unwrap();
    }
    std::fs::write(outside.join("notes.md"), MARK).unwrap();
    symlink(outside.join("notes.md"), claude.join("away.md")).unwrap();
    symlink(claude.join("daemon/control.key"), claude.join("innocent.md")).unwrap();
    server.start();

    let db = Connection::open(server.root.join("data/topics.db")).unwrap();
    db.execute_batch(
        "INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', 0, 0), ('guest', 'guest', 0, 0);
         INSERT OR IGNORE INTO installation_owners (person_id, added_at) VALUES ('me', 0);",
    )
    .unwrap();
    let token = |who: &str| format!("{who}{}", "c".repeat(40));
    for who in ["me", "guest"] {
        let hash: String = Sha256::digest(token(who).as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        db.execute("INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES (?1, ?1, ?2, unixepoch() * 1000, ?1)", [who, &hash]).unwrap();
    }
    drop(db);
    let cookie = |who: &str| format!("Cookie: topics_device={}\r\n", token(who));

    let here = server.port();
    let read = |port: u16, headers: &str, path: &str| ask(port, "GET", &format!("/api/files/content?path={path}"), headers, "");
    let save = |port: u16, headers: &str, path: &str| ask(port, "POST", "/api/files/save", headers, &json!({ "path": path, "content": "changed" }).to_string());
    let full = |file: &str| claude.join(file).to_string_lossy().into_owned();
    let on_disk = |file: &str| std::fs::read_to_string(claude.join(file)).unwrap();

    // A message writes the path either way.
    for path in ["~/.claude/CLAUDE.md".to_string(), full("CLAUDE.md"), full("settings.json"), full("hooks/guard.sh")] {
        let (status, text) = read(here, "", &path);
        assert!(status == 200 && text.contains(MARK), "{path}: {status}");
    }
    assert_eq!(save(here, "", "~/.claude/settings.json").0, 200);
    assert_eq!(on_disk("settings.json"), "changed");

    for file in keys.into_iter().chain(["TOPICS-HOOK-TOKEN", "innocent.md", "away.md", "hooks/../../../outside/notes.md"]) {
        let (status, text) = read(here, "", &full(file));
        assert!(status == 400 && !text.contains(MARK), "{file}: {status}");
        assert_eq!(save(here, "", &full(file)).0, 400, "{file}");
    }
    assert_eq!(std::fs::read_to_string(outside.join("notes.md")).unwrap(), MARK);

    // The rest of the folder stays as it was: nothing lists it or takes from it.
    assert_eq!(ask(here, "GET", &format!("/api/files?path={}", full("")), "", "").0, 400);
    assert_eq!(ask(here, "DELETE", "/api/files/delete", "", &json!({ "path": full("CLAUDE.md") }).to_string()).0, 400);

    // Everybody else. A proxy in front of the port calls from 127.0.0.1 too.
    let (device, guest) = (cookie("me"), cookie("guest"));
    let forwarded = ["X-Forwarded-For: 192.0.2.7", "Forwarded: for=192.0.2.7", "Via: 1.1 proxy", "X-Real-IP: 192.0.2.7", "Tailscale-User-Login: somebody"];
    let forwarded: Vec<String> = forwarded.iter().map(|line| format!("{line}\r\n")).collect();
    // The token of the server makes an owner of whoever holds it, wherever they are.
    let state: Value = serde_json::from_slice(&std::fs::read(server.root.join("topics/daemon-state.json")).unwrap()).unwrap();
    let bearer = format!("Authorization: Bearer {}\r\n", state["token"].as_str().unwrap());
    let mut others = vec![("the server's token from outside", tunnel, bearer.as_str(), 400), ("a paired device", tunnel, device.as_str(), 400), ("a guest", tunnel, guest.as_str(), 403), ("nobody", tunnel, "", 401), ("a device passed on", here, device.as_str(), 400)];
    others.extend(forwarded.iter().map(|line| ("a forwarded request", here, line.as_str(), 400)));
    for (who, port, headers, expected) in others {
        let (status, text) = read(port, headers, &full("CLAUDE.md"));
        assert!(status == expected && !text.contains(MARK), "{who} {headers:?}: {status}");
        assert_eq!(save(port, headers, &full("CLAUDE.md")).0, expected, "{who} {headers:?}");
    }
    assert_eq!(on_disk("CLAUDE.md"), MARK);
}
