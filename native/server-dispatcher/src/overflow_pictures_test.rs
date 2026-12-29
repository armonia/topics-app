//! The pictures a card asks for and the overflow: a cloud card sent back for them
//! keeps its retry round, and a wait says when the browser is what is missing
//! (the cases of `dispatch-overflow.visual-return.test.ts`).

use std::sync::{Arc, PoisonError};

use serde_json::{json, Value};

use crate::fake::{with_engine, Fake, FakeRules};

/// The cloud has no declared browser: the card's words add it, the pictures aside.
fn pinned_on_the_cloud(rounds: i64) -> Arc<Fake> {
    let fake = Fake::new();
    *fake.other::<FakeRules>().0.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(move |name: &str, _: Value| match name {
        "overflowMachines" => Some(json!([{ "id": "cloud", "name": "Cloud", "kind": "cloud", "online": true, "slots": 2, "capabilities": [] }])),
        "effectiveRequires" => Some(json!(["tool:browser"])),
        "requiresWithoutPictures" => Some(json!([])),
        "picturelessRounds" => Some(json!(rounds)),
        _ => None,
    }));
    fake.add_card("card", "p", json!({ "machineId": "cloud" }));
    fake
}

fn moved(rounds: i64) -> bool {
    let fake = pinned_on_the_cloud(rounds);
    let out = Arc::new(std::sync::Mutex::new(false));
    let seen = out.clone();
    with_engine(fake, |engine, fake| async move {
        *seen.lock().unwrap() = engine.reassign_from_forbidden(&fake.card("card"), None);
    });
    let moved = *out.lock().unwrap();
    moved
}

#[test]
fn a_card_sent_back_for_its_pictures_is_not_moved_off_before_its_second_session() {
    assert!(!moved(1));
}

#[test]
fn without_a_round_owed_a_machine_with_no_browser_loses_the_card() {
    assert!(moved(0));
    assert!(moved(2));
}

fn wait_of(machine_has: &'static [&'static str]) -> String {
    let fake = Fake::new();
    *fake.other::<FakeRules>().0.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(move |name: &str, _: Value| match name {
        "overflowMachines" => Some(json!([{ "id": "pc", "name": "Pc", "kind": "node", "online": true, "slots": 2, "capabilities": machine_has }])),
        "effectiveRequires" => Some(json!(["os:linux", "tool:browser"])),
        "requiresWithoutPictures" => Some(json!(["os:linux"])),
        _ => None,
    }));
    fake.add_card("card", "p", json!({ "requires": ["os:linux"] }));
    let out = Arc::new(std::sync::Mutex::new(String::new()));
    let seen = out.clone();
    with_engine(fake, |engine, fake| async move {
        *seen.lock().unwrap() = engine.capability_wait(&fake.card("card"), &["os:linux".to_string()]);
    });
    let why = out.lock().unwrap().clone();
    why
}

#[test]
fn a_wait_says_the_browser_when_that_is_what_no_machine_has() {
    assert_eq!(wait_of(&["os:linux"]), "needs os:linux and a browser");
    assert_eq!(wait_of(&["os:linux", "tool:browser"]), "waits for os:linux (Pc)");
    assert_eq!(wait_of(&[]), "waits for os:linux (nobody)");
}

/// A card the text rules keep here reaches a cloud with no declared browser only
/// when the bridge covers its picture.
fn cloud_seat(covered: bool) -> bool {
    let fake = Fake::new();
    *fake.other::<FakeRules>().0.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(move |name: &str, _: Value| match name {
        "overflowMachines" => Some(json!([{ "id": "cloud", "name": "Cloud", "kind": "cloud", "online": true, "slots": 2, "capabilities": [] }])),
        "needsMacBridge" => Some(json!(true)),
        "macBridgeCovers" => Some(json!(covered)),
        "effectiveRequires" => Some(json!(["tool:browser"])),
        "requiresWithoutPictures" => Some(json!([])),
        _ => None,
    }));
    fake.add_card("card", "p", json!({}));
    let out = Arc::new(std::sync::Mutex::new(false));
    let seen = out.clone();
    with_engine(fake, |engine, fake| async move {
        *seen.lock().unwrap() = engine.seat_for_card(&fake.card("card"), &json!({}), &[]);
    });
    let seat = *out.lock().unwrap();
    seat
}

#[test]
fn a_picture_the_bridge_covers_goes_to_the_cloud() {
    assert!(cloud_seat(true));
    assert!(!cloud_seat(false));
}
