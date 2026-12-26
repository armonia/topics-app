//! `lib/finalized-turn-guard.ts`: what a finalized turn still hears, and where
//! it goes. A late answer is kept; only what is not on the two lists is dropped.

/// The live callbacks that are safe after the close: they write by row id and
/// their frames name the row.
const STILL_HEARD: [&str; 11] = [
    "onToolStart",
    "onToolArgsUpdate",
    "onToolExecStart",
    "onToolActivity",
    "onToolUpdate",
    "onToolResult",
    "onToolUsage",
    "onUserInputRequired",
    "onSubAgentUpdate",
    "onCompaction",
    "onContextSize",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// The turn is live: the live callback.
    Live,
    /// Late, and the lane has its own handler: note it was heard, then run it.
    Late,
    /// Late, safe: note it was heard, then run the live callback.
    StillHeard,
    /// Late and unsafe: report it and drop it.
    Dropped,
}

/// Where the callback `name` of the turn's handler goes.
pub fn route(name: &str, finalized: bool, lane_has: bool) -> Route {
    match () {
        _ if !finalized => Route::Live,
        _ if lane_has => Route::Late,
        _ if STILL_HEARD.contains(&name) => Route::StillHeard,
        _ => Route::Dropped,
    }
}
