//! Tells the windows that a linked channel has moved: a message in, an answer
//! out, a turn over, the service down or back (`server/lib/channel-live.ts`).
//! The frame carries no content: each window asks again for the channels it may
//! see. The caller beats, and only while a window is connected and a project
//! has a channel.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::{feed, js, Routes};

pub const INTERVAL: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct ChannelLive {
    files: String,
    feed: String,
    last: Option<String>,
}

fn stamp(file: &Path) -> String {
    let read = || {
        let meta = std::fs::metadata(file).ok()?;
        let at = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
        Some(format!("{}:{}", meta.len(), at.as_nanos()))
    };
    read().unwrap_or_else(|| "-".into())
}

impl ChannelLive {
    /// One beat: the frame to send when something moved. It may run the
    /// service's own command, so it belongs off the async threads.
    pub fn beat(&mut self, routes: &Routes) -> Option<Value> {
        self.beat_on(&routes.env.channels_db, || routes.trouble().unwrap_or_else(|| "ok".into()))
    }

    fn beat_on(&mut self, path: &Path, health: impl FnOnce() -> String) -> Option<Value> {
        // The file's own stamp first: opening it is for when it moved.
        let mut wal = path.as_os_str().to_os_string();
        wal.push("-wal");
        let now = format!("{}|{}", stamp(path), stamp(Path::new(&wal)));
        if now != self.files {
            self.files = now;
            self.feed = feed::signature(path);
        }
        let next = format!("{}#{}", self.feed, health());
        // The first beat speaks too: a window may have read the column before it, and what came in between would be
        // the baseline and never told.
        let moved = self.last.as_ref() != Some(&next);
        self.last = Some(next);
        moved.then(|| json!({ "type": "channels:changed", "at": js::now_ms() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_speaks_at_the_first_beat_and_then_only_when_something_moved() {
        let path = std::env::temp_dir().join(format!("channel-live-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE turns (id INTEGER PRIMARY KEY, status TEXT); INSERT INTO turns VALUES (1, 'pending')").unwrap();
        let mut live = ChannelLive::default();
        let mut beat = |health: &str| live.beat_on(&path, || health.to_string()).map(|frame| frame["type"].clone());
        assert_eq!(beat("ok"), Some(json!("channels:changed")));
        assert_eq!(beat("ok"), None);
        std::thread::sleep(Duration::from_millis(20));
        db.execute_batch("UPDATE turns SET status = 'done'").unwrap();
        assert!(beat("ok").is_some(), "a turn is over");
        assert_eq!(beat("ok"), None);
        assert!(beat("down").is_some(), "the service went down");
        // Windows removes no file somebody still holds.
        drop(db);
        std::fs::remove_file(&path).unwrap();
    }
}
