# native/server-voice-call

`server/services/voice-call` of the Bun server, translated into a Rust library.
It is not wired into any server yet: Bun keeps running its own code.

No global state, nothing that plays a sound. The call has no transport and no
runtime (`socket.rs`, the axum end of the channel's WebSocket, is the one file
that has both). The host brings the outside world:

| from outside | how it enters |
| --- | --- |
| settings, device time zone | `config::voice_settings(env)`, a parameter |
| Gemini Live socket and timers | `session::Connector` + `LiveSocket`; `LiveSession` returns `Effect`s |
| whisper, quick voice (HTTP) | `whisper_request` / `whisper_response`, `quick_request` / `quick_response` |
| the brain (a Topics provider) | `brain::think_options` / `think_result` |
| one call | `CallPort`; results come back as `Call::*_done(job, ..)` |
| one bridge socket, database memory, fillers | `bridge::BridgeHost` |
| the 60 ms clock | `clock::Clock` says how many ticks are due |
| `afconvert` | the closure of `record::compress` |

## What the host must do

- After each event, tick or message, call `run_reinjected()` until it is false
  (behind the bridge: on `call_mut()`, then `after_call()`).
- With `LiveSession`, hand the events to the call, then `flush_waiting()`.
- On behalf, call `epilogue_timeout()` 3 s after the end if `outcome()` is still `None`.

## Parity

    cargo test --manifest-path native/server-voice-call/Cargo.toml
    cargo build --release --manifest-path native/server-voice-call/Cargo.toml
    bun test ./native/server-voice-call/parity.test.ts

`parity/tree.ts` copies the Bun module to a scratch folder, puts a recorder in
front of `call.ts` and `bridge.ts`, runs the module's own tests (plus
`parity/errors.ts` and `parity/fuzz.ts`) and the Rust driver replays each tape.

## Where Rust differs

- Input that is not valid Unicode (a lone `\ud800`) or nested past 128 levels is
  refused by the JSON reader; `JSON.parse` takes it.
- A text cut at N UTF-16 units drops a half surrogate pair instead of keeping it.
- The wording of a disk error in the log is the system's, not Node's.
- With an unknown `TOPICS_VOICE_TZ` the recording's name uses the device's zone;
  Bun uses the zone its process cached at start.
- A speed that is not finite or not positive, given to `Call` directly, would
  loop forever in Bun; here it advances at a minimum pace. The bridge clamps the
  speed, so no channel can send one.
- On behalf, with nothing to wait for, the outcome is ready at once; Bun
  produces it one microtask later.
