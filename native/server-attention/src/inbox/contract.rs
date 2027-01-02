//! `scripts/mail-adapters/lib/contract.ts`: one command, JSON on stdin, JSON on stdout.

use std::process::Stdio;
use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::abort::Abort;
use super::js::{self, clip, iso_time, non_empty, str_of, trim};
use super::mailboxes::{Mailbox, MailboxAdapter};
use crate::ports::inbox::{AdapterCall, BoxFuture, Commands};

pub const LIST_TIMEOUT_MS: u64 = 30_000;
pub const LIST_LIMIT: usize = 100;
const SUBJECT_MAX: usize = 300;
const SNIPPET_MAX: usize = 200;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractMessage {
    pub id: String,
    pub thread_id: Option<String>,
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub from: String,
    pub to: Vec<String>,
    pub subject: String,
    pub snippet: String,
    pub auth_results: Option<String>,
    pub sent_at: Option<String>,
    pub received_at: String,
}

#[derive(Debug, Clone)]
pub struct ListRequest {
    pub cursor: Option<String>,
    pub since_ms: i64,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ListResponse {
    pub messages: Vec<ContractMessage>,
    pub cursor: Option<String>,
    pub more: bool,
    pub expired: bool,
}

/// One list call: the thing the core needs from an adapter, real or fake.
pub trait ListAdapter: Send + Sync {
    fn list(&self, request: ListRequest) -> BoxFuture<'_, Result<ListResponse, AdapterError>>;
}

#[derive(Debug, Clone, PartialEq)]
pub struct AdapterError(pub String);

impl std::fmt::Display for AdapterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for AdapterError {}

fn bad<T>(message: impl Into<String>) -> Result<T, AdapterError> {
    Err(AdapterError(message.into()))
}

fn message_of(raw: &Value) -> Result<ContractMessage, AdapterError> {
    if !raw.is_object() && !raw.is_array() {
        return bad("a message is not an object");
    }
    let id = trim(str_of(raw.get("id"))).to_string();
    let from = trim(str_of(raw.get("from"))).to_string();
    let received = str_of(raw.get("receivedAt"));
    if id.is_empty() {
        return bad("a message has no id");
    }
    if from.is_empty() {
        return bad(format!("message {id} has no sender"));
    }
    let Some(received) = js::date_parse(received) else { return bad(format!("message {id} has no valid receivedAt")) };
    Ok(ContractMessage {
        thread_id: non_empty(raw.get("threadId")),
        message_id: non_empty(raw.get("messageId")),
        in_reply_to: non_empty(raw.get("inReplyTo")),
        from,
        to: raw.get("to").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        subject: clip(str_of(raw.get("subject")), SUBJECT_MAX),
        snippet: clip(str_of(raw.get("snippet")), SNIPPET_MAX),
        auth_results: non_empty(raw.get("authResults")),
        sent_at: non_empty(raw.get("sentAt")),
        received_at: iso_time(received),
        id,
    })
}

/// Checks what an adapter wrote: anything off is an error of the round.
pub fn parse_list_response(stdout: &str) -> Result<ListResponse, AdapterError> {
    let Ok(value) = serde_json::from_str::<Value>(stdout) else { return bad("the adapter did not answer JSON") };
    if !value.is_object() && !value.is_array() {
        return bad("the adapter answer is not an object");
    }
    let expired = value.get("expired") == Some(&Value::Bool(true));
    let Some(list) = value.get("messages").and_then(Value::as_array) else {
        if expired {
            return Ok(ListResponse { messages: Vec::new(), cursor: None, more: false, expired });
        }
        return bad("the adapter answer has no messages list");
    };
    let messages = list.iter().map(message_of).collect::<Result<_, _>>()?;
    Ok(ListResponse { messages, cursor: non_empty(value.get("cursor")), more: value.get("more") == Some(&Value::Bool(true)), expired })
}

pub fn parse_read_response(stdout: &str) -> Result<String, AdapterError> {
    let Ok(value) = serde_json::from_str::<Value>(stdout) else { return bad("the adapter did not answer JSON") };
    match value.get("body").and_then(Value::as_str) {
        Some(body) => Ok(body.to_string()),
        None => bad("the adapter answer has no body text"),
    }
}

/// The executable and the environment of one command of a mailbox.
pub(crate) fn resolve(commands: &dyn Commands, adapter: &MailboxAdapter, mailbox: &str) -> Result<(Vec<String>, Vec<(String, String)>), String> {
    let executable = adapter.argv.first().cloned().unwrap_or_default();
    let resolved = if executable.contains(['/', '\\']) { Some(executable.clone()) } else { commands.which(&executable) };
    let Some(resolved) = resolved else { return Err(executable) };
    let mut env = commands.base_env();
    let own = adapter.env.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())));
    for (name, value) in own.chain([("TOPICS_MAILBOX".to_string(), mailbox.to_string())]) {
        env.retain(|(k, _)| *k != name);
        env.push((name, value));
    }
    let mut argv = vec![resolved];
    argv.extend(adapter.argv.iter().skip(1).cloned());
    Ok((argv, env))
}

