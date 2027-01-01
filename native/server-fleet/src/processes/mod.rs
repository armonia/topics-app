//! See `api::processes`.

pub mod census;
pub mod cwds;
pub mod executable;
pub mod exit_wake;
pub mod liveness;
pub mod misc;
pub mod pty_bridge;
pub mod readout;
mod warm_lister;
pub mod reaper;
pub mod reaper_rules;
pub mod shell_text;
pub mod snapshot;
pub mod spawn;
mod sys;
pub mod tree;
pub mod wait;

/// `\s` of a JavaScript regular expression, and what `String.trim` drops.
pub(crate) fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}
