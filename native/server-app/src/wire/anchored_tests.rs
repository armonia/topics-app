//! A machine behind the root anchor with no key registered (`noKeyRefuses` of
//! `person-signature.ts`): only the owner's root-owned `person-protection = off`
//! lets the app speak for the person, and never for a scheduled card.

use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::sync::Arc;

use serde_json::json;
use topics_server_system_around::security::person_key::PersonKeys;

use super::switch_on_tests::{ask, built, Scratch};
use crate::App;

/// The app with an anchor of its own, its folder owned by whoever runs the test.
async fn anchored(name: &str, protection: Option<&str>) -> (Scratch, Arc<App>) {
    let (at, app) = built(name).await;
    let folder = app.root.join("anchor");
    std::fs::create_dir_all(&folder).unwrap();
    let closed = |path: &std::path::Path, mode: u32| std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    if let Some(word) = protection {
        let file = folder.join("person-protection");
        std::fs::write(&file, word).unwrap();
        closed(&file, 0o644);
    }
    closed(&folder, 0o755);
    let mut keys = PersonKeys::new(app.root.join("home"), Some(folder.join("person-key.pub")), None);
    keys.trusted_owner = std::fs::metadata(&folder).unwrap().uid();
    app.services.put::<PersonKeys>(Arc::new(keys));
    // The chat starts tighter than what is asked below.
    let (status, body) = ask(&app, "PATCH", "/api/topics/t", json!({ "permissionPolicy": "ask" }), false).await;
    assert_eq!(status, 200, "{body}");
    (at, app)
}

async fn status(app: &Arc<App>, method: &str, path: &str, body: serde_json::Value) -> u16 {
    ask(app, method, path, body, false).await.0
}

/// What `isVerifiedPerson` holds, through each way the server asks it.
async fn loosenings(app: &Arc<App>) -> [u16; 2] {
    [
        status(app, "PATCH", "/api/topics/t", json!({ "permissionPolicy": "yolo" })).await,
        status(app, "PUT", "/api/boards/p/reconciler", json!({ "mode": "on" })).await,
    ]
}

async fn converted(app: &Arc<App>) -> u16 {
    status(app, "POST", "/api/scheduled-jobs/none/convert-to-card", json!({ "projectId": "p" })).await
}

#[tokio::test(flavor = "multi_thread")]
async fn with_no_key_and_no_off_the_interface_header_is_not_the_person() {
    let (_at, app) = anchored("anchored", None).await;
    assert_eq!(loosenings(&app).await, [403, 403]);
    assert_eq!(converted(&app).await, 403, "a scheduled card takes the person, not the header");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_owners_off_lets_the_app_speak_for_the_person() {
    let (_at, app) = anchored("anchored-off", Some("off\n")).await;
    assert_eq!(loosenings(&app).await, [200, 200]);
    // Past the gate: the job does not exist, which Bun answers with a 400.
    assert_eq!(converted(&app).await, 400);
}
