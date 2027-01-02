//! Who is working right now, as the automatic land asks it (`autoLandTurnCount` of
//! `server/boot/quiescence.ts`): the cards of the dispatcher, the lands, the chat
//! turns the ledger holds open and the agent terminals producing output.
//!
//! Every answer that cannot be given is an error or `true`: a land waits, or does
//! not happen. It is never "nobody".

use std::sync::{Mutex, PoisonError};

use topics_server_chat::api::TurnLedger;
use topics_server_dispatcher::engine::Handle;
use topics_server_prompt::service::PromptService;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_terminals::api::TerminalsHandle;

use super::LandingDesk;
use crate::App;

/// The cards of this machine with a turn in flight and the sessions of those
/// turns. `None`: no dispatcher, or it stopped answering.
fn cards(app: &App) -> Option<(usize, Vec<String>)> {
    app.services.find::<Handle>()?.call(|engine| {
        let flying = engine.core.in_flight.borrow();
        let local = flying.values().filter(|slot| slot.node.is_none());
        (local.clone().count(), local.map(|slot| slot.session_key.clone()).filter(|key| !key.is_empty()).collect())
    })
}

/// The sessions with a turn open. `None`: no ledger.
fn open_sessions(app: &App) -> Option<Vec<String>> {
    let ledger = app.services.find::<Mutex<TurnLedger>>()?;
    let snapshot = ledger.lock().unwrap_or_else(PoisonError::into_inner).snapshot();
    Some(snapshot.open.into_iter().map(|turn| turn.session_key).collect())
}

/// Is a turn of `session_key` open. `true` when nobody can say.
pub(super) fn session_is_live(app: &App, session_key: &str) -> bool {
    let (Some(open), Some((_, flying))) = (open_sessions(app), cards(app)) else { return true };
    let streaming = app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some());
    streaming || open.iter().chain(flying.iter()).any(|key| key == session_key)
}

/// What a restart would meet, apart by kind.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Live {
    /// Card turns of this machine.
    pub cards: usize,
    /// Chats computing. The sessions of the cards are not repeated here.
    pub chats: Vec<String>,
    /// Chats parked on a question their bridge still polls.
    pub parked: Vec<String>,
    pub lands: usize,
}

/// `Err` when somebody cannot be asked: unknown is never "nobody".
pub(crate) fn live(app: &App) -> Result<Live, String> {
    let (cards, flying) = cards(app).ok_or("not wired: server-dispatcher::TaskDispatcher (none in the registry, or it stopped)")?;
    let open = open_sessions(app).ok_or("not wired: server-chat::TurnLedger")?;
    let lands = app.services.find::<LandingDesk>().map_or(0, |desk| desk.queue.in_flight());
    let asks = app.services.find::<AskUserBridge>();
    let (parked, chats) = open
        .into_iter()
        .filter(|key| !flying.contains(key))
        .partition(|key| asks.as_ref().is_some_and(|a| a.ask_still_polled(key, None)));
    Ok(Live { cards, chats, parked, lands })
}

/// Every session with a turn of this machine open, those of the cards included.
pub(crate) fn open_turn_sessions(app: &App) -> Result<Vec<String>, String> {
    let (_, mut sessions) = cards(app).ok_or("not wired: server-dispatcher::TaskDispatcher")?;
    sessions.extend(open_sessions(app).ok_or("not wired: server-chat::TurnLedger")?);
    Ok(sessions)
}

/// The open turns a reload would meet; zero only when everything answered.
/// `inside_land`: asked from within a land, which is not to be waited for.
pub(super) fn open_turns(app: &App, inside_land: bool) -> Result<u64, String> {
    let live = live(app)?;
    let lands = live.lands.saturating_sub(usize::from(inside_land));
    let terminals = app.services.find::<TerminalsHandle>().map_or(0, |t| t.0.busy_agent_count());
    Ok((live.cards + lands + live.chats.len() + terminals) as u64)
}
