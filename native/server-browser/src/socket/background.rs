//! A native page for an agent's card tab, or chat, that nobody is showing
//! (`server/browser-background-host.ts`, NATDEL-06).
//!
//! Before a browser call the server asks the desktop app of THIS machine to
//! mount the page off screen, and waits for it to register as the executor of
//! the context. No answer means the headless page.
//!
//! The app's page is suspended while the app is out of sight, so the orders go
//! to its shell, which keeps one request open (`GET /__daemon/background-browser`)
//! and reads one per line. It keeps the app awake from `host` to `release`, and
//! drops every hold when the connection ends.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use super::{PaneHub, PaneState};
use crate::cdp::lock;

/// How long a page has to register.
const WAIT: Duration = Duration::from_secs(8);
const POLL: Duration = Duration::from_millis(100);
/// After a page that did not come, that context is not waited for again for this long.
const RETRY_AFTER: Duration = Duration::from_secs(60);
/// How long a page may wait for the next turn, typed text or not.
const REST_MAX: Duration = Duration::from_secs(10 * 60);

/// What a page off screen hosts (`?background=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundKind {
    /// A card's tab: nowhere until somebody mounts it.
    Card,
    /// A page already filed in its chat's window.
    Filed,
}

impl BackgroundKind {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "card" => Some(Self::Card),
            "filed" => Some(Self::Filed),
            _ => None,
        }
    }
}

type Closed = Box<dyn Fn() + Send + Sync>;

struct Seat {
    lines: mpsc::UnboundedSender<String>,
    /// False while the listeners hear that the connection ended.
    alive: bool,
}

/// The one connection of the desktop shell.
#[derive(Default)]
pub struct ShellLink {
    seat: Mutex<Option<Seat>>,
    closed: Mutex<Vec<Closed>>,
}

/// The lines for the shell. Dropping it is the connection ending.
pub struct ShellOrders {
    link: Arc<ShellLink>,
    lines: mpsc::UnboundedReceiver<String>,
}

impl ShellLink {
    /// One app at a time: `None` while the first one lives.
    pub fn open(self: &Arc<Self>) -> Option<ShellOrders> {
        let mut seat = lock(&self.seat);
        if seat.is_some() {
            return None;
        }
        let (tx, lines) = mpsc::unbounded_channel();
        // Something to send, so the head leaves now and not with the first order.
        let _ = tx.send("\n".into());
        *seat = Some(Seat { lines: tx, alive: true });
        Some(ShellOrders { link: self.clone(), lines })
    }

    /// False when no app is listening.
    pub fn send(&self, order: &Value) -> bool {
        lock(&self.seat).as_ref().is_some_and(|seat| seat.alive && seat.lines.send(format!("{order}\n")).is_ok())
    }

    pub fn connected(&self) -> bool {
        lock(&self.seat).as_ref().is_some_and(|seat| seat.alive)
    }

    pub(super) fn on_closed(&self, listener: Closed) {
        lock(&self.closed).push(listener);
    }

    fn ended(&self) {
        if let Some(seat) = lock(&self.seat).as_mut() {
            seat.alive = false;
        }
        for listener in lock(&self.closed).iter() {
            listener();
        }
        *lock(&self.seat) = None;
    }
}

impl Drop for ShellOrders {
    fn drop(&mut self) {
        self.link.ended();
    }
}

impl futures_util::Stream for ShellOrders {
    type Item = Result<String, std::convert::Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.lines.poll_recv(cx).map(|line| line.map(Ok))
    }
}

pub struct ChatOf {
    /// The chat whose window takes the page: a sub-agent's is its parent's.
    pub window_topic_id: String,
    pub session_key: String,
}

pub struct AgentOf {
    pub topic_id: String,
    pub session_key: String,
}

/// What the pages need to know of the chats and the cards.
pub trait BackgroundWorld: Send + Sync {
    /// Where the tab is now, for the page to open on.
    fn url_for(&self, context: &str) -> String;
    /// The agent working on the card, whose turn keeps the page.
    fn agent_of(&self, context: &str) -> Option<AgentOf>;
    /// The chat a context that is no card's belongs to.
    fn chat_of(&self, context: &str) -> Option<ChatOf>;
    /// Is a turn of that session running right now?
    fn is_working(&self, session_key: &str) -> bool;
}

struct Hold {
    session: Option<String>,
    /// A real pane has the page.
    pane: bool,
}

struct Rest {
    session: String,
    /// Tells this wait from a later one of the same context.
    serial: u64,
    timer: tokio::task::AbortHandle,
}

#[derive(Default)]
struct Book {
    /// The contexts the app was told to stay awake for.
    held: HashMap<String, Hold>,
    silent_until: HashMap<String, Instant>,
    asking: HashMap<String, watch::Receiver<bool>>,
    /// Pages waiting for the next turn of their session. The clock is here and
    /// not only in the app: its page is asleep while nothing holds it.
    resting: HashMap<String, Rest>,
    serial: u64,
}

impl Book {
    fn end_rest(&mut self, context: &str) -> bool {
        self.resting.remove(context).map(|rest| rest.timer.abort()).is_some()
    }
}

