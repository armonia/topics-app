//! `server/lib/turn-ceiling-door.ts`: the machine ceiling at the chat route's
//! door.
//!
//! A request from outside (an agent's `send_chat_message`, a channel) is
//! answered at once with `held` and sent again when its turn comes. Its copy is
//! written to disk, so a restart does not lose it.
//!
//! The messages one sender left in line for one chat go out TOGETHER, as one.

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

    fn rewrite(&self, edit: impl FnOnce(&mut Vec<Row>) -> bool) {
        let _held = lock(&FILE);
        let mut rows = self.rows();
        if !edit(&mut rows) {
            return;
        }
        let written = serde_json::to_vec(&rows).map_err(|e| e.to_string()).and_then(|body| {
            if let Some(dir) = self.0.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            write_file_atomic(&self.0, &body, None).map_err(|e| e.to_string())
        });
        if let Err(error) = written {
            eprintln!("[turn-ceiling] held turns not written: {error}");
        }
    }

    pub fn turns(&self) -> Vec<HeldTurn> {
        self.rows().into_iter().filter_map(|row| if let Row::Turn(turn) = row { Some(turn) } else { None }).collect()
    }

    fn change(&self, id: &str, add: Option<&HeldTurn>) {
        self.rewrite(|rows| {
            rows.retain(|row| !matches!(row, Row::Turn(turn) if turn.id == id));
            rows.extend(add.cloned().map(Row::Turn));
            true
        });
    }

    pub fn marks(&self) -> Vec<(String, i64)> {
        self.rows().into_iter().filter_map(|row| if let Row::Mark { session_key, since } = row { Some((session_key, since)) } else { None }).collect()
    }

    pub fn mark(&self, session: &str, since: i64) {
        self.rewrite(|rows| {
            rows.retain(|row| !matches!(row, Row::Mark { session_key, .. } if session_key == session));
            rows.push(Row::Mark { session_key: session.to_string(), since });
            true
        });
    }

    pub fn forget(&self, session: &str) {
        self.rewrite(|rows| {
            let before = rows.len();
            rows.retain(|row| !matches!(row, Row::Mark { session_key, .. } if session_key == session));
            rows.len() != before
        });
    }
}

/// Sends a message again: its session, its body and who sent it.
pub type SendHeld = Arc<dyn Fn(String, String, Option<Value>) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> + Send + Sync>;

/// `SERVER_FIELDS` of `user-row-marks.ts`.
const SERVER_FIELDS: [&str; 8] = ["goalNudge", "hookNudge", "toolBudgetResume", "processExit", "subagentResults", "subagentResultsShown", "cardOutcome", "scheduledJob"];

/// What two held messages must share to leave as one; `None` for one that goes alone.
fn merge_key(turn: &HeldTurn) -> Option<String> {
    let mut who = turn.sender.as_ref()?.as_object()?.clone();
    if !["sessionKey", "party", "route"].iter().any(|k| who.get(*k).is_some_and(|v| !v.is_null())) {
        return None;
    }
    // The sender's row in flight differs from one message to the next: the first one's stays.
    who.remove("sourceMessageId");
    let mut rest: Value = serde_json::from_str(&turn.payload).ok()?;
    let body = rest.as_object_mut()?;
    body.remove("clientMessageId");
    // The server's own requests carry marks that mean one thing each.
    if SERVER_FIELDS.iter().any(|k| body.contains_key(*k)) {
        return None;
    }
    let messages = body.remove("messages")?;
    let [message] = messages.as_array()?.as_slice() else { return None };
    let said = message["content"].as_str()?;
    if message["role"] != "user" || said.trim_start().starts_with('/') {
        return None;
    }
    Some(serde_json::json!([turn.session_key, who, rest]).to_string())
}

