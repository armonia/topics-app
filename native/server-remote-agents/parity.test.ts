/**
 * The Rust external agents against the Bun ones: the same inputs given to both,
 * fake local agents and a fake local API, never a real cloud session.
 *
 *   cargo build --release --manifest-path native/server-remote-agents/Cargo.toml
 *   bun test ./native/server-remote-agents/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import "./parity/acp";
import "./parity/cloud";
