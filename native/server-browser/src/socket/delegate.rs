//! Native-pane delegation (`server/browser-native-delegate.ts`): a desktop pane
//! registers itself as the executor of its context, and the agent's browser
//! tool-calls are forwarded to it over `/ws/browser/:contextId`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use crate::cdp::lock;

pub const OP_TIMEOUT: Duration = Duration::from_secs(30);
/// Measured returns reached 31.9 s; the MCP request that waits gives up at 45 s.
pub const RETURN_TIMEOUT: Duration = Duration::from_secs(35);

/// The socket behind a registration.
pub trait Executor: Send + Sync {
    fn owner(&self) -> u64;
    /// False when the frame could not be queued.
    fn send(&self, message: Value) -> bool;
    /// Does this live executor keep its place when `next` asks for it?
    fn keeps(&self, next: &dyn Executor) -> bool;
    /// The app behind a page no window is showing; `None` for a real pane.
    fn background_client(&self) -> Option<Option<&str>> {
        None
    }
}

/// How a wait for a dropped pane ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaneWait {
    None,
    Returned,
    Lost,
    Pending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaneState {
    Dropped,
    Lost,
}

struct Pending {
    context: String,
    owner: u64,
    resolve: oneshot::Sender<Value>,
}

struct Drop_ {
    serial: u64,
    ended: watch::Sender<Option<PaneWait>>,
}

#[derive(Default)]
struct Inner {
    senders: HashMap<String, Arc<dyn Executor>>,
    pending: HashMap<String, Pending>,
    dropped: HashMap<String, Drop_>,
    drops: HashMap<String, u64>,
    lost: HashSet<String>,
    return_notices: HashSet<String>,
    serial: u64,
}

impl Inner {
    /// End the wait for one context, if there is one, telling every waiter how.
    fn end_drop(&mut self, context: &str, state: PaneWait) -> bool {
        let Some(drop) = self.dropped.remove(context) else { return false };
        let _ = drop.ended.send(Some(state));
        true
    }

    /// Remove the executor and fail the ops that were on their way to it.
    fn remove(&mut self, context: &str) {
        self.senders.remove(context);
        self.fail(|p| p.context == context, "native browser pane disconnected");
    }

    fn fail(&mut self, which: impl Fn(&Pending) -> bool, why: &str) {
        let gone: Vec<String> = self.pending.iter().filter(|(_, p)| which(p)).map(|(id, _)| id.clone()).collect();
        for id in gone {
            if let Some(p) = self.pending.remove(&id) {
                let _ = p.resolve.send(json!({ "error": why }));
            }
        }
    }
}

#[derive(Default)]
pub struct Delegates {
    inner: Arc<Mutex<Inner>>,
}

