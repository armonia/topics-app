//! One subject as the store holds it (`server/attention/entry.ts`).

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;

use super::compose::{Card, Hold, TaskMap};
use super::js::{or_null, text};

/// The saved part of a subject: one row of `subject_attention`.
#[derive(Debug, Clone)]
pub struct SavedRow {
    pub subject: String,
    pub state: String,
    pub reason: Option<String>,
    pub outcome: Option<String>,
    pub detail: Option<String>,
    pub since: String,
    pub epoch: i64,
    pub epoch_cause: Option<String>,
    pub seen_epoch: i64,
    /// `{id, outcome, at, detail?, late?}`, keys kept as written.
    pub last_turn: Option<Map<String, Value>>,
    pub seen_at: Option<String>,
    pub background: TaskMap,
    pub updated_at: String,
}

impl SavedRow {
    pub(crate) fn last_at(&self) -> Option<&str> {
        self.last_turn.as_ref().and_then(|t| text(t, "at"))
    }

    pub(crate) fn last_id(&self) -> Option<&str> {
        self.last_turn.as_ref().and_then(|t| text(t, "id"))
    }

    /// [`SavedRow::key`] as a number: one is kept for every subject of the table.
    pub(crate) fn fingerprint(&self) -> u64 {
        let mut hasher = std::hash::DefaultHasher::new();
        self.key().hash(&mut hasher);
        hasher.finish()
    }

    /// What a row says, without the time it was written (`rowKey`).
    fn key(&self) -> String {
        stringify(&json!([
            self.state, or_null(self.reason.as_deref()), or_null(self.outcome.as_deref()), or_null(self.detail.as_deref()), self.since, self.epoch,
            or_null(self.epoch_cause.as_deref()), self.seen_epoch, self.last_turn, or_null(self.seen_at.as_deref()), self.background,
        ]))
    }
}

#[derive(Debug, Clone)]
pub struct LiveCard {
    pub card: Card,
    /// The words of its announce, which the task service knows.
    pub words: Option<Map<String, Value>>,
    pub project_id: Option<String>,
    pub title: Option<String>,
}

/// The re-read part: gone at a restart.
#[derive(Debug, Clone, Default)]
pub struct LiveInputs {
    pub archived: bool,
    pub deleted: bool,
    pub closed: bool,
    pub dispatched: bool,
    /// Open waits by source, in the order they were opened.
    pub holds: Vec<(String, Hold)>,
    /// Boxed: most of the subjects held have none.
    pub card: Option<Box<LiveCard>>,
    pub turn_open: bool,
    /// When the open turn began. `SavedRow::since` cannot say it: a chat with a wait
    /// of its own stays `working` between its turns, for days.
    pub turn_since: Option<String>,
    pub background_grace: bool,
}

impl LiveInputs {
    pub(crate) fn hold(&self, source: &str) -> Option<&Hold> {
        self.holds.iter().find(|(s, _)| s == source).map(|(_, h)| h)
    }

    pub(crate) fn drop_hold(&mut self, source: &str) {
        self.holds.retain(|(s, _)| s != source);
    }
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub row: SavedRow,
    pub live: LiveInputs,
    /// When the grace ends, and the order it was armed in.
    pub grace: Option<(i64, u64)>,
    /// What the last frame said.
    pub sent_key: Option<String>,
    /// The row as the table holds it, as [`SavedRow::fingerprint`]; `None`: write it.
    pub saved_key: Option<u64>,
    /// The waits open when the server stopped, by kind.
    pub carried_holds: HashMap<String, String>,
    pub carried_text: Option<String>,
    pub same_epoch_causes: HashSet<String>,
    pub last_turn_live: bool,
    pub engaged: bool,
    /// Ids whose end was read, oldest first; `true`: a late read read it.
    pub finished_tasks: Vec<(String, bool)>,
    /// The tasks the row held when it was loaded.
    pub restored: HashSet<String>,
}

impl Entry {
    pub(crate) fn new(row: SavedRow) -> Self {
        Self {
            row,
            live: LiveInputs::default(),
            grace: None,
            sent_key: None,
            saved_key: None,
            carried_holds: HashMap::new(),
            carried_text: None,
            same_epoch_causes: HashSet::new(),
            last_turn_live: false,
            engaged: false,
            finished_tasks: Vec::new(),
            restored: HashSet::new(),
        }
    }

    /// An entry read from the table, with what the row carries across the restart (`carriedOf`).
    pub(crate) fn loaded(row: SavedRow, renamed: bool) -> Self {
        let mut e = Self::new(row);
        e.saved_key = (!renamed).then(|| e.row.fingerprint());
        e.restored = e.row.background.keys().cloned().collect();
        let row = &e.row;
        if let (Some(cause), Some(reason)) = (&row.epoch_cause, row.reason.as_deref().filter(|r| !r.is_empty())) {
            if let Some(id) = cause.strip_prefix(&format!("hold:{reason}:")).filter(|id| !id.is_empty()) {
                if row.state == "needs-you" {
                    e.carried_holds = HashMap::from([(reason.to_string(), id.to_string())]);
                    e.carried_text = row.detail.clone();
                    e.same_epoch_causes = HashSet::from([cause.clone()]);
                }
            }
        }
        e
    }
}
