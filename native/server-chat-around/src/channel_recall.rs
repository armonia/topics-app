//! A question born in a channel comes back to that channel when the answer
//! exists (`server/lib/channel-recall.ts`).
//!
//! Writes `channel_recalls`, which nobody else writes. The wiring calls
//! [`ChannelRecall::deliver`] on every turn end (`lib/turn-ended.ts`, chat slice).

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Db, DbError};

use crate::pty_activity::{is_js_space, js_trim};

/// The tables [`ChannelRecall`] writes.
pub const OWNED_TABLES: &[&str] = &["channel_recalls"];

const BRIDGE_TIMEOUT: Duration = Duration::from_secs(60);

/// Runs the bridge command and returns its exit code.
pub trait RecallRunner: Send + Sync {
    fn run(&self, argv: Vec<String>) -> Pin<Box<dyn Future<Output = Result<i32, String>> + Send + '_>>;
}

/// The command as a child process with no output, killed after a minute.
pub struct ProcessRunner;

impl RecallRunner for ProcessRunner {
    fn run(&self, argv: Vec<String>) -> Pin<Box<dyn Future<Output = Result<i32, String>> + Send + '_>> {
        Box::pin(async move {
            let Some((program, rest)) = argv.split_first() else { return Err("no command".into()) };
            let mut child = tokio::process::Command::new(program)
                .args(rest)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| e.to_string())?;
            match tokio::time::timeout(BRIDGE_TIMEOUT, child.wait()).await {
                Ok(status) => Ok(status.map_err(|e| e.to_string())?.code().unwrap_or(-1)),
                Err(_) => {
                    let _ = child.kill().await;
                    Ok(-1)
                }
            }
        })
    }
}

/// `TOPICS_RECALL_COMMAND` split on blanks; empty = the feature is off.
pub fn read_recall_command(value: Option<&str>) -> Vec<String> {
    js_trim(value.unwrap_or_default()).split(is_js_space).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

#[derive(Debug, Clone)]
pub struct RecallTarget {
    pub platform: String,
    pub channel: String,
    pub thread: Option<String>,
}

pub struct ChannelRecall {
    db: Db,
    command: Vec<String>,
    runner: Arc<dyn RecallRunner>,
    log: Box<dyn Fn(&str) + Send + Sync>,
    /// Places being posted: two turn ends in a row must not post twice.
    in_flight: Mutex<HashSet<String>>,
}

struct Owed {
    platform: String,
    channel: String,
    thread: String,
    created_at: String,
}

/// Frees the place however the delivery ends, a dropped future included.
struct InFlight<'a>(&'a Mutex<HashSet<String>>, String);

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.1);
    }
}

impl ChannelRecall {
    pub fn new(db: Db, command: Vec<String>, runner: Arc<dyn RecallRunner>, log: Box<dyn Fn(&str) + Send + Sync>) -> Self {
        Self { db, command, runner, log, in_flight: Mutex::new(HashSet::new()) }
    }

    /// The chat's turn owes this place an answer. `false` when the feature is off.
    pub async fn register(&self, session_key: &str, target: &RecallTarget, now_ms: i64) -> Result<bool, DbError> {
        if self.command.is_empty() || target.platform.is_empty() || target.channel.is_empty() {
            return Ok(false);
        }
        let row = [
            session_key.to_string(),
            target.platform.clone(),
            target.channel.clone(),
            target.thread.clone().unwrap_or_default(),
            js::iso_time(now_ms),
        ];
        self.db
            .write(move |db| {
                db.execute(
                    "INSERT INTO channel_recalls (session_key, platform, channel, thread, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_key, platform, channel, thread) DO UPDATE SET created_at = excluded.created_at",
                    row,
                )
            })
            .await?;
        Ok(true)
    }

    /// Posts what is owed on this session; how many places were answered. A
    /// refused or failed post leaves the place owed to the next turn end.
    pub async fn deliver(&self, session_key: &str) -> Result<usize, DbError> {
        if self.command.is_empty() {
            return Ok(0);
        }
        let key = session_key.to_string();
        let owed = self
            .db
            .read(move |db| {
                let mut query = db.prepare("SELECT platform, channel, thread, created_at FROM channel_recalls WHERE session_key = ? ORDER BY created_at")?;
                let rows = query.query_map([key], |r| Ok(Owed { platform: r.get(0)?, channel: r.get(1)?, thread: r.get(2)?, created_at: r.get(3)? }))?;
                rows.collect::<Result<Vec<_>, _>>()
            })
            .await?;
        let mut answered = 0;
        for place in owed {
            let id = format!("{session_key}|{}|{}|{}", place.platform, place.channel, place.thread);
            if self.in_flight.lock().unwrap_or_else(|p| p.into_inner()).contains(&id) {
                continue;
            }
            let (key, since) = (session_key.to_string(), place.created_at.clone());
            let text = self
                .db
                .read(move |db| {
                    db.query_row(
                        "SELECT content FROM messages
        WHERE session_key = ? AND role = 'assistant' AND partial = 0 AND timestamp >= ? AND TRIM(content) <> ''
        ORDER BY sort_order DESC, rowid DESC LIMIT 1",
                        [key, since],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                })
                .await?;
            let Some(text) = text else { continue };
            if !self.in_flight.lock().unwrap_or_else(|p| p.into_inner()).insert(id.clone()) {
                continue;
            }
            let _held = InFlight(&self.in_flight, id);
            let mut argv = self.command.clone();
            argv.extend(["send-to".to_string(), place.platform.clone(), place.channel.clone()]);
            if !place.thread.is_empty() {
                argv.extend(["--thread".to_string(), place.thread.clone()]);
            }
            argv.push(text);
            match self.runner.run(argv).await {
                Ok(0) => {
                    let row = [session_key.to_string(), place.platform.clone(), place.channel.clone(), place.thread.clone()];
                    let gone = self.db.write(move |db| db.execute("DELETE FROM channel_recalls WHERE session_key = ? AND platform = ? AND channel = ? AND thread = ?", row)).await;
                    match gone {
                        Ok(_) => answered += 1,
                        Err(error) => (self.log)(&format!("posting to {}:{} failed, still owed: {error}", place.platform, place.channel)),
                    }
                }
                Ok(code) => (self.log)(&format!("the bridge refused the answer for {}:{} (exit {code}), still owed", place.platform, place.channel)),
                Err(error) => (self.log)(&format!("posting to {}:{} failed, still owed: {error}", place.platform, place.channel)),
            }
        }
        Ok(answered)
    }
}
