//! The forecast over a migrated database with seeded history: the figures of
//! `plan-forecast.test.ts`, computed by the Rust pass.

use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

use super::*;

const HOUR: i64 = 3_600_000;

#[test]
fn the_pass_counts_mothers_and_dates_a_big_card_with_history() {
    let base = std::env::temp_dir().join(format!("wire-forecast-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let options = OpenOptions { data_dir: base.join("data"), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).unwrap();
    let db = database.connection();
    let now = now_ms();
    let ago = |hours: i64| iso_time(now - hours * HOUR);
    let card = |id: &str, status: &str, closed: Option<i64>, parent: Option<&str>| {
        db.execute(
            "INSERT INTO tasks (id, text, project_id, status, created_at, updated_at, completed_at, parent_task_id) VALUES (?,?,'p1',?,?,?,?,?)",
            params![id, id, status, ago(48), ago(1), closed.map(ago), parent],
        )
        .unwrap();
    };
    let mut done = Vec::new();
    for i in 0..7 {
        let id = format!("old{i}");
        card(&id, "done", Some(2 + i * 6), None);
        done.push(id);
    }
    card("open", "todo", None, None);
    card("mother", "todo", None, None);
    card("step", "done", Some(2), Some("mother"));
    let mut cards = done;
    cards.extend(["open".to_string(), "step".to_string()]);
    let input = json!({ "title": "Search", "branches": [{ "area": "Docs", "cards": cards }] });
    big_cards::answer(db, "p1", "PUT", None, &input);
    // A card with its own place is never counted as a sub-card.
    db.execute("DELETE FROM plan_task_links WHERE task_id = 'mother'", []).unwrap();

    let groups = big_cards::groups(db, Some("p1")).unwrap();
    let mut changed = Vec::new();
    let f = compute(db, &groups, now as f64, &mut changed).unwrap().remove(0);
    assert_eq!((f["done"].as_u64(), f["total"].as_u64()), (Some(7), Some(9)), "{f}");
    assert!(f["eta90"].is_string(), "{f}");
    assert_eq!(f["firstEta90"], f["eta90"]);
    assert_eq!(f["delayHours"], 0);
    assert_eq!(f["brake"]["label"], "queued");
    assert_eq!(f["trends"]["closedPerDay"].as_array().unwrap().iter().filter_map(Value::as_u64).sum::<u64>(), 7);
    assert_eq!(changed.len(), 1);

    // Nothing moved: no news, the first estimate stays.
    changed.clear();
    let again = compute(db, &groups, now as f64, &mut changed).unwrap().remove(0);
    assert_eq!(again["firstEta90"], f["firstEta90"]);
    assert!(changed.is_empty(), "{changed:?}");
    database.close(&SystemEnv).unwrap();
    let _ = std::fs::remove_dir_all(&base);
}
