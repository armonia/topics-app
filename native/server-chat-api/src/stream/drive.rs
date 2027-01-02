//! The seam between the two halves of a turn, and the one loop that drives it.
//!
//! The intake speaks to the stream half through [`StreamSeam`]; the provider,
//! the timers, the abort route and a server shutdown reach it as
//! [`TurnMessage`]s. One task owns the [`ChatStream`], so no two of them ever
//! write the row at once. The client is only a reader: when it goes away the
//! turn goes on and the row keeps filling.

use std::future::Future;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use super::{ChatStream, ProviderEvent, State, ToolDone};
use crate::intake::{carried_heard, drive_outcome, end_request, DriveEnd, SendMode, SendPlan, TurnScope};
use crate::ports::{IntakePort, StreamSeam};

/// Everything that can happen to a running turn besides the send settling.
#[derive(Debug)]
pub enum TurnMessage {
    Provider(ProviderEvent),
    BrowserToolDone { id: String, name: String, args: Value, outcome: ToolDone },
    ControlToolDone { id: String, outcome: Result<String, String> },
    HookVerdict { verdict: Value, goal_bought_turn: bool },
    /// The end was decided outside (abort route, stale sweeper).
    ExternalAbort,
    /// Answered once everything queued before it has been applied.
    Barrier(oneshot::Sender<()>),
    /// The window that sent the message stopped reading.
    ClientGone,
    /// The server is closing: write what is held, then answer.
    Shutdown(oneshot::Sender<()>),
}

impl StreamSeam for ChatStream {
    fn close_turn_with_failure(&mut self, error: &str, _row_id: &str) -> String {
        // The stream half opened the row itself: it is the one it closes.
        ChatStream::close_turn_with_failure(self, error)
    }

    fn undo_inline_mark(&mut self) {
        if std::mem::take(&mut self.inline_mark_open) {
            self.ports.undo_inline_mark();
        }
    }

    fn is_finalized(&self) -> bool {
        self.finalized()
    }

    fn set_finalized(&mut self) {
        if !self.finalized() {
            self.state = State::Finalized;
            self.clear_all_timers();
        }
    }

    async fn write_sse(&mut self, data: &str) {
        self.sse(data.to_string());
    }

    async fn write_turn_end_error(&mut self) {
        self.write_turn_end(Some(&json!({ "end": "error" })));
    }

    async fn close_client(&mut self) {
        ChatStream::close_client(self);
    }
}

impl ChatStream {
    /// Writes the whole body to its row now, whatever the throttle holds.
    pub fn flush(&mut self) {
        if !self.finalized() {
            self.persist(true, true);
        }
    }

    fn apply(&mut self, message: TurnMessage) {
        match message {
            TurnMessage::Provider(event) => self.on_event(event),
            TurnMessage::BrowserToolDone { id, name, args, outcome } => self.on_browser_tool_done(&id, &name, &args, outcome),
            TurnMessage::ControlToolDone { id, outcome } => self.on_control_tool_done(&id, outcome),
            TurnMessage::HookVerdict { verdict, goal_bought_turn } => self.on_hook_verdict(verdict, goal_bought_turn),
            TurnMessage::ExternalAbort => self.on_external_abort(),
            TurnMessage::Barrier(done) => {
                let _ = done.send(());
            }
            TurnMessage::ClientGone => self.client_disconnected(),
            TurnMessage::Shutdown(done) => {
                self.flush();
                let _ = done.send(());
            }
        }
    }
}

/// The person's Stop (and a turn closed from outside) is the end of the
/// messages the turn holds: they are not sent again.
fn stopped_outside(scope: &TurnScope, message: &TurnMessage) {
    if let (TurnMessage::ExternalAbort, Some(batch)) = (message, &scope.batch) {
        batch.confirm();
    }
}

/// The first event of the model settles the owed answers this turn carries,
/// and confirms the listed messages it holds.
/// An error, an abort and a retry are not the model speaking.
fn model_spoke(port: &impl IntakePort, scope: &TurnScope, heard: &mut bool, message: &TurnMessage) {
    let TurnMessage::Provider(event) = message else { return };
    if *heard || matches!(event, ProviderEvent::Error(_) | ProviderEvent::Aborted(_) | ProviderEvent::Retry(_)) {
        return;
    }
    *heard = true;
    if let Some(batch) = &scope.batch {
        batch.confirm();
    }
    carried_heard(port, scope);
}

/// A sleep the runtime's workers own. Polling a timer directly from a thread
/// that outlives the runtime panics; a task is just dropped, and says so here.
async fn nap(wait: Duration) -> bool {
    tokio::spawn(tokio::time::sleep(wait)).await.is_ok()
}

