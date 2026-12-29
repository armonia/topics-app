//! `server/lib/turn-ceiling-door.ts`: the machine ceiling at the chat route's
//! door.
//!
//! A request from outside (an agent's `send_chat_message`, a channel) is
//! answered at once with `held` and sent again when its turn comes. Its copy is
//! written to disk, so a restart does not lose it.

use std::collections::HashSet;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::atomic_write::write_file_atomic;
use super::turn_ceiling::TurnCeiling;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldTurn {
    pub id: String,
    pub session_key: String,
    pub payload: String,
    /// Who sent it, proven when it arrived: the credential is not in the payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender: Option<Value>,
}

/// One row of the file: a message in line, or since when its session has been.
#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
enum Row {
    #[serde(rename_all = "camelCase")]
    Mark { session_key: String, since: i64 },
    Turn(HeldTurn),
}

/// Serialises every read-modify-write of the file.
static FILE: Mutex<()> = Mutex::new(());

/// The messages in line that nobody else keeps, and since when each session has
/// been in line, in one JSON file both servers write: the server restarts often.
#[derive(Debug, Clone)]
pub struct HeldFile(PathBuf);

impl HeldFile {
    pub fn new(path: PathBuf) -> Self {
        HeldFile(path)
    }

    /// A row of another shape is left out, never the rows beside it.
    fn rows(&self) -> Vec<Row> {
        let raw: Vec<Value> = std::fs::read(&self.0).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default();
        raw.into_iter().filter_map(|row| serde_json::from_value(row).ok()).collect()
    }

    fn rewrite(&self, edit: impl FnOnce(&mut Vec<Row>) -> bool) -> Result<(), String> {
        let _held = lock(&FILE);
        let mut rows = self.rows();
        if !edit(&mut rows) {
            return Ok(());
        }
        let written = serde_json::to_vec(&rows).map_err(|e| e.to_string()).and_then(|body| {
            if let Some(dir) = self.0.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            write_file_atomic(&self.0, &body, None).map_err(|e| e.to_string())
        });
        written.inspect_err(|error| eprintln!("[turn-ceiling] held turns not written: {error}"))
    }

    pub fn turns(&self) -> Vec<HeldTurn> {
        self.rows().into_iter().filter_map(|row| if let Row::Turn(turn) = row { Some(turn) } else { None }).collect()
    }

    fn change(&self, id: &str, add: Option<&HeldTurn>) -> Result<(), String> {
        self.rewrite(|rows| {
            rows.retain(|row| !matches!(row, Row::Turn(turn) if turn.id == id));
            rows.extend(add.cloned().map(Row::Turn));
            true
        })
    }

    pub fn marks(&self) -> Vec<(String, i64)> {
        self.rows().into_iter().filter_map(|row| if let Row::Mark { session_key, since } = row { Some((session_key, since)) } else { None }).collect()
    }

    /// A mark that is not written costs a session its place after a restart, no message.
    pub fn mark(&self, session: &str, since: i64) {
        let _ = self.rewrite(|rows| {
            rows.retain(|row| !matches!(row, Row::Mark { session_key, .. } if session_key == session));
            rows.push(Row::Mark { session_key: session.to_string(), since });
            true
        });
    }

    pub fn forget(&self, session: &str) {
        let _ = self.rewrite(|rows| {
            let before = rows.len();
            rows.retain(|row| !matches!(row, Row::Mark { session_key, .. } if session_key == session));
            rows.len() != before
        });
    }
}

/// The id prefix of a message the project pause holds: it waits for its project,
/// not for a place under the ceiling.
pub const PAUSED: &str = "pause\0";

/// Sends a message again: its session, its body and who sent it.
pub type SendHeld = Arc<dyn Fn(String, String, Option<Value>) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> + Send + Sync>;

