/**
 * The Rust external agents held to what the Bun ones answered on the same inputs
 * (`parity/*.cases.json`): fake local agents and a fake local API, never a real
 * cloud session.
 *
 *   cargo build --release --manifest-path native/server-remote-agents/Cargo.toml
 *   bun test ./native/server-remote-agents/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import "./parity/acp";
import "./parity/cloud";
