//! A primary that was replaced is refused, with the code it reacts to, and the
//! refusal itself changes nothing.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::primary::fence::Refusal;
use topics_server_fleet::primary::role::{PairingClaim, PrimaryRole, RoleDeps};

/// This server is the primary at epoch 4, paired by `dev-new` of the machine `new`.
fn role(name: &str) -> PrimaryRole {
    role_where(name, false)
}

/// `signed`: whether the calls carry the order of the person.
fn role_where(name: &str, signed: bool) -> PrimaryRole {
    let dir = std::env::temp_dir().join(format!("fleet-stale-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../../../runtime/db/migrations/20261118110000-primary-state.sql")).unwrap();
    let mut deps = RoleDeps::new(Arc::new(Mutex::new(db)), dir.join("primary-state.json"), || "me".to_string());
    deps.log = Box::new(|_| {});
    deps.vouches = Box::new(move |_, _, _| signed);
    let role = PrimaryRole::new(deps).unwrap();
    role.adopt("me", 4).unwrap();
    role.record_channel(&PairingClaim { device_id: "dev-new".into(), machine_id: "new".into(), epoch: None }).unwrap();
    role
}

fn declaring(epoch: &str) -> HashMap<String, String> {
    HashMap::from([("x-topics-primary-epoch".to_string(), epoch.to_string())])
}

fn said(refusal: Option<Refusal>) -> Option<(u16, Value)> {
    refusal.map(|r| (r.status, serde_json::from_str(&r.body).unwrap()))
}

#[test]
fn a_replaced_primary_is_refused_with_the_code_that_retires_it() {
    let role = role("refused");
    let expected = |epoch: i64, presented: i64| {
        Some((409u16, json!({ "code": "stale_primary_epoch", "error": "This primary was replaced by a newer epoch", "epoch": epoch, "presented": presented })))
    };
    assert_eq!(said(role.reject_stale(&declaring("3"))), expected(4, 3));
    assert_eq!(said(role.reject_stale(&declaring(" 0 "))), expected(4, 0));
    // The gate of the node routes gives the same answer, even to the paired device, and learns nothing from the call.
    assert_eq!(said(role.guard_nodes_call(&declaring("3"), Some("dev-new"))), expected(4, 3));
    assert_eq!((role.epoch(), role.is_primary(), role.last_call_from_primary()), (4, true, None));

    // A newer epoch nobody signed is not believed, whoever declares it.
    assert!(role.guard_nodes_call(&declaring("9"), Some("dev-new")).is_none());
    assert_eq!((role.epoch(), role.is_primary()), (4, true));

    // Once a newer primary is adopted by order of the person, the epoch this server had is old too.
    let role = role_where("refused-signed", true);
    assert!(role.guard_nodes_call(&declaring("9"), Some("dev-new")).is_none());
    assert_eq!((role.epoch(), role.state().primary_machine_id.as_deref(), role.is_primary()), (9, Some("new"), false));
    assert_eq!(said(role.guard_nodes_call(&declaring("4"), Some("dev-new"))), expected(9, 4));
}

#[test]
fn a_replaced_primary_check_lets_every_other_caller_through() {
    let role = role("through");
    for epoch in ["4", "5", "99999999999999999999999", "", " ", "abc", "-1", "1.5"] {
        assert!(role.reject_stale(&declaring(epoch)).is_none(), "{epoch:?}");
        // Neither an unknown device nor a caller with none moves the epoch, whatever it declares.
        for device in [None, Some("dev-other")] {
            assert!(role.guard_nodes_call(&declaring(epoch), device).is_none(), "{epoch:?} {device:?}");
        }
    }
    assert!(role.reject_stale(&HashMap::<String, String>::new()).is_none());
    assert_eq!((role.epoch(), role.is_primary()), (4, true));
}
