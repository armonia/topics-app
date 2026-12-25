//! A guest marked as a node keeps the guest rules (#5405): the node scope reads
//! the machine, which a guest may not. The truth table predates that change.

mod support;

use serde_json::json;

#[test]
fn a_guest_marked_as_node_keeps_the_guest_rules() {
    let now = 1_800_000_000_000_i64;
    let hash = "1da7e95ba163e2a04fb0079b15fcaebfeec45f916e108f2b799f5b8cead9e46c"; // sha256 of "guest-token"
    let world = json!({ "now": now, "daemonToken": null, "seed": [
        "INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('ann', 'ann', 1, 1)",
        format!("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, person_id) VALUES ('g', 'g', '{hash}', {now}, {now}, 'ann')"),
        "INSERT INTO node_devices (device_id, created_at, origin) VALUES ('g', 1, 'learned')",
    ] });
    let file = std::env::temp_dir().join(format!("topics-gate-guest-node-{}.db", std::process::id()));
    let db = support::open_world(&world, &file);
    let asked = |target: &str| {
        let request = json!({ "method": "GET", "target": target, "peer": "203.0.113.5", "headers": [["Host", "localhost"], ["Cookie", "topics_device=guest-token"]] });
        let answer = support::verdict(&db, &world, request.as_object().unwrap());
        answer["verdict"].as_str().unwrap_or_default().to_string()
    };
    // A route of the node scope and not of a guest.
    assert_eq!(asked("/api/nodes/runs/abc"), "403 guest_forbidden");
    let _ = std::fs::remove_file(&file);
}
