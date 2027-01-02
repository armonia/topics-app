//! Remote access of the Topics server: the wire protocol of the relay, the
//! client that dials out to it, the identity files it needs, and the "try it on
//! a phone" tool.
//!
//! Translated from `shared/relay-*.ts`, `server/services/relay-*.ts` and
//! `server/phone-sim/`. Behaviour is kept, defects included: each one carries a
//! `Bun parity` comment. There is no global state: everything the Bun code
//! imported from the rest of the server is a parameter or a trait.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod client;
pub mod config;
pub mod crypto;
mod dial;
pub mod http;
pub mod identity;
pub mod js;
pub mod local;
pub mod phone;
pub mod protocol;
pub mod proxy;
pub mod service;
pub mod ws;