/// Drives a started turn to its end: provider events, timers and what the send
/// settles with (`None`: the runtime is stopping). Returns when nothing is left
/// to do for it, or after a shutdown.
pub async fn drive_turn(
    mut stream: ChatStream,
    port: &impl IntakePort,
    mut scope: TurnScope,
    plan: SendPlan,
    send: impl Future<Output = Option<DriveEnd>>,
    mut inbox: mpsc::UnboundedReceiver<TurnMessage>,
) {
    // From here the turn's end decides for the answers it carries, not the route's exit.
    scope.turn_started = true;
    // Known only once the send is composed: an engine that says which copy of the
    // conversation it holds keeps a failed turn's context in it. A turn taken up
    // again wrote nothing: when it fails, its context goes with the next message.
    if let (SendMode::Send, Some(epoch)) = (plan.mode, plan.sent_epoch) {
        stream.input.sent_epoch = Some(epoch as f64);
    }
    let row_id = stream.row_id().to_string();
    let mut send = std::pin::pin!(send);
    let (mut settled, mut open, mut heard) = (false, true, false);
    loop {
        if settled && stream.finalized() && stream.next_deadline().is_none() && stream.pending_hook.is_none() {
            break;
        }
        let now = stream.ports.now_ms();
        let wait = stream.next_deadline().map(|at| Duration::from_millis(at.saturating_sub(now).max(0) as u64));
        if settled && !open && wait.is_none() {
            break;
        }
        tokio::select! {
            // Events first: a provider's callbacks run before its send resolves.
            biased;
            message = inbox.recv(), if open => match message {
                Some(message) => {
                    let closing = matches!(message, TurnMessage::Shutdown(_));
                    stopped_outside(&scope, &message);
                    model_spoke(port, &scope, &mut heard, &message);
                    stream.apply(message);
                    if closing {
                        return;
                    }
                }
                None => open = false,
            },
            end = &mut send, if !settled => {
                // The row is as the writer of a stop leaves it: nothing to judge.
                let Some(end) = end else { return };
                settled = true;
                while let Ok(message) = inbox.try_recv() {
                    stopped_outside(&scope, &message);
                    model_spoke(port, &scope, &mut heard, &message);
                    stream.apply(message);
                }
                drive_outcome(port, &mut stream, &scope, &plan, &row_id, end).await;
            }
            alive = nap(wait.unwrap_or_default()), if wait.is_some() => {
                if !alive {
                    return;
                }
                let now = stream.ports.now_ms();
                stream.advance(now);
            }
        }
    }
    // The turn failed before its model read a word: what it took along is owed again.
    if let (Some(results), false) = (&scope.held_results, heard) {
        port.held_results_lost(results);
    }
    end_request(port, &scope);
    late_tools(&mut stream, &mut inbox).await;
}

/// The longest a closed turn waits for the browser.
const LATE_TOOL_WAIT: Duration = Duration::from_secs(120);

/// A provider on a key of its own ends its turn right after asking for a tool
/// (BROWSER-CHAT-04): the browser is still at work, and its answer goes on the row of
/// the turn that asked, closed as it is.
async fn late_tools(stream: &mut ChatStream, inbox: &mut mpsc::UnboundedReceiver<TurnMessage>) {
    if stream.route_tools.is_empty() {
        return;
    }
    let mut over = std::pin::pin!(nap(LATE_TOOL_WAIT));
    while !stream.route_tools.is_empty() {
        let message = tokio::select! {
            biased;
            message = inbox.recv() => message,
            _ = &mut over => return,
        };
        match message {
            Some(message @ TurnMessage::BrowserToolDone { .. }) => stream.apply(message),
            Some(TurnMessage::Barrier(done)) => {
                let _ = done.send(());
            }
            Some(TurnMessage::Shutdown(done)) => {
                let _ = done.send(());
                return;
            }
            Some(_) => {}
            None => return,
        }
    }
}

/// The bytes of a turn's SSE answer as they are queued. Dropping the body only
/// drops the receiver: the turn never notices more than a failed send.
struct Queued(mpsc::UnboundedReceiver<Vec<u8>>);

impl futures_core::Stream for Queued {
    type Item = Result<Vec<u8>, std::convert::Infallible>;

    fn poll_next(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Option<Self::Item>> {
        self.0.poll_recv(cx).map(|chunk| chunk.map(Ok))
    }
}

/// A response body fed by a channel, one frame per chunk, nothing held back.
pub fn sse_body(chunks: mpsc::UnboundedReceiver<Vec<u8>>) -> axum::body::Body {
    axum::body::Body::from_stream(Queued(chunks))
}

/// The next item of a provider's body, for a caller that does not name `Stream`.
pub async fn next_of<S: futures_core::Stream + Unpin>(stream: &mut S) -> Option<S::Item> {
    std::future::poll_fn(|cx| std::pin::Pin::new(&mut *stream).poll_next(cx)).await
}