/// The ceiling and the messages waiting at it. `ceiling` is `None` when it is
/// off: messages parked before must still go.
pub struct TurnDoor {
    ceiling: Option<Arc<TurnCeiling>>,
    file: HeldFile,
    waiting: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl TurnDoor {
    pub fn new(ceiling: Option<Arc<TurnCeiling>>, file: PathBuf) -> Self {
        TurnDoor { ceiling, file: HeldFile::new(file), waiting: Mutex::default() }
    }

    pub fn ceiling(&self) -> Option<&Arc<TurnCeiling>> {
        self.ceiling.as_ref()
    }

    /// The messages still on disk.
    pub fn held(&self) -> Vec<HeldTurn> {
        self.file.turns()
    }

    /// Writes a message somebody else will send: the project pause. `Err`: the
    /// disk did not take it, and nothing may answer that it is held.
    pub fn keep(&self, turn: &HeldTurn) -> Result<(), String> {
        self.file.change(&turn.id, Some(turn))
    }

    /// The message was taken by the chat: its copy goes.
    pub fn forget(&self, id: &str) {
        // A copy left behind is sent again and found already stored.
        let _ = self.file.change(id, None);
    }

    fn park(self: &Arc<Self>, ceiling: &Arc<TurnCeiling>, turn: HeldTurn, send: SendHeld) {
        if !lock(&self.waiting).insert(turn.id.clone()) {
            return;
        }
        let (place, door) = (ceiling.admit(&turn.session_key), self.clone());
        tokio::spawn(async move {
            place.await;
            // Out before the send: a send the route parks again takes the entry back.
            lock(&door.waiting).remove(&turn.id);
            // The copy on disk is the newest: the same key may have been parked again with another body.
            let turn = door.held().into_iter().find(|t| t.id == turn.id).unwrap_or(turn);
            door.deliver(turn, send).await;
        });
    }

    async fn deliver(&self, turn: HeldTurn, send: SendHeld) {
        match send(turn.session_key.clone(), turn.payload, turn.sender).await {
            Ok(()) => {
                if !lock(&self.waiting).contains(&turn.id) {
                    self.forget(&turn.id);
                }
            }
            // Still on disk: the next boot sends it.
            Err(error) => eprintln!("[turn-ceiling] the held turn of {} did not start: {error}", turn.session_key),
        }
    }

    /// True when the message was parked: the route answers 202 and starts
    /// nothing. `key` identifies it, so a repeated send is parked once. `Err`:
    /// it could not be written, and is not parked.
    pub fn hold(self: &Arc<Self>, session_key: &str, key: &str, payload: String, sender: Option<Value>, send: SendHeld) -> Result<bool, String> {
        let Some(ceiling) = self.ceiling.clone() else { return Ok(false) };
        if ceiling.try_admit(session_key) {
            return Ok(false);
        }
        let turn = HeldTurn { id: format!("{session_key}\u{0}{key}"), session_key: session_key.to_string(), payload, sender };
        self.file.change(&turn.id, Some(&turn))?;
        self.park(&ceiling, turn, send);
        Ok(true)
    }

    /// The messages a restart found still in line.
    pub fn restore(self: &Arc<Self>, send: SendHeld) {
        for turn in self.held().into_iter().filter(|t| !t.id.starts_with(PAUSED)) {
            match self.ceiling.clone() {
                Some(ceiling) => self.park(&ceiling, turn, send.clone()),
                // The ceiling was turned off since they were parked: nothing to wait for.
                None => {
                    let (door, send) = (self.clone(), send.clone());
                    tokio::spawn(async move { door.deliver(turn, send).await });
                }
            }
        }
    }

    /// Waits for a place if there is none; `on_wait` runs first. True when it
    /// had to wait.
    pub async fn wait_place(&self, session_key: &str, on_wait: impl FnOnce()) -> bool {
        let Some(ceiling) = &self.ceiling else { return false };
        if ceiling.try_admit(session_key) {
            return false;
        }
        let place = ceiling.admit(session_key);
        on_wait();
        place.await;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::turn_ceiling::{turn_ceiling_defaults, TurnCeilingHost};
    use super::*;

    struct Full(Mutex<Vec<String>>);
    impl TurnCeilingHost for Full {
        fn now_ms(&self) -> i64 {
            0
        }
        fn active_sessions(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }
        fn load_per_core(&self) -> Option<f64> {
            None
        }
    }

    type Sent = Arc<Mutex<Vec<(String, String, Option<Value>)>>>;

    fn sender(sent: Sent) -> SendHeld {
        Arc::new(move |session, payload, from| {
            sent.lock().unwrap().push((session, payload, from));
            Box::pin(async { Ok(()) })
        })
    }

    #[tokio::test]
    async fn a_parked_message_is_on_disk_survives_a_restart_and_is_sent_once() {
        let dir = std::env::temp_dir().join(format!("turn-door-{}", uuid::Uuid::new_v4()));
        let file = dir.join("held-turns.json");
        let host = Arc::new(Full(Mutex::new(vec!["busy".into()])));
        let mut config = turn_ceiling_defaults(1, Some("1"));
        config.poll_ms = 5;
        let sent = Sent::default();
        // The name of the chat that sent it: the credential that proved it is gone.
        let from = Some(serde_json::json!({ "sessionKey": "topic:from" }));
        let before = Arc::new(TurnDoor::new(Some(Arc::new(TurnCeiling::new(host.clone(), config))), file.clone()));
        assert_eq!(before.hold("topic:a", "k1", "body".into(), from.clone(), sender(sent.clone())), Ok(true));
        assert_eq!(before.hold("topic:a", "k1", "body".into(), from.clone(), sender(sent.clone())), Ok(true));
        assert_eq!(before.held().len(), 1);
        before.ceiling().unwrap().stop();

        let after = Arc::new(TurnDoor::new(Some(Arc::new(TurnCeiling::new(host.clone(), config))), file));
        after.restore(sender(sent.clone()));
        assert!(sent.lock().unwrap().is_empty());
        host.0.lock().unwrap().clear();
        for _ in 0..400 {
            if after.held().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(*sent.lock().unwrap(), [("topic:a".to_string(), "body".to_string(), from)]);
        assert!(after.held().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A file where the folder should be: nothing can be written.
    #[tokio::test]
    async fn a_message_the_disk_does_not_take_is_not_parked() {
        let dir = std::env::temp_dir().join(format!("turn-unwritable-{}", uuid::Uuid::new_v4()));
        std::fs::write(&dir, "in the way").unwrap();
        let mut config = turn_ceiling_defaults(1, Some("1"));
        config.poll_ms = 5;
        let ceiling = TurnCeiling::new(Arc::new(Full(Mutex::new(vec!["busy".into()]))), config);
        let door = Arc::new(TurnDoor::new(Some(Arc::new(ceiling)), dir.join("held-turns.json")));
        assert!(door.hold("topic:a", "k1", "body".into(), None, sender(Sent::default())).is_err());
        assert!(door.keep(&HeldTurn { id: format!("{PAUSED}k"), session_key: "topic:a".into(), payload: "body".into(), sender: None }).is_err());
        std::fs::remove_file(dir).unwrap();
    }

    /// Bun writes the line marks in the same file: they are not messages, and
    /// they never cost the messages beside them.
    #[test]
    fn the_marks_of_the_line_and_the_held_messages_share_the_file() {
        let dir = std::env::temp_dir().join(format!("turn-marks-{}", uuid::Uuid::new_v4()));
        let file = HeldFile::new(dir.join("held-turns.json"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("held-turns.json"), r#"[{"id":"m","sessionKey":"a","payload":"{}"},{"sessionKey":"a","since":1},{"odd":true}]"#).unwrap();
        assert_eq!(file.turns().iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["m"]);
        assert_eq!(file.marks(), [("a".to_string(), 1)]);
        file.change("m", None).unwrap();
        assert_eq!(file.marks(), [("a".to_string(), 1)]);
        file.mark("b", 2);
        file.forget("a");
        assert_eq!(file.marks(), [("b".to_string(), 2)]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