/// The bodies of several held messages as the one of the first.
fn merged(first: &HeldTurn, rest: &[HeldTurn]) -> Option<HeldTurn> {
    let total = rest.len() + 1;
    let said: Vec<String> = std::iter::once(first)
        .chain(rest)
        .enumerate()
        .filter_map(|(i, turn)| {
            let body: Value = serde_json::from_str(&turn.payload).ok()?;
            Some(format!("[message {} of {total}]\n{}", i + 1, body["messages"][0]["content"].as_str()?))
        })
        .collect();
    let mut body: Value = serde_json::from_str(&first.payload).ok()?;
    body["messages"][0]["content"] = format!("{total} messages sent while this chat could not take them, oldest first.\n\n{}", said.join("\n\n")).into();
    Some(HeldTurn { payload: body.to_string(), ..first.clone() })
}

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

    fn park(self: &Arc<Self>, ceiling: &Arc<TurnCeiling>, turn: HeldTurn, send: SendHeld) {
        if !lock(&self.waiting).insert(turn.id.clone()) {
            return;
        }
        let (place, door) = (ceiling.admit(&turn.session_key), self.clone());
        tokio::spawn(async move {
            place.await;
            // Gone already: it left with another message of its sender.
            if !lock(&door.waiting).contains(&turn.id) {
                return;
            }
            // The copy on disk is the newest: the same key may have been parked again with another body.
            let turn = door.held().into_iter().find(|t| t.id == turn.id).unwrap_or(turn);
            let turn = door.take_the_rest(turn);
            // Out before the send: a send the route parks again takes the entry back.
            lock(&door.waiting).remove(&turn.id);
            door.deliver(turn, send).await;
        });
    }

    /// `turn`, carrying every other message of the same sender still in line for
    /// the same chat. It is written before the others are taken off the disk: a
    /// stop in between repeats a message, it loses none.
    fn take_the_rest(&self, turn: HeldTurn) -> HeldTurn {
        let Some(key) = merge_key(&turn) else { return turn };
        let mut waiting = lock(&self.waiting);
        let rest: Vec<HeldTurn> = self.held().into_iter().filter(|t| t.id != turn.id && waiting.contains(&t.id) && merge_key(t).as_ref() == Some(&key)).collect();
        if rest.is_empty() {
            return turn;
        }
        let Some(all) = merged(&turn, &rest) else { return turn };
        self.file.change(&all.id, Some(&all));
        for other in rest {
            waiting.remove(&other.id);
            self.file.change(&other.id, None);
        }
        all
    }

    async fn deliver(&self, turn: HeldTurn, send: SendHeld) {
        match send(turn.session_key.clone(), turn.payload, turn.sender).await {
            Ok(()) => {
                if !lock(&self.waiting).contains(&turn.id) {
                    self.file.change(&turn.id, None);
                }
            }
            // Still on disk: the next boot sends it.
            Err(error) => eprintln!("[turn-ceiling] the held turn of {} did not start: {error}", turn.session_key),
        }
    }

    /// True when the message was parked: the route answers 202 and starts
    /// nothing. `key` identifies it, so a repeated send is parked once.
    pub fn hold(self: &Arc<Self>, session_key: &str, key: &str, payload: String, sender: Option<Value>, send: SendHeld) -> bool {
        let Some(ceiling) = self.ceiling.clone() else { return false };
        if ceiling.try_admit(session_key) {
            return false;
        }
        let turn = HeldTurn { id: format!("{session_key}\u{0}{key}"), session_key: session_key.to_string(), payload, sender };
        self.file.change(&turn.id, Some(&turn));
        self.park(&ceiling, turn, send);
        true
    }

    /// The messages a restart found still in line.
    pub fn restore(self: &Arc<Self>, send: SendHeld) {
        for turn in self.held() {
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
        assert!(before.hold("topic:a", "k1", "body".into(), from.clone(), sender(sent.clone())));
        assert!(before.hold("topic:a", "k1", "body".into(), from.clone(), sender(sent.clone())));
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

    #[tokio::test]
    async fn the_messages_one_sender_left_in_line_leave_as_one() {
        let dir = std::env::temp_dir().join(format!("turn-merge-{}", uuid::Uuid::new_v4()));
        let host = Arc::new(Full(Mutex::new(vec!["busy".into()])));
        let mut config = turn_ceiling_defaults(1, Some("1"));
        config.poll_ms = 5;
        let sent = Sent::default();
        let door = Arc::new(TurnDoor::new(Some(Arc::new(TurnCeiling::new(host.clone(), config))), dir.join("held-turns.json")));
        let body = |text: &str| serde_json::json!({ "messages": [{ "role": "user", "content": text }], "clientMessageId": text }).to_string();
        let from = |key: &str, row: &str| Some(serde_json::json!({ "sessionKey": key, "sourceMessageId": row }));
        for (key, text, who) in [("k1", "first", from("topic:x", "r1")), ("k2", "second", from("topic:x", "r2")), ("k3", "other", from("topic:y", "r3"))] {
            assert!(door.hold("topic:a", key, body(text), who, sender(sent.clone())));
        }
        host.0.lock().unwrap().clear();
        for _ in 0..400 {
            if door.held().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let said: Vec<String> = sent.lock().unwrap().iter().map(|(_, payload, _)| payload.clone()).collect();
        assert_eq!(said.len(), 2, "{said:?}");
        assert!(said.iter().any(|p| p.contains("first") && p.contains("second") && !p.contains("other")), "{said:?}");
        std::fs::remove_dir_all(dir).unwrap();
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
        file.change("m", None);
        assert_eq!(file.marks(), [("a".to_string(), 1)]);
        file.mark("b", 2);
        file.forget("a");
        assert_eq!(file.marks(), [("b".to_string(), 2)]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
