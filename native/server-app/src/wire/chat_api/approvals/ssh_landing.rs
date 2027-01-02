//! Where an approved `ssh` lands (AGENT-PERMIT-01): shown under the option while the
//! question waits, and read again when the command runs.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::http::Uri;
use axum::response::Response;
use serde_json::{json, Value};
use topics_server_chat_api::approvals::job_switch::asked_commands;
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Reply};
use topics_server_native_agent::guard::ssh_alone;
use topics_server_shared::server::command_permit::COMMAND_PERMITS;
use topics_server_shared::server::ssh_landing::{read_landing, Diverted, CHANGED, UNREADABLE};

use super::Ports;
use crate::App;

/// Less than a turn in another process waits for its answer.
const READ_LIMIT: Duration = Duration::from_secs(5);

/// The `ssh` to ask, when it is not the one on the PATH.
pub(crate) struct SshProgram(pub PathBuf);

/// The whole answer of `ssh -G`, asked with the words of the command itself.
async fn configuration(app: &App, words: &[String]) -> Result<String, Diverted> {
    let program = app.services.find::<SshProgram>().map_or_else(|| PathBuf::from("ssh"), |ssh| ssh.0.clone());
    let run = tokio::process::Command::new(program).arg("-G").args(words).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    match tokio::time::timeout(READ_LIMIT, run).await {
        Ok(Ok(output)) if output.status.success() => String::from_utf8(output.stdout).map_err(|_| UNREADABLE),
        _ => Err(UNREADABLE),
    }
}

/// `GET /api/chat/command-hosts`: the commands of a question that are an `ssh`, each
/// with where it lands. What is read first is what stays: the click approves that one.
pub(super) async fn command_hosts(app: Arc<App>, ctx: Ctx, uri: Uri) -> Response {
    let query = uri.query().unwrap_or_default();
    let (session, tool) = (super::query_value(query, "sessionKey").unwrap_or_default(), super::query_value(query, "toolCallId").unwrap_or_default());
    let asked = asked_commands(&Ports::new(&app, ctx), &session, &tool);
    let mut hosts: Vec<Value> = Vec::new();
    for command in asked {
        let Some(words) = ssh_alone(&command) else { continue };
        let read = match configuration(&app, &words).await {
            Ok(now) => read_landing(&now).and_then(|landing| if COMMAND_PERMITS.show_landing(&session, &tool, &command, &now) { Ok(landing) } else { Err(CHANGED) }),
            Err(why) => Err(why),
        };
        hosts.push(match read {
            Ok(at) => json!({ "command": command, "host": at.host, "user": at.user, "port": at.port }),
            Err(why) => json!({ "command": command, "refused": why }),
        });
    }
    Reply::json(json!({ "hosts": hosts }))
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Spent {
    Yes,
    /// The yes is there, and the command would land elsewhere than the person read.
    Elsewhere,
    No,
}

/// Spends the yes of a person on this command, if there is one.
pub(super) async fn spend(app: &App, session: &str, command: &str, cwd: Option<&str>) -> Spent {
    if !COMMAND_PERMITS.holds(session, command, cwd, now_ms()) {
        return Spent::No;
    }
    let landing = match ssh_alone(command) {
        None => None,
        Some(words) => match configuration(app, &words).await {
            Ok(now) => Some(now),
            Err(_) => return Spent::Elsewhere,
        },
    };
    let over_ssh = landing.is_some();
    match COMMAND_PERMITS.take(session, command, cwd, landing.as_deref(), now_ms()) {
        true => Spent::Yes,
        false if over_ssh => Spent::Elsewhere,
        false => Spent::No,
    }
}
