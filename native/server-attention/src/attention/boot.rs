//! Where the store reads its re-read inputs at every start
//! (`server/attention/boot-reader.ts`). The database is only read here.

use std::collections::HashSet;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use super::card_sync::first_question;
use super::store::BootReader;
use crate::api::{terminal_id_of_subject, topic_id_of_subject};
use crate::ports::BootSources;

pub struct DbBootReader<'a> {
    pub db: &'a Connection,
    pub sources: &'a dyn BootSources,
}

impl DbBootReader<'_> {
    fn session_of(&self, subject: &str) -> Option<String> {
        self.sources.topic(topic_id_of_subject(subject)?)?.0.filter(|k| !k.is_empty())
    }

    fn terminal(&self, id: &str) -> Result<Option<Option<String>>, String> {
        self.db.query_row("SELECT status FROM terminal_sessions WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional().map_err(|e| e.to_string())
    }

    fn waiting_cards(&self) -> rusqlite::Result<Vec<Value>> {
        let mut statement = self.db.prepare(
            "SELECT id, project_id, text, status, dispatch_error, review_at, updated_at FROM tasks
              WHERE archived = 0 AND (status = 'review' OR (status = 'backlog' AND dispatch_state IN ('failed', 'blocked', 'waited_out'))
                OR (status != 'done' AND id IN (SELECT task_id FROM open_questions WHERE status = 'open')))",
        )?;
        let rows = statement
            .query_map([], |r| {
                let s = |i: usize| r.get::<_, Option<String>>(i);
                Ok(json!({ "id": s(0)?, "projectId": s(1)?, "text": s(2)?, "status": s(3)?, "dispatchError": s(4)?, "reviewAt": s(5)?, "updatedAt": s(6)? }))
            })?
            .collect();
        rows
    }
}

impl BootReader for DbBootReader<'_> {
    fn live_process(&self, subject: &str) -> Result<bool, String> {
        if topic_id_of_subject(subject).is_some() {
            return Ok(self.session_of(subject).is_some_and(|k| self.sources.cli_has_work(&k)));
        }
        match terminal_id_of_subject(subject) {
            Some(id) => Ok(self.terminal(id)?.is_some_and(|status| status.as_deref() != Some("dormant"))),
            None => Ok(true),
        }
    }

    fn command_owed(&self, subject: &str) -> Result<bool, String> {
        Ok(self.session_of(subject).is_some_and(|k| self.sources.command_owes_wake(&k)))
    }

    fn subagent_owed(&self, subject: &str) -> Result<bool, String> {
        Ok(self.session_of(subject).is_some_and(|k| self.sources.subagent_owes_wake(&k)))
    }

    fn plan_waiting(&self, subject: &str, tool_call_id: &str) -> Result<bool, String> {
        Ok(self.session_of(subject).is_some_and(|k| self.sources.plan_waiting(&k, tool_call_id)))
    }

    /// Who waits for a person is decided by the task service, not here.
    fn cards(&self) -> Result<Vec<Value>, String> {
        let mut out = Vec::new();
        for r in self.waiting_cards().map_err(|e| e.to_string())? {
            let Some(id) = r["id"].as_str() else { continue };
            let Some(reason) = self.sources.wait_on_person(id).unwrap_or(None) else { continue };
            let title = r["text"].clone();
            if r["status"] == "review" {
                let since = if r["reviewAt"].is_null() { &r["updatedAt"] } else { &r["reviewAt"] };
                out.push(json!({ "taskId": id, "status": "review", "since": since, "projectId": r["projectId"], "title": title }));
            } else if let Some((at, asked)) = first_question(self.db, id) {
                out.push(json!({ "taskId": id, "status": "question", "since": at, "detail": asked, "projectId": r["projectId"], "title": title }));
            } else if reason == "parked" {
                out.push(json!({ "taskId": id, "status": "parked", "since": r["updatedAt"], "detail": r["dispatchError"], "projectId": r["projectId"], "title": title }));
            }
        }
        Ok(out)
    }

    fn archived(&self, subjects: &[String]) -> Result<HashSet<String>, String> {
        let gone = |s: &&String| topic_id_of_subject(s).is_some_and(|id| self.sources.topic(id).is_none_or(|(_, archived)| archived));
        Ok(subjects.iter().filter(gone).cloned().collect())
    }

    fn closed(&self, subjects: &[String]) -> Result<HashSet<String>, String> {
        let mut out = HashSet::new();
        for subject in subjects {
            if let Some(id) = terminal_id_of_subject(subject) {
                if self.terminal(id)?.is_none() {
                    out.insert(subject.clone());
                }
            }
        }
        Ok(out)
    }

    fn dispatched(&self) -> Result<Vec<String>, String> {
        Ok(self.sources.dispatched_subjects())
    }
}
