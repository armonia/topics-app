//! The fixed rules at the start of a `run_command` (`commandStartRefusal` of
//! `lib/session-policy.ts`): every engine reaches this door, also the ones that
//! never ask for a permission. The rules are the reviewer's, the chat is read by
//! the shared session policy.

use std::path::Path;
use std::sync::{LazyLock, OnceLock};

use serde_json::json;
use topics_server_chat::checks::session_policy::{self, ReviewedCommands, RUN_COMMAND_TOOL};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_native_agent::guard::review;
use topics_server_shared::server::autonomy_mode;

/// The commands the reviewer judged and that have not started yet: written by
/// the permission request, read here.
pub(crate) static REVIEWED_COMMANDS: LazyLock<ReviewedCommands> = LazyLock::new(ReviewedCommands::default);

/// What decides on a chat with no row, or on a database without policies.
fn level_is_free(db: &Connection, session_key: &str) -> bool {
    let level: Option<String> = db
        .query_row("SELECT autonomy_level FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| r.get(0))
        .optional()
        .ok()
        .flatten()
        .flatten();
    level.filter(|l| ["ask", "auto-apply", "yolo"].contains(&l.as_str())).is_some_and(|l| {
        !autonomy_mode::permission_mode_asks(Some(autonomy_mode::permission_mode_for_autonomy(Some(&l))))
    })
}

/// `TOPICS_LIVE_CHECKOUT`, else the checkout the server runs from.
pub(super) fn production_root(root: &Path) -> Option<String> {
    static FOUND: OnceLock<Option<String>> = OnceLock::new();
    FOUND
        .get_or_init(|| {
            if let Ok(named) = std::env::var("TOPICS_LIVE_CHECKOUT") {
                if !named.is_empty() {
                    return Some(named);
                }
            }
            let out = std::process::Command::new("git").arg("-C").arg(root).args(["rev-parse", "--show-toplevel"]).output().ok()?;
            let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
            (out.status.success() && !top.is_empty()).then_some(top)
        })
        .clone()
}

/// Why this `run_command` may not start, or `None`.
pub(super) fn command_start_refusal(db: &Connection, session_key: &str, command: &str, cwd: &str, production_root: Option<String>) -> Option<String> {
    let policy = session_policy::session_policy(db, session_key, None, || level_is_free(db, session_key));
    let request = review::ReviewRequest {
        tool_name: RUN_COMMAND_TOOL.into(),
        input: json!({ "command": command }),
        cwd: Some(cwd.to_string()),
        production_root,
        ..review::ReviewRequest::default()
    };
    session_policy::command_start_refusal(policy, &REVIEWED_COMMANDS, (session_key, command, cwd), |free, reviewed| {
        review::fixed_refusal(&request, review::Chat { free, reviewed })
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (session_key TEXT, permission_policy TEXT, project_path TEXT, autonomy_level TEXT);
             CREATE TABLE projects (id TEXT, path TEXT, permission_policy TEXT, archived INTEGER DEFAULT 0);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);
             INSERT INTO topics VALUES ('asking', NULL, '/p/a', 'auto-apply'), ('free', 'yolo', '/p/a', 'yolo'), ('project', NULL, '/p/loose/sub', 'auto-apply');
             INSERT INTO projects (id, path, permission_policy) VALUES ('l', '/p/loose', 'yolo');",
        )
        .unwrap();
        db
    }

    #[test]
    fn a_destructive_command_starts_only_in_a_free_chat() {
        let db = database();
        let judged = |session: &str, command: &str| command_start_refusal(&db, session, command, "/p/a", None);
        let refused = judged("asking", "git push --force origin main").unwrap();
        assert!(refused.starts_with("permission for mcp__topics__run_command refused by a fixed rule: "), "{refused}");
        assert_eq!(judged("free", "git push --force origin main"), None);
        assert_eq!(judged("project", "git push --force origin main"), None);
        assert_eq!(judged("asking", "ls -la"), None);
    }

    #[test]
    fn a_database_without_policies_follows_the_autonomy_level() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE topics (session_key TEXT, autonomy_level TEXT); INSERT INTO topics VALUES ('y', 'yolo'), ('a', 'auto-apply');").unwrap();
        assert!(level_is_free(&db, "y"));
        assert!(!level_is_free(&db, "unknown"));
    }
}
