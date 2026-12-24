//! Settings, notifications, calendar and views of the Topics server: the part of
//! slice S6 whose routes read, or write what nobody else writes.
//!
//! Two rules. A table or file with a writer in Bun is only read here. And a
//! request this cannot answer as Bun would is not answered: it goes to Bun.

pub mod calendar;
pub mod client_trace;
pub mod connections;
pub mod db;
pub mod ical;
pub mod js;
pub mod notifications;
pub mod push;
pub mod settings;
pub mod slice;
pub mod ui_state;
pub mod views;
pub mod zone;
