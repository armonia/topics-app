//! Slice S4: the app socket (`/ws`) is held here, and Bun stays the one that
//! knows what to say on it.
//!
//! - `wire`: RFC 6455 and per-message deflate, as `Bun.serve` speaks them
//!   (`server/lib/websocket-options.ts`, `server/lib/ws-compression.ts`).
//! - `inbound`: what a window may send (`server/schemas/chat-ws-inbound.ts` and
//!   the app branch of `server/routes/ws-message.ts`).
//! - `presence`: the roster of windows (`server/presence.ts`).
//! - `hub`: the sockets, their bounded queues and heartbeat, and the channel to Bun
//!   (`server/lib/front-hub.ts`).
//!
//! The terminal, browser and voice sockets are not here: they stay Bun's.

pub mod hub;
pub mod inbound;
pub mod presence;
pub mod wire;
