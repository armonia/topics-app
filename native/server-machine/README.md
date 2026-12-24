# topics-server-machine

Slice S7 of the Rust port (`openspec/changes/server-on-rust`), the routers
`processes`, `heavy-slot`, `mail-rules`, `topics-check`, `system-health` and
`hub`, as a library with no transport. `src/slice.rs` is the one place a host
plugs into; `server-rs/src/slices/machine.rs` puts it behind HTTP as the slice
`machine`, off by default (`TOPICS_RUST_SLICES=machine` or the `rustSlices`
setting, with the gate on).

```bash
cargo test --release --manifest-path native/server-machine/Cargo.toml
cargo build --release --manifest-path native/server-machine/Cargo.toml
bun test ./native/server-machine/parity.test.ts
```

## Claimed

| route | note |
| --- | --- |
| `GET /api/heavy-slot`, `POST .../acquire`, `.../renew`, `.../release` | the queue lives in this process |
| `GET /api/topics-check` | the round that writes the samples stays in Bun |
| `GET /api/mail-rules`, `GET /api/mail-rules/actions` | reads only |
| `GET /api/system/engine-log` | |
| `GET /api/quota-readings` | |
| `GET /api/hub-usage`, `.csv` | |

## Left to Bun

| route | why |
| --- | --- |
| the 11 of `processesRouter` | the process registry is memory of the Bun process: terminals (S5), chat turns (S11) and the board (S12) register, read and stop rows in it, and Bun has no way to call Rust |
| `POST`, `PATCH`, `DELETE /api/mail-rules` | `mail_rules` has a second writer in Bun (`server/mail/rules/mailwatch-classes.ts`) |
| `GET /api/system/power` | the state of the wake schedule, in memory |
| `GET /api/system/agents-health` | the live MCP fleet (S11), agent registry and memory stores (S8) |
| `GET /api/hub-live` | the live reader of the hub, in memory |
| `POST /api/hub/attesa` | the waiting inbox is written by Bun, which pushes the change to the windows |

## Where Bun looks wrong, and this does the same

- A fractional `limit` on `/api/mail-rules/actions` answers 500.
- A heavy-slot request whose JSON body is `null` answers 500.
- The sentences of `/api/topics-check` are in Italian whatever the language setting.

## Where it can differ

- A quota history line that is not an object with a numeric `t` is skipped; Bun
  keeps a timeless one, or fails on `null`.
- The text of a 500 and of an unreadable switchboard answer is not Bun's.

## Taken from `core`

Only the parts these routes use, to be deduplicated when `server-core` has them:
`shared/model-pricing.ts` with `calculateCostWithCache` (`pricing.rs`),
`server/lib/device-time-zone.ts` (`time.rs`), the memory and CPU readings of
`dispatch-capacity.ts`, `available-memory.ts` and `machine-cpu.ts`
(`pressure.rs`), the readers of the channel database in `agent-channels.ts` and
`accountToAgent` of `agents/registry.ts` (`engine_log.rs`), the mailbox
declarations of `mail/inbox/mailboxes.ts` (`mail_rules.rs`).
