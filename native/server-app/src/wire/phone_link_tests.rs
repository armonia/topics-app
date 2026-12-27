//! The link a «only the person» refusal sends to a phone (PERSON-SIG-12, the
//! Rust side of `server/boot/relay.phone-link.test.ts`): the installation's door
//! `<relay>/i/<relayId>`, never the bare relay address, and no link without the
//! identity or the licence. Each request goes through one of the ways the
//! refusal is composed.

use std::sync::Arc;

use serde_json::{json, Value};

use super::switch_on_tests::{ask, built_with, Scratch};
use crate::App;

const RELAY: &str = "https://relay.example";
const INSTALLATION: &str = "0123456789ab4def8123abcd";
/// A licence for `INSTALLATION` that never expires, signed with a throwaway key.
const TOKEN: &str = "eyJ2IjoxLCJwbGFuIjoidGVhbSIsImlpZCI6IjAxMjM0NTY3ODlhYjRkZWY4MTIzYWJjZCIsInNlYXRzIjo1LCJleHAiOjQxMDI0NDQ4MDAwMDAsImtpZCI6InRlc3QifQ.A_VdLQ7DwWxs-yvuzk-RyOgQRoYcqR78Fhd8d9TtxdRrtbjem1a8i0aiL7ygZvxDVtPLEVFKjLIcPQLcD4fEDA";
const PUBLIC_KEY: &str = "test:8WyOPx0wVQotbIc8lU7kV/kYJLkpN+FtfYVNJjA7Ll4=";

/// One request per composer of the refusal.
fn refusals() -> [(&'static str, &'static str, Value); 5] {
    [
        ("PATCH", "/api/topics/t", json!({ "permissionPolicy": "yolo" })),
        ("PUT", "/api/sessions/topic:t/move-grant", json!({ "granted": true })),
        ("PUT", "/api/app-settings", json!({ "defaultPermissionPolicy": "yolo" })),
        ("POST", "/api/providers/claude-code/configure", json!({ "model": "opus", "permissionMode": "bypassPermissions" })),
        ("PUT", "/api/boards/p/reconciler", json!({ "mode": "on" })),
    ]
}

/// The app booted as a machine with that relay, licensed for it.
async fn licensed(name: &str, relay: Option<&str>) -> (Scratch, Arc<App>) {
    // Unpinned, the keys live under the app's root.
    std::env::remove_var("TOPICS_SECRETS_DIR");
    std::env::set_var("TOPICS_LICENSE_PUBKEYS", PUBLIC_KEY);
    std::env::set_var("TOPICS_QUIET", "1");
    // The mode in force is the tightest one, so asking for `bypassPermissions` loosens it.
    std::env::set_var("CLAUDE_CODE_PERMISSION_MODE", "plan");
    match relay {
        Some(url) => std::env::set_var("TOPICS_RELAY_URL", url),
        None => std::env::remove_var("TOPICS_RELAY_URL"),
    }
    let (at, app) = built_with(name, |root| {
        std::fs::create_dir_all(root.join(".topics-secrets")).unwrap();
        std::fs::write(root.join(".topics-secrets/installation-id"), INSTALLATION).unwrap();
    })
    .await;
    std::fs::write(app.root.join("license-token"), TOKEN).unwrap();
    // The chat starts tighter than what the requests below ask for.
    let (status, body) = ask(&app, "PATCH", "/api/topics/t", json!({ "permissionPolicy": "ask" }), false).await;
    assert_eq!(status, 200, "{body}");
    (at, app)
}

async fn refused(app: &Arc<App>, method: &str, path: &str, body: &Value) -> Value {
    let (status, answer) = ask(app, method, path, body.clone(), true).await;
    assert_eq!((status, answer["code"].as_str()), (403, Some("person_only")), "{method} {path}: {answer}");
    answer
}

async fn no_link_anywhere(app: &Arc<App>) {
    for (method, path, body) in refusals() {
        let answer = refused(app, method, path, &body).await;
        assert!(answer.get("link").is_none(), "{method} {path}: {answer}");
        assert!(!answer["error"].as_str().unwrap().contains(RELAY), "{method} {path}: {answer}");
    }
}

/// One test for both machines: the source of the link and the environment are the process's.
#[tokio::test(flavor = "multi_thread")]
async fn every_refusal_links_the_installations_door_only_with_a_relay_and_its_licence() {
    let (_off, app) = licensed("phone-link-off", None).await;
    no_link_anywhere(&app).await;

    let (_at, app) = licensed("phone-link", Some(&format!("{RELAY}/"))).await;
    let identity = std::fs::read_to_string(app.root.join(".topics-secrets/relay-identity.json")).unwrap();
    let relay_id = serde_json::from_str::<Value>(&identity).unwrap()["relayId"].as_str().unwrap().to_owned();
    let door = format!("{RELAY}/i/{relay_id}");
    for (method, path, body) in refusals() {
        let answer = refused(&app, method, path, &body).await;
        assert_eq!(answer["link"], door.as_str(), "{method} {path}: {answer}");
        assert!(answer["error"].as_str().unwrap().contains(&format!("open {door} and")), "{method} {path}: {answer}");
        assert!(!answer.to_string().contains(INSTALLATION), "{method} {path}: {answer}");
    }

    // The licence ends while the server is up: the link goes with it.
    std::fs::remove_file(app.root.join("license-token")).unwrap();
    no_link_anywhere(&app).await;
}
