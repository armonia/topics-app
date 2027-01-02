//! `server/app-context/message-branches.ts`.

use serde_json::{json, Value};
use topics_server_core::rusqlite::types::Value as SqlValue;

use super::reads::LoadOpts;
use super::row::{self, js_string, nullish, object, text, truthy};
use super::statements as sql;
use super::writes::{Author, Params};
use super::{Message, Thread, ThreadError};

impl Thread<'_> {
    pub fn get_message_by_id(&self, id: &str) -> Result<Option<Message>, ThreadError> {
        Ok(row::first(self.db, sql::GET_MESSAGE_BY_ID, &[text(id)])?.map(|r| self.row_to_message(&r, LoadOpts::default())))
    }

    pub fn get_message_session_key(&self, id: &str) -> Result<Option<String>, ThreadError> {
        let found = row::first(self.db, sql::GET_MESSAGE_BY_ID, &[text(id)])?;
        Ok(found.filter(|r| r.truthy("session_key")).map(|r| r.string("session_key")))
    }

    fn next_branch_index(&self, parent_id: &str) -> Result<i64, ThreadError> {
        Ok(row::first(self.db, sql::GET_MAX_BRANCH_INDEX, &[text(parent_id)])?.and_then(|r| r.int("max_idx")).unwrap_or(-1) + 1)
    }

    fn set_active_branch(&self, parent_id: &str, session_key: &str, index: i64) -> Result<(), ThreadError> {
        row::run(self.db, sql::UPSERT_ACTIVE_BRANCH, &[text(parent_id), text(session_key), SqlValue::Integer(index)])?;
        Ok(())
    }

    /// A new sibling under `parent_id`, made the active one.
    pub fn create_branch_message(
        &self,
        session_key: &str,
        parent_id: &str,
        role: &str,
        content: &str,
        author: &Author,
    ) -> Result<Message, ThreadError> {
        self.transaction(|| {
            let max_order = self.max_sort_order(session_key)?;
            let index = self.next_branch_index(parent_id)?;
            let id = self.ports.new_id();
            let optional = |v: &Option<String>| v.clone().map(Value::from).unwrap_or(Value::Null);
            let stored = object(json!({
                "id": id,
                "role": role,
                "content": content,
                "timestamp": self.now_iso(),
                "parentId": parent_id,
                "branchIndex": index,
                "authorPersonId": optional(&author.person_id),
                "authorDeviceId": optional(&author.device_id),
            }));
            let params: Params = vec![
                ("id", text(&id)),
                ("session_key", text(session_key)),
                ("role", text(role)),
                ("content", text(content)),
                ("partial", SqlValue::Integer(0)),
                ("timestamp", nullish(stored.get("timestamp"))),
                ("sort_order", SqlValue::Integer(max_order + 1)),
                ("parent_id", text(parent_id)),
                ("branch_index", SqlValue::Integer(index)),
            ];
            self.insert(&params, &stored, None)?;
            self.set_active_branch(parent_id, session_key, index)?;
            Ok(stored)
        })
    }

    pub fn create_branch_partial_message(&self, session_key: &str, parent_id: &str) -> Result<Message, ThreadError> {
        self.transaction(|| {
            let max_order = self.max_sort_order(session_key)?;
            let index = self.next_branch_index(parent_id)?;
            let id = self.ports.new_id();
            let stored = object(json!({
                "id": id,
                "role": "assistant",
                "content": "",
                "timestamp": self.now_iso(),
                "partial": true,
                "streamedAt": self.now_iso(),
                "parentId": parent_id,
                "branchIndex": index,
            }));
            let params: Params = vec![
                ("id", text(&id)),
                ("session_key", text(session_key)),
                ("role", text("assistant")),
                ("content", text("")),
                ("partial", SqlValue::Integer(1)),
                ("streamed_at", nullish(stored.get("streamedAt"))),
                ("timestamp", nullish(stored.get("timestamp"))),
                ("sort_order", SqlValue::Integer(max_order + 1)),
                ("parent_id", text(parent_id)),
                ("branch_index", SqlValue::Integer(index)),
            ];
            self.insert(&params, &Message::new(), None)?;
            self.set_active_branch(parent_id, session_key, index)?;
            Ok(stored)
        })
    }

    /// Deletes a message and everything under it, and repairs the branches.
    /// `false` when the message does not exist.
    pub fn delete_message_subtree(&self, session_key: &str, message_id: &str) -> Result<bool, ThreadError> {
        let Some(msg) = self.get_message_by_id(message_id)? else { return Ok(false) };
        let deleted = msg.get("branchIndex").and_then(Value::as_i64).unwrap_or(0);
        let parent = msg.get("parentId").filter(|v| !v.is_null());
        let parent_key = parent.map(js_string).unwrap_or_else(|| "__root__".into());
        // The sibling queries test the parent for truth, not for null.
        let parent_id = parent.filter(|v| truthy(Some(v))).map(js_string);
        self.transaction(|| {
            let ids: Vec<SqlValue> = row::all(
                self.db,
                "WITH RECURSIVE sub(id) AS (SELECT id FROM messages WHERE id = ? AND session_key = ? \
                 UNION ALL SELECT m.id FROM messages m JOIN sub ON m.parent_id = sub.id) SELECT id FROM sub",
                &[text(message_id), text(session_key)],
            )?
            .iter()
            .map(|r| text(&r.string("id")))
            .collect();
            let marks = vec!["?"; ids.len()].join(",");
            let with = |first: SqlValue| -> Vec<SqlValue> { std::iter::once(first).chain(ids.iter().cloned()).collect() };
            row::run(self.db, &format!("DELETE FROM messages WHERE id IN ({marks})"), &ids)?;
            row::run(
                self.db,
                &format!("DELETE FROM active_branches WHERE session_key = ? AND parent_id IN ({marks})"),
                &with(text(session_key)),
            )?;
            row::run(self.db, &format!("DELETE FROM topic_pinned_messages WHERE message_id IN ({marks})"), &ids)?;
            row::run(self.db, &format!("DELETE FROM mentions WHERE message_id IN ({marks})"), &ids)?;
            row::run(
                self.db,
                &format!("UPDATE compaction_markers SET after_message_id = ? WHERE after_message_id IN ({marks})"),
                &with(nullish(parent)),
            )?;

            let siblings = match &parent_id {
                Some(p) => row::all(
                    self.db,
                    "SELECT id, branch_index FROM messages WHERE session_key = ? AND parent_id = ? ORDER BY branch_index ASC",
                    &[text(session_key), text(p)],
                )?,
                None => row::all(
                    self.db,
                    "SELECT id, branch_index FROM messages WHERE session_key = ? AND parent_id IS NULL ORDER BY branch_index ASC",
                    &[text(session_key)],
                )?,
            };
            for (i, sibling) in siblings.iter().enumerate() {
                if sibling.int("branch_index") != Some(i as i64) {
                    row::run(
                        self.db,
                        "UPDATE messages SET branch_index = ? WHERE id = ?",
                        &[SqlValue::Integer(i as i64), text(&sibling.string("id"))],
                    )?;
                }
            }
            if siblings.len() <= 1 {
                row::run(
                    self.db,
                    "DELETE FROM active_branches WHERE session_key = ? AND parent_id = ?",
                    &[text(session_key), text(&parent_key)],
                )?;
            } else {
                self.set_active_branch(&parent_key, session_key, deleted.min(siblings.len() as i64 - 1))?;
            }
            Ok(())
        })?;
        Ok(true)
    }

    /// A turn that produced nothing leaves nothing: the discarded id, or `None`.
    pub fn discard_if_empty_turn(&self, session_key: &str, message: Option<&Message>) -> Result<Option<String>, ThreadError> {
        let Some(msg) = message else { return Ok(None) };
        if !self.ports.is_empty_assistant_turn(&Value::Object(msg.clone())) {
            return Ok(None);
        }
        let id = msg.get("id").map(js_string).unwrap_or_default();
        // A lean `msg` carries neither column: look before deleting.
        let presence = row::first(self.db, sql::MESSAGE_BODY_PRESENCE, &[text(&id)])?;
        let has = |name: &str| presence.as_ref().is_some_and(|r| r.truthy(name));
        if has("has_tool_calls") {
            return Ok(None);
        }
        if has("has_blocks") {
            let found = row::first(self.db, sql::GET_MESSAGE_BLOCKS, &[text(&id)])?;
            let blocks = found.as_ref().and_then(|r| r.get("blocks")).and_then(|b| self.ports.decode_col(b));
            if !self.ports.is_empty_assistant_turn(&json!({ "role": "assistant", "blocks": blocks })) {
                return Ok(None);
            }
        }
        // Rows hang from it: an empty bubble costs less than a lost message.
        if row::first(self.db, sql::MESSAGE_HAS_CHILDREN, &[text(session_key), text(&id)])?.is_some() {
            return Ok(None);
        }
        Ok(self.delete_message_subtree(session_key, &id)?.then_some(id))
    }

    pub fn switch_active_branch(&self, session_key: &str, parent_id: &str, branch_index: i64) -> Result<(), ThreadError> {
        self.set_active_branch(parent_id, session_key, branch_index)
    }

    pub fn get_sibling_messages(&self, parent_id: &str) -> Result<Vec<Message>, ThreadError> {
        Ok(row::all(self.db, sql::GET_SIBLINGS, &[text(parent_id)])?
            .iter()
            .map(|r| self.row_to_message(r, LoadOpts::default()))
            .collect())
    }
}
