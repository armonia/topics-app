//! `routes/command-process-lifecycle.ts`: what a closing group does to its row,
//! and the card and topic stops. Reads `tasks` and `task_attempts`, writes none.

use std::sync::{Arc, Weak};
use std::thread::JoinHandle;

use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OptionalExtension};

use super::groups::GroupHooks;
use super::state::{Commands, ScriptProcess, Status};
use crate::api::commands::CommandProcessGroup;

/// `createCommandGroupHooks` for the registry's rows.
pub struct GroupRow(pub(crate) Weak<Commands>);

impl GroupHooks for GroupRow {
    fn on_retiring(&self, group: &CommandProcessGroup) {
        let Some(commands) = self.0.upgrade() else { return };
        commands.with(|state, effects| {
            let Some(row) = state.row_mut(&group.process_id) else { return };
            match row.cmd.as_mut() {
                Some(cmd) => {
                    cmd.closing = Some(true);
                    cmd.stop_failed = Some(false);
                    cmd.wake = false;
                }
                None => {
                    row.closing = true;
                    row.stop_failed = false;
                }
            }
            commands.publish_change(state, effects, &group.process_id);
        });
    }

    fn on_settled(&self, group: &CommandProcessGroup, stopped: bool) {
        let Some(commands) = self.0.upgrade() else { return };
        let id = group.process_id.as_str();
        commands.with(|state, effects| {
            let Some(row) = state.row_mut(id) else { return };
            let running = row.status == Status::Running;
            let end = |row: &mut ScriptProcess| {
                row.status = Status::Error;
                row.exit_code = Some(-1);
                row.completed_at = Some(js::iso_time(js::now_ms()));
            };
            if let Some(cmd) = row.cmd.as_mut() {
                cmd.closing = Some(false);
                cmd.stop_failed = Some(!stopped);
                cmd.wake = false;
                if stopped {
                    cmd.stopped = Some(true);
                    if running {
                        commands.finish_locked(state, effects, id, false);
                        return;
                    }
                    end(row);
                }
            } else {
                row.closing = false;
                row.stop_failed = !stopped;
                if stopped && running {
                    end(row);
                    if let Some(row) = state.take_running(id) {
                        commands.push_recent(state, row);
                    }
                }
            }
            commands.publish_change(state, effects, id);
        });
    }
}

/// `cardIdForTopic`.
pub fn card_id_for_topic(db: &Connection, topic_id: Option<&str>) -> Option<String> {
    let topic = topic_id.filter(|t| !t.is_empty())?;
    let one = |sql: &str| db.query_row(sql, [topic], |r| r.get::<_, String>(0)).optional();
    // Fan-out attempt topics are indexed separately from the assigned topic.
    if let Ok(Some(id)) = one("SELECT id FROM tasks WHERE assigned_topic_id = ? ORDER BY updated_at DESC LIMIT 1") {
        return Some(id);
    }
    one("SELECT task_id AS id FROM task_attempts WHERE topic_id = ? LIMIT 1").ok().flatten()
}

fn card_is_closed(db: &Connection, card: &str) -> bool {
    let row = db
        .query_row("SELECT status, archived FROM tasks WHERE id = ?", [card], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, topics_server_core::rusqlite::types::Value>(1)?))
        })
        .optional();
    match row {
        Ok(None) => true,
        Ok(Some((status, archived))) => status.as_deref() == Some("done") || archived == topics_server_core::rusqlite::types::Value::Integer(1),
        Err(_) => false,
    }
}

impl Commands {
    /// `createCommandGroupHooks` over this registry.
    pub fn hooks(&self) -> GroupRow {
        GroupRow(self.me.clone())
    }

    /// Stops every registered group `matches` picks; TERM is sent before this returns.
    fn close_groups(&self, matches: impl Fn(&CommandProcessGroup) -> bool) -> Vec<JoinHandle<bool>> {
        self.load_registry();
        let groups: &Arc<_> = &self.groups;
        groups.list().iter().filter(|g| matches(g)).map(|g| groups.close_in_background(g, self.hooks())).collect()
    }

    /// `stopCardCommandProcesses`.
    pub fn stop_card_command_processes(&self, card_id: &str) -> Vec<JoinHandle<bool>> {
        self.close_groups(|g| g.card_id.as_deref() == Some(card_id))
    }

    /// `stopTopicCommandProcesses`.
    pub fn stop_topic_command_processes(&self, topic_id: &str) -> Vec<JoinHandle<bool>> {
        self.close_groups(|g| g.topic_id.as_deref() == Some(topic_id))
    }

    /// `reconcileClosedCommandProcesses`: the groups of cards done, archived or gone.
    pub fn reconcile_closed_command_processes(&self, db: &Connection) -> Vec<JoinHandle<bool>> {
        self.close_groups(|g| g.card_id.as_deref().is_some_and(|c| !c.is_empty() && card_is_closed(db, c)))
    }
}
