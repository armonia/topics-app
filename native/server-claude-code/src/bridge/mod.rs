//! The broker that keeps the CLI processes alive across server restarts: the
//! daemon (`runtime/bridges/ai-bridge.mjs`, `ai-bridge-pool.mjs`) and its client
//! (`server/lib/ai-bridge-*.ts`), speaking the same socket protocol, so either
//! side of one can talk to the other side of the Bun one.

pub mod client;
pub mod cursor;
pub mod daemon;
pub mod daemon_argv;
pub mod errors;
pub mod platform;
pub mod wire;

pub use client::{AiBridgeClient, ClientConfig, SpawnAck};
pub use errors::BridgeError;
