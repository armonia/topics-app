//! `lib/turn-body-persist.ts`: the one door through which the body of a turn
//! reaches its row. WHAT is written is here; WHEN is the throttle's port. The
//! rule of this file: text that arrived is owed until a write carries it.

use serde_json::{json, Map, Value};

use super::js_values::{kind, length};
use crate::ports::{PersistThrottle, ReattachMerge, RowWriter};

/// The body of the live turn as it is now; read at write time, never copied
/// by the persister.
#[derive(Debug, Default, Clone)]
pub struct LiveBody {
    pub content: String,
    pub thinking: String,
    pub blocks: Vec<Value>,
    /// How many tool calls this handler has seen, for the reattach merge.
    pub tracked_tools: u64,
    /// The row as it was before a reattach started (the object Bun calls
    /// `RowSnapshot`); `None` outside a reattach.
    pub reattach_snapshot: Option<Value>,
}

pub struct TurnBodyPersist<T: PersistThrottle> {
    session_key: String,
    row_id: String,
    throttle: T,
    owes_text: bool,
    written_mark: (usize, usize, usize),
    last_size: u64,
}

fn mark(body: &LiveBody) -> (usize, usize, usize) {
    (length(&body.content), length(&body.thinking), body.blocks.len())
}

impl<T: PersistThrottle> TurnBodyPersist<T> {
    /// `row_id`: the turn's own row, which every write targets.
    pub fn new(session_key: impl Into<String>, row_id: impl Into<String>, throttle: T) -> Self {
        Self {
            session_key: session_key.into(),
            row_id: row_id.into(),
            throttle,
            owes_text: false,
            // Bun starts from an empty string, which no mark equals.
            written_mark: (usize::MAX, 0, 0),
            last_size: 0,
        }
    }

    pub fn row_id(&self) -> &str {
        &self.row_id
    }

    pub fn throttle(&self) -> &T {
        &self.throttle
    }

    fn write_now(&mut self, body: &LiveBody, with_text: bool, writer: &mut dyn RowWriter, merge: &dyn ReattachMerge) -> Result<(), String> {
        let now = mark(body);
        let timeline = (!body.blocks.is_empty()).then(|| Value::Array(body.blocks.clone()));
        let mut updates = Map::new();
        let thinking = (!body.thinking.is_empty()).then(|| json!(body.thinking));
        let Some(snapshot) = &body.reattach_snapshot else {
            if with_text {
                updates.insert("content".into(), json!(body.content));
                updates.extend(thinking.map(|t| ("thinking".to_string(), t)));
            }
            updates.extend(timeline.map(|t| ("blocks".to_string(), t)));
            writer.update_last_message(&self.session_key, Value::Object(updates), &self.row_id)?;
            if with_text {
                self.written_mark = now;
            }
            return Ok(());
        };
        let mut produced = Map::new();
        produced.insert("content".into(), json!(body.content));
        produced.extend(thinking.map(|t| ("thinking".to_string(), t)));
        produced.insert("trackedTools".into(), json!(body.tracked_tools));
        produced.insert("blocks".into(), Value::Array(body.blocks.clone()));
        let merged = merge.merge_progress(snapshot, &Value::Object(produced));
        for key in ["content", "thinking"] {
            updates.extend(merged.get(key).map(|v| (key.to_string(), v.clone())));
        }
        let blocks = merged.get("blocks").filter(|b| !b.is_null()).cloned().or(timeline);
        updates.extend(blocks.map(|b| ("blocks".to_string(), b)));
        writer.update_last_message(&self.session_key, Value::Object(updates), &self.row_id)?;
        self.written_mark = now;
        Ok(())
    }

    fn do_write(&mut self, body: &LiveBody, size: u64, writer: &mut dyn RowWriter, merge: &dyn ReattachMerge) -> Result<(), String> {
        let with_text = self.owes_text;
        self.owes_text = false;
        match self.write_now(body, with_text, writer, merge) {
            Ok(()) => {
                self.throttle.written(size);
                Ok(())
            }
            Err(error) => {
                // Not written: the text is still owed by the retry.
                self.owes_text |= with_text;
                self.throttle.failed(size);
                Err(error)
            }
        }
    }

    /// Asks for the body to be persisted. `size_bytes` only decides when.
    pub fn request(&mut self, body: &LiveBody, with_text: bool, size_bytes: u64, force: bool, writer: &mut dyn RowWriter, merge: &dyn ReattachMerge) -> Result<(), String> {
        self.last_size = size_bytes;
        self.owes_text |= with_text;
        if self.throttle.persist(size_bytes, force) {
            self.do_write(body, size_bytes, writer, merge)?;
        }
        Ok(())
    }

    /// The deferred write's timer fired.
    pub fn fire_deferred(&mut self, body: &LiveBody, writer: &mut dyn RowWriter, merge: &dyn ReattachMerge) -> Result<(), String> {
        match self.throttle.deferred_due() {
            Some(size) => self.do_write(body, size, writer, merge),
            None => Ok(()),
        }
    }

    /// Writes the whole body now, text included, only when the row is behind.
    pub fn flush(&mut self, body: &LiveBody, writer: &mut dyn RowWriter, merge: &dyn ReattachMerge) -> Result<(), String> {
        if !self.throttle.has_pending() && mark(body) == self.written_mark {
            return Ok(());
        }
        self.owes_text = true;
        let size = self.last_size;
        if self.throttle.persist(size, true) {
            self.do_write(body, size, writer, merge)?;
        }
        Ok(())
    }

    /// The turn closes on a failure: write the work still owed, then stop. A
    /// body of banners alone (`woken`, `ripreso`) is not work.
    pub fn stop(&mut self, body: &LiveBody, writer: &mut dyn RowWriter, merge: &dyn ReattachMerge) -> Result<(), String> {
        let worked = !body.content.is_empty()
            || !body.thinking.is_empty()
            || body.blocks.iter().any(|b| !matches!(kind(b), "woken" | "ripreso"));
        if worked {
            // A write that fails leaves the writer running, as in Bun: the
            // change stays owed.
            self.flush(body, writer, merge)?;
        }
        self.throttle.dispose();
        Ok(())
    }

    /// Drops a write still owed: every caller rewrites the row whole right after.
    pub fn dispose(&mut self) {
        self.throttle.dispose();
    }
}
