//! Slice S4: the app socket (`/ws`) is held here. In front of Bun, Bun stays the
//! one that knows what to say on it; without Bun, `local` does.
//!
//! - `wire`: RFC 6455 and per-message deflate, as `Bun.serve` speaks them
//!   (`server/lib/websocket-options.ts`, `server/lib/ws-compression.ts`).
//! - `inbound`: what a window may send (`server/schemas/chat-ws-inbound.ts` and
//!   the app branch of `server/routes/ws-message.ts`).
//! - `presence`: the roster of windows (`server/presence.ts`).
//! - `transport`: one socket, its bounded queue and heartbeat.
//! - `hub`: in front of Bun, the sockets and the channel to it (`server/lib/front-hub.ts`).
//! - `local`: without Bun, the sockets and everything Bun said on them
//!   (`server/routes/ws-open.ts`, `ws-message.ts`, the fan-outs of `server/utils.ts`).
//!
//! The terminal, browser and voice sockets are not here: they stay Bun's.

pub mod hub;
pub mod inbound;
pub mod local;
mod local_socket;
pub mod presence;
mod transport;
pub mod wire;
