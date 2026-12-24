//! What this crate needs from parts of the server it does not own. One trait per
//! need, with only the functions used; the director wires them.

// ---- attention ----

// ---- attention end ----



// ---- notify ----
/// The push devices and the settings of the sender.
pub trait PushPorts: Send + Sync {}

// ---- notify end ----



// ---- inbox ----

// ---- inbox end ----



// ---- post ----

// ---- post end ----
