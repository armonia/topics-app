//! The close verdict of every open chat, kept current and told to the windows
//! (CHAT-CLOSE-02): `server/close-state/service.ts` and `server/routes/close-state.ts`.
//!
//! Bun asks for a pass when a frame moves a fact. Here a pass runs on a short
//! beat: it reads again only the chats that moved or are still being written,
//! and only the verdicts that changed are broadcast.

mod declaration;
mod facts;
mod handoff;
mod pass;
mod phrase;
mod reader;
mod routes;
mod verdict;

use std::collections::HashSet;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_review::api::ci::{Ends, PrWaits};

use self::declaration::Refused;
use self::pass::{lock, CloseState, Memory};
use crate::App;

pub(super) use self::routes::router;

const BEAT: Duration = Duration::from_secs(3);

#[derive(Default)]
pub(crate) struct CloseStates {
    memory: Mutex<Memory>,
}

/// Reads again and tells the windows every chat whose verdict changed. Blocks.
fn refresh(app: &App, memory: &mut Memory) -> Result<(), String> {
    let next = app.ctx.db.read_blocking(|db| pass::pass(app, db, memory, now_ms())).map_err(|e| e.to_string())?;
    let before = std::mem::replace(&mut memory.published, next);
    // The first reading is what the windows ask for, not a change to tell.
    if !std::mem::replace(&mut memory.started, true) {
        return Ok(());
    }
    let tell = |topic: &String, state: Option<&CloseState>| app.ctx.events.publish(json!({ "type": "close-state:updated", "topicId": topic, "state": state }));
    for (topic, state) in &memory.published {
        if before.get(topic) != Some(state) {
            tell(topic, Some(state));
        }
    }
    for topic in before.keys().filter(|t| !memory.published.contains_key(*t)) {
        tell(topic, None);
    }
    Ok(())
}

impl CloseStates {
    fn all(&self, app: &App) -> Result<Value, Refused> {
        let mut memory = lock(&self.memory);
        refresh(app, &mut memory).map_err(Refused::failed)?;
        Ok(json!({ "states": memory.published }))
    }

    /// The agent's declaration, addressed by its session.
    fn declare(&self, app: &App, session_key: &str, body: &Value) -> Result<Value, Refused> {
        let mut memory = lock(&self.memory);
        let found = app.ctx.db.read_blocking(|db| open_chat(db, "session_key", session_key)).map_err(Refused::failed)?;
        let Some((topic, _)) = found else { return Err(Refused::not_found("no open chat for this id")) };
        let now = now_ms();
        let declared = app.ctx.db.read_blocking(|db| Ok(declaration::parse(db, body, now))).map_err(Refused::failed)??;
        let waits = serde_json::to_string(&declared.waits).map_err(Refused::failed)?;
        app.ctx
            .db
            .write_blocking(|db| {
                db.execute(
                    "INSERT INTO chat_close_declarations (topic_id, state, reason, waits_json, declared_at) VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(topic_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, waits_json = excluded.waits_json, declared_at = excluded.declared_at",
                    params![topic, if declared.closable { "closable" } else { "waiting" }, declared.reason, waits, declared.declared_at],
                )
            })
            .map_err(Refused::failed)?;
        memory.tails.remove(&topic);
        refresh(app, &mut memory).map_err(Refused::failed)?;
        let state = memory.published.get(&topic).cloned().unwrap_or_else(|| {
            let (phase, waits) = memory.verdicts.get(&topic).cloned().unwrap_or(("working", Vec::new()));
            CloseState { phase, waits, handoff: None, follow_up: None }
        });
        Ok(json!({ "state": state }))
    }

    fn hand_off(&self, app: &App, topic_id: &str, to_id: &str) -> Result<Value, Refused> {
        let mut memory = lock(&self.memory);
        let end = |id: &str| -> Result<handoff::End, Refused> {
            let found = app.ctx.db.read_blocking(|db| open_chat(db, "id", id)).map_err(Refused::failed)?;
            let Some((topic_id, session_key)) = found else { return Err(Refused::not_found("no open chat for this id")) };
            Ok(handoff::End { topic_id, session_key })
        };
        let (from, to) = (end(topic_id)?, end(to_id)?);
        refresh(app, &mut memory).map_err(Refused::failed)?;
        // The offer is checked again: between the frame and the click the other chat may have closed or stopped waiting.
        let waits = match memory.published.get(topic_id) {
            Some(state) if state.handoff.as_ref().is_some_and(|o| o.topic_id == to_id) => state.waits.clone(),
            _ => return Err(Refused::stale("that chat does not follow what this one waits for any more")),
        };
        let mut refused = None;
        let done = app
            .ctx
            .db
            .write_blocking(|db| match handoff::record(db, &from, &to, &waits, now_ms()) {
                Ok(done) => Ok(Some(done)),
                Err(handoff::Failed::Refused(words)) => {
                    refused = Some(words);
                    Ok(None)
                }
                Err(handoff::Failed::Database(error)) => Err(error),
            })
            .map_err(Refused::failed)?;
        let Some((id, cards)) = done else { return Err(Refused::stale(refused.unwrap_or_default())) };
        tell_cards(app, &cards);
        refresh(app, &mut memory).map_err(Refused::failed)?;
        Ok(json!({ "handoffId": id }))
    }

