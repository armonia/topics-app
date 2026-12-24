//! What `/clear` asks of the provider beyond emptying the table (`server/routes/clearPolicy.ts`).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClearAction {
    /// Forget the session: the next turn starts from nothing.
    Reset,
    /// Send `/clear` into the session, which is alive on the server side.
    InBand,
    /// The provider keeps no memory outside Topics.
    None,
}

impl ClearAction {
    /// The `kind` of Bun's object.
    pub fn kind(self) -> &'static str {
        match self {
            ClearAction::Reset => "reset",
            ClearAction::InBand => "in-band",
            ClearAction::None => "none",
        }
    }
}

/// `can_reset`: the provider has `resetSession`; `can_send`: it has `sendToSession`. Reset wins.
pub fn clear_action_for(can_reset: bool, can_send: bool) -> ClearAction {
    match (can_reset, can_send) {
        (true, _) => ClearAction::Reset,
        (false, true) => ClearAction::InBand,
        (false, false) => ClearAction::None,
    }
}
