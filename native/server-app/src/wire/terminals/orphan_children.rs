//! Sub-agents in a terminal that outlived their parent: a chat archived or gone, a card with no agent
//! any more. A terminal parent takes its children along by itself, a chat does not.

use std::sync::{Arc, Weak};
use std::time::Duration;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_prompt::service::PromptService;
use topics_server_shared::services::agent_census::orphan_child_sessions;
use topics_server_terminals::api::TerminalsHandle;

use crate::App;

/// The beat of the cards: the parent is found gone as soon as it is.
const EVERY: Duration = Duration::from_secs(5);

/// Closes each one by the id of its terminal: the bridge ends the process it started for it, and
/// no process is looked for by number. Blocking. How many were closed.
fn sweep(app: &App) -> usize {
    let Some(terminals) = app.services.find::<TerminalsHandle>() else { return 0 };
    let orphans = match app.ctx.db.read_blocking(orphan_child_sessions) {
        Ok(found) => found,
        Err(why) => {
            eprintln!("[terminals] the children without a parent were not read: {why}");
            return 0;
        }
    };
    let prompt = app.services.find::<PromptService>();
    let mut closed = 0;
    for id in orphans {
        // A delivered card whose chat a person still talks to has a parent at work.
        let key = id.clone();
        let parent = app
            .ctx
            .db
            .read_blocking(move |db| db.query_row("SELECT parent_session_key FROM terminal_sessions WHERE id = ?", [key], |r| r.get::<_, Option<String>>(0)).optional())
            .ok()
            .flatten()
            .flatten();
        let Some(parent) = parent else { continue };
        if prompt.as_ref().is_some_and(|p| p.streams().is_streaming(&parent).is_some()) {
            continue;
        }
        if terminals.0.retire_swept(&id) {
            println!("[terminals] the sub-agent {id} was closed: its parent {parent} is archived, gone or has no agent any more");
            closed += 1;
        }
    }
    closed
}

async fn run(weak: Weak<App>) {
    let mut beat = tokio::time::interval(EVERY);
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        beat.tick().await;
        let Some(app) = weak.upgrade() else { return };
        // Before the roster of the boot is compared with the bridge, a living child has no process to close.
        if !app.services.find::<TerminalsHandle>().is_some_and(|t| t.0.roster_reconciled()) {
            continue;
        }
        if let Err(why) = tokio::task::spawn_blocking(move || sweep(&app)).await {
            eprintln!("[terminals] the round of the children without a parent failed: {why}");
        }
    }
}

pub(super) fn start(app: &Arc<App>) {
    tokio::spawn(run(Arc::downgrade(app)));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers SUBAGENT-44
    #[tokio::test(flavor = "multi_thread")]
    async fn only_the_children_without_a_parent_are_closed() {
        let app = crate::wire::nodes::test_app("orphan-children");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES
                       ('openchat', 'n', 'a', 'topic:openchat', 'x', 'x', 0), ('archived', 'n', 'b', 'topic:archived', 'x', 'x', 1),
                       ('workcard', 'n', 'c', 'topic:workcard', 'x', 'x', 0), ('donecard', 'n', 'd', 'topic:donecard', 'x', 'x', 0),
                       ('talkcard', 'n', 'e', 'topic:talkcard', 'x', 'x', 0);
                     INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES
                       ('1', 'p', 'x', 'in_progress', 'workcard', 'x', 'x'), ('2', 'p', 'x', 'review', 'donecard', 'x', 'x'),
                       ('3', 'p', 'x', 'review', 'talkcard', 'x', 'x');
                     INSERT INTO terminal_sessions (id, name, cwd, type, created_at, parent_session_key) VALUES
                       ('of-open', 'n', '/w', 'claude-code', 'x', 'topic:openchat'), ('of-archived', 'n', '/w', 'claude-code', 'x', 'topic:archived'),
                       ('of-work', 'n', '/w', 'claude-code', 'x', 'topic:workcard'), ('of-done', 'n', '/w', 'claude-code', 'x', 'topic:donecard'),
                       ('of-talk', 'n', '/w', 'claude-code', 'x', 'topic:talkcard'), ('of-nobody', 'n', '/w', 'shell', 'x', NULL),
                       ('of-gone', 'n', '/w', 'claude-code', 'x', 'topic:deleted0');",
                )
            })
            .await
            .expect("rows");
        crate::wire::prompt::start(&app);
        let prompt = app.services.get::<PromptService>();
        app.ctx.db.write(move |db| Ok(prompt.streams().start_stream(&prompt.thread(db), "topic:talkcard", "m1", None, false, false))).await.expect("open turn");

        let owner = app.clone();
        let closed = tokio::task::spawn_blocking(move || sweep(&owner)).await.expect("sweep");
        let left: Vec<String> = app
            .ctx
            .db
            .read(|db| db.prepare("SELECT id FROM terminal_sessions ORDER BY id")?.query_map([], |r| r.get(0))?.collect())
            .await
            .expect("sessions");
        assert_eq!((closed, left), (3, ["of-nobody", "of-open", "of-talk", "of-work"].map(String::from).to_vec()));
    }
}