/// The book is never locked around a question to the world, which reads the database.
pub struct BackgroundPages {
    hub: Weak<PaneHub>,
    link: Arc<ShellLink>,
    world: Arc<dyn BackgroundWorld>,
    book: Mutex<Book>,
    me: Weak<BackgroundPages>,
}

fn is_card_tab(context: &str) -> bool {
    context.starts_with("task-")
}

impl BackgroundPages {
    pub fn new(hub: &Arc<PaneHub>, link: Arc<ShellLink>, world: Arc<dyn BackgroundWorld>) -> Arc<Self> {
        let pages = Arc::new_cyclic(|me| Self { hub: Arc::downgrade(hub), link: link.clone(), world, book: Mutex::default(), me: me.clone() });
        let weak = Arc::downgrade(&pages);
        // The app dropped its holds with the connection, and the next app has none.
        link.on_closed(Box::new(move || {
            let Some(pages) = weak.upgrade() else { return };
            let mut book = lock(&pages.book);
            book.held.clear();
            for (_, rest) in book.resting.drain() {
                rest.timer.abort();
            }
        }));
        pages
    }

    fn session_of(&self, context: &str) -> Option<String> {
        if is_card_tab(context) {
            self.world.agent_of(context).map(|a| a.session_key)
        } else {
            self.world.chat_of(context).map(|c| c.session_key)
        }
    }

    /// The tab is gone: closed, or its card archived.
    pub fn release(&self, context: &str) {
        let mut book = lock(&self.book);
        book.silent_until.remove(context);
        let waiting = book.end_rest(context);
        if book.held.remove(context).is_some() || waiting {
            self.link.send(&json!({ "op": "release", "contextId": context }));
        }
    }

    /// The hold of a real pane ends; the pane and its page stay.
    fn unhold_pane(&self, context: &str) {
        let mut book = lock(&self.book);
        book.held.remove(context);
        book.end_rest(context);
        self.link.send(&json!({ "op": "release", "contextId": context, "keepPage": true }));
    }

    fn hold_for_pane(&self, context: &str, session: String) {
        let mut book = lock(&self.book);
        book.end_rest(context);
        book.held.insert(context.to_owned(), Hold { session: Some(session), pane: true });
        self.link.send(&json!({ "op": "hold", "contextId": context }));
    }

    fn rest(&self, hub: &PaneHub, context: &str, session: &str) {
        let delegated = hub.delegates().is_delegated(context);
        let background = hub.is_background(context);
        // A pane closed meanwhile has no executor left to say it was one.
        let pane = if delegated { !background } else { lock(&self.book).held.get(context).is_some_and(|h| h.pane) };
        // `rest` would leave the shell awake: nothing in the app ends a pane's hold.
        if pane {
            return self.unhold_pane(context);
        }
        // Forgotten here at once: a turn that starts now asks for the page
        // again, instead of driving an executor that is standing down.
        if delegated && background {
            hub.delegates().unregister(context, None);
        }
        let mut book = lock(&self.book);
        book.held.remove(context);
        book.end_rest(context);
        book.serial += 1;
        let serial = book.serial;
        let (me, id, key) = (self.me.clone(), context.to_owned(), session.to_owned());
        let timer = tokio::spawn(async move {
            tokio::time::sleep(REST_MAX).await;
            let Some(pages) = me.upgrade() else { return };
            // Back at work on something else: the end of that turn starts a new wait.
            if pages.world.is_working(&key) {
                return;
            }
            let mut book = lock(&pages.book);
            if book.resting.get(&id).is_some_and(|rest| rest.serial == serial) {
                book.resting.remove(&id);
                pages.link.send(&json!({ "op": "rest", "contextId": id, "expired": true }));
            }
        })
        .abort_handle();
        book.resting.insert(context.to_owned(), Rest { session: session.to_owned(), serial, timer });
        self.link.send(&json!({ "op": "rest", "contextId": context }));
    }

