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

/// The newest note: the first goes at once, then one every `EVERY`. The caller
/// waits on `due` beside its own work, so nothing goes out after the answer.
#[derive(Default)]
pub(crate) struct RunningNote {
    next: Option<String>,
    shown: Option<String>,
    sent_at: Option<Instant>,
}

impl RunningNote {
    pub fn say(&mut self, text: String, on_output: Option<&OnOutput>) {
        self.next = Some(text).filter(|text| self.shown.as_ref() != Some(text));
        if self.sent_at.is_none_or(|sent| sent.elapsed() >= EVERY) {
            self.send(on_output);
        }
    }

    /// An MCP progress, when it says something.
    pub fn hear(&mut self, params: &Value, on_output: Option<&OnOutput>) {
        if let Some(text) = mcp_progress_text(params) {
            self.say(text, on_output);
        }
    }

    /// Until the note waiting may go; forever when there is none.
    pub fn due(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let at = self.next.as_ref().and(self.sent_at).map(|sent| sent + EVERY);
        async move {
            match at {
                None => std::future::pending().await,
                Some(at) => tokio::time::sleep_until(at).await,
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    /// The same cases as `running-note.test.ts`, with the same answers.
    #[test]
    fn an_mcp_progress_says_what_the_server_said_and_nothing_worked_out() {
        let cases = [
            (json!({ "progress": 1, "total": 3, "message": " Reading " }), Some("Reading (1/3)")),
            (json!({ "progress": 2, "total": 10 }), Some("2/10")),
            (json!({ "progress": 0.256, "total": 1 }), Some("25%")),
            (json!({ "progress": 7 }), Some("7")),
            (json!({ "progress": 7, "message": "Page 7" }), Some("Page 7")),
            (json!({ "message": "Starting" }), Some("Starting")),
            (json!({}), None),
            (json!(null), None),
            (json!({ "progress": "3" }), None),
            (json!({ "progress": 1, "total": 0 }), Some("1")),
        ];
        for (params, text) in cases {
            assert_eq!(mcp_progress_text(&params).as_deref(), text, "{params}");
        }
    }

    #[tokio::test]
    async fn the_first_note_goes_at_once_then_the_newest_one() {
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let to = seen.clone();
        let on_output: OnOutput = Arc::new(move |text: &str| to.lock().unwrap().push(text.to_string()));
        let mut note = RunningNote::default();
        note.say("a".into(), Some(&on_output));
        assert_eq!(*seen.lock().unwrap(), ["a"]);
        let started = Instant::now();
        note.say("b".into(), Some(&on_output));
        note.say("c".into(), Some(&on_output));
        note.due().await;
        assert!(started.elapsed() >= EVERY - Duration::from_millis(5));
        note.send(Some(&on_output));
        assert_eq!(*seen.lock().unwrap(), ["a", "c"]);
        // What the row already says is not said again.
        note.say("c".into(), Some(&on_output));
        assert!(tokio::time::timeout(EVERY * 2, note.due()).await.is_err());
    }
}
