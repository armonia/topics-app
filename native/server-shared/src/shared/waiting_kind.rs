//! `shared/waiting-kind.ts`: the kinds of «waiting for you» item.

/// Wire values of the hub.
pub const WAITING_KINDS: [&str; 4] = ["decisione", "spesa", "pubblico", "vista"]; // allow-italian: the hub's wire values

/// One of [`WAITING_KINDS`].
pub type WaitingKind = String;