async fn run_adapter(commands: &dyn Commands, mailbox: &Mailbox, request: Value) -> Result<String, AdapterError> {
    let Some(adapter) = &mailbox.adapter else { return bad(format!("mailbox {} has no adapter", mailbox.name)) };
    let (argv, env) = resolve(commands, adapter, &mailbox.name).map_err(|e| AdapterError(format!("the adapter \"{e}\" was not found")))?;
    let result = commands.run(AdapterCall { argv, env, stdin: js::stringify(&request) }, LIST_TIMEOUT_MS).await.map_err(AdapterError)?;
    if result.timed_out {
        return bad("the adapter went over its time limit");
    }
    if result.exit_code != 0 {
        return bad(format!("the adapter exited with code {}", result.exit_code));
    }
    Ok(result.stdout)
}

/// The adapter of a mailbox as a command: argv from the setting, the request on stdin.
pub struct CommandList {
    pub commands: Arc<dyn Commands>,
    pub mailbox: Mailbox,
}

impl ListAdapter for CommandList {
    fn list(&self, request: ListRequest) -> BoxFuture<'_, Result<ListResponse, AdapterError>> {
        Box::pin(async move {
            let request = json!({ "op": "list", "cursor": request.cursor, "sinceMs": request.since_ms, "limit": request.limit });
            parse_list_response(&run_adapter(&*self.commands, &self.mailbox, request).await?)
        })
    }
}

pub async fn command_read(commands: &dyn Commands, mailbox: &Mailbox, id: &str) -> Result<String, AdapterError> {
    parse_read_response(&run_adapter(commands, mailbox, json!({ "op": "read", "id": id })).await?)
}

/// The optional `draft` op: an empty reply draft for a message.
pub async fn command_draft(commands: &dyn Commands, mailbox: &Mailbox, key: &str, reply_to: &str) -> Result<String, AdapterError> {
    if !mailbox.adapter.as_ref().is_some_and(|a| a.can_draft) {
        return bad(format!("mailbox {} cannot prepare drafts", mailbox.name));
    }
    let stdout = run_adapter(commands, mailbox, json!({ "op": "draft", "key": key, "replyTo": reply_to })).await?;
    serde_json::from_str::<Value>(&stdout).ok().and_then(|v| non_empty(v.get("id"))).map_or_else(|| bad("the adapter answered no draft id"), Ok)
}

/// Cuts a stream of chunks into lines and rings once per `{"changed":true}`.
#[derive(Default)]
pub struct Bells {
    pending: Vec<u8>,
}

impl Bells {
    fn take(line: &[u8], on_bell: &mut dyn FnMut()) {
        let line = String::from_utf8_lossy(line);
        if !trim(&line).is_empty() && serde_json::from_str::<Value>(&line).ok().is_some_and(|v| v.get("changed") == Some(&Value::Bool(true))) {
            on_bell();
        }
    }

    pub fn push(&mut self, chunk: &[u8], on_bell: &mut dyn FnMut()) {
        self.pending.extend_from_slice(chunk);
        while let Some(at) = self.pending.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=at).collect();
            Self::take(&line[..at], on_bell);
        }
        // A watcher that never ends its line must not grow the buffer without end.
        if self.pending.len() > 1 << 20 {
            self.pending.clear();
        }
    }

    pub fn finish(&mut self, on_bell: &mut dyn FnMut()) {
        Self::take(&std::mem::take(&mut self.pending), on_bell);
    }
}

/// The `watch` of a mailbox as a long process, killed with the signal. It ends
/// when the process does, for any reason.
pub async fn command_watch(commands: &dyn Commands, mailbox: &Mailbox, mut on_bell: impl FnMut() + Send, abort: Abort) -> Result<(), AdapterError> {
    let Some(adapter) = &mailbox.adapter else { return Ok(()) };
    if abort.aborted() {
        return Ok(());
    }
    let (argv, env) = resolve(commands, adapter, &mailbox.name).map_err(|e| AdapterError(format!("the adapter \"{e}\" was not found")))?;
    let mut command = tokio::process::Command::new(&argv[0]);
    command.args(&argv[1..]).env_clear().envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    let mut child = command.spawn().map_err(|e| AdapterError(e.to_string()))?;
    if let Some(mut stdin) = child.stdin.take() {
        // A watcher that does not read its request is not an error.
        let _ = stdin.write_all(js::stringify(&json!({ "op": "watch" })).as_bytes()).await;
    }
    let Some(mut stdout) = child.stdout.take() else { return Ok(()) };
    let mut bells = Bells::default();
    let mut chunk = [0u8; 4096];
    loop {
        tokio::select! {
            () = abort.wait() => break,
            read = stdout.read(&mut chunk) => match read {
                Ok(0) | Err(_) => { bells.finish(&mut on_bell); let _ = child.wait().await; break }
                Ok(n) => bells.push(&chunk[..n], &mut on_bell),
            },
        }
    }
    let _ = child.kill().await;
    Ok(())
}
