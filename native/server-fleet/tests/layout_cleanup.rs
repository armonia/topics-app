//! The boot cleanup of the saved layout: only what must go leaves it, because
//! what leaves it by mistake is a tab the person had open.

use std::cell::Cell;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_fleet::nodes::ui_state_cleanup::{
    drop_archived_browser_panes_in_db, purge_archived_browser_panes, purge_orphan_topic_refs, RewrittenRow,
};
use topics_server_fleet::ports::nodes::UiStateWriter;

/// An open chat of a project, an archived one, and one outside any project.
const IN_PROJECT: &str = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ARCHIVED: &str = "33333333-cccc-4ccc-8ccc-cccccccccccc";
const ALONE: &str = "44444444-dddd-4ddd-8ddd-dddddddddddd";

struct Writer<'a>(&'a Connection, Cell<usize>);

impl Writer<'_> {
    fn write(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()> {
        self.1.set(self.1.get() + 1);
        for row in rows {
            self.0.execute("UPDATE ui_state SET value = ? WHERE key = ?", [&row.value, &row.key])?;
        }
        Ok(())
    }
}

impl UiStateWriter for Writer<'_> {
    fn upsert(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()> {
        self.write(rows)
    }
    fn update(&self, rows: &[RewrittenRow]) -> rusqlite::Result<()> {
        self.write(rows)
    }
}

fn database(rows: &[(&str, String)]) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(&format!(
        "CREATE TABLE topics (id TEXT PRIMARY KEY, project_path TEXT, archived INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT);
         INSERT INTO topics VALUES ('{IN_PROJECT}', '/work', 0), ('{ARCHIVED}', '/work', 1), ('{ALONE}', '', 0);"
    ))
    .unwrap();
    for (key, value) in rows {
        db.execute("INSERT INTO ui_state VALUES (?, ?)", [*key, value.as_str()]).unwrap();
    }
    db
}

fn text(db: &Connection, key: &str) -> String {
    db.query_row("SELECT value FROM ui_state WHERE key = ?", [key], |r| r.get(0)).unwrap()
}

fn value(db: &Connection, key: &str) -> Value {
    serde_json::from_str(&text(db, key)).unwrap()
}

/// @covers TOPIC-PURGE-01
#[test]
fn layout_orphans_leave_the_shared_layout_and_nothing_else_does() {
    let layout = json!({
        "panes": { IN_PROJECT: { "id": IN_PROJECT }, ARCHIVED: { "id": ARCHIVED }, ALONE: { "id": ALONE, "title": "kept" } },
        "groups": { "g": { "paneIds": [ALONE, IN_PROJECT, ARCHIVED] } },
        "closedStack": [{ "id": IN_PROJECT }, { "id": ARCHIVED }],
        "focusedPaneId": IN_PROJECT,
        "activePaneId": ALONE,
        "note": IN_PROJECT,
    });
    // A project's own rows list its chats as members: emptying them closes every tab of the project.
    let members = json!({ "openChatTopicIds": [IN_PROJECT], "activeChatTopicId": IN_PROJECT }).to_string();
    let untouched = [
        ("topics-project-panes-abc", members.clone()),
        ("topics-project-layout-abc", members),
        ("half-written", format!("{{\"panes\":[\"{IN_PROJECT}\"")),
        ("plain", format!("\"{IN_PROJECT}\"")),
    ];
    let mut rows = vec![("pane-store-v2", layout.to_string())];
    rows.extend(untouched.clone());
    let db = database(&rows);
    let writer = Writer(&db, Cell::new(0));

    let report = purge_orphan_topic_refs(&db, &writer).unwrap();

    assert_eq!((report.rows_affected, report.refs_removed), (1, 4));
    assert_eq!(
        value(&db, "pane-store-v2"),
        json!({
            "panes": { ARCHIVED: { "id": ARCHIVED }, ALONE: { "id": ALONE, "title": "kept" } },
            "groups": { "g": { "paneIds": [ALONE, ARCHIVED] } },
            "closedStack": [{ "id": ARCHIVED }],
            "focusedPaneId": null,
            "activePaneId": ALONE,
            "note": IN_PROJECT,
        })
    );
    for (key, before) in &untouched {
        assert_eq!(&text(&db, key), before, "{key}");
    }
    // A clean layout is not written again: a write would be sent to every window.
    assert_eq!(purge_orphan_topic_refs(&db, &writer).unwrap().rows_affected, 0);
    assert_eq!(writer.1.get(), 1);
}

/// @covers TOPIC-PURGE-01
#[test]
fn layout_browser_tabs_of_archived_chats_go_and_the_others_stay() {
    let tab = |id: &str| json!({ "id": format!("browser:{id}"), "url": "https://example.com" });
    let saved = json!({ "nonChatPanes": [tab(ARCHIVED), tab(IN_PROJECT), tab("new-abc")], "openChatTopicIds": [ARCHIVED] });
    let db = database(&[("topics-project-panes-abc", saved.to_string())]);
    let writer = Writer(&db, Cell::new(0));

    assert_eq!(purge_archived_browser_panes(&db, &writer).unwrap().refs_removed, 1);
    let left = json!({ "nonChatPanes": [tab(IN_PROJECT), tab("new-abc")], "openChatTopicIds": [ARCHIVED] });
    assert_eq!(value(&db, "topics-project-panes-abc"), left);
    assert_eq!(purge_archived_browser_panes(&db, &writer).unwrap().rows_affected, 0);
    assert_eq!(writer.1.get(), 1);

    // The same filter on what a window writes, in the shape of the shared layout.
    let (gone, kept) = (format!("browser:{ARCHIVED}"), format!("browser:{ALONE}"));
    let pushed = json!({ "panes": { gone.clone(): {}, kept.clone(): {} }, "groups": { "g": { "paneIds": [gone, kept.clone()] } } });
    assert_eq!(drop_archived_browser_panes_in_db(&db, pushed), json!({ "panes": { kept.clone(): {} }, "groups": { "g": { "paneIds": [kept] } } }));
}
