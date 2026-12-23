//! Topics sessions that must never reach a channel (`quiet_sessions`): a retrospective runs on a fork of the chat, and
//! the fork inherits the instructions of the original on how to write to the people there. An instruction not to do it
//! would only be a request, so the stop is here, at the entrance of the program, before any command is dispatched.
use rusqlite::{Connection, OpenFlags};
use std::path::Path;

/// `EX_NOPERM`: no other command of this program exits with it.
pub const REFUSED_EXIT: i32 = 77;

/// The commands a quiet session may run: (command, subcommand). Only reads, one by one: a command missing here is
/// refused, so a new way to write is closed the day it is added. `health` stays out, inside its own job it alerts.
const READ_ONLY: &[(&str, Option<&str>)] = &[
    ("--version", None),
    ("-V", None),
    ("chats", None),
    ("chat", None),
    ("probes", None),
    ("prove", None),
    ("host-role", None),
    ("cron-list", None),
    ("cron-elenco", None),
    ("cron-runs", None),
    ("cron-giri", None),
    ("cron", Some("list")),
    ("cron", Some("runs")),
    ("channels", Some("status")),
    ("bg", Some("ls")),
];

pub(crate) fn init(c: &Connection) -> rusqlite::Result<()> {
    // never pruned: a person may go on writing in the copy months later, and it still inherits the instructions
    c.execute_batch("CREATE TABLE IF NOT EXISTS quiet_sessions (session_key TEXT PRIMARY KEY, reason TEXT NOT NULL, created INTEGER NOT NULL)")
}

/// Registers a session. The caller must not write to it unless this returned Ok.
pub fn add(c: &Connection, session_key: &str, reason: &str, now: i64) -> Result<(), String> {
    if session_key.trim().is_empty() {
        return Err("empty session key".into());
    }
    c.execute("INSERT OR IGNORE INTO quiet_sessions (session_key, reason, created) VALUES (?1, ?2, ?3)", (session_key, reason, now)).map_err(|e| e.to_string())?;
    Ok(())
}

/// Is the session registered? No database or no table means nobody was ever registered. Err: the table is there and
/// cannot be read.
pub fn is_quiet(home: &Path, session_key: &str) -> Result<bool, String> {
    let file = home.join("channels.sqlite");
    if !file.exists() {
        return Ok(false);
    }
    let c = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    let table: bool = c.query_row("SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quiet_sessions')", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if !table {
        return Ok(false);
    }
    c.query_row("SELECT EXISTS (SELECT 1 FROM quiet_sessions WHERE session_key = ?1)", [session_key], |r| r.get(0)).map_err(|e| e.to_string())
}

pub fn read_only(args: &[String]) -> bool {
    let word = |i: usize| args.get(i).map(String::as_str);
    READ_ONLY.iter().any(|(cmd, sub)| word(0) == Some(cmd) && (sub.is_none() || word(1) == *sub))
}

/// Why this invocation must stop here, if it must. An unreadable table lets it pass with a warning: every ordinary chat
/// carries a session key too, so refusing would mute them all, and the queue those sends go through is in the same file.
/// `sessions` is the chat that runs the command and every chat above it: a sub-agent of a quiet session is quiet too.
pub fn refusal(home: &Path, sessions: &[String], args: &[String]) -> Option<String> {
    if read_only(args) {
        return None;
    }
    for key in sessions {
        match is_quiet(home, key) {
            Ok(false) => {}
            Ok(true) => {
                return Some(format!(
                    "rifiutato: questa chat, o quella che l'ha lanciata ({key}), è una copia di lavoro e non può scrivere sui canali né cambiare lavori, thread o promesse. Non riprovare per altre strade: scrivi il risultato qui, nella risposta."
                ))
            }
            Err(e) => {
                eprintln!("quiet_sessions non leggibile, il comando prosegue: {e}");
                return None;
            }
        }
    }
    None
}

/// The chat this program was started from and the ones above it, as Topics writes them in the environment of a command.
pub fn sessions_of_this_command() -> Vec<String> {
    ["TOPICS_SESSION_KEY", "TOPICS_PARENT_SESSION_KEYS"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .flat_map(|v| v.split(',').map(|s| s.trim().to_string()).collect::<Vec<_>>())
        .filter(|s| !s.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_listed_reads_pass() {
        let args = |s: &str| s.split_whitespace().map(str::to_string).collect::<Vec<_>>();
        for ok in ["chats anna", "cron list --json", "cron runs x", "cron-runs x", "bg ls", "channels status", "--version"] {
            assert!(read_only(&args(ok)), "{ok}");
        }
        for no in ["", "s ciao", "send-to discord 1 x", "cron", "cron add", "cron --json list", "bg", "bg start", "channels", "health", "run", "message send", "agent -m x", "something-new"] {
            assert!(!read_only(&args(no)), "{no}");
        }
    }

    #[test]
    fn no_database_no_table_or_an_unreadable_file_does_not_stop_an_ordinary_send() {
        let home = std::env::temp_dir().join(format!("jc-quiet-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let send = ["send-to".to_string()];
        assert_eq!(is_quiet(&home, "topic:1"), Ok(false));
        Connection::open(home.join("channels.sqlite")).unwrap().execute_batch("CREATE TABLE x (y)").unwrap();
        assert_eq!(is_quiet(&home, "topic:1"), Ok(false));
        std::fs::write(home.join("channels.sqlite"), "not a database, and long enough to be read as a header of one").unwrap();
        assert!(is_quiet(&home, "topic:1").is_err());
        assert!(refusal(&home, &["topic:1".to_string()], &send).is_none());
        let _ = std::fs::remove_dir_all(&home);
    }
}
