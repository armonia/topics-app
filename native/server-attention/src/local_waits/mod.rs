//! `server/local-waits`: a chat waits for a fact of this machine (a file, a
//! process, a launchd job) and is woken once.

pub mod probe;
pub mod service;

#[cfg(test)]
mod tests;