    /// `chat`: the window of a chat's page; `None` for a card's tab.
    async fn ask(&self, context: &str, chat: Option<ChatOf>) {
        let agent = if chat.is_none() { self.world.agent_of(context) } else { None };
        let session = chat.as_ref().map(|c| c.session_key.clone()).or_else(|| agent.as_ref().map(|a| a.session_key.clone()));
        let mut order = json!({ "op": "host", "contextId": context, "url": self.world.url_for(context) });
        if let Some(agent) = &agent {
            order["agentTopicId"] = agent.topic_id.clone().into();
        }
        if let Some(chat) = &chat {
            order["chatTopicId"] = chat.window_topic_id.clone().into();
        }
        let waited = {
            let mut book = lock(&self.book);
            let waited = book.end_rest(context);
            book.held.insert(context.to_owned(), Hold { session: session.clone(), pane: false });
            self.link.send(&order);
            waited
        };
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            // Let go meanwhile (the turn ended, the app quit): nothing to wait for.
            if !lock(&self.book).held.contains_key(context) {
                return;
            }
            let Some(hub) = self.hub.upgrade() else { return };
            if hub.delegates().is_delegated(context) {
                if !hub.is_background(context) {
                    match session.filter(|s| self.world.is_working(s)) {
                        Some(session) => self.hold_for_pane(context, session),
                        // With no turn running, nothing would ever end the hold.
                        None => self.unhold_pane(context),
                    }
                }
                return;
            }
            drop(hub);
            tokio::time::sleep(POLL).await;
        }
        // One that was waiting may hold a form: it waits again instead of closing.
        match (waited, session, self.hub.upgrade()) {
            (true, Some(session), Some(hub)) => self.rest(&hub, context, &session),
            _ => self.release(context),
        }
        // Only this page: the others may be answering.
        lock(&self.book).silent_until.insert(context.to_owned(), Instant::now() + RETRY_AFTER);
        eprintln!("[browser] no background native pane for {context}: using the headless page");
    }

    /// `None` when there is nothing to wait for. The question goes on if the
    /// caller gives up: the next call joins it.
    pub fn ensure(&self, context: &str) -> Option<impl Future<Output = ()> + Send + 'static> {
        if !self.link.connected() {
            return None;
        }
        let hub = self.hub.upgrade()?;
        if hub.delegates().is_delegated(context) {
            if !hub.is_background(context) {
                // Said on every call: the app ends its hold when a pane takes a background page.
                if let Some(session) = self.session_of(context).filter(|s| self.world.is_working(s)) {
                    self.hold_for_pane(context, session);
                }
            } else if !lock(&self.book).held.contains_key(context) {
                // The page outlived the connection (a server restart): awake again.
                let session = self.session_of(context);
                lock(&self.book).held.insert(context.to_owned(), Hold { session, pane: false });
                self.link.send(&json!({ "op": "hold", "contextId": context }));
            }
            return None;
        }
        // A pane that just dropped is waited for by the recovery: woken first, or an
        // app asleep never reconnects it.
        if hub.delegates().pane_state(context) == Some(PaneState::Dropped) {
            if let Some(session) = self.session_of(context).filter(|s| self.world.is_working(s)) {
                self.hold_for_pane(context, session);
            }
            return None;
        }
        {
            let mut book = lock(&self.book);
            if let Some(until) = book.silent_until.get(context) {
                if Instant::now() < *until {
                    return None;
                }
                book.silent_until.remove(context);
            }
        }
        let asked = lock(&self.book).asking.get(context).cloned();
        let mut answered = match asked {
            Some(answered) => answered,
            None => {
                let mut chat = None;
                if !is_card_tab(context) {
                    // A card's tab is shown nowhere until mounted; a chat's page may be on a screen already.
                    chat = Some(self.world.chat_of(context).filter(|_| !hub.pane_attached(context))?);
                }
                self.start(context, chat)?
            }
        };
        Some(async move {
            // An asker that panicked drops its end: nothing to wait for either.
            let _ = answered.wait_for(|done| *done).await;
        })
    }

    /// Wakes the native page of a context and waits for it. True when there is, or may
    /// still be, one: whoever only wanted a page to work on navigates nothing (NATDEL-07).
    pub async fn reclaim(&self, context: &str) -> bool {
        if let Some(answered) = self.ensure(context) {
            answered.await;
        }
        let there = self.hub.upgrade().is_some_and(|hub| hub.delegates().is_delegated(context) || hub.delegates().pane_state(context).is_some());
        // A page that did not answer in time is resting again, not gone.
        let book = lock(&self.book);
        there || book.resting.contains_key(context) || book.held.contains_key(context)
    }

    fn start(&self, context: &str, chat: Option<ChatOf>) -> Option<watch::Receiver<bool>> {
        let me = self.me.upgrade()?;
        let (done, answered) = watch::channel(false);
        {
            let mut book = lock(&self.book);
            // Two calls at once ask once.
            if let Some(other) = book.asking.get(context) {
                return Some(other.clone());
            }
            book.asking.insert(context.to_owned(), answered.clone());
        }
        let id = context.to_owned();
        tokio::spawn(async move {
            /// Removed even when the question panics, or no call would ever ask again.
            struct Asking(Arc<BackgroundPages>, String);
            impl Drop for Asking {
                fn drop(&mut self) {
                    lock(&self.0.book).asking.remove(&self.1);
                }
            }
            let asking = Asking(me.clone(), id.clone());
            me.ask(&id, chat).await;
            drop(asking);
            let _ = done.send(true);
        });
        Some(answered)
    }

    /// That agent's turn is over: its pages are no longer in use.
    pub fn rest_session(&self, session_key: &str) {
        let theirs: Vec<String> = {
            let book = lock(&self.book);
            let held = book.held.iter().filter(|(_, h)| h.session.as_deref() == Some(session_key)).map(|(id, _)| id);
            held.chain(book.resting.iter().filter(|(_, r)| r.session == session_key).map(|(id, _)| id)).cloned().collect()
        };
        let Some(hub) = self.hub.upgrade() else { return };
        for context in theirs {
            self.rest(&hub, &context, session_key);
        }
    }
}
