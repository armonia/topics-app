//! The planned restart (`server/boot/quiescence.ts`): what holds it, and the
//! wait that ends when stopping the server cuts nothing.
//!
//! The wait has no cap, even for the turns the broker would carry over
//! (`lossless`): a turn is never cut by a clock, and whoever cannot be counted
//! holds the restart. `/__daemon/shutdown` is the way to force it.

use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_chat_around::api::{describe_in_flight, SharedWait};
use topics_server_attention::api::{AttentionStore, SystemNotices};
use topics_server_attention::ports::NoticeLog;
use topics_server_chat_around::quiescence::{dispatch_door, reload_held_notice, HeldWait, QuiescenceSources, ReloadHeldNotice};
use topics_server_core::js;
use topics_server_dispatcher::api::Dispatch as _;
use topics_server_dispatcher::engine::Handle;
use topics_server_system_around::housekeeping::state::{clear_reload_deferred, touch_reload_deferred};

use super::landing::{live, Live};
use crate::App;

mod lossless;
pub use lossless::lossless;

/// How this process is restarted, registered by the program that runs it: what
/// supervises it starts it again.
pub struct Restarter(pub Box<dyn Fn() + Send + Sync>);

/// The name the dispatcher door is closed under.
const REASON: &str = "restart-when-idle";
const BEAT: Duration = Duration::from_millis(500);
/// When a person is told who holds: a chat may never end by itself, a card does.
const CHAT_NOTICE_MS: i64 = 60_000;
const CARD_NOTICE_MS: i64 = 25 * 60_000;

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
    /// The name of a chat, by its session.
    fn name_of(&self, session_key: &str) -> Option<String>;
    /// Tells the one person who can end the wait.
    fn tell(&self, notice: ReloadHeldNotice);
}

/// One row per wait: there is no earlier one to rewrite.
struct OnePerWait;

impl NoticeLog for OnePerWait {
    fn update_by_dedupe_key(&self, _: &str, _: &str, _: Option<&str>) -> bool {
        false
    }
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
    fn name_of(&self, session_key: &str) -> Option<String> {
        let read = self.0.ctx.db.read_blocking(|db| db.query_row("SELECT name FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)));
        read.map_err(|e| eprintln!("[quiescence] the name of {session_key} is not readable: {e}")).ok()
    }
    fn tell(&self, notice: ReloadHeldNotice) {
        let Some(store) = self.0.services.find::<Mutex<AttentionStore>>() else {
            return eprintln!("[quiescence] {}: {}", notice.title, notice.body);
        };
        let mut store = store.lock().unwrap_or_else(PoisonError::into_inner);
        SystemNotices::default().record(&mut store, &OnePerWait, "restart-held", &notice.dedupe_key, &notice.title, Some(&notice.body));
    }
}

/// Who a held restart waits for, in the words of the notice; `None` before its time.
fn held_notice(gate: &impl Gate, live: &Live, busy: &str, started_at: i64, now: i64) -> Option<ReloadHeldNotice> {
    let notice_after_ms = if live.cards + live.lands > 0 { CARD_NOTICE_MS } else { CHAT_NOTICE_MS };
    // Before the name is looked up: this runs twice a second for the whole wait.
    if now - started_at < notice_after_ms {
        return None;
    }
    let question = live.chats.is_empty() && live.cards + live.lands == 0;
    let holder = live.chats.first().or(live.parked.first()).filter(|_| live.cards + live.lands == 0);
    reload_held_notice(&HeldWait {
        waited_ms: now - started_at,
        notice_after_ms,
        busy: busy.to_string(),
        holder_name: holder.and_then(|key| gate.name_of(key)),
        question,
        wait_id: format!("{REASON}:{started_at}"),
    })
}

/// Returns when nothing is in flight, with the dispatcher door closed. While a
/// chat holds, the door stays open: its agent may be waiting on a card.
async fn drained(gate: &impl Gate, beat: Duration, clock: impl Fn() -> i64) {
    let started_at = clock();
    let mut told = false;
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
        if let (false, Ok(live)) = (told, &live) {
            if let Some(notice) = held_notice(gate, live, &held, started_at, clock()) {
                told = true;
                gate.tell(notice);
            }
        }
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
            let done = tokio::task::spawn_blocking(move || runtime.block_on(drained(&Server(&app), BEAT, js::now_ms))).await;
            if let Err(error) = done {
                eprintln!("[quiescence] {REASON}: the wait failed: {error}");
            }
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each reading takes the next step of the script; the last one stays.
    struct Scripted {
        steps: Mutex<Vec<Result<Live, String>>>,
        doors: Mutex<Vec<bool>>,
        heartbeat: Mutex<Vec<bool>>,
        told: Mutex<Vec<ReloadHeldNotice>>,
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
        fn name_of(&self, session_key: &str) -> Option<String> {
            (session_key == "topic:a").then(|| "Design".into())
        }
        fn tell(&self, notice: ReloadHeldNotice) {
            self.told.lock().unwrap().push(notice);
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
            told: Mutex::default(),
        };
        drained(&gate, Duration::from_millis(1), || 0).await;
        assert_eq!(gate.steps.lock().unwrap().len(), 1, "every holding step was waited through");
        // Closed at once, open while a chat holds, closed again for the cards.
        assert_eq!(*gate.doors.lock().unwrap(), [false, true, false]);
        // Said at every holding beat, taken back when the wait ends.
        assert_eq!(*gate.heartbeat.lock().unwrap(), [true, true, true, true, false]);
        assert!(gate.told.lock().unwrap().is_empty(), "nobody is called before the time");
    }

    /// On 30/08 a restart waited 4599 s and only a log knew.
    #[tokio::test]
    async fn a_held_restart_calls_the_person_once_and_names_the_chat() {
        let asked = || Ok(Live { parked: vec!["topic:a".into()], ..Live::default() });
        let gate = Scripted {
            steps: Mutex::new(vec![asked(), asked(), asked(), asked(), Ok(Live::default())]),
            doors: Mutex::default(),
            heartbeat: Mutex::default(),
            told: Mutex::default(),
        };
        let now = std::cell::Cell::new(0);
        drained(&gate, Duration::from_millis(1), || now.replace(now.get() + 40_000)).await;
        let told = gate.told.lock().unwrap();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(told[0].body.contains("«Design» aspetta una tua risposta"), "{told:?}");
        // A card ends by itself: nobody is woken in its first minutes.
        let card = Live { cards: 1, chats: vec!["topic:a".into()], ..Live::default() };
        assert!(held_notice(&gate, &card, "1 card", 0, CHAT_NOTICE_MS * 5).is_none());
    }

    /// @covers RGATE-12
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