/// `crypto.randomUUID()`.
pub fn uuid() -> String {
    let mut b = [0u8; 16];
    // Without entropy the ids stay unique per process through the clock.
    if getrandom::fill(&mut b).is_err() {
        b = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0).to_le_bytes();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

impl Delegates {
    /// False when a live executor already serves the context: a second socket
    /// would receive its tool-calls, `browser_load_state` and cookies included.
    pub fn register(&self, context: &str, executor: Arc<dyn Executor>) -> bool {
        let mut inner = lock(&self.inner);
        if let Some(current) = inner.senders.get(context) {
            if current.owner() != executor.owner() && current.keeps(&*executor) {
                eprintln!("[native-delegate] registration REFUSED on {context}: a live executor already serves it");
                return false;
            }
        }
        inner.senders.insert(context.to_owned(), executor);
        let was_lost = inner.lost.remove(context);
        if inner.end_drop(context, PaneWait::Returned) || was_lost {
            inner.return_notices.insert(context.to_owned());
        }
        true
    }

    /// Closed on purpose. `owner` keeps a late close of an old socket from
    /// dropping the registration a reconnect already made.
    pub fn unregister(&self, context: &str, owner: Option<u64>) {
        let mut inner = lock(&self.inner);
        let current = inner.senders.get(context).map(|s| s.owner());
        if owner.is_some() && current.is_some() && current != owner {
            return;
        }
        if owner.is_none() || current.is_some() {
            inner.end_drop(context, PaneWait::None);
            inner.lost.remove(context);
            inner.return_notices.remove(context);
        }
        inner.remove(context);
    }

    /// The pane was not closed on purpose (frozen window, dead socket): it will
    /// knock again, so the next tool call waits for it.
    pub fn drop_pane(&self, context: &str, owner: Option<u64>) {
        let serial = {
            let mut inner = lock(&self.inner);
            let current = inner.senders.get(context).map(|s| s.owner());
            if current.is_none() || (owner.is_some() && current != owner) {
                return;
            }
            // Marked BEFORE the in-flight ops are failed: their callers read the mark.
            inner.end_drop(context, PaneWait::None);
            inner.serial += 1;
            let serial = inner.serial;
            inner.dropped.insert(context.to_owned(), Drop_ { serial, ended: watch::channel(None).0 });
            *inner.drops.entry(context.to_owned()).or_default() += 1;
            inner.remove(context);
            serial
        };
        let (shared, context) = (self.inner.clone(), context.to_owned());
        tokio::spawn(async move {
            tokio::time::sleep(RETURN_TIMEOUT).await;
            let mut inner = lock(&shared);
            if inner.dropped.get(&context).is_some_and(|d| d.serial == serial) {
                inner.lost.insert(context.clone());
                inner.end_drop(&context, PaneWait::Lost);
            }
        });
    }

    pub fn pane_state(&self, context: &str) -> Option<PaneState> {
        let inner = lock(&self.inner);
        if inner.dropped.contains_key(context) {
            return Some(PaneState::Dropped);
        }
        inner.lost.contains(context).then_some(PaneState::Lost)
    }

    pub fn drop_count(&self, context: &str) -> u64 {
        lock(&self.inner).drops.get(context).copied().unwrap_or(0)
    }

    /// Wait for a dropped pane; `Pending` is the caller's own timeout running out first.
    pub async fn await_return(&self, context: &str, timeout: Option<Duration>) -> PaneWait {
        let Some(mut ended) = lock(&self.inner).dropped.get(context).map(|d| d.ended.subscribe()) else { return PaneWait::None };
        let wait = async move { ended.wait_for(Option::is_some).await.ok().and_then(|v| *v).unwrap_or(PaneWait::None) };
        match timeout {
            Some(limit) => tokio::time::timeout(limit, wait).await.unwrap_or(PaneWait::Pending),
            None => wait.await,
        }
    }

    /// Did the pane come back since the last call, with nobody waiting to hear it?
    pub fn take_return_notice(&self, context: &str) -> bool {
        lock(&self.inner).return_notices.remove(context)
    }

    /// A page was opened on purpose over a lost pane: stop refusing actions.
    pub fn forget_lost(&self, context: &str) {
        lock(&self.inner).lost.remove(context);
    }

    pub fn is_delegated(&self, context: &str) -> bool {
        lock(&self.inner).senders.contains_key(context)
    }

    pub fn list_delegated(&self) -> Vec<String> {
        lock(&self.inner).senders.keys().cloned().collect()
    }

    /// Forward a tool-call to the pane. Failures come back as `{error}`, never as `Err`.
    pub async fn delegate_op(&self, context: &str, tool: &str, args: Value) -> Value {
        let (op, answer) = {
            let mut inner = lock(&self.inner);
            let Some(executor) = inner.senders.get(context).cloned() else { return json!({ "error": "no native executor for context" }) };
            let op = uuid();
            let (resolve, answer) = oneshot::channel();
            inner.pending.insert(op.clone(), Pending { context: context.to_owned(), owner: executor.owner(), resolve });
            if !executor.send(json!({ "type": "browser_op", "opId": op, "tool": tool, "args": args })) {
                inner.pending.remove(&op);
                return json!({ "error": "failed to send op to native pane" });
            }
            (op, answer)
        };
        match tokio::time::timeout(OP_TIMEOUT, answer).await {
            Ok(Ok(value)) => value,
            _ => {
                lock(&self.inner).pending.remove(&op);
                json!({ "error": format!("native browser op '{tool}' timed out") })
            }
        }
    }

    /// The ops one socket was answering end with their own reason, before its
    /// close ends them with a generic one.
    pub fn fail_ops(&self, context: &str, owner: u64, why: &str) {
        lock(&self.inner).fail(|p| p.context == context && p.owner == owner, why);
    }

    /// An inbound `browser_op_result`: only the socket the op went to may answer it.
    pub fn resolve_op(&self, message: &Value, owner: u64) {
        let Some(id) = message["opId"].as_str() else { return };
        let mut inner = lock(&self.inner);
        let Some(op) = inner.pending.get(id) else { return };
        if op.owner != owner || inner.senders.get(&op.context).map(|s| s.owner()) != Some(owner) {
            return;
        }
        let value = match message.get("error") {
            Some(error) => json!({ "error": error }),
            None => message.get("result").cloned().unwrap_or(Value::Null),
        };
        if let Some(op) = inner.pending.remove(id) {
            let _ = op.resolve.send(value);
        }
    }
}

/// Native executor sockets accept only their protocol frames.
pub fn is_delegate_frame_allowed(raw: &Value) -> bool {
    matches!(
        raw.get("type").and_then(Value::as_str),
        Some(
            "register_native_executor"
                | "release_native_executor"
                | "browser_op_result"
                | "take_control"
                | "native_dom_host"
                | "host_dom_events"
                | "host_dom_events_chunk"
                | "host_page"
                | "host_local_use"
                | "set_native_host_sharing"
        )
    )
}
