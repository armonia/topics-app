//! Where every `reqwest` client of the server is born (MP-DIAL-01). Included by
//! path, so each crate compiles it against its own version of `reqwest`.
//! `scripts/check/check-outbound-clients.ts` refuses a client built anywhere else.

// Not every crate needs both doors.
#![allow(dead_code)]

#[path = "connect_ceiling.rs"]
mod connect_ceiling;

/// A builder whose connections give up on a silent address. The ceiling is on
/// opening only: an answer may take as long as it takes.
pub(crate) fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder().connect_timeout(connect_ceiling::CONNECT_CEILING)
}

/// `reqwest::Client::new()` with the same ceiling, panicking where that one does.
pub(crate) fn client() -> reqwest::Client {
    client_builder().build().expect("http client")
}
