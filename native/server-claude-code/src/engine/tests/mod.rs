//! Bun's tests of `providers/claude-code.ts`, on an in-memory broker.
//! Each test names the Bun file whose case it ports.

mod harness;

mod abort;
mod broker;
mod clocks;
mod history;
mod steer;
mod stream;
mod woken;
