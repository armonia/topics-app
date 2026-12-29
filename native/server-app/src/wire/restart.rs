//! The planned restart (`server/boot/quiescence.ts`): what holds it, and the
//! wait that ends when stopping the server cuts nothing.
//!
//! Nothing runs detached from this server yet, so no turn comes back after a
//! restart: the wait has no cap. A turn is never cut by a clock, and whoever
//! cannot be counted holds the restart. `/__daemon/shutdown` is the way to force
//! it.

use std::time::Duration;

use serde_json::{json, Value};
use topics_server_chat_around::api::{describe_in_flight, SharedWait};
use topics_server_chat_around::quiescence::{dispatch_door, QuiescenceSources};
use topics_server_core::js;
use topics_server_dispatcher::api::Dispatch as _;
use topics_server_dispatcher::engine::Handle;
use topics_server_system_around::housekeeping::state::{clear_reload_deferred, touch_reload_deferred};

use super::landing::{live, Live};
use crate::App;

/// How this server ends so that its supervisor starts it again, put in the
/// registry by the program that owns the process.
pub struct Restarter(Box<dyn Fn() + Send + Sync>);

impl Restarter {
    pub fn new(stop: impl Fn() + Send + Sync + 'static) -> Self {
        Self(Box::new(stop))
    }

    /// A moment from now, so that the answer in flight is flushed first.
    pub fn soon(self: std::sync::Arc<Self>) {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            eprintln!("[primary] stopping now, for the supervisor to start this server again");
            (self.0)();
        });
    }
}

/// The name the dispatcher door is closed under.
const REASON: &str = "restart-when-idle";
const BEAT: Duration = Duration::from_millis(500);

/// The sentence of who holds, or `None`: the only answer that allows a restart.
fn holding(live: &Live) -> Option<String> {
    describe_in_flight(&QuiescenceSources {
        cards: (live.cards + live.lands) as i64,
        stream_keys: live.chats.clone(),
        broker_open_keys: Vec::new(),
        ask_open_keys: live.parked.clone(),
    })
}

/// `GET /__daemon/idle`. Reads only: no door moves. A chat parked on a question
/// holds a restart and is not work.
fn idle_answer(live: &Live, already_waiting: bool) -> Value {
    let cards = live.cards + live.lands;
    json!({
        "idle": cards == 0 && live.chats.is_empty(),
        "inFlight": live.cards,
        "holding": holding(live),
        "unrecoverable": cards + live.chats.len(),
        "waitingOnPerson": live.parked.len(),
        "alreadyWaiting": already_waiting,
    })
}

pub fn idle(app: &App, waiting: &SharedWait<()>) -> Result<Value, String> {
    Ok(idle_answer(&live(app)?, waiting.in_progress().is_some()))
}

/// The body of the 202 of `restart-when-idle`, read before the wait starts.
pub fn accepted(app: &App, waiting: &SharedWait<()>) -> Value {
    let started = waiting.in_progress();
    let live = live(app);
    json!({
        "ok": true,
        "inFlight": live.as_ref().map_or(0, |l| l.cards),
        "alreadyWaiting": started.is_some(),
        "waitingForMs": started.map_or(0, |at| js::now_ms() - at),
        // Every restart of this server is asked at zero turns.
        "zeroTurns": true,
        "holding": live.map_or_else(|error| Some(error), |l| holding(&l)),
    })
}

/// What the wait asks of the server, so that a test can say what is in flight.
trait Gate {
    fn live(&self) -> Result<Live, String>;
    fn door(&self, open: bool);
    /// The heartbeat `scripts/server-watch.sh` reads: while it is fresh the
    /// watcher does not kill a server that is waiting on purpose.
    fn deferred(&self, held: bool);
}

struct Server<'a>(&'a App);

impl Gate for Server<'_> {
    fn live(&self) -> Result<Live, String> {
        live(self.0)
    }
    fn door(&self, open: bool) {
        let Some(dispatcher) = self.0.services.find::<Handle>() else { return };
        if open {
            dispatcher.undrain(REASON);
        } else {
            dispatcher.drain(REASON);
        }
    }
    fn deferred(&self, held: bool) {
        let home = topics_server_core::dirs::topics_home();
        if held {
            touch_reload_deferred(&home);
        } else {
            clear_reload_deferred(&home);
        }
    }
}

