//! The link a `person_only` refusal sends to a phone, asked to the server's own
//! routes: the installation's door on the relay (`/i/<relayId>`), never the bare
//! relay address, which answers 404 to a phone that never came in.
//!
//! @covers PERSON-SIG-12

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_relay::config::RelayConfig;
use topics_server_relay::service::RelayService;

use super::switch_on_tests::{ask, built_with};
use crate::App;

const RELAY: &str = "https://relay.example";

/// The relay as configured, with a licence the test turns on and off.
fn relay(app: &Arc<App>, base_url: Option<&str>, relay_id: &str, licensed: &Arc<AtomicBool>) {
    let config = RelayConfig { base_url: base_url.map(str::to_owned), installation_id: "private-installation".into(), relay_id: relay_id.into() };
    let licensed = licensed.clone();
    app.services.swap(Arc::new(RelayService::new(config, move || licensed.load(Ordering::SeqCst))));
}

/// One refusal for each place of this server that builds the body.
fn refusals() -> [(&'static str, &'static str, Value); 5] {
    [
        ("POST", "/api/machine/heat/choice", json!({ "choice": "pause" })),
        ("POST", "/api/providers/claude-code/configure", json!({ "model": "m", "permissionMode": "bypassPermissions" })),
        ("PATCH", "/api/boards/p/settings", json!({ "delegateSightOk": true })),
        ("PATCH", "/api/topics/t", json!({ "permissionPolicy": "yolo" })),
        ("PUT", "/api/sessions/topic:t/move-grant", json!({ "granted": true })),
    ]
}

async fn links(app: &Arc<App>) -> Vec<(&'static str, Value)> {
    let mut found = Vec::new();
    for (method, path, body) in refusals() {
        let (status, answer) = ask(app, method, path, body, true).await;
        assert_eq!((status, answer["code"].as_str()), (403, Some("person_only")), "{method} {path}: {answer}");
        if let Some(link) = answer["link"].as_str() {
            assert!(answer["error"].as_str().is_some_and(|e| e.contains(&format!("open {link} and"))), "{method} {path}: {answer}");
        }
        assert!(!answer.to_string().contains("private-installation"), "{method} {path}: {answer}");
        found.push((path, answer["link"].clone()));
    }
    found
}

fn all(link: &Value) -> Vec<(&'static str, Value)> {
    refusals().into_iter().map(|(_, path, _)| (path, link.clone())).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn every_refusal_links_the_installations_own_door_or_nothing() {
    // The provider routes ask for the AI bridge before anything: the file is enough, nothing is started.
    let (_at, app) = built_with("phone-link", |root| {
        std::fs::create_dir_all(root.join("server")).unwrap();
        std::fs::write(root.join("server/ai-bridge.mjs"), "").unwrap();
    })
    .await;
    let licensed = Arc::new(AtomicBool::new(true));
    // A mode tighter than the default one, so that asking for the loosest loosens.
    let (status, body) = ask(&app, "PUT", "/api/app-settings", json!({ "claudeCodePermissionMode": "default" }), false).await;
    assert_eq!(status, 200, "{body}");

    relay(&app, Some(&format!("{RELAY}/")), "relay one", &licensed);
    assert_eq!(links(&app).await, all(&json!(format!("{RELAY}/i/relay%20one"))));

    // The licence ends while the server is up: the link goes with it.
    licensed.store(false, Ordering::SeqCst);
    assert_eq!(links(&app).await, all(&Value::Null));

    licensed.store(true, Ordering::SeqCst);
    relay(&app, Some(RELAY), "", &licensed);
    assert_eq!(links(&app).await, all(&Value::Null));

    relay(&app, None, "relay one", &licensed);
    assert_eq!(links(&app).await, all(&Value::Null));
}
