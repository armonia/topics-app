//! The placement of a card that asks for pictures (`task-dispatcher-overflow.ts`,
//! the cases of `dispatch-overflow.visual-return.test.ts`).

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::cloud_visual_proof::NO_PICTURES_NOTE;

use crate::fake::{with_engine, Fake, FakeRules};

/// Cloud Claude and a Linux node without a browser; the card's text asks for one.
fn world(card: Value) -> Arc<Fake> {
    world_with(card, &["os:linux"])
}

fn world_with(card: Value, node: &'static [&'static str]) -> Arc<Fake> {
    let fake = Fake::new();
    fake.add_card("c1", "p", card);
    *fake.other::<FakeRules>().0.lock().expect("rules") = Some(Arc::new(move |name: &str, args: Value| match name {
        "overflowMachines" => Some(json!([
            { "id": "cloud", "name": "Cloud Claude", "kind": "cloud", "online": true, "capabilities": ["os:linux"] },
            { "id": "node", "name": "PC", "kind": "node", "online": true, "capabilities": node },
        ])),
        "effectiveRequires" => Some(json!(["os:linux", "tool:browser"])),
        "requiresWithoutPictures" => Some(args[0]["requires"].clone()),
        "localCapabilities" => Some(json!({ "tokens": [] })),
        _ => None,
    }));
    fake
}

#[test]
fn a_cloud_card_sent_back_for_its_pictures_is_not_moved_off_before_its_second_session() {
    let fake = world(json!({ "machineId": "cloud", "requires": ["os:linux"] }));
    fake.state().comments.insert("c1".into(), vec![json!({ "author": "system", "content": format!("{NO_PICTURES_NOTE}.") })]);
    with_engine(fake, |engine, fake| async move {
        let task = fake.card("c1");
        assert!(!engine.reassign_from_forbidden(&task, None));
        assert_eq!(fake.card("c1")["machineId"], "cloud");
        // Without that round owed, the browser its text asks for moves it.
        fake.state().comments.clear();
        assert!(engine.reassign_from_forbidden(&task, None));
    });
}

#[test]
fn a_declared_card_nobody_can_photograph_says_why_it_waits() {
    let fake = world(json!({ "requires": ["os:linux"] }));
    with_engine(fake, |engine, fake| async move {
        let why = engine.capability_wait(&fake.card("c1"), &["os:linux".to_string()]);
        assert!(why.starts_with("serve os:linux e un browser, perché"), "{why}"); // allow-italian: text a person reads
        assert!(why.contains("TOPICS_DECLARED_TOOLS=browser"), "{why}");
    });
}

#[test]
fn a_picture_machine_is_a_node_with_a_browser_or_this_machine() {
    // No node has a browser, and this machine lacks the card's Linux.
    with_engine(world(json!({ "requires": ["os:linux"] })), |engine, fake| async move {
        assert!(!engine.picture_machine_exists(&fake.card("c1"), &[]));
    });
    with_engine(world_with(json!({ "requires": ["os:linux"] }), &["os:linux", "tool:browser"]), |engine, fake| async move {
        let card = fake.card("c1");
        assert!(engine.picture_machine_exists(&card, &["cloud".to_string()]));
        assert!(!engine.picture_machine_exists(&card, &["node".to_string()]));
    });
    // This machine takes the review shots, declared browser or not.
    with_engine(world(json!({ "requires": [] })), |engine, fake| async move {
        assert!(engine.picture_machine_exists(&fake.card("c1"), &[]));
    });
}
