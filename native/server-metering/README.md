# native/server-metering

Usage, ceilings and scheduled jobs of the Rust server (`openspec/changes/server-on-rust`, entry `usage` of
`ownership.json`: 83 files, 13124 TypeScript lines). Nothing here is switched on by default.

```sh
cargo test --manifest-path native/server-metering/Cargo.toml
cargo build --release --manifest-path native/server-metering/Cargo.toml
bun test ./native/server-metering/     # parity: Bun's code and Rust on the same inputs
```

| folder | what | seams (`src/ports.rs` gathers them) |
| --- | --- | --- |
| `src/money` | prices, turn usage, ledgers, quotas, project limits | `money/ports.rs` |
| `src/schedule` | schedules, engine, deliveries, cron routes | `schedule/ports.rs` |
| `src/machine` | fleet measurement, budgets, job quota, session tokens | `machine/ports.rs` |
| `src/review` | the scheduled review | `review/ports.rs` |

## Fate of the files

Every file of the entry is ported, except:

- dead: `server/usage/project-quota-worker.ts` (and `quotaWorkerSpec`), a thread does its job;
- left: `server/schedule/deliver/wiring.ts`, only composition: the integrator mounts `Sender`, `OwnerAlert`,
  `RunDelivery` and calls `recover_at_boot` once;
- in part: `side-calls.ts` (`meterCompletions` wraps the provider), `quota-sampler.ts` (no timer: call `round`
  every 5 minutes), `routes/chat-usage.ts` (the closures installed on a turn belong to chat).

In no entry of `ownership.json`, translated privately: `shared/model-pricing.ts` with what it needs of
`claude-model-id.ts` and `modelMaker.ts` (`src/money/model_pricing.rs`). `server/lib/device-time-zone.ts` is a port.

## Before switching on

- The `metering` slice of `server-rs` serves only `GET /api/scheduled-jobs/{id}`, `/{id}/runs` and
  `/api/cron/runs`, and declares no table: the engine stays in Bun, the one writer.
- When the engine moves, `services/model-follow.ts` (writes `scheduled_jobs`) and `lib/outbound-mail-ledger.ts`
  (writes `deliveries`) must be in the same process or go through this crate.
- After every tick the host runs `AgentAction::take_pumps`/`pump` and `RunDelivery::sweep`, outside the database lock.
- `JobQuota` writes files under `job-quota`: only one process may run it.
- `Fleet`, `BudgetGovernor`, `JobQuota` and `ReviewDoors` block: call them inside `spawn_blocking`.
