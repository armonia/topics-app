//! What a call says about itself while it runs (`running-note.ts`): an MCP
//! server's progress, how much of a page has arrived (CHAT-TOOL-20).

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::time::Duration;

use serde_json::Value;
use tokio::time::Instant;
use topics_server_core::js::number as number_text;

use crate::api::OnOutput;
use crate::tools::js;

/// At most one note this often; the same pace as a command's running tail.
const EVERY: Duration = Duration::from_millis(250);
/// The longest progress message worth a row.
const MESSAGE_CHARS: usize = 2_000;

/// The newest note: the first is due at once, then one every `EVERY`. The caller
/// waits on `due` beside its own work, so nothing goes out after the answer.
#[derive(Default)]
pub(crate) struct RunningNote {
    next: Option<String>,
    shown: Option<String>,
    sent_at: Option<Instant>,
}

impl RunningNote {
    pub fn say(&mut self, text: String) {
        self.next = Some(text).filter(|text| self.shown.as_ref() != Some(text));
    }

    /// Until the note waiting may go; forever when there is none.
    pub fn due(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let at = self.next.as_ref().map(|_| self.sent_at.map(|sent| sent + EVERY));
        async move {
            match at {
                None => std::future::pending().await,
                Some(None) => {}
                Some(Some(at)) => tokio::time::sleep_until(at).await,
            }
        }
    }

    pub fn send(&mut self, on_output: Option<&OnOutput>) {
        let Some(text) = self.next.take() else { return };
        if let Some(on_output) = on_output {
            // The viewer's problem, never the call's.
            let _ = catch_unwind(AssertUnwindSafe(|| on_output(&text)));
        }
        self.shown = Some(text);
        self.sent_at = Some(Instant::now());
    }
}

/// `receivedLine`: the row turns it into words.
pub(crate) fn received_line(bytes: usize) -> String {
    format!("[topics: received {bytes}]")
}

/// An MCP `notifications/progress` in words: the server's own message, and how
/// far it is when it says out of how many. Nothing is worked out that it did not say.
pub fn mcp_progress_text(params: &Value) -> Option<String> {
    let number = |key: &str| params.get(key).filter(|v| v.is_number()).and_then(Value::as_f64);
    let message = params.get("message").and_then(Value::as_str).map(js::trim).unwrap_or_default();
    let message = String::from_utf16_lossy(js::head_units(&message.encode_utf16().collect::<Vec<_>>(), MESSAGE_CHARS));
    let done = number("progress");
    let (Some(done), Some(total)) = (done, number("total").filter(|t| *t > 0.0)) else {
        return if message.is_empty() { done.map(number_text) } else { Some(message) };
    };
    let far = if done.fract() == 0.0 && total.fract() == 0.0 && total > 1.0 {
        format!("{}/{}", number_text(done), number_text(total))
    } else {
        format!("{}%", number_text((done / total * 100.0).floor()))
    };
    Some(if message.is_empty() { far } else { format!("{message} ({far})") })
}
