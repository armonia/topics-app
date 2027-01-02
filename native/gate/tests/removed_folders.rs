//! Topics' own Trash gives back folders that may hold somebody's keys, names their
//! files and deletes them: its routes are the owner's alone, no allowlist of a guest,
//! a node or a screen names them.

mod support;

use serde_json::Value;

/// @covers WORKTREE-09
#[test]
fn only_the_owner_gets_to_the_removed_folders() {
    let table: Value = serde_json::from_str(
        &std::fs::read_to_string(support::table_dir().join("table.json")).unwrap(),
    )
    .unwrap();
    let file = std::env::temp_dir().join(format!("topics-gate-removed-{}.db", std::process::id()));
    let db = support::open_world(&table["world"], &file);
    let ask = |caller: &str, method: &str, target: &str| {
        let mut request = table["callers"][caller]
            .as_object()
            .expect("caller")
            .clone();
        request.insert("method".into(), method.into());
        request.insert("target".into(), target.into());
        support::verdict(&db, &table["world"], &request)["verdict"].clone()
    };
    for (method, target) in [
        ("GET", "/api/removed-folders"),
        ("POST", "/api/removed-folders/x/restore"),
        ("GET", "/api/removed-folders/x/inside"),
        ("POST", "/api/removed-folders/x/delete"),
    ] {
        for caller in ["local", "owner", "daemon", "tunnelOwner"] {
            assert_eq!(ask(caller, method, target), "allow", "{caller} {method}");
        }
        for caller in [
            "stranger",
            "guest",
            "orgGuest",
            "screen",
            "node",
            "guestNode",
            "delegated",
            "tunnelGuest",
        ] {
            assert_ne!(
                ask(caller, method, target),
                "allow",
                "{caller} {method} {target}"
            );
        }
    }
    let _ = std::fs::remove_file(&file);
}