    fn undo_hand_off(&self, app: &App, topic_id: &str, handoff_id: &str) -> Result<Value, Refused> {
        let mut memory = lock(&self.memory);
        let done = app
            .ctx
            .db
            .write_blocking(|db| {
                let session: Option<String> = db.query_row("SELECT session_key FROM topics WHERE id = ?", [topic_id], |r| r.get(0)).optional()?;
                let Some(session_key) = session else { return Ok(None) };
                handoff::undo(db, &handoff::End { topic_id: topic_id.to_string(), session_key }, handoff_id, now_ms())
            })
            .map_err(Refused::failed)?;
        let Some(done) = done else { return Err(Refused::not_found("no such hand-over")) };
        tell_cards(app, &done.cards);
        refresh(app, &mut memory).map_err(Refused::failed)?;
        Ok(json!({ "restored": done.restored, "missed": done.missed }))
    }
}

/// The open chat this id names: its topic id and session key.
fn open_chat(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<(String, String)>> {
    let sql = format!("SELECT id, session_key FROM topics WHERE {column} = ? AND archived = 0");
    db.query_row(&sql, [value], |r| Ok((r.get(0)?, r.get(1)?))).optional()
}

/// A card changed hands: its frame goes out again.
fn tell_cards(app: &App, cards: &[String]) {
    let Some(board) = app.services.find::<crate::wire::tasks::Board>() else { return };
    for id in cards {
        if let Ok(Some(detail)) = board.read(|service| service.get(id, None)) {
            app.ctx.events.publish(crate::wire::review::updated_frame(&detail.task));
        }
    }
}

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(CloseStates::default()));
}

/// The pull requests the chats name, looked at by the rounds of the waits.
struct PullRequests(Weak<App>);

impl Ends for PullRequests {
    fn watched(&self) -> Vec<(String, i64)> {
        let Some(app) = self.0.upgrade() else { return Vec::new() };
        let states = app.services.get::<CloseStates>();
        let named: Vec<(String, String, i64)> = lock(&states.memory)
            .published
            .values()
            .flat_map(|state| &state.waits)
            .filter_map(|w| Some((w.key.clone(), w.repo.clone()?, w.pr_number?)))
            .collect();
        let polled: HashSet<String> = app
            .ctx
            .db
            .read_blocking(|db| {
                db.prepare("SELECT repo, pr_number FROM pr_waits WHERE state = 'open'")?
                    .query_map([], |r| Ok(verdict::pr_key(&r.get::<_, String>(0)?, r.get(1)?)))?
                    .collect()
            })
            .unwrap_or_default();
        let mut seen = HashSet::new();
        named.into_iter().filter(|(key, ..)| !polled.contains(key) && seen.insert(key.clone())).map(|(_, repo, n)| (repo, n)).collect()
    }

    /// The next beat reads it and tells the windows.
    fn ended(&self, repo: &str, number: i64, state: &str) {
        let Some(app) = self.0.upgrade() else { return };
        let sql = "INSERT INTO pull_request_ends (repo, pr_number, state, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING";
        let row = (repo.to_string(), number, state.to_string(), iso_time(now_ms()));
        if let Err(error) = app.ctx.db.write_blocking(move |db| db.execute(sql, params![row.0, row.1, row.2, row.3])) {
            eprintln!("[close-state] end of {repo}#{number} not recorded: {error}");
        }
    }
}

pub(super) fn start(app: &Arc<App>) {
    if let Some(waits) = app.services.find::<PrWaits>() {
        waits.watch(Arc::new(PullRequests(Arc::downgrade(app))));
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    let weak = Arc::downgrade(app);
    runtime.spawn(async move {
        loop {
            tokio::time::sleep(BEAT).await;
            let Some(app) = weak.upgrade() else { return };
            let done = tokio::task::spawn_blocking(move || {
                let states = app.services.get::<CloseStates>();
                let mut memory = lock(&states.memory);
                refresh(&app, &mut memory)
            })
            .await;
            if let Ok(Err(error)) = done {
                eprintln!("[close-state] pass failed: {error}");
            }
        }
    });
}

/// The chats the automatic archive may take, current: somebody said so, nothing
/// said it back, and the end-of-work turn is on record. Blocks.
pub(super) fn archivable(app: &App) -> Result<HashSet<String>, String> {
    let states = app.services.find::<CloseStates>().ok_or("close states are not installed")?;
    let mut memory = lock(&states.memory);
    refresh(app, &mut memory)?;
    Ok(memory.archivable.clone())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use topics_server_review::api::ci::Ends;

    use super::PullRequests;

    /// A pull request only a chat names is read by the rounds of the waits, and
    /// once over it no longer holds the chat open.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_pull_request_a_chat_waits_on_is_watched_until_it_ends() {
        let app = crate::wire::nodes::test_app("watched-pr-ends");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','s:p','x','x');
                     INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES
                       ('mp','s:p','assistant','Waiting on it.','2026-01-01T10:00:00.000Z',0);
                     INSERT INTO chat_close_declarations (topic_id, state, waits_json, declared_at) VALUES
                       ('p','waiting','[{\"key\":\"pr:o/r#3\",\"kind\":\"pr\",\"label\":\"\",\"repo\":\"o/r\",\"prNumber\":3}]','2026-01-01T10:00:01.000Z');",
                )
            })
            .await
            .expect("chat");

        std::thread::spawn(move || {
            let phase = || app.services.get::<super::CloseStates>().all(&app).map(|v| v["states"]["p"]["phase"].clone()).ok();
            assert_eq!(phase(), Some("waiting".into()));
            let pulls = PullRequests(Arc::downgrade(&app));
            assert_eq!(pulls.watched(), vec![("o/r".to_string(), 3)]);
            pulls.ended("o/r", 3, "MERGED");
            assert_eq!(phase(), Some("closable".into()), "the pull request is over");
            assert!(pulls.watched().is_empty());
        })
        .join()
        .expect("thread");
    }
}
