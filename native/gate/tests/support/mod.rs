//! Shared by the truth table and by the differential runner: the world of
//! `tests/gate-table`, and one verdict written as the Bun side writes it.

use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use topics_gate::{
    decide, open_read_only, parse_allowed_origins, pathname_of, rusqlite::Connection, Accepted,
    Config, Headers, Request, Role,
};

pub fn table_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/gate-table")
}

/// The seeded database as a file, opened the way the server will open it: read
/// only. A gate that tried to write would fail here.
pub fn open_world(world: &Value, file: &Path) -> Connection {
    let _ = std::fs::remove_file(file);
    let db = Connection::open(file).expect("create the world");
    db.pragma_update(None, "foreign_keys", false).unwrap();
    db.execute_batch(&std::fs::read_to_string(table_dir().join("schema.sql")).unwrap())
        .expect("schema");
    for statement in world["seed"].as_array().unwrap() {
        db.execute(statement.as_str().unwrap(), []).expect("seed");
    }
    drop(db);
    open_read_only(file).expect("open read only")
}

fn describe(identity: &Accepted) -> String {
    let mut parts = vec![match identity.role {
        Role::Owner => "owner".to_string(),
        Role::Guest => "guest".to_string(),
    }];
    if let Some(id) = &identity.device_id {
        parts.push(format!("device={id}"));
    }
    if let Some(snapshot) = &identity.principal {
        let mut names: Vec<String> = snapshot
            .principals
            .iter()
            .map(|p| format!("{}:{}", p.kind.as_str(), p.id))
            .collect();
        names.sort();
        parts.push(format!("principals={}", names.join(",")));
        parts.push(
            if snapshot.confined {
                "confined"
            } else {
                "unconfined"
            }
            .to_string(),
        );
        parts.push(format!("rev={}", snapshot.rev));
    }
    if let Some(d) = &identity.delegated {
        parts.push(format!(
            "delegated={}/{}",
            d.authorization_id, d.capability_id
        ));
    }
    parts.join(" ")
}

pub fn verdict(db: &Connection, world: &Value, request: &Map<String, Value>) -> Value {
    let text = |key: &str| request.get(key).and_then(Value::as_str);
    let flag = |key: &str| request.get(key).and_then(Value::as_bool).unwrap_or(false);
    let latin1 = |s: &str| s.chars().map(|c| c as u8).collect::<Vec<u8>>();
    let pairs: Vec<(String, Vec<u8>)> = request["headers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| {
            (
                h[0].as_str().unwrap().to_string(),
                latin1(h[1].as_str().unwrap()),
            )
        })
        .collect();
    let headers = Headers::from_wire(pairs.iter().map(|(n, v)| (n.as_str(), v.as_slice())));
    let Some(pathname) = pathname_of(text("target").unwrap().as_bytes()) else {
        return json!({ "verdict": "bad-target" });
    };
    let config = Config {
        auth_off: flag("authOff"),
        allowed_origins: parse_allowed_origins(text("allowedOrigins").unwrap_or("")),
        daemon_token: world["daemonToken"].as_str().map(str::to_string),
        now_ms: world["now"].as_i64().unwrap(),
    };
    let request = Request {
        method: text("method").unwrap(),
        pathname: &pathname,
        headers: &headers,
        peer_ip: text("peer"),
        via_tunnel: flag("tunnel"),
    };
    let Ok(outcome) = decide(db, &config, &request) else {
        return json!({ "verdict": "error" });
    };

    let mut out = Map::new();
    out.insert("verdict".into(), json!("allow"));
    if let Some(refusal) = &outcome.refusal {
        out.insert(
            "verdict".into(),
            json!(format!("{} {}", refusal.status, refusal.code)),
        );
        out.insert("body".into(), json!(refusal.body()));
    }
    if let Some(cors) = &outcome.cors_origin {
        out.insert("cors".into(), json!(cors));
    }
    if let Some(identity) = &outcome.identity {
        out.insert("identity".into(), json!(describe(identity)));
    }
    let effects: Vec<String> = [
        ("touch", &outcome.effects.touch_last_seen),
        ("node", &outcome.effects.mark_node),
    ]
    .iter()
    .filter_map(|(kind, id)| id.as_ref().map(|id| format!("{kind}:{id}")))
    .collect();
    if !effects.is_empty() {
        out.insert("effects".into(), json!(effects));
    }
    Value::Object(out)
}
