//! A tool call against a pane that drops and comes back
//! (`server/browser-native-recovery.ts`, NATDEL-05): it waits for the pane, and
//! never quietly acts on the headless page instead.

use std::future::Future;

use serde_json::{json, Value};
use tokio::time::{Duration, Instant};

use super::{Delegates, PaneState, PaneWait, RETURN_TIMEOUT};

const RETURNED: &str = "The native pane dropped and reconnected by itself. Check the page with browser_observe before relying on it.";
const GONE: &str = "The native pane did not come back: this ran on the server's headless browser, which is another page (login and typed input are not there).";
const LOST: &str = "the native pane did not come back, so this action was NOT run: the server's headless browser is another page. Reopen the pane with open_browser_pane, then retry.";
const PENDING: &str = "the native pane is still reconnecting: nothing was run, retry in a moment.";

/// Past the drop's own wait, so only a call that started long before it gives up first.
const CALL_MARGIN: Duration = Duration::from_secs(5);

/// The tools that only look at the page (`READ_ONLY_BROWSER_ENDPOINTS`).
const READS: [&str; 8] = [
    "browser_observe",
    "browser_extract",
    "browser_get_text",
    "browser_screenshot",
    "browser_read_screen",
    "browser_console",
    "browser_network",
    "browser_status",
];

struct Call<'a> {
    panes: &'a Delegates,
    context: &'a str,
    reads: bool,
    opens: bool,
    deadline: Instant,
    returned: bool,
}

impl Call<'_> {
    /// Waits for the pane, and says why the call must not go on, if it must not.
    async fn refusal(&mut self) -> Option<Value> {
        let state = self.panes.await_return(self.context, Some(self.deadline.saturating_duration_since(Instant::now()))).await;
        if state == PaneWait::Pending {
            return Some(json!({ "error": PENDING }));
        }
        self.returned |= state == PaneWait::Returned;
        let lost = self.panes.pane_state(self.context) == Some(PaneState::Lost);
        (!self.reads && !self.opens && lost).then(|| json!({ "error": LOST }))
    }
}

impl Delegates {
    /// A request the caller dropped needs no word here: its future is gone with it.
    pub async fn with_recovery<F, R>(&self, tool: &str, context: &str, run: F) -> Result<Value, String>
    where
        F: Fn() -> R,
        R: Future<Output = Result<Value, String>>,
    {
        let mut call = Call {
            panes: self,
            context,
            reads: READS.contains(&tool),
            // Opening a page is the one action that needs no page to be there already.
            opens: tool == "browser_open",
            deadline: Instant::now() + RETURN_TIMEOUT + CALL_MARGIN,
            returned: false,
        };
        if let Some(refused) = call.refusal().await {
            return Ok(refused);
        }
        let was_lost = self.pane_state(context) == Some(PaneState::Lost);
        let drops = self.drop_count(context);
        let mut result = run().await?;
        if let Some(error) = result["error"].as_str().filter(|_| self.drop_count(context) > drops) {
            // Looking twice is free; clicking twice is a click nobody asked for.
            if !call.reads {
                return Ok(json!({ "error": format!("{error}. The pane reconnects by itself: this action may or may not have run, check with browser_observe before repeating it.") }));
            }
            if let Some(stopped) = call.refusal().await {
                return Ok(stopped);
            }
            // Back already, before the failed op was read: nobody waited for it.
            call.returned |= self.pane_state(context).is_none();
            result = run().await?;
        }
        let unheard = self.take_return_notice(context);
        let Some(fields) = result.as_object_mut() else { return Ok(result) };
        if call.opens && was_lost && !fields.contains_key("error") {
            self.forget_lost(context);
        }
        if was_lost || self.pane_state(context) == Some(PaneState::Lost) {
            fields.insert("pane_note".into(), GONE.into());
        } else if call.returned || unheard {
            fields.insert("pane_note".into(), RETURNED.into());
        }
        Ok(result)
    }
}
