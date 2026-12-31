//! Stopping what a landed card still has running: its processes and its turn.

use super::{said, Host};
use crate::wire::chat::Headless;
use topics_server_chat::ports::HeadlessHost;

pub(super) fn kill_agent_tree(host: &Host, session_key: &str) {
    let done = host.app().and_then(|app| host.wait(crate::wire::tasks_api::host::kill_tree(app, session_key)));
    if let Err(error) = done {
        eprintln!("[landing] processes of {session_key} not stopped: {error}");
    }
}

pub(super) fn abort_turn(host: &Host, session_key: &str, cause: &str) {
    let Some(headless) = host.find::<Headless>() else { return said("server-app::wire::chat::Headless") };
    if let Err(error) = topics_server_core::off_the_loop(|| host.entered(|| headless.abort(session_key, cause))) {
        eprintln!("[landing] turn of {session_key} not aborted: {error}");
    }
}
