//! `server/mail/rules/classify.ts`: the cheap model, as a command the mailbox declares.

use serde_json::{json, Value};

use super::prefilter::is_critical_subject;
use super::store::OwedMessage;
use crate::inbox::contract::resolve;
use crate::inbox::js;
use crate::inbox::mailboxes::Mailbox;
use crate::ports::inbox::{AdapterCall, Commands};

pub const CLASSIFY_TIMEOUT_MS: u64 = 30_000;

/// The one place that builds what goes out to the model: never the body.
pub fn model_request(message: &OwedMessage, classes: &[String]) -> Value {
    json!({
        "op": "classify", "classes": classes, "from": message.from, "to": message.to, "subject": message.subject,
        "snippet": message.snippet, "sentAt": message.sent_at, "critical": is_critical_subject(&message.subject),
    })
}

/// The class the model gives, `None` when it answered nothing usable.
pub async fn classify(commands: &dyn Commands, mailbox: &Mailbox, message: &OwedMessage, classes: &[String]) -> Result<Option<String>, String> {
    let Some(model) = &mailbox.classifier else { return Ok(None) };
    let (argv, env) = resolve(commands, model, &mailbox.name).map_err(|e| format!("the model command \"{e}\" was not found"))?;
    let result = commands.run(AdapterCall { argv, env, stdin: js::stringify(&model_request(message, classes)) }, CLASSIFY_TIMEOUT_MS).await?;
    if result.timed_out || result.exit_code != 0 {
        return Err("the model command failed".into());
    }
    let answer = serde_json::from_str::<Value>(&result.stdout).ok().and_then(|v| v.get("class").and_then(Value::as_str).map(str::to_lowercase));
    Ok(answer.filter(|a| classes.contains(a)))
}
