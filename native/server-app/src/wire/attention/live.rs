//! What turns "Needs you" on and off while the server runs: the cards that move
//! (`withCardAttention`), the questions and the permissions of a turn
//! (`wireHumanHolds`) and the unread of a chat (`noteUnreadChanged`).
//!
//! Two sources, one consumer. The writer of the database says which rows moved, so a new way of
//! moving a card needs no call here; the frames to the windows cover the few services that write
//! on a connection of their own. Whoever writes only leaves a note: the card is read later, on a
//! blocking thread, and an error there is never an error of the write.

use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::runtime::Handle;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use topics_server_attention::api::{sync_card, AttentionStore, HumanHolds};
use topics_server_attention::ports::CardTasks;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_shared::server::human_hold_events::{HumanHoldChange, HumanHoldEvents};

use super::boot::{wait_of, words_of, Sources, Subjects};
use super::notices::{locked, open_connection};
use crate::App;

/// The tables a card's wait is read from.
const CARD_TABLES: &[&str] = &["tasks", "task_comments", "open_questions"];

pub(super) enum Moved {
    Rows(Vec<(&'static str, i64)>),
    Card(String),
    Unread(String),
    Hold(HumanHoldChange),
}

struct Live(UnboundedSender<Moved>, Mutex<Option<UnboundedReceiver<Moved>>>);

pub(super) fn install(app: &Arc<App>) {
    let (tell, heard) = unbounded_channel();
    app.services.put(Arc::new(Live(tell, Mutex::new(Some(heard)))));
}

/// A frame to the windows about a card, or about the unread of a chat. The store itself sends
/// frames with its lock held: this only takes note.
pub fn moved_frame(app: &App, message: &Value) {
    let text = |v: &Value| v.as_str().map(str::to_string);
    let moved = match message["type"].as_str() {
        Some("task:created" | "task:updated") => text(&message["task"]["id"]).map(Moved::Card),
        Some("unread:updated") => text(&message["topicId"]).map(Moved::Unread),
        _ => None,
    };
    if let (Some(moved), Some(live)) = (moved, app.services.find::<Live>()) {
        let _ = live.0.send(moved);
    }
}

/// Starts to listen. What is heard waits for [`follow`].
pub(super) fn listen(app: &Arc<App>) -> Option<UnboundedReceiver<Moved>> {
    let live = app.services.find::<Live>()?;
    let heard = locked(&live.1).take()?;
    let tell = live.0.clone();
    if !app.ctx.db.watch_rows(CARD_TABLES, move |rows| drop(tell.send(Moved::Rows(rows)))) {
        eprintln!("[attention] the writer already tells its rows to somebody else: a card that moves is seen by its frame only");
    }
    match app.services.find::<HumanHoldEvents>() {
        Some(events) => {
            let tell = live.0.clone();
            events.on_human_hold_change(move |change| drop(tell.send(Moved::Hold(change.clone()))));
        }
        None => eprintln!("[attention] not wired: server-shared::HumanHoldEvents (a question mid turn does not light its chat)"),
    }
    Some(heard)
}

/// Applies what was heard, in the order it came, each round on a blocking thread.
pub(super) fn follow(app: &Arc<App>, heard: Option<UnboundedReceiver<Moved>>, runtime: &Handle) {
    let (Some(mut heard), Some(db), Some(store)) = (heard, open_connection(app), app.services.find::<Mutex<AttentionStore>>()) else { return };
    // Not the server itself: this task must not keep it alive.
    let (app, on) = (Arc::downgrade(app), runtime.clone());
    let kept = Arc::new(Mutex::new((db, HumanHolds::default())));
    runtime.spawn(async move {
        while let Some(first) = heard.recv().await {
            let mut round = vec![first];
            while let Ok(more) = heard.try_recv() {
                round.push(more);
            }
            let Some(app) = app.upgrade() else { return };
            let (kept, store, on) = (kept.clone(), store.clone(), on.clone());
            let applied = tokio::task::spawn_blocking(move || {
                let mut kept = locked(&kept);
                let (db, holds) = &mut *kept;
                apply(&app, db, holds, &store, &on, round);
            });
            if let Err(error) = applied.await {
                eprintln!("[attention] what moved was not applied: {error}");
            }
        }
    });
}

fn apply(app: &Arc<App>, db: &Connection, holds: &mut HumanHolds, store: &Mutex<AttentionStore>, runtime: &Handle, round: Vec<Moved>) {
    let mut cards: Vec<String> = Vec::new();
    for moved in round {
        match moved {
            Moved::Rows(rows) => cards.extend(rows.iter().filter_map(|(table, row)| card_of_row(db, table, *row))),
            Moved::Card(id) => cards.push(id),
            Moved::Unread(topic) => locked(store).note_unread_changed(&topic),
            Moved::Hold(change) => match serde_json::to_value(&change) {
                Ok(event) => holds.on_change(&mut locked(store), &Subjects(db), &event),
                Err(error) => eprintln!("[attention] a wait on the person is unreadable: {error}"),
            },
        }
    }
    cards.sort_unstable();
    cards.dedup();
    for id in cards {
        if let Err(error) = sync(app, db, store, runtime, &id) {
            eprintln!("[tasks] attention of {id} failed: {error}");
        }
    }
}

fn card_of_row(db: &Connection, table: &str, row: i64) -> Option<String> {
    let column = if table == "tasks" { "id" } else { "task_id" };
    db.query_row(&format!("SELECT {column} FROM {table} WHERE rowid = ?"), [row], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
}

/// The card as the service answers it, read before the store is locked.
struct Read<'a>(Option<(Value, Vec<Value>)>, &'a Connection);

impl CardTasks for Read<'_> {
    fn wait_on_person(&self, _task_id: &str) -> Result<Option<String>, String> {
        Ok(wait_of(self.0.as_ref()))
    }

    fn review_words(&self, _task_id: &str) -> Result<(Value, bool), String> {
        Ok(words_of(self.0.as_ref()))
    }

    fn board_muted(&self, board_id: &str) -> bool {
        super::notices::board_muted(self.1, board_id)
    }
}

fn sync(app: &Arc<App>, db: &Connection, store: &Mutex<AttentionStore>, runtime: &Handle, id: &str) -> Result<(), String> {
    // Only a review and a park are read whole: every other card is one row.
    let sql = "SELECT 1 FROM tasks WHERE id = ? AND archived = 0 AND status IN ('review', 'backlog')";
    let can_wait = db.query_row(sql, [id], |_| Ok(())).optional().map_err(|e| e.to_string())?.is_some();
    let read = Read(if can_wait { Sources::new(app, db, runtime.clone()).card(id)? } else { None }, db);
    sync_card(&mut locked(store), db, &read, id)
}

#[cfg(test)]
mod muted_tests {
    use super::*;

    /// A card that moves on a live server follows the same setting as one read at the start.
    #[test]
    fn a_card_that_moves_knows_its_board_is_muted() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE ui_state (key TEXT, value TEXT); CREATE TABLE projects (id TEXT, path TEXT); \
             INSERT INTO projects VALUES ('b1', '/work/quiet'), ('b2', '/work/loud'); \
             INSERT INTO ui_state VALUES ('settings', '{\"mutedProjects\":[\"/work/quiet\"]}')",
        )
        .unwrap();
        let read = Read(None, &db);
        assert!(read.board_muted("b1"));
        assert!(!read.board_muted("b2"));
    }
}
