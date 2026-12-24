//! What the routes need from the rest of the server: the only door to it.

/// The neighbours of the task routes.
pub trait Ports: Send + Sync + 'static {}