/// Returns when nothing is in flight, with the dispatcher door closed. While a
/// chat holds, the door stays open: its agent may be waiting on a card.
async fn drained(gate: &impl Gate, beat: Duration) {
    gate.door(false);
    let mut closed = true;
    let mut beats: u32 = 0;
    loop {
        let live = gate.live();
        let held = match &live {
            Ok(live) => holding(live),
            Err(error) => Some(error.clone()),
        };
        let Some(held) = held else {
            if closed {
                gate.deferred(false);
                return;
            }
            // Closed first, then counted again: a card may have started meanwhile.
            gate.door(false);
            closed = true;
            tokio::time::sleep(beat).await;
            continue;
        };
        gate.deferred(true);
        let chats = live.map_or(0, |l| l.chats.len() + l.parked.len());
        let open = dispatch_door(chats as i64) == "open";
        if open == closed {
            gate.door(open);
            closed = !open;
        }
        if beats % 120 == 0 {
            eprintln!("[quiescence] {REASON}: waiting to restart, {held}");
        }
        beats = beats.wrapping_add(1);
        tokio::time::sleep(beat).await;
    }
}

/// Joins the wait already running, or starts it. `None` only if it panicked.
pub async fn wait_until_idle(app: std::sync::Arc<App>, waiting: &SharedWait<()>) -> Option<()> {
    waiting
        .join(js::now_ms(), || async move {
            // The dispatcher answers from its own thread: these calls block.
            let runtime = tokio::runtime::Handle::current();
            let done = tokio::task::spawn_blocking(move || runtime.block_on(drained(&Server(&app), BEAT))).await;
            if let Err(error) = done {
                eprintln!("[quiescence] {REASON}: the wait failed: {error}");
            }
        })
        .await
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// Each reading takes the next step of the script; the last one stays.
    struct Scripted {
        steps: Mutex<Vec<Result<Live, String>>>,
        doors: Mutex<Vec<bool>>,
        heartbeat: Mutex<Vec<bool>>,
    }

    impl Gate for Scripted {
        fn live(&self) -> Result<Live, String> {
            let mut steps = self.steps.lock().unwrap();
            let step = if steps.len() > 1 { steps.remove(0) } else { steps[0].as_ref().map(clone).map_err(Clone::clone) };
            step
        }
        fn door(&self, open: bool) {
            self.doors.lock().unwrap().push(open);
        }
        fn deferred(&self, held: bool) {
            self.heartbeat.lock().unwrap().push(held);
        }
    }

    fn clone(l: &Live) -> Live {
        Live { cards: l.cards, chats: l.chats.clone(), parked: l.parked.clone(), lands: l.lands }
    }

    #[tokio::test]
    async fn the_wait_ends_only_when_nothing_is_in_flight() {
        let chat = Live { chats: vec!["topic:a".into()], ..Live::default() };
        let asked = Live { parked: vec!["topic:a".into()], ..Live::default() };
        let card = Live { cards: 1, ..Live::default() };
        let gate = Scripted {
            steps: Mutex::new(vec![Err("not wired".into()), Ok(chat), Ok(asked), Ok(card), Ok(Live::default())]),
            doors: Mutex::default(),
            heartbeat: Mutex::default(),
        };
        drained(&gate, Duration::from_millis(1)).await;
        assert_eq!(gate.steps.lock().unwrap().len(), 1, "every holding step was waited through");
        // Closed at once, open while a chat holds, closed again for the cards.
        assert_eq!(*gate.doors.lock().unwrap(), [false, true, false]);
        // Said at every holding beat, taken back when the wait ends.
        assert_eq!(*gate.heartbeat.lock().unwrap(), [true, true, true, true, false]);
    }

    #[test]
    fn a_parked_question_holds_the_restart_and_is_not_work() {
        let asked = idle_answer(&Live { parked: vec!["topic:a".into()], ..Live::default() }, false);
        assert_eq!(asked["idle"], true);
        assert_eq!(asked["waitingOnPerson"], 1);
        assert!(asked["holding"].is_string());
        let busy = idle_answer(&Live { cards: 2, chats: vec!["topic:b".into()], ..Live::default() }, true);
        assert_eq!((busy["idle"].as_bool(), busy["unrecoverable"].as_u64()), (Some(false), Some(3)));
    }
}
