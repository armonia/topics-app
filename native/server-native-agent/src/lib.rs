//! Topics' own agent (`server/providers/native` and the native sub-agents),
//! without a transport and without a switch: nothing here runs until a host
//! calls it.
//!
//! [`api`] is what other crates use. [`ports`] is what this crate needs from
//! files other cards translate; the host implements those traits.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod access;
pub mod api;
pub mod engine;
pub mod guard;
pub mod mcp;
pub mod mcp_host;
pub mod ports;
pub mod running_note;
pub mod session;
pub mod shell;
pub mod subagent;
pub mod tools;
pub mod wiring;
pub mod host;
pub mod image_views;

// Files of the turn host (`native/turn-host`), the other Rust home of these
// rules, compiled here too: one text for the in-process and the detached turn.
// They name each other from the crate root.
#[path = "../../turn-host/src/command_text.rs"]
mod command_text;
#[path = "../../turn-host/src/chat_procs.rs"]
pub mod chat_procs;
#[cfg(unix)]
#[path = "../../turn-host/src/forced_stop.rs"]
#[allow(dead_code)]
mod forced_stop;
#[path = "../../turn-host/src/find_guard.rs"]
#[allow(dead_code)]
mod find_guard;
#[path = "../../turn-host/src/folder_guard.rs"]
#[allow(dead_code)]
mod folder_guard;
#[path = "../../turn-host/src/git_guard.rs"]
#[allow(dead_code)]
mod git_guard;
#[path = "../../turn-host/src/guards.rs"]
#[allow(dead_code)]
mod guards;
#[path = "../../turn-host/src/moved_paths.rs"]
#[allow(dead_code)]
mod moved_paths;
#[path = "../../turn-host/src/protected_path.rs"]
#[allow(dead_code)]
mod protected_path;
#[path = "../../turn-host/src/push_guard.rs"]
#[allow(dead_code)]
mod push_guard;
#[path = "../../turn-host/src/rm_effects.rs"]
#[allow(dead_code)]
mod rm_effects;
#[path = "../../turn-host/src/rm_find.rs"]
#[allow(dead_code)]
mod rm_find;
#[path = "../../turn-host/src/rm_floor.rs"]
#[allow(dead_code)]
mod rm_floor;
#[path = "../../turn-host/src/rm_guard.rs"]
#[allow(dead_code)]
mod rm_guard;
#[path = "../../turn-host/src/rm_opaque.rs"]
#[allow(dead_code)]
mod rm_opaque;
#[path = "../../turn-host/src/rm_proof.rs"]
#[allow(dead_code)]
mod rm_proof;
#[path = "../../turn-host/src/rm_shell.rs"]
#[allow(dead_code)]
mod rm_shell;
#[path = "../../turn-host/src/rm_stdin.rs"]
#[allow(dead_code)]
mod rm_stdin;
#[path = "../../turn-host/src/rm_targets.rs"]
#[allow(dead_code)]
mod rm_targets;
#[path = "../../turn-host/src/shell_compound.rs"]
#[allow(dead_code)]
mod shell_compound;
#[path = "../../turn-host/src/shell_lexer.rs"]
#[allow(dead_code)]
mod shell_lexer;
#[path = "../../turn-host/src/shell_parser.rs"]
#[allow(dead_code)]
mod shell_parser;
#[path = "../../turn-host/src/shell_scan.rs"]
#[allow(dead_code)]
mod shell_scan;
#[path = "../../turn-host/src/shell_tokens.rs"]
#[allow(dead_code)]
mod shell_tokens;
#[path = "../../turn-host/src/shell_word.rs"]
#[allow(dead_code)]
mod shell_word;
#[path = "../../turn-host/src/heavy.rs"]
#[allow(dead_code)]
mod heavy;
#[path = "../../turn-host/src/js_path.rs"]
#[allow(dead_code)]
mod js_path;
#[path = "../../turn-host/src/js_text.rs"]
#[allow(dead_code)]
mod js_text;
#[path = "../../turn-host/src/live_checkout.rs"]
#[allow(dead_code)]
mod live_checkout;
#[path = "../../turn-host/src/platform.rs"]
#[allow(dead_code)]
mod platform;
#[path = "../../turn-host/src/windows_shells.rs"]
mod windows_shells;
#[path = "../../turn-host/src/thinking.rs"]
#[allow(dead_code)]
mod thinking;
// `worktreeRootDir()` with the refusals on a typed root, as `server-projects` has it.
#[path = "../../server-projects/src/roots.rs"]
#[allow(dead_code)]
mod roots;

/// What `roots.rs` reads of its crate's `Env`.
pub(crate) struct Env {
    pub home: std::path::PathBuf,
    pub topics_home: std::path::PathBuf,
    pub worktrees_dir: Option<String>,
}

/// `lock` of the turn host: a poisoned mutex still holds its value.
pub(crate) fn lock<T: ?Sized>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}
