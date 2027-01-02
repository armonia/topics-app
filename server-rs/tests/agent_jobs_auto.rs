//! `agentJobs: auto` on the server without Bun: what an agent schedules starts on
//! its own only where the owner said so and the permission policy lets it
//! through (PERMPOL-08). The real binary; no model is asked at these levels.
#![cfg(unix)]

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

mod support;
use support::Server;

/// @covers PERMPOL-08
#[test]
fn what_an_agent_schedules_starts_on_its_own_only_where_the_owner_lets_it() {
    let mut server = Server::new("agent-jobs", false);
    server.start();
    let cwd = server.root.join("data").to_string_lossy().into_owned();
    let setting = |policy: &str, mode: &str| {
        let db = Connection::open(server.root.join("data/topics.db")).unwrap();
        db.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
        db.execute("INSERT OR IGNORE INTO app_settings (id) VALUES (1)", []).unwrap();
        let sql = "UPDATE app_settings SET default_permission_policy = ?, scheduled_delivery_json = ? WHERE id = 1";
        db.execute(sql, [policy, &json!({ "agentJobs": mode }).to_string()]).unwrap();
    };
    // No interface mark and no signature: an agent's request.
    let create = |name: &str| -> Value {
        let job = json!({ "name": name, "schedule": { "kind": "cron", "expr": "0 9 * * *", "tz": "UTC" }, "action": { "kind": "command", "argv": ["ls"], "cwd": cwd } });
        server.api("POST", "/api/scheduled-jobs", job)
    };
    let state = |view: &Value| (view["enabled"] == json!(true), view["waitsForSwitchOn"] == json!(true));

    setting("yolo", "ask");
    assert_eq!(state(&create("asked")), (false, true));
    setting("yolo", "auto");
    let started = create("started");
    assert_eq!(state(&started), (true, false), "{started}\n{}", server.log());
    // The policy here asks the person for every command: it waits for them.
    setting("ask", "auto");
    assert_eq!(state(&create("flagged")), (false, true));
}
