//! External agents of the Topics server: ACP processes (`acp`) and Claude Code
//! cloud sessions (`cloud`), behind the small [`provider::Provider`] trait.
//!
//! No global state: whatever the Bun server imported (settings, events,
//! database) comes in as a parameter or as a trait.

pub mod acp;
pub mod cloud;
pub mod provider;
