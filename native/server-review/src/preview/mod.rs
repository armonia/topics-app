//! Review-ready previews: one live server per card or chat, started from its own
//! worktree, checked, photographed and closed.

pub mod abort;
pub mod api;
mod boot;
mod browser;
mod chat;
mod chat_diff;
mod chat_wiring;
mod command;
mod engine_install;
mod gates;
mod idle;
mod kind;
mod manager;
pub(crate) mod net;
mod review;
mod text;
pub mod types;
mod view;
