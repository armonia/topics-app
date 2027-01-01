//! The ceiling on opening one outbound connection, the one place it is written
//! (MP-DIAL-01). Every crate of the server includes this file by path.

use std::time::Duration;

/// hyper walks the addresses of a name one at a time and gives each of them this
/// value divided by how many they are. With none, a silent address costs the wait
/// of the system (75 s on macOS) before the next one is tried.
pub const CONNECT_CEILING: Duration = Duration::from_secs(8);
