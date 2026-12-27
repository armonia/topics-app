//! Values that JavaScript and Rust read differently, where Bun's reading decides
//! who is shown what. The full comparison is in `tests/parity`.

use serde_json::Value;
use topics_server_core::rusqlite::Connection;
use topics_server_people::{handle, Body, Env, Outcome, Request};

fn answer(db: &Connection, path: &str, account_url: Option<&str>) -> (u16, Value) {
    let request = Request { method: "GET", path, query: None, device_id: None, loopback: true, cookie: None };
    let env = Env { account_url: account_url.map(str::to_string), now_ms: 1_800_000_000_000, github: None };
    match handle(db, &env, &request) {
        Outcome::Answer(reply) => match reply.body {
            Body::Json(value) => (reply.status, value),
            Body::Svg(_) => panic!("an image"),
        },
        other => panic!("{other:?}"),
    }
}

/// `Number(column) !== 0` in `lib/follows.ts`: `"0x0"`, `"0o0"`, `"0b0"` and a
/// zero behind a U+FEFF are all off.
#[test]
fn a_switch_javascript_reads_as_zero_stays_off() {
    for off in ["0x0", "0X00", "0o0", "0b0", "\u{feff}0"] {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE people (id TEXT, display_name TEXT, email TEXT, github_login TEXT, revoked_at INTEGER,
               show_profile INTEGER, show_stats INTEGER, show_email INTEGER, show_followers INTEGER, show_presence INTEGER);
             CREATE TABLE installation_owners (person_id TEXT, is_default INTEGER);
             CREATE TABLE follows (follower_id TEXT, followee_id TEXT, created_at INTEGER);
             INSERT INTO installation_owners VALUES ('own', 1);
             INSERT INTO people VALUES ('own', 'Owner', NULL, NULL, NULL, 1, 1, 0, 1, 1);
             INSERT INTO follows VALUES ('own', 'x', 1);",
        )
        .unwrap();
        db.execute("INSERT INTO people VALUES ('x', 'Closed', NULL, NULL, NULL, ?, 1, 0, 1, 1)", [off]).unwrap();
        assert_eq!(answer(&db, "/api/people/x", None).0, 404, "show_profile = {off:?}");
    }
}

/// `String.prototype.trim` also strips U+FEFF, which `str::trim` keeps.
#[test]
fn an_account_url_behind_a_byte_order_mark_is_configured() {
    let db = Connection::open_in_memory().unwrap();
    let (_, body) = answer(&db, "/api/auth/account", Some("\u{feff}https://accounts.example.invalid"));
    assert_eq!(body["configured"], true);
}
