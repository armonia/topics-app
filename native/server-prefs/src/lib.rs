//! Settings, notifications, calendar and views of the Topics server: the part of
//! slice S6 whose routes read, or write what nobody else writes.
//!
//! Behind a running Bun (`slice`) two rules hold: a table or file with a writer
//! in Bun is only read, and a request this cannot answer as Bun would goes to
//! Bun. The writes are for the server without Bun, wired in `server-app`.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod calendar;
pub mod client_trace;
pub mod connections;
pub mod db;
pub mod ical;
pub mod ids;
pub mod js;
pub mod notifications;
pub mod push;
pub mod readable_view;
pub mod settings;
pub mod slice;
pub mod ui_state;
pub mod ui_state_write;
pub mod views;
pub mod zone;
