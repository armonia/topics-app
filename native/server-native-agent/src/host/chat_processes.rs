//! The `chat_processes` table (`server/lib/chat-processes.ts`): what each chat's
//! commands left running, kept across restarts.

use std::time::Duration;

use topics_server_core::rusqlite::{params, Connection};
use topics_server_core::Db;

use crate::chat_procs::{self, ChatProcess};

const STOP_GRACE: Duration = Duration::from_secs(3);

/// A chat and its sub-agents, however deep. An adopted chat is not one of them.
const TREE: &str = "WITH RECURSIVE mine(k) AS (
  VALUES (?1) UNION
  SELECT s.session_key FROM subagents s JOIN mine ON s.parent_session_key = mine.k
  WHERE s.session_key IS NOT NULL AND s.adopted_at IS NULL)";

fn rows(db: &Connection, session_key: &str) -> topics_server_core::rusqlite::Result<Vec<(String, ChatProcess)>> {
    let sql = format!("{TREE} SELECT session_key, pid, started, keep FROM chat_processes WHERE session_key IN (SELECT k FROM mine)");
    let mut statement = db.prepare(&sql)?;
    let found = statement.query_map([session_key], |r| Ok((r.get(0)?, ChatProcess { pid: r.get(1)?, started: r.get(2)?, keep: r.get(3)? })))?;
    found.collect()
}

/// The recorded processes that are still the same process; the dead rows go. A
/// row that now names this server, or something above it, is left out.
fn live(db: &Db, session_key: &str) -> Vec<ChatProcess> {
    let all = db.read_blocking(|c| rows(c, session_key)).unwrap_or_else(|error| {
        eprintln!("[chat-processes] read failed: {error}");
        Vec::new()
    });
    let (alive, dead): (Vec<_>, Vec<_>) = all.into_iter().partition(|(_, p)| chat_procs::started_of(p.pid).as_ref() == Some(&p.started));
    if !dead.is_empty() {
        // A server that may not write the table keeps the dead rows: they match nothing.
        let _ = db.write_blocking(|c| {
            for (session, p) in &dead {
                c.execute("DELETE FROM chat_processes WHERE session_key = ?1 AND pid = ?2 AND started = ?3", params![session, p.pid, p.started])?;
            }
            Ok(())
        });
    }
    let own = chat_procs::lineage(std::process::id());
    alive.into_iter().map(|(_, p)| p).filter(|p| !own.contains(&p.pid)).collect()
}

/// `pid:start` of what this chat and its sub-agents left running: the guard's list.
pub fn owned(db: &Db, session_key: &str) -> Vec<String> {
    live(db, session_key).iter().map(ChatProcess::key).collect()
}

pub fn record(db: &Db, session_key: &str, list: &[ChatProcess]) {
    let written = db.write_blocking(|c| {
        for p in list {
            c.execute("INSERT OR REPLACE INTO chat_processes (session_key, pid, started, keep) VALUES (?1, ?2, ?3, ?4)", params![session_key, p.pid, p.started, p.keep])?;
        }
        Ok(())
    });
    if let Err(error) = written {
        eprintln!("[chat-processes] record failed: {error}");
    }
}

/// Stops what the chat left running and was not declared to stay. Blocking.
pub fn stop(db: &Db, session_key: &str) {
    let recorded = live(db, session_key);
    if recorded.iter().all(|p| p.keep) {
        return;
    }
    chat_procs::stop(&recorded, std::process::id(), STOP_GRACE);
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// A fake process left the way a command leaves one: detached, with its mark.
    fn leave(keep: bool) -> ChatProcess {
        let mark = chat_procs::new_mark();
        let kept = if keep { "TOPICS_KEEP=1" } else { "TOPICS_KEEP=0" };
        let line = format!("cd / && {kept} {}={mark} nohup sleep 300 >/dev/null 2>&1 &", chat_procs::MARK_ENV);
        assert!(std::process::Command::new("/bin/bash").args(["-c", &line]).status().unwrap().success());
        for _ in 0..50 {
            if let Some(found) = chat_procs::left_behind(&mark, 0, 0, false).pop() {
                return found;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("the fake process did not show up");
    }

    fn alive(p: &ChatProcess) -> bool {
        chat_procs::started_of(p.pid).as_ref() == Some(&p.started)
    }

    #[test]
    fn the_database_keeps_them_and_archiving_stops_all_but_the_declared_ones() {
        let file = std::env::temp_dir().join(format!("topics-chat-procs-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&file);
        let schema = Connection::open(&file).unwrap();
        schema.execute_batch(include_str!("../../../../server/db/migrations/20261227134216-chat-processes.sql")).unwrap();
        schema.execute_batch("CREATE TABLE subagents (parent_session_key TEXT, session_key TEXT, adopted_at TEXT);
            INSERT INTO subagents VALUES ('topic:parent', 'topic:child', NULL);").unwrap();
        drop(schema);
        let open = || Db::new(Some(file.clone()), ["chat_processes".to_string()]);

        let (mine, service, child, reused) = (leave(false), leave(true), leave(false), leave(false));
        record(&open(), "topic:parent", &[mine.clone(), service.clone()]);
        record(&open(), "topic:child", std::slice::from_ref(&child));
        record(&open(), "topic:other", &[ChatProcess { started: "another".into(), ..reused.clone() }]);

        // A new handle is a restarted server.
        let db = open();
        let parents = owned(&db, "topic:parent");
        assert!([&mine, &service, &child].iter().all(|p| parents.contains(&p.key())), "{parents:?}");
        assert_eq!(owned(&db, "topic:child"), vec![child.key()]);
        assert!(owned(&db, "topic:other").is_empty());

        stop(&db, "topic:other");
        assert!(alive(&reused), "a reused pid is not the chat's");
        stop(&db, "topic:parent");
        assert!(!alive(&mine) && !alive(&child), "archiving stops what the chat and its sub-agent left");
        assert!(alive(&service), "a declared service stays");

        chat_procs::stop(&[ChatProcess { keep: false, ..service }, reused], 0, Duration::from_millis(500));
        let _ = std::fs::remove_file(&file);
    }
}
