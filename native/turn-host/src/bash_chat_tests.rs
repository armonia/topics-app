//! What a command leaves behind is recorded, and the same chat may stop it later.

use super::*;

/// One `bash` call of `session`, with the events it journalled.
fn call(session: &str, owned: Value, command: &str) -> (String, Vec<Value>) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let base = std::env::temp_dir().join(format!("topics-chat-procs-ws-{}", std::process::id()));
    std::fs::create_dir_all(&base).unwrap();
    let (_abort_tx, abort) = watch::channel(None);
    let (_ctl_tx, ctl) = mpsc::unbounded_channel();
    let spec = json!({"sessionKey": session, "processes": {"serverPid": 0, "owned": owned}});
    let mut events = Vec::new();
    let out = rt.block_on(run("call", &json!({"command": command}), &base, &base, &spec, abort, ctl, &mut |e: Value| events.push(e)));
    (out.content, events)
}

fn alive(pid: u32) -> bool {
    crate::chat_procs::started_of(pid).is_some()
}

#[test]
fn a_chat_stops_what_an_earlier_command_left_and_another_chat_cannot() {
    let (said, events) = call("topic:rs-owner", json!([]), "cd / && { nohup sleep 300 >/dev/null 2>&1 & echo $!; }");
    let pid: u32 = said.trim().parse().unwrap();
    let started: Vec<&Value> = events.iter().filter(|e| e["e"] == "procs_started").collect();
    assert_eq!(started.len(), 1, "{events:?}");
    let entry = &started[0]["list"][0];
    assert_eq!(entry["pid"], pid);
    let key = format!("{pid}:{}", entry["started"].as_str().unwrap());

    let (said, _) = call("topic:rs-stranger", json!([]), &format!("kill {pid}"));
    assert!(said.contains("topics signal guard: refused"), "{said}");
    let (said, _) = call("topic:rs-reused", json!([format!("{pid}:another")]), &format!("kill {pid}"));
    assert!(said.contains("topics signal guard: refused"), "{said}");
    assert!(alive(pid));

    // A restarted server and host: only the list the server read from the database.
    let (said, _) = call("topic:rs-restarted", json!([key]), &format!("kill {pid}"));
    assert!(!said.contains("refused"), "{said}");
    for _ in 0..80 {
        if !alive(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("{pid} still runs");
}

#[test]
fn a_later_command_of_the_same_turn_already_knows_it() {
    let (said, _) = call("topic:rs-turn", json!([]), "cd / && { nohup sleep 300 >/dev/null 2>&1 & echo $!; }");
    let pid: u32 = said.trim().parse().unwrap();
    let (said, _) = call("topic:rs-turn", json!([]), &format!("kill {pid}"));
    assert!(!said.contains("refused"), "{said}");
}
